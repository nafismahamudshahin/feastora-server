import express from "express"
import { randomUUID } from "node:crypto"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyCustomerToken } from "../../middleware/verify-customer-token.js"
import { isPackageCurrentlyHidden } from "../../services/manager-suspension.js"
import {
  createSslCommerzCheckout,
  createStripeCheckout,
  retrieveStripeCheckout,
} from "../../services/booking-payments.js"

const router = express.Router()
const packageCollection = mongoDatabase.collection("cateringPackages")
const userCollection = mongoDatabase.collection("user")
const bookingCollection = mongoDatabase.collection("bookings")
const reviewCollection = mongoDatabase.collection("reviews")

router.post("/bookings", verifyCustomerToken, async (req, res) => {
  const customer = await findUserById(req.customerId)

  if (!customer || customer.role !== "customer") {
    return res.status(403).json({ error: "Customer account required" })
  }

  const missingProfileFields = getMissingProfileFields(customer)
  if (missingProfileFields.length) {
    return res.status(403).json({
      error: "Complete your profile before booking a package",
      profileComplete: false,
      missingFields: missingProfileFields,
    })
  }

  const { packageId, eventDate, guestCount, eventLocation } = req.body ?? {}
  const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : ""

  if (!ObjectId.isValid(packageId)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const parsedEventDate =
    typeof eventDate === "string" ? new Date(eventDate) : new Date(Number.NaN)
  if (
    Number.isNaN(parsedEventDate.getTime()) ||
    parsedEventDate.getTime() <= Date.now()
  ) {
    return res.status(400).json({ error: "Choose an event date in the future" })
  }

  if (
    !Number.isSafeInteger(guestCount) ||
    guestCount < 1 ||
    guestCount > 10000
  ) {
    return res.status(400).json({ error: "Enter a valid guest count" })
  }

  if (
    typeof eventLocation !== "string" ||
    !eventLocation.trim() ||
    eventLocation.trim().length > 200
  ) {
    return res.status(400).json({ error: "Enter an event location" })
  }

  if (notes.length > 1000) {
    return res.status(400).json({ error: "Notes must be 1000 characters or fewer" })
  }

  const selectedPackage = await packageCollection.findOne({
    _id: new ObjectId(packageId),
  })

  if (!selectedPackage) {
    return res.status(404).json({ error: "Package not found" })
  }

  if (
    !selectedPackage.managerId ||
    (await isPackageCurrentlyHidden(selectedPackage))
  ) {
    return res
      .status(409)
      .json({ error: "This package is not currently available for booking" })
  }

  if (guestCount < selectedPackage.minimumGuests) {
    return res.status(400).json({
      error: `This package requires at least ${selectedPackage.minimumGuests} guests`,
    })
  }

  const amountInPaisa =
    Math.round(selectedPackage.pricePerPerson * 100) * guestCount
  if (!Number.isSafeInteger(amountInPaisa) || amountInPaisa <= 0) {
    return res.status(409).json({ error: "Package price is not bookable" })
  }

  const now = new Date()
  const booking = {
    customerId: req.customerId,
    managerId: selectedPackage.managerId,
    customer: {
      name: customer.name.trim(),
      email: customer.email.trim(),
      phoneNumber: customer.phoneNumber.trim(),
    },
    packageId: selectedPackage._id.toString(),
    package: {
      name: selectedPackage.name,
      category: selectedPackage.category,
      ...(selectedPackage.description
        ? { description: selectedPackage.description }
        : {}),
      ...(selectedPackage.imageUrl
        ? { imageUrl: selectedPackage.imageUrl }
        : {}),
      pricePerPerson: selectedPackage.pricePerPerson,
      minimumGuests: selectedPackage.minimumGuests,
      ...(Array.isArray(selectedPackage.menuItems)
        ? {
            menuItems: selectedPackage.menuItems.map((item) => ({
              name: item.name,
              category: item.category,
              description: item.description ?? "",
              ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
            })),
          }
        : {}),
    },
    eventDate: parsedEventDate,
    eventLocation: eventLocation.trim(),
    guestCount,
    notes,
    totalAmountInPaisa: amountInPaisa,
    status: "requested",
    statusHistory: [
      {
        status: "requested",
        at: now,
        by: req.customerId,
        note: "Booking request submitted",
      },
    ],
    payment: {
      status: "not_due",
      method: null,
    },
    createdAt: now,
    updatedAt: now,
  }
  const result = await bookingCollection.insertOne(booking)

  return res.status(201).json({
    booking: serializeBooking({ ...booking, _id: result.insertedId }),
  })
})

router.get("/bookings", verifyCustomerToken, async (req, res) => {
  const bookings = await bookingCollection
    .find({ customerId: req.customerId })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray()

  return res.json({ bookings: bookings.map(serializeBooking) })
})

router.get("/bookings/:id", verifyCustomerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid booking ID" })
  }

  const booking = await bookingCollection.findOne({
    _id: new ObjectId(req.params.id),
    customerId: req.customerId,
  })

  if (!booking) {
    return res.status(404).json({ error: "Booking not found" })
  }

  const serialized = serializeBooking(booking)

  // Backfill menuItems/description from live package if legacy booking lacks snapshot.
  if (
    (!Array.isArray(serialized.package?.menuItems) ||
      !serialized.package.menuItems.length) &&
    ObjectId.isValid(booking.packageId)
  ) {
    const livePackage = await packageCollection.findOne(
      { _id: new ObjectId(booking.packageId) },
      { projection: { menuItems: 1, description: 1, imageUrl: 1 } }
    )
    if (livePackage) {
      serialized.package = {
        ...serialized.package,
        ...(livePackage.description && !serialized.package.description
          ? { description: livePackage.description }
          : {}),
        ...(livePackage.imageUrl && !serialized.package.imageUrl
          ? { imageUrl: livePackage.imageUrl }
          : {}),
        ...(Array.isArray(livePackage.menuItems)
          ? { menuItems: livePackage.menuItems }
          : {}),
      }
    }
  }

  if (booking.managerId) {
    const managerDoc = await findUserById(booking.managerId.toString())
    if (managerDoc) {
      const displayName =
        typeof managerDoc.businessName === "string" &&
        managerDoc.businessName.trim()
          ? managerDoc.businessName.trim()
          : typeof managerDoc.name === "string" && managerDoc.name.trim()
            ? managerDoc.name.trim()
            : "Catering partner"
      serialized.manager = {
        name: displayName,
        image:
          typeof managerDoc.image === "string" && managerDoc.image.trim()
            ? managerDoc.image.trim()
            : null,
        location:
          typeof managerDoc.businessAddress === "string" &&
          managerDoc.businessAddress.trim()
            ? managerDoc.businessAddress.trim()
            : typeof managerDoc.location === "string" &&
                managerDoc.location.trim()
              ? managerDoc.location.trim()
              : null,
        phoneNumber:
          typeof managerDoc.phoneNumber === "string" &&
          managerDoc.phoneNumber.trim()
            ? managerDoc.phoneNumber.trim()
            : null,
      }
    }
  }

  return res.json({ booking: serialized })
})

