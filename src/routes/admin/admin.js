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
router.get("/packages", verifyAdminToken, async (req, res) => {
  const keys = ["search", "category", "visibility", "sort", "page", "limit"]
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

  const category = (req.query.category ?? "").trim()
  const visibility = (req.query.visibility ?? "all").trim().toLowerCase()
  const sort = (req.query.sort ?? "recent").trim().toLowerCase()

  if (!["all", "visible", "hidden", "admin-hidden", "manager-hidden"].includes(visibility)) {
    return res.status(400).json({ error: "Invalid visibility filter" })
  }
  if (!["recent", "price-low", "price-high", "bookings-high"].includes(sort)) {
    return res.status(400).json({ error: "Invalid sort option" })
  }

  const [suspendedManagerIds, allPackages, customCategories, managers, bookingGroups] =
    await Promise.all([
      getSuspendedManagerIds(),
      packageCollection
        .find({}, { projection: { demoBatchId: 0 } })
        .toArray(),
      categoryCollection.find({}, { projection: { name: 1 } }).toArray(),
      userCollection
        .find(
          { role: "manager" },
          { projection: { id: 1, name: 1, email: 1 } }
        )
        .toArray(),
      bookingCollection
        .aggregate([
          { $match: { status: { $ne: "cancelled" } } },
          {
            $group: {
              _id: "$packageId",
              bookings: { $sum: 1 },
              revenuePaisa: {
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

  const suspendedSet = new Set(suspendedManagerIds)
  const managerById = new Map()
  for (const manager of managers) {
    for (const key of getIdKeys(manager)) {
      managerById.set(key, {
        name:
          typeof manager.name === "string" && manager.name.trim()
            ? manager.name.trim()
            : "Manager",
        email: typeof manager.email === "string" ? manager.email : "",
      })
    }
  }
  const bookingMap = new Map(bookingGroups.map((item) => [item._id, item]))

  let hiddenCount = 0
  let adminHiddenCount = 0
  let managerHiddenCount = 0
  let visibleCount = 0
  let priceSum = 0
  const categorySet = new Set()

  for (const customCategory of customCategories) {
    if (typeof customCategory.name === "string" && customCategory.name.trim()) {
      categorySet.add(customCategory.name.trim())
    }
  }

  const enriched = allPackages.map((pkg) => {
    const id = pkg._id.toString()
    const pkgManagerId =
      typeof pkg.managerId === "string"
        ? pkg.managerId
        : pkg.managerId instanceof ObjectId
          ? pkg.managerId.toString()
          : null
    const managerSuspended = Boolean(pkgManagerId && suspendedSet.has(pkgManagerId))
    const adminHidden = pkg.adminHidden === true
    const isHidden = adminHidden || managerSuspended

    if (isHidden) hiddenCount += 1
    else visibleCount += 1
    if (adminHidden) adminHiddenCount += 1
    if (managerSuspended) managerHiddenCount += 1

    const pricePerPerson = Number(pkg.pricePerPerson) || 0
    priceSum += pricePerPerson
    if (typeof pkg.category === "string" && pkg.category.trim()) {
      categorySet.add(pkg.category.trim())
    }

    const owner = pkgManagerId ? managerById.get(pkgManagerId) : null
    const stats = bookingMap.get(id)

    return {
      id,
      name: pkg.name ?? "Untitled package",
      category: pkg.category ?? "Uncategorized",
      description: pkg.description ?? "",
      imageUrl: typeof pkg.imageUrl === "string" ? pkg.imageUrl : null,
      pricePerPerson,
      minimumGuests: Number(pkg.minimumGuests) || 1,
      menuItemCount: Array.isArray(pkg.menuItems) ? pkg.menuItems.length : 0,
      managerId: pkgManagerId,
      managerName: owner?.name ?? "Unknown manager",
      managerEmail: owner?.email ?? "",
      adminHidden,
      adminHiddenReason:
        typeof pkg.adminHiddenReason === "string" ? pkg.adminHiddenReason : "",
      managerSuspended,
      isHidden,
      bookingCount: stats?.bookings ?? 0,
      revenueBdt: Math.round((stats?.revenuePaisa ?? 0) / 100),
      updatedAt: toIsoString(pkg.updatedAt ?? pkg.createdAt),
    }
  })

  // Server-side search/filter
  let filtered = enriched.filter((pkg) => {
    if (visibility === "visible" && pkg.isHidden) return false
    if (visibility === "hidden" && !pkg.isHidden) return false
    if (visibility === "admin-hidden" && !pkg.adminHidden) return false
    if (visibility === "manager-hidden" && !pkg.managerSuspended) return false
    if (
      category &&
      pkg.category.toLowerCase() !== category.toLowerCase()
    ) {
      return false
    }
    if (parsedSearch.terms.length) {
      const haystack = `${pkg.name} ${pkg.category} ${pkg.description} ${pkg.managerName} ${pkg.managerEmail}`.toLowerCase()
      if (!parsedSearch.terms.every((term) => haystack.includes(term.toLowerCase()))) {
        return false
      }
    }
    return true
  })

  filtered.sort((a, b) => {
    if (sort === "price-low") return a.pricePerPerson - b.pricePerPerson
    if (sort === "price-high") return b.pricePerPerson - a.pricePerPerson
    if (sort === "bookings-high") {
      return b.bookingCount - a.bookingCount || a.name.localeCompare(b.name)
    }
    const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0
    const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0
    return bTime - aTime
  })

  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / pagination.limit))
  const page = Math.min(pagination.page, totalPages)
  const start = (page - 1) * pagination.limit

  return res.json({
    stats: {
      total: allPackages.length,
      visible: visibleCount,
      hidden: hiddenCount,
      adminHidden: adminHiddenCount,
      managerHidden: managerHiddenCount,
      averagePriceBdt:
        allPackages.length > 0 ? Math.round(priceSum / allPackages.length) : 0,
    },
    categories: [...categorySet].sort((a, b) => a.localeCompare(b)),
    packages: filtered.slice(start, start + pagination.limit),
    pagination: {
      page,
      limit: pagination.limit,
      total,
      totalPages,
    },
  })
})

// PATCH /api/admin/packages/:id/visibility
router.patch("/packages/:id/visibility", verifyAdminToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const hidden = req.body?.hidden
  if (typeof hidden !== "boolean") {
    return res.status(400).json({ error: "hidden must be a boolean" })
  }

  const reason =
    typeof req.body?.reason === "string" ? req.body.reason.trim() : ""
  if (reason.length > 300) {
    return res
      .status(400)
      .json({ error: "Reason must be 300 characters or fewer" })
  }

  const packageId = new ObjectId(req.params.id)
  const existing = await packageCollection.findOne(
    { _id: packageId },
    { projection: { name: 1, managerId: 1 } }
  )
  if (!existing) {
    return res.status(404).json({ error: "Package not found" })
  }

  const now = new Date()
  const update = hidden
    ? {
        $set: {
          adminHidden: true,
          adminHiddenAt: now,
          adminHiddenBy: req.authenticatedUserId,
          adminHiddenReason: reason,
        },
      }
    : {
        $unset: {
          adminHidden: "",
          adminHiddenAt: "",
          adminHiddenBy: "",
          adminHiddenReason: "",
        },
      }

  await packageCollection.updateOne({ _id: packageId }, update)

  const suspendedIds = await getSuspendedManagerIds(now)
  const pkgManagerId =
    typeof existing.managerId === "string"
      ? existing.managerId
      : existing.managerId instanceof ObjectId
        ? existing.managerId.toString()
        : null
  const managerSuspended = Boolean(
    pkgManagerId && suspendedIds.includes(pkgManagerId)
  )

  return res.json({
    id: packageId.toString(),
    name: existing.name ?? "Package",
    adminHidden: hidden,
    adminHiddenReason: hidden ? reason : "",
    managerSuspended,
    isHidden: hidden || managerSuspended,
  })
})

// DELETE /api/admin/packages/:id
router.delete("/packages/:id", verifyAdminToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const packageId = req.params.id
  const result = await packageCollection.deleteOne({
    _id: new ObjectId(packageId),
  })

  if (!result.deletedCount) {
    return res.status(404).json({ error: "Package not found" })
  }

  await savedCollection.updateMany(
    { packageIds: packageId },
    { $pull: { packageIds: packageId } }
  )

  return res.json({ deleted: true, id: packageId })
})

// ---------------------------------------------------------------------------
// GET /api/admin/categories
// ---------------------------------------------------------------------------

export default router
