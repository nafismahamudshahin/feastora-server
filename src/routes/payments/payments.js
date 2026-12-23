import express from "express"
import Stripe from "stripe"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import {
  getSslCommerzClientOrigin,
  getStripeWebhookSecret,
  validateSslCommerzPayment,
} from "../../services/booking-payments.js"

const router = express.Router()
const bookingCollection = mongoDatabase.collection("bookings")

router.post("/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const secretKey = process.env.STRIPE_SECRET_KEY
  const webhookSecret = getStripeWebhookSecret()
  const signature = req.get("stripe-signature")

  if (!secretKey || !webhookSecret) {
    return res.status(503).json({ error: "Stripe webhook is not configured" })
  }

  if (!signature) {
    return res.status(400).json({ error: "Stripe signature is required" })
  }

  let event
  try {
    event = new Stripe(secretKey).webhooks.constructEvent(
      req.body,
      signature,
      webhookSecret
    )
  } catch {
    return res.status(400).json({ error: "Invalid Stripe webhook signature" })
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const checkout = event.data.object
    const { bookingId, customerId, paymentAttemptId } = checkout.metadata ?? {}

    if (
      checkout.payment_status === "paid" &&
      checkout.currency === "bdt" &&
      ObjectId.isValid(bookingId) &&
      typeof customerId === "string" &&
      typeof paymentAttemptId === "string"
    ) {
      await bookingCollection.updateOne(
        {
          _id: new ObjectId(bookingId),
          customerId,
          status: "completed",
          totalAmountInPaisa: checkout.amount_total,
          "payment.status": "checkout_pending",
          "payment.method": "stripe",
          "payment.attemptId": paymentAttemptId,
        },
        {
          $set: {
            "payment.status": "paid",
            "payment.paidAt": new Date(),
            "payment.providerReference": checkout.payment_intent ?? checkout.id,
            updatedAt: new Date(),
          },
          $unset: {
            "payment.checkoutUrl": "",
          },
        }
      )
    }
  }

  if (event.type === "checkout.session.expired") {
    const checkout = event.data.object
    const { bookingId, customerId, paymentAttemptId } = checkout.metadata ?? {}

    if (
      ObjectId.isValid(bookingId) &&
      typeof customerId === "string" &&
      typeof paymentAttemptId === "string"
    ) {
      await releaseCheckoutAttempt(bookingId, customerId, paymentAttemptId)
    }
  }

  return res.json({ received: true })
})


async function releaseCheckoutAttempt(bookingId, customerId, attemptId) {
  if (!ObjectId.isValid(bookingId)) return

  await bookingCollection.updateOne(
    {
      _id: new ObjectId(bookingId),
      customerId,
      "payment.status": "checkout_pending",
      "payment.method": "stripe",
      "payment.attemptId": attemptId,
    },
    {
      $set: {
        "payment.status": "due",
        "payment.method": null,
        "payment.checkoutUrl": null,
        updatedAt: new Date(),
      },
      $unset: {
        "payment.attemptId": "",
        "payment.checkoutSessionId": "",
        "payment.startedAt": "",
      },
    }
  )
}

export default router
