import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyManagerToken } from "../../middleware/verify-manager-token.js"

const router = express.Router()
const bookingCollection = mongoDatabase.collection("bookings")

const allowedTransitions = {
  requested: ["confirmed", "cancelled"],
  confirmed: ["preparing", "cancelled"],
  preparing: ["in_progress", "cancelled"],
  in_progress: ["completed", "cancelled"],
}

router.get("/bookings", verifyManagerToken, async (req, res) => {
  const bookings = await bookingCollection
    .find({ managerId: req.managerId })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray()

  return res.json({ bookings: bookings.map(serializeBooking) })
})

router.patch("/bookings/:id/status", verifyManagerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid booking ID" })
  }

  const bookingId = new ObjectId(req.params.id)
  const booking = await bookingCollection.findOne({
    _id: bookingId,
    managerId: req.managerId,
  })

  if (!booking) {
    return res.status(404).json({ error: "Booking not found" })
  }

  const nextStatus = req.body?.status
  const allowed = allowedTransitions[booking.status] ?? []
  if (!allowed.includes(nextStatus)) {
    return res.status(409).json({
      error: `Cannot move this booking from ${booking.status} to ${nextStatus}`,
    })
  }

  const now = new Date()
  const paymentUpdate =
    nextStatus === "completed" && booking.payment.status === "not_due"
      ? {
          "payment.status": "due",
          "payment.method": null,
        }
      : {}
  const result = await bookingCollection.updateOne(
    {
      _id: bookingId,
      managerId: req.managerId,
      status: booking.status,
    },
    {
      $set: {
        status: nextStatus,
        updatedAt: now,
        ...paymentUpdate,
      },
      $push: {
        statusHistory: {
          status: nextStatus,
          at: now,
          by: req.managerId,
          note:
            typeof req.body?.note === "string"
              ? req.body.note.trim().slice(0, 500)
              : "",
        },
      },
    }
  )

  if (!result.matchedCount) {
    return res.status(409).json({ error: "Booking status changed; reload and retry" })
  }

  const updatedBooking = await bookingCollection.findOne({
    _id: bookingId,
    managerId: req.managerId,
  })
  return res.json({ booking: serializeBooking(updatedBooking) })
})

router.patch("/bookings/:id/payment", verifyManagerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid booking ID" })
  }

  const bookingId = new ObjectId(req.params.id)
  const booking = await bookingCollection.findOne({
    _id: bookingId,
    managerId: req.managerId,
  })

  if (!booking) {
    return res.status(404).json({ error: "Booking not found" })
  }

  if (
    booking.status !== "completed" ||
    booking.payment.method !== "manual" ||
    booking.payment.status !== "manual_pending"
  ) {
    return res.status(409).json({ error: "No manual payment is awaiting review" })
  }

  const action = req.body?.action
  if (action !== "confirm" && action !== "reject") {
    return res.status(400).json({ error: "Choose confirm or reject" })
  }

  const now = new Date()
  const update =
    action === "confirm"
      ? {
          $set: {
            "payment.status": "paid",
            "payment.confirmedAt": now,
            "payment.confirmedBy": req.managerId,
            updatedAt: now,
          },
          $unset: { "payment.requestedAt": "" },
        }
      : {
          $set: {
            "payment.status": "due",
            "payment.method": null,
            updatedAt: now,
          },
          $unset: { "payment.requestedAt": "" },
        }

  const result = await bookingCollection.updateOne(
    {
      _id: bookingId,
      managerId: req.managerId,
      status: "completed",
      "payment.status": "manual_pending",
      "payment.method": "manual",
    },
    update
  )
  if (!result.matchedCount) {
    return res.status(409).json({ error: "Payment status changed; reload and retry" })
  }

  const updatedBooking = await bookingCollection.findOne({
    _id: bookingId,
    managerId: req.managerId,
  })
  return res.json({ booking: serializeBooking(updatedBooking) })
})

function serializeBooking(booking) {
  const { _id, ...bookingData } = booking
  return { ...bookingData, id: _id.toString() }
}

export default router