router.patch("/bookings/:id/cancel", verifyCustomerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid booking ID" })
  }

  const reason =
    typeof req.body?.reason === "string" ? req.body.reason.trim() : ""
  if (reason.length > 300) {
    return res
      .status(400)
      .json({ error: "Cancellation reason must be 300 characters or fewer" })
  }

  const bookingId = new ObjectId(req.params.id)
  const existing = await bookingCollection.findOne({
    _id: bookingId,
    customerId: req.customerId,
  })

  if (!existing) {
    return res.status(404).json({ error: "Booking not found" })
  }

  if (existing.status !== "requested") {
    return res.status(409).json({
      error: "Only pending booking requests can be cancelled",
    })
  }

  const now = new Date()
  const result = await bookingCollection.updateOne(
    {
      _id: bookingId,
      customerId: req.customerId,
      status: "requested",
    },
    {
      $set: {
        status: "cancelled",
        updatedAt: now,
      },
      $push: {
        statusHistory: {
          status: "cancelled",
          at: now,
          by: req.customerId,
          note: reason || "Cancelled by customer",
        },
      },
    }
  )

  if (!result.matchedCount) {
    return res
      .status(409)
      .json({ error: "Booking status changed; please refresh and try again" })
  }

  const updated = await bookingCollection.findOne({
    _id: bookingId,
    customerId: req.customerId,
  })
  return res.json({ booking: serializeBooking(updated) })
})

