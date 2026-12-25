import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyRoleToken } from "../../middleware/verify-role-token.js"
import {
  getSuspendedManagerIds,
  parseDate,
} from "../../services/manager-suspension.js"

const router = express.Router()
const verifyAdminToken = verifyRoleToken("admin")

const userCollection = mongoDatabase.collection("user")
const packageCollection = mongoDatabase.collection("cateringPackages")
const categoryCollection = mongoDatabase.collection("packageCategories")
const bookingCollection = mongoDatabase.collection("bookings")
const savedCollection = mongoDatabase.collection("savedPackages")

const DAY_MS = 24 * 60 * 60 * 1000

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function toIsoString(value) {
  const parsed = parseDate(value)
  return parsed ? parsed.toISOString() : null
}

function parsePagination(query, defaultLimit = 12, maxLimit = 50) {
  const page = query.page === undefined ? 1 : Number(query.page)
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit)

  if (!Number.isSafeInteger(page) || page < 1) {
    return { error: "Page must be a positive integer" }
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    return { error: `Limit must be between 1 and ${maxLimit}` }
  }
  return { page, limit }
}

function hasDuplicateParams(query, keys) {
  return keys.some(
    (key) => query[key] !== undefined && typeof query[key] !== "string"
  )
}

function getIdKeys(doc) {
  const keys = []
  if (typeof doc.id === "string" && doc.id.trim()) {
    keys.push(doc.id.trim())
  }
  if (doc._id !== undefined && doc._id !== null) {
    const str = doc._id.toString()
    if (!keys.includes(str)) keys.push(str)
  }
  return keys
}

function formatTransactionStatus(booking) {
  if (booking.status === "cancelled") return "Cancelled"

  const paymentStatus = booking.payment?.status
  if (paymentStatus === "paid") return "Paid"
  if (paymentStatus === "failed") return "Failed"
  if (paymentStatus === "refunded") return "Refunded"
  if (paymentStatus === "manual_pending") return "Awaiting Review"
  if (paymentStatus === "checkout_pending") return "Checkout"
  if (paymentStatus === "due") return "Due"
  return "Pending"
}

function buildSearchTerms(raw) {
  const trimmed = (raw ?? "").trim()
  if (trimmed.length > 100) return { error: "Search must be 100 characters or fewer" }
  return { search: trimmed, terms: trimmed.split(/\s+/).filter(Boolean) }
}

