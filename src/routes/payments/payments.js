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
      await markCheckoutFailed(
        bookingId,
        customerId,
        paymentAttemptId,
        "Stripe checkout session expired"
      )
    }
  }

  return res.json({ received: true })
})

router.post(
  "/sslcommerz/success",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const result = await completeSslCommerzPayment(req.body)
    if (!result.success) {
      return res.redirect(
        303,
        `${getSslCommerzClientOrigin()}/dashboard/customer/bookings?payment=failed`
      )
    }

    return res.redirect(
      303,
      `${getSslCommerzClientOrigin()}/dashboard/customer/bookings?payment=success&bookingId=${encodeURIComponent(result.bookingId)}`
    )
  }
)

router.post(
  "/sslcommerz/ipn",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const result = await completeSslCommerzPayment(req.body)
    if (!result.success) {
      return res.status(400).json({ error: "SSLCommerz payment is invalid" })
    }
    return res.json({ received: true })
  }
)

router.post(
  "/sslcommerz/fail",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    await markSslCommerzFailed(req.body?.tran_id)
    return res.redirect(
      303,
      `${getSslCommerzClientOrigin()}/dashboard/customer/bookings?payment=failed`
    )
  }
)

router.post(
  "/sslcommerz/cancel",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    await releaseSslCommerzAttempt(req.body?.tran_id)
    return res.redirect(
      303,
      `${getSslCommerzClientOrigin()}/dashboard/customer/bookings?payment=cancelled`
    )
  }
)

async function completeSslCommerzPayment(payload) {
  const transactionId = payload?.tran_id
  const validationId = payload?.val_id

  if (
    typeof transactionId !== "string" ||
    typeof validationId !== "string" ||
    transactionId.length > 200 ||
    validationId.length > 200
  ) {
    return { success: false }
  }

  let validation
  try {
    validation = await validateSslCommerzPayment({
      validationId,
      transactionId,
    })
  } catch {
    return { success: false }
  }

  const booking = await bookingCollection.findOne({
    "payment.transactionId": transactionId,
    "payment.method": "sslcommerz",
    status: "completed",
  })

  if (!booking) return { success: false }

  const validatedAmountInPaisa = Math.round(Number(validation.amount) * 100)
  if (
    !Number.isSafeInteger(validatedAmountInPaisa) ||
    validatedAmountInPaisa !== booking.totalAmountInPaisa ||
    validation.currency !== "BDT"
  ) {
    return { success: false }
  }

  if (booking.payment.status !== "paid") {
    const update = await bookingCollection.updateOne(
      {
        _id: booking._id,
        status: "completed",
        totalAmountInPaisa: validatedAmountInPaisa,
        "payment.status": "checkout_pending",
        "payment.method": "sslcommerz",
        "payment.transactionId": transactionId,
      },
      {
        $set: {
          "payment.status": "paid",
          "payment.paidAt": new Date(),
          "payment.providerReference": validation.bank_tran_id ?? validation.val_id,
          updatedAt: new Date(),
        },
        $unset: {
          "payment.checkoutUrl": "",
        },
      }
    )
    if (!update.matchedCount) return { success: false }
  }

  return { success: true, bookingId: booking._id.toString() }
}

async function markSslCommerzFailed(transactionId) {
  if (typeof transactionId !== "string" || transactionId.length > 200) return

  await bookingCollection.updateOne(
    {
      "payment.status": "checkout_pending",
      "payment.method": "sslcommerz",
      "payment.transactionId": transactionId,
    },
    {
      $set: {
        "payment.status": "failed",
        "payment.failedAt": new Date(),
        "payment.lastFailureReason": "SSLCommerz payment failed",
        "payment.checkoutUrl": null,
        updatedAt: new Date(),
      },
      $unset: {
        "payment.attemptId": "",
        "payment.startedAt": "",
      },
    }
  )
}

async function markCheckoutFailed(bookingId, customerId, attemptId, reason) {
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
        "payment.status": "failed",
        "payment.failedAt": new Date(),
        "payment.lastFailureReason": reason,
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

async function releaseSslCommerzAttempt(transactionId) {
  if (typeof transactionId !== "string" || transactionId.length > 200) return

  await bookingCollection.updateOne(
    {
      "payment.status": "checkout_pending",
      "payment.method": "sslcommerz",
      "payment.transactionId": transactionId,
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
        "payment.transactionId": "",
        "payment.startedAt": "",
      },
    }
  )
}

export default router