router.get("/reviews/eligibility", verifyCustomerToken, async (req, res) => {
  const packageId = req.query.packageId
  if (packageId !== undefined && !ObjectId.isValid(packageId)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  let eligiblePackageBookings = []
  if (typeof packageId === "string") {
    const bookings = await bookingCollection
      .find({
        customerId: req.customerId,
        packageId,
        status: "completed",
        "payment.status": "paid",
      })
      .sort({ eventDate: -1 })
      .toArray()
    const bookingIds = bookings.map((booking) => booking._id.toString())
    const existingReviews = bookingIds.length
      ? await reviewCollection
          .find(
            { type: "package", bookingId: { $in: bookingIds } },
            { projection: { bookingId: 1 } },
          )
          .toArray()
      : []
    const reviewedBookingIds = new Set(
      existingReviews.map((review) => review.bookingId),
    )

    eligiblePackageBookings = bookings
      .filter((booking) => !reviewedBookingIds.has(booking._id.toString()))
      .map((booking) => ({
        id: booking._id.toString(),
        eventDate: booking.eventDate,
      }))
  }

  const [completedPaidEvents, existingCompanyReview] = await Promise.all([
    bookingCollection.countDocuments({
      customerId: req.customerId,
      status: "completed",
      "payment.status": "paid",
    }),
    reviewCollection.findOne({
      type: "company",
      customerId: req.customerId,
    }),
  ])

  return res.json({
    eligiblePackageBookings,
    company: {
      completedPaidEvents,
      hasReviewed: Boolean(existingCompanyReview),
      canReview: completedPaidEvents >= 2 && !existingCompanyReview,
    },
  })
})

router.post("/reviews/packages", verifyCustomerToken, async (req, res) => {
  const { bookingId, rating, comment } = req.body ?? {}
  if (!ObjectId.isValid(bookingId)) {
    return res.status(400).json({ error: "Invalid booking ID" })
  }

  const normalizedComment = typeof comment === "string" ? comment.trim() : ""
  if (
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 5 ||
    normalizedComment.length < 3 ||
    normalizedComment.length > 1000
  ) {
    return res.status(400).json({
      error: "Provide a 1–5 star rating and a review between 3 and 1000 characters",
    })
  }

  const booking = await bookingCollection.findOne({
    _id: new ObjectId(bookingId),
    customerId: req.customerId,
    status: "completed",
    "payment.status": "paid",
  })
  if (!booking) {
    return res.status(403).json({
      error: "A package review is available after you complete and pay for the event",
    })
  }

  const review = {
    _id: `package-review:${booking._id.toString()}`,
    type: "package",
    packageId: booking.packageId,
    bookingId: booking._id.toString(),
    customerId: req.customerId,
    rating,
    comment: normalizedComment,
    createdAt: new Date(),
  }

  try {
    await reviewCollection.insertOne(review)
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ error: "You already reviewed this event" })
    }
    throw error
  }

  return res.status(201).json({ review: { id: review._id } })
})