// ---------------------------------------------------------------------------
// GET /api/admin/customers
// ---------------------------------------------------------------------------
router.get("/customers", verifyAdminToken, async (req, res) => {
  const keys = ["search", "filter", "sort", "page", "limit"]
  if (hasDuplicateParams(req.query, keys)) {
    return res.status(400).json({ error: "Query parameters must be provided once" })
  }

  const parsedSearch = buildSearchTerms(req.query.search)
  if (parsedSearch.error) {
    return res.status(400).json({ error: parsedSearch.error })
  }
  const pagination = parsePagination(req.query)
  if (pagination.error) {
    return res.status(400).json({ error: pagination.error })
  }

  const filter = (req.query.filter ?? "all").trim().toLowerCase()
  const sort = (req.query.sort ?? "recent").trim().toLowerCase()

  if (!["all", "with-bookings", "new-30d"].includes(filter)) {
    return res.status(400).json({ error: "Invalid filter option" })
  }
  if (!["recent", "spent-high", "bookings-high", "name"].includes(sort)) {
    return res.status(400).json({ error: "Invalid sort option" })
  }

  const now = new Date()
  const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS)

  const searchConditions = parsedSearch.terms.map((term) => {
    const pattern = escapeRegex(term)
    return {
      $or: [
        { name: { $regex: pattern, $options: "i" } },
        { email: { $regex: pattern, $options: "i" } },
        { phoneNumber: { $regex: pattern, $options: "i" } },
        { location: { $regex: pattern, $options: "i" } },
      ],
    }
  })

  const [allCustomers, bookingStats] = await Promise.all([
    userCollection
      .find(
        { role: "customer" },
        {
          projection: {
            id: 1,
            name: 1,
            email: 1,
            image: 1,
            phoneNumber: 1,
            location: 1,
            createdAt: 1,
          },
        }
      )
      .toArray(),
    bookingCollection
      .aggregate([
        {
          $group: {
            _id: "$customerId",
            bookings: { $sum: 1 },
            completed: {
              $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
            },
            paidBookings: {
              $sum: { $cond: [{ $eq: ["$payment.status", "paid"] }, 1, 0] },
            },
            spentPaisa: {
              $sum: {
                $cond: [
                  { $eq: ["$payment.status", "paid"] },
                  { $ifNull: ["$totalAmountInPaisa", 0] },
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
  ])

  const bookingMap = new Map(bookingStats.map((item) => [item._id, item]))

  let newIn30d = 0
  let withBookings = 0
  let totalSpentPaisa = 0

  const enrichedAll = allCustomers.map((customer) => {
    const idKeys = getIdKeys(customer)
    let bookings = 0
    let completed = 0
    let paidBookings = 0
    let spentPaisa = 0
    for (const key of idKeys) {
      const stat = bookingMap.get(key)
      if (!stat) continue
      bookings += stat.bookings ?? 0
      completed += stat.completed ?? 0
      paidBookings += stat.paidBookings ?? 0
      spentPaisa += stat.spentPaisa ?? 0
    }

    const createdAtDate = parseDate(customer.createdAt)
    const isNew30d = Boolean(
      createdAtDate && createdAtDate.getTime() >= thirtyDaysAgo.getTime()
    )
    if (isNew30d) newIn30d += 1
    if (bookings > 0) withBookings += 1
    totalSpentPaisa += spentPaisa

    return {
      id: idKeys[0],
      name:
        typeof customer.name === "string" && customer.name.trim()
          ? customer.name.trim()
          : "Customer",
      email: typeof customer.email === "string" ? customer.email : "",
      image:
        typeof customer.image === "string" && customer.image.trim()
          ? customer.image.trim()
          : null,
      phoneNumber:
        typeof customer.phoneNumber === "string"
          ? customer.phoneNumber.trim()
          : "",
      location:
        typeof customer.location === "string" ? customer.location.trim() : "",
      createdAt: createdAtDate ? createdAtDate.toISOString() : null,
      isNew30d,
      bookingCount: bookings,
      completedCount: completed,
      paidCount: paidBookings,
      totalSpentBdt: Math.round(spentPaisa / 100),
    }
  })

  // Apply search filter & activity filter on backend
  let matchedIds = null
  if (searchConditions.length) {
    const matchedDocs = await userCollection
      .find(
        { role: "customer", $and: searchConditions },
        { projection: { id: 1 } }
      )
      .toArray()
    matchedIds = new Set(matchedDocs.map((doc) => getIdKeys(doc)[0]))
  }

  let filtered = enrichedAll.filter((customer) => {
    if (matchedIds && !matchedIds.has(customer.id)) return false
    if (filter === "with-bookings" && customer.bookingCount === 0) return false
    if (filter === "new-30d" && !customer.isNew30d) return false
    return true
  })

  filtered.sort((a, b) => {
    if (sort === "spent-high") {
      return b.totalSpentBdt - a.totalSpentBdt || a.name.localeCompare(b.name)
    }
    if (sort === "bookings-high") {
      return b.bookingCount - a.bookingCount || a.name.localeCompare(b.name)
    }
    if (sort === "name") {
      return a.name.localeCompare(b.name)
    }
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0
    return bTime - aTime || a.name.localeCompare(b.name)
  })

  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / pagination.limit))
  const page = Math.min(pagination.page, totalPages)
  const start = (page - 1) * pagination.limit

  return res.json({
    stats: {
      total: allCustomers.length,
      newIn30d,
      withBookings,
      totalSpentBdt: Math.round(totalSpentPaisa / 100),
    },
    customers: filtered.slice(start, start + pagination.limit),
    pagination: {
      page,
      limit: pagination.limit,
      total,
      totalPages,
    },
    filters: {
      search: parsedSearch.search,
      filter,
      sort,
    },
  })
})

// ---------------------------------------------------------------------------
// GET /api/admin/packages
// ---------------------------------------------------------------------------

export default router
