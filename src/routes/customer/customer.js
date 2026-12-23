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