router.post("/reviews/company", verifyCustomerToken, async (req, res) => {
  const { rating, comment } = req.body ?? {}
  const normalizedComment = typeof comment === "string" ? comment.trim() : ""
  if (
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 5 ||
    normalizedComment.length < 3 ||
    normalizedComment.length > 1000
  ) {
    return res.status(400).json({
      error: "Provide a 1–5 star rating and a review between 3 and 1000 characters",
    })
  }

  const completedPaidEvents = await bookingCollection.countDocuments({
    customerId: req.customerId,
    status: "completed",
    "payment.status": "paid",
  })
  if (completedPaidEvents < 2) {
    return res.status(403).json({
      error: "Complete and pay for at least two events before reviewing Feastora",
    })
  }

  const review = {
    _id: `company-review:${req.customerId}`,
    type: "company",
    customerId: req.customerId,
    rating,
    comment: normalizedComment,
    createdAt: new Date(),
  }

  try {
    await reviewCollection.insertOne(review)
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ error: "You have already reviewed Feastora" })
    }
    throw error
  }

  return res.status(201).json({ review: { id: review._id } })
})

router.post(
  "/bookings/:id/payment/verify",
  verifyCustomerToken,
  async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Invalid booking ID" })
    }

    const bookingId = new ObjectId(req.params.id)
    const booking = await bookingCollection.findOne({
      _id: bookingId,
      customerId: req.customerId,
    })

    if (!booking) {
      return res.status(404).json({ error: "Booking not found" })
    }

    if (booking.payment.status === "paid") {
      return res.json({ booking: serializeBooking(booking), paymentConfirmed: true })
    }

    const requestedSessionId = req.body?.sessionId
    const sessionId =
      typeof requestedSessionId === "string"
        ? requestedSessionId
        : booking.payment.checkoutSessionId

    if (
      booking.status !== "completed" ||
      booking.payment.status !== "checkout_pending" ||
      booking.payment.method !== "stripe" ||
      typeof booking.payment.checkoutSessionId !== "string" ||
      sessionId !== booking.payment.checkoutSessionId
    ) {
      return res.status(409).json({ error: "No Stripe payment is awaiting confirmation" })
    }

    let checkout
    try {
      const result = await retrieveStripeCheckout(sessionId)
      if (result.error) {
        return res.status(result.status).json({ error: result.error })
      }
      checkout = result.checkout
    } catch {
      return res.status(502).json({ error: "Could not verify Stripe payment" })
    }

    const paymentMatchesBooking =
      checkout.id === booking.payment.checkoutSessionId &&
      checkout.status === "complete" &&
      checkout.payment_status === "paid" &&
      checkout.currency === "bdt" &&
      checkout.amount_total === booking.totalAmountInPaisa &&
      checkout.metadata?.bookingId === booking._id.toString() &&
      checkout.metadata?.customerId === req.customerId &&
      checkout.metadata?.paymentAttemptId === booking.payment.attemptId

    if (!paymentMatchesBooking) {
      return res.json({
        booking: serializeBooking(booking),
        paymentConfirmed: false,
      })
    }

    await bookingCollection.updateOne(
      {
        _id: bookingId,
        customerId: req.customerId,
        status: "completed",
        "payment.status": "checkout_pending",
        "payment.method": "stripe",
        "payment.attemptId": booking.payment.attemptId,
        "payment.checkoutSessionId": checkout.id,
        totalAmountInPaisa: checkout.amount_total,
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

    const updatedBooking = await bookingCollection.findOne({
      _id: bookingId,
      customerId: req.customerId,
    })
    return res.json({
      booking: serializeBooking(updatedBooking),
      paymentConfirmed: updatedBooking.payment.status === "paid",
    })
  }
)

