import express from "express"
import { randomUUID } from "node:crypto"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyCustomerToken } from "../../middleware/verify-customer-token.js"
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

  if (typeof selectedPackage.managerId !== "string") {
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
      ...(selectedPackage.imageUrl
        ? { imageUrl: selectedPackage.imageUrl }
        : {}),
      pricePerPerson: selectedPackage.pricePerPerson,
      minimumGuests: selectedPackage.minimumGuests,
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
function serializeBooking(booking) {
  const { _id, ...bookingData } = booking
  return { ...bookingData, id: _id.toString() }
}


export default router