router.post("/bookings/:id/payment", verifyCustomerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid booking ID" })
  }

  const bookingId = new ObjectId(req.params.id)
  const booking = await bookingCollection.findOne({
    _id: bookingId,
    customerId: req.customerId,
  })

  if (!booking) {
    return res.status(404).json({ error: "Booking not found" })
  }

  if (booking.status !== "completed") {
    return res
      .status(409)
      .json({ error: "Payment is available after the event is complete" })
  }

  if (booking.payment.status === "paid") {
    return res.status(409).json({ error: "This booking has already been paid" })
  }

  const method = req.body?.method
  if (method === "manual") {
    return res.status(400).json({
      error:
        "Manual payments are disabled. Complete payment securely via Stripe or SSLCommerz.",
    })
  }
  if (!["stripe", "sslcommerz"].includes(method)) {
    return res.status(400).json({ error: "Choose Stripe or SSLCommerz to pay" })
  }

  if (
    booking.payment.status === "checkout_pending" &&
    booking.payment.method === method &&
    booking.payment.checkoutUrl
  ) {
    return res.json({ checkoutUrl: booking.payment.checkoutUrl })
  }

  if (
    booking.payment.status !== "due" &&
    booking.payment.status !== "manual_pending" &&
    booking.payment.status !== "failed"
  ) {
    return res.status(409).json({
      error: "Finish or cancel the current payment attempt before switching",
    })
  }

  const attemptId = randomUUID()
  const transactionId = `${booking._id.toString()}-${attemptId}`
  const paymentUpdate = {
    "payment.status": "checkout_pending",
    "payment.method": method,
    "payment.attemptId": attemptId,
    "payment.startedAt": new Date(),
    "payment.checkoutUrl": null,
    updatedAt: new Date(),
  }
  if (method === "sslcommerz") {
    paymentUpdate["payment.transactionId"] = transactionId
  }

  const reservation = await bookingCollection.updateOne(
    {
      _id: bookingId,
      customerId: req.customerId,
      status: "completed",
      "payment.status": { $in: ["due", "manual_pending", "failed"] },
    },
    { $set: paymentUpdate }
  )

  if (!reservation.matchedCount) {
    return res
      .status(409)
      .json({ error: "A payment attempt is already in progress" })
  }

  let checkout
  try {
    checkout =
      method === "stripe"
        ? await createStripeCheckout(booking, booking._id.toString(), attemptId)
        : await createSslCommerzCheckout(
            booking,
            booking._id.toString(),
            transactionId
          )
  } catch {
    await releasePaymentAttempt(bookingId, attemptId)
    return res.status(502).json({ error: "Could not start online checkout" })
  }

  if (checkout.error) {
    await releasePaymentAttempt(bookingId, attemptId)
    return res.status(checkout.status).json({ error: checkout.error })
  }

  await bookingCollection.updateOne(
    {
      _id: bookingId,
      customerId: req.customerId,
      "payment.attemptId": attemptId,
    },
    {
      $set: {
        "payment.checkoutUrl": checkout.checkoutUrl,
        ...(checkout.checkoutSessionId
          ? { "payment.checkoutSessionId": checkout.checkoutSessionId }
          : {}),
        updatedAt: new Date(),
      },
    }
  )

  return res.json({ checkoutUrl: checkout.checkoutUrl })
})

async function findUserById(userId) {
  const alternatives = [{ _id: userId }, { id: userId }]
  if (ObjectId.isValid(userId)) {
    alternatives.unshift({ _id: new ObjectId(userId) })
  }

  return userCollection.findOne(
    { $or: alternatives },
    {
      projection: {
        name: 1,
        email: 1,
        role: 1,
        image: 1,
        phoneNumber: 1,
        location: 1,
        bio: 1,
        businessName: 1,
        businessAddress: 1,
      },
    }
  )
}

function getMissingProfileFields(customer) {
  const fields = [
    ["name", customer.name],
    ["profile photo", isHttpUrl(customer.image) ? customer.image : ""],
    ["phone number", customer.phoneNumber],
    ["location", customer.location],
    ["bio", customer.bio],
  ]

  return fields.filter(([, value]) => typeof value !== "string" || !value.trim())
    .map(([label]) => label)
}

function isHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false

  try {
    const url = new URL(value.trim())
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

async function releasePaymentAttempt(bookingId, attemptId) {
  await bookingCollection.updateOne(
    { _id: bookingId, "payment.attemptId": attemptId },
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

function serializeBooking(booking) {
  const { _id, ...bookingData } = booking
  return { ...bookingData, id: _id.toString() }
}

export default router