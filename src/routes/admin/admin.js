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

function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

function normalizeAdminPackageData(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null

  const { name, category, description, pricePerPerson, minimumGuests } = body
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : ""
  const hasImageUrl =
    body.imageUrl !== undefined && body.imageUrl !== null && body.imageUrl !== ""
  const menuItems = body.menuItems
  const validMenuItems =
    Array.isArray(menuItems) &&
    menuItems.length > 0 &&
    menuItems.every((item) => {
      if (
        !item ||
        typeof item.name !== "string" ||
        !item.name.trim() ||
        typeof item.category !== "string" ||
        !item.category.trim()
      ) {
        return false
      }
      if (
        item.imageUrl !== undefined &&
        item.imageUrl !== null &&
        item.imageUrl !== ""
      ) {
        return typeof item.imageUrl === "string" && isHttpUrl(item.imageUrl.trim())
      }
      return true
    })

  const rawImageUrls = Array.isArray(body.imageUrls) ? body.imageUrls : null
  const validImageUrls =
    rawImageUrls === null ||
    (rawImageUrls.length <= 8 &&
      rawImageUrls.every(
        (url) => typeof url === "string" && isHttpUrl(url.trim())
      ))

  if (
    typeof name !== "string" ||
    !name.trim() ||
    typeof category !== "string" ||
    !category.trim() ||
    typeof description !== "string" ||
    !description.trim() ||
    typeof pricePerPerson !== "number" ||
    !Number.isFinite(pricePerPerson) ||
    pricePerPerson <= 0 ||
    !Number.isInteger(minimumGuests) ||
    minimumGuests < 1 ||
    !validMenuItems ||
    !validImageUrls ||
    (hasImageUrl && (!imageUrl || !isHttpUrl(imageUrl)))
  ) {
    return null
  }

  const normalizedImageUrls = rawImageUrls
    ? [...new Set(rawImageUrls.map((url) => url.trim()).filter(Boolean))]
    : []

  return {
    name: name.trim(),
    category: category.trim(),
    description: description.trim(),
    pricePerPerson,
    minimumGuests,
    ...(imageUrl ? { imageUrl } : {}),
    ...(normalizedImageUrls.length ? { imageUrls: normalizedImageUrls } : {}),
    menuItems: menuItems.map((item) => {
      const itemImage =
        typeof item.imageUrl === "string" ? item.imageUrl.trim() : ""
      return {
        name: item.name.trim(),
        category: item.category.trim(),
        description:
          typeof item.description === "string" ? item.description.trim() : "",
        ...(itemImage ? { imageUrl: itemImage } : {}),
      }
    }),
  }
}

function buildUserLookupFilter(rawId) {
  const alternatives = [{ _id: rawId }, { id: rawId }]
  if (ObjectId.isValid(rawId)) {
    alternatives.unshift({ _id: new ObjectId(rawId) })
  }
  return { $or: alternatives }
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

// GET /api/admin/customers/:id
router.get("/customers/:id", verifyAdminToken, async (req, res) => {
  const userId = typeof req.params.id === "string" ? req.params.id.trim() : ""
  if (!userId || userId.length > 128) {
    return res.status(400).json({ error: "Invalid customer ID" })
  }

  const user = await userCollection.findOne(buildUserLookupFilter(userId), {
    projection: {
      id: 1,
      name: 1,
      email: 1,
      role: 1,
      image: 1,
      phoneNumber: 1,
      location: 1,
      bio: 1,
      createdAt: 1,
    },
  })
  if (!user) {
    return res.status(404).json({ error: "Customer not found" })
  }

  const idKeys = getIdKeys(user)
  const bookings = await bookingCollection
    .find({ customerId: { $in: idKeys } })
    .sort({ createdAt: -1 })
    .limit(20)
    .toArray()

  return res.json({
    customer: {
      id: idKeys[0],
      name:
        typeof user.name === "string" && user.name.trim()
          ? user.name.trim()
          : "Customer",
      email: typeof user.email === "string" ? user.email : "",
      role: typeof user.role === "string" ? user.role : "customer",
      image:
        typeof user.image === "string" && user.image.trim()
          ? user.image.trim()
          : null,
      phoneNumber:
        typeof user.phoneNumber === "string" ? user.phoneNumber.trim() : "",
      location: typeof user.location === "string" ? user.location.trim() : "",
      bio: typeof user.bio === "string" ? user.bio.trim() : "",
      createdAt: toIsoString(user.createdAt),
    },
    bookings: bookings.map((booking) => ({
      id: booking._id.toString(),
      reference: `BKG-${booking._id.toString().slice(-6).toUpperCase()}`,
      packageName: booking.package?.name ?? "Catering package",
      eventDate: toIsoString(booking.eventDate),
      guestCount: Number(booking.guestCount) || 0,
      status: booking.status ?? "requested",
      paymentStatus: booking.payment?.status ?? "not_due",
      totalAmountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
      createdAt: toIsoString(booking.createdAt),
    })),
  })
})

// PATCH /api/admin/customers/:id/role
router.patch("/customers/:id/role", verifyAdminToken, async (req, res) => {
  const userId = typeof req.params.id === "string" ? req.params.id.trim() : ""
  if (!userId || userId.length > 128) {
    return res.status(400).json({ error: "Invalid user ID" })
  }

  const nextRole = req.body?.role
  if (!["customer", "manager", "admin"].includes(nextRole)) {
    return res
      .status(400)
      .json({ error: "Role must be customer, manager, or admin" })
  }

  const target = await userCollection.findOne(buildUserLookupFilter(userId), {
    projection: { id: 1, name: 1, email: 1, role: 1 },
  })
  if (!target) {
    return res.status(404).json({ error: "User not found" })
  }

  const targetKeys = getIdKeys(target)
  if (
    targetKeys.includes(req.authenticatedUserId) &&
    nextRole !== target.role
  ) {
    return res
      .status(400)
      .json({ error: "You cannot change your own admin role" })
  }

  await userCollection.updateOne(
    { _id: target._id },
    { $set: { role: nextRole, updatedAt: new Date() } }
  )

  return res.json({
    id: targetKeys[0],
    name: target.name ?? "User",
    email: target.email ?? "",
    previousRole: target.role ?? "customer",
    role: nextRole,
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

// GET /api/admin/packages/:id
router.get("/packages/:id", verifyAdminToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const pkg = await packageCollection.findOne(
    { _id: new ObjectId(req.params.id) },
    { projection: { demoBatchId: 0 } }
  )
  if (!pkg) {
    return res.status(404).json({ error: "Package not found" })
  }

  return res.json({
    package: {
      id: pkg._id.toString(),
      name: pkg.name ?? "",
      category: pkg.category ?? "",
      description: pkg.description ?? "",
      imageUrl: typeof pkg.imageUrl === "string" ? pkg.imageUrl : "",
      imageUrls: Array.isArray(pkg.imageUrls) ? pkg.imageUrls : [],
      pricePerPerson: Number(pkg.pricePerPerson) || 0,
      minimumGuests: Number(pkg.minimumGuests) || 1,
      menuItems: Array.isArray(pkg.menuItems) ? pkg.menuItems : [],
      adminHidden: pkg.adminHidden === true,
      managerSuspended: pkg.managerSuspended === true,
    },
  })
})

// PATCH /api/admin/packages/:id
router.patch("/packages/:id", verifyAdminToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const packageData = normalizeAdminPackageData(req.body)
  if (!packageData) {
    return res.status(400).json({ error: "Invalid package details" })
  }

  const packageId = new ObjectId(req.params.id)
  const existing = await packageCollection.findOne({ _id: packageId })
  if (!existing) {
    return res.status(404).json({ error: "Package not found" })
  }

  const updatedAt = new Date()
  const unsetFields = {
    ...(!packageData.imageUrl ? { imageUrl: "" } : {}),
    ...(!packageData.imageUrls ? { imageUrls: "" } : {}),
  }
  const update = {
    $set: { ...packageData, updatedAt },
    ...(Object.keys(unsetFields).length ? { $unset: unsetFields } : {}),
  }
  await packageCollection.updateOne({ _id: packageId }, update)

  return res.json({
    package: {
      id: packageId.toString(),
      ...packageData,
      updatedAt: updatedAt.toISOString(),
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
router.get("/categories", verifyAdminToken, async (req, res) => {
  const keys = ["search", "sort"]
  if (hasDuplicateParams(req.query, keys)) {
    return res.status(400).json({ error: "Query parameters must be provided once" })
  }

  const parsedSearch = buildSearchTerms(req.query.search)
  if (parsedSearch.error) {
    return res.status(400).json({ error: parsedSearch.error })
  }
  const sort = (req.query.sort ?? "packages-high").trim().toLowerCase()
  if (!["packages-high", "bookings-high", "revenue-high", "name"].includes(sort)) {
    return res.status(400).json({ error: "Invalid sort option" })
  }

  const [suspendedManagerIds, allPackages, customCategories, bookingGroups] =
    await Promise.all([
      getSuspendedManagerIds(),
      packageCollection
        .find(
          {},
          {
            projection: {
              category: 1,
              pricePerPerson: 1,
              managerId: 1,
              adminHidden: 1,
            },
          }
        )
        .toArray(),
      categoryCollection.find({}).sort({ name: 1 }).toArray(),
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
  const bookingMap = new Map(bookingGroups.map((item) => [item._id, item]))
  const categoryMap = new Map()
  let globalPriceSum = 0

  for (const customCat of customCategories) {
    const rawName =
      typeof customCat.name === "string" ? customCat.name.trim() : ""
    if (!rawName) continue
    const key = rawName.toLowerCase()
    categoryMap.set(key, {
      id: customCat._id.toString(),
      name: rawName,
      description:
        typeof customCat.description === "string" ? customCat.description : "",
      imageUrl:
        typeof customCat.imageUrl === "string" ? customCat.imageUrl : "",
      icon: typeof customCat.icon === "string" ? customCat.icon : "",
      isCustom: true,
      createdAt: toIsoString(customCat.createdAt),
      packageCount: 0,
      visibleCount: 0,
      hiddenCount: 0,
      minPrice: null,
      maxPrice: null,
      priceSum: 0,
      bookingCount: 0,
      revenuePaisa: 0,
    })
  }

  for (const pkg of allPackages) {
    const rawName =
      typeof pkg.category === "string" && pkg.category.trim()
        ? pkg.category.trim()
        : "Uncategorized"
    const key = rawName.toLowerCase()
    const price = Number(pkg.pricePerPerson) || 0
    globalPriceSum += price

    const pkgManagerId =
      typeof pkg.managerId === "string"
        ? pkg.managerId
        : pkg.managerId instanceof ObjectId
          ? pkg.managerId.toString()
          : null
    const isHidden =
      pkg.adminHidden === true ||
      Boolean(pkgManagerId && suspendedSet.has(pkgManagerId))
    const pkgStats = bookingMap.get(pkg._id.toString())

    if (!categoryMap.has(key)) {
      categoryMap.set(key, {
        id: null,
        name: rawName,
        description: "",
        imageUrl: "",
        icon: "",
        isCustom: false,
        createdAt: null,
        packageCount: 0,
        visibleCount: 0,
        hiddenCount: 0,
        minPrice: price,
        maxPrice: price,
        priceSum: 0,
        bookingCount: 0,
        revenuePaisa: 0,
      })
    }

    const entry = categoryMap.get(key)
    entry.packageCount += 1
    if (isHidden) entry.hiddenCount += 1
    else entry.visibleCount += 1
    entry.minPrice =
      entry.minPrice === null ? price : Math.min(entry.minPrice, price)
    entry.maxPrice =
      entry.maxPrice === null ? price : Math.max(entry.maxPrice, price)
    entry.priceSum += price
    entry.bookingCount += pkgStats?.bookings ?? 0
    entry.revenuePaisa += pkgStats?.revenuePaisa ?? 0
  }

  const allCategories = [...categoryMap.values()].map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    imageUrl: entry.imageUrl,
    icon: entry.icon,
    isCustom: entry.isCustom,
    createdAt: entry.createdAt,
    packageCount: entry.packageCount,
    visibleCount: entry.visibleCount,
    hiddenCount: entry.hiddenCount,
    minPriceBdt: entry.minPrice !== null ? Math.round(entry.minPrice) : 0,
    maxPriceBdt: entry.maxPrice !== null ? Math.round(entry.maxPrice) : 0,
    averagePriceBdt:
      entry.packageCount > 0 ? Math.round(entry.priceSum / entry.packageCount) : 0,
    bookingCount: entry.bookingCount,
    revenueBdt: Math.round(entry.revenuePaisa / 100),
  }))

  const topCategory =
    [...allCategories].sort(
      (a, b) => b.bookingCount - a.bookingCount || b.packageCount - a.packageCount
    )[0] ?? null

  let filtered = allCategories.filter((cat) => {
    if (!parsedSearch.terms.length) return true
    const lower = `${cat.name} ${cat.description}`.toLowerCase()
    return parsedSearch.terms.every((term) => lower.includes(term.toLowerCase()))
  })

  filtered.sort((a, b) => {
    if (sort === "bookings-high") {
      return b.bookingCount - a.bookingCount || a.name.localeCompare(b.name)
    }
    if (sort === "revenue-high") {
      return b.revenueBdt - a.revenueBdt || a.name.localeCompare(b.name)
    }
    if (sort === "name") return a.name.localeCompare(b.name)
    return b.packageCount - a.packageCount || a.name.localeCompare(b.name)
  })

  return res.json({
    stats: {
      totalCategories: allCategories.length,
      totalPackages: allPackages.length,
      averagePriceBdt:
        allPackages.length > 0
          ? Math.round(globalPriceSum / allPackages.length)
          : 0,
      topCategoryName: topCategory?.name ?? null,
      topCategoryBookings: topCategory?.bookingCount ?? 0,
    },
    categories: filtered,
  })
})

// POST /api/admin/categories
router.post("/categories", verifyAdminToken, async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : ""
  const description =
    typeof req.body?.description === "string" ? req.body.description.trim() : ""
  const imageUrl =
    typeof req.body?.imageUrl === "string" ? req.body.imageUrl.trim() : ""
  const icon = typeof req.body?.icon === "string" ? req.body.icon.trim() : ""
  const upsertMetadata = req.body?.upsertMetadata === true

  if (name.length < 2 || name.length > 60) {
    return res
      .status(400)
      .json({ error: "Category name must be between 2 and 60 characters" })
  }
  if (description.length > 240) {
    return res
      .status(400)
      .json({ error: "Description must be 240 characters or fewer" })
  }
  if (imageUrl && !isHttpUrl(imageUrl)) {
    return res
      .status(400)
      .json({ error: "Image URL must be a valid HTTP or HTTPS link" })
  }
  if (icon.length > 32) {
    return res
      .status(400)
      .json({ error: "Icon name must be 32 characters or fewer" })
  }

  const slug = name.toLowerCase()
  const pattern = `^${escapeRegex(name)}$`

  const [existingCustom, existingPackage] = await Promise.all([
    categoryCollection.findOne({ slug }),
    packageCollection.findOne(
      { category: { $regex: pattern, $options: "i" } },
      { projection: { _id: 1 } }
    ),
  ])

  if (existingCustom) {
    return res
      .status(409)
      .json({ error: `Category "${name}" already exists` })
  }

  if (existingPackage && !upsertMetadata) {
    return res
      .status(409)
      .json({ error: `Category "${name}" already exists` })
  }

  const now = new Date()
  const document = {
    name,
    slug,
    description,
    imageUrl,
    icon,
    createdBy: req.authenticatedUserId,
    createdAt: now,
    updatedAt: now,
  }
  const result = await categoryCollection.insertOne(document)

  return res.status(201).json({
    category: {
      id: result.insertedId.toString(),
      name,
      description,
      imageUrl,
      icon,
      isCustom: true,
      createdAt: now.toISOString(),
      packageCount: 0,
      visibleCount: 0,
      hiddenCount: 0,
      minPriceBdt: 0,
      maxPriceBdt: 0,
      averagePriceBdt: 0,
      bookingCount: 0,
      revenueBdt: 0,
    },
  })
})

// PATCH /api/admin/categories/:id
router.patch("/categories/:id", verifyAdminToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid category ID" })
  }

  const categoryId = new ObjectId(req.params.id)
  const existing = await categoryCollection.findOne({ _id: categoryId })
  if (!existing) {
    return res.status(404).json({ error: "Category not found" })
  }

  const name = typeof req.body?.name === "string" ? req.body.name.trim() : ""
  const description =
    typeof req.body?.description === "string" ? req.body.description.trim() : ""
  const imageUrl =
    typeof req.body?.imageUrl === "string" ? req.body.imageUrl.trim() : ""
  const icon = typeof req.body?.icon === "string" ? req.body.icon.trim() : ""

  if (name.length < 2 || name.length > 60) {
    return res
      .status(400)
      .json({ error: "Category name must be between 2 and 60 characters" })
  }
  if (description.length > 240) {
    return res
      .status(400)
      .json({ error: "Description must be 240 characters or fewer" })
  }
  if (imageUrl && !isHttpUrl(imageUrl)) {
    return res
      .status(400)
      .json({ error: "Image URL must be a valid HTTP or HTTPS link" })
  }
  if (icon.length > 32) {
    return res
      .status(400)
      .json({ error: "Icon name must be 32 characters or fewer" })
  }

  const nextSlug = name.toLowerCase()
  if (nextSlug !== existing.slug) {
    const duplicate = await categoryCollection.findOne({
      slug: nextSlug,
      _id: { $ne: categoryId },
    })
    if (duplicate) {
      return res
        .status(409)
        .json({ error: `Category "${name}" already exists` })
    }
  }

  const updatedAt = new Date()
  await categoryCollection.updateOne(
    { _id: categoryId },
    {
      $set: {
        name,
        slug: nextSlug,
        description,
        imageUrl,
        icon,
        updatedAt,
      },
    }
  )

  if (existing.name !== name) {
    await packageCollection.updateMany(
      { category: { $regex: `^${escapeRegex(existing.name)}$`, $options: "i" } },
      { $set: { category: name, updatedAt } }
    )
  }

  return res.json({
    category: {
      id: categoryId.toString(),
      name,
      description,
      imageUrl,
      icon,
      isCustom: true,
      updatedAt: updatedAt.toISOString(),
    },
  })
})

// DELETE /api/admin/categories/:id
router.delete("/categories/:id", verifyAdminToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid category ID" })
  }

  const categoryId = new ObjectId(req.params.id)
  const existing = await categoryCollection.findOne({ _id: categoryId })
  if (!existing) {
    return res.status(404).json({ error: "Category not found" })
  }

  const usageCount = await packageCollection.countDocuments({
    category: { $regex: `^${escapeRegex(existing.name)}$`, $options: "i" },
  })
  if (usageCount > 0) {
    return res.status(409).json({
      error: `Cannot delete "${existing.name}" because ${usageCount} package${usageCount === 1 ? "" : "s"} use it`,
    })
  }

  await categoryCollection.deleteOne({ _id: categoryId })
  return res.json({ deleted: true, id: categoryId.toString() })
})

// ---------------------------------------------------------------------------
// GET /api/admin/bookings
// ---------------------------------------------------------------------------
router.get("/bookings", verifyAdminToken, async (req, res) => {
  const keys = [
    "search",
    "status",
    "paymentStatus",
    "managerId",
    "dateFrom",
    "dateTo",
    "sort",
    "page",
    "limit",
  ]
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

  const status = (req.query.status ?? "all").trim().toLowerCase()
  const paymentStatus = (req.query.paymentStatus ?? "all").trim().toLowerCase()
  const managerId = (req.query.managerId ?? "").trim()
  const dateFrom = (req.query.dateFrom ?? "").trim()
  const dateTo = (req.query.dateTo ?? "").trim()
  const sort = (req.query.sort ?? "recent").trim().toLowerCase()

  const validStatuses = new Set([
    "all",
    "requested",
    "confirmed",
    "preparing",
    "in_progress",
    "completed",
    "cancelled",
  ])
  const validPaymentStatuses = new Set([
    "all",
    "paid",
    "due",
    "failed",
    "refunded",
    "manual_pending",
    "checkout_pending",
    "not_due",
  ])
  if (!validStatuses.has(status)) {
    return res.status(400).json({ error: "Invalid status filter" })
  }
  if (!validPaymentStatuses.has(paymentStatus)) {
    return res.status(400).json({ error: "Invalid payment status filter" })
  }
  if (!["recent", "event-soon", "amount-high"].includes(sort)) {
    return res.status(400).json({ error: "Invalid sort option" })
  }

  const queryConditions = []
  if (status !== "all") queryConditions.push({ status })
  if (paymentStatus !== "all") {
    queryConditions.push({ "payment.status": paymentStatus })
  }
  if (managerId && managerId !== "all") {
    queryConditions.push({ managerId })
  }
  if (dateFrom || dateTo) {
    const dateCond = {}
    if (dateFrom) {
      const start = new Date(`${dateFrom}T00:00:00.000Z`)
      if (Number.isNaN(start.getTime())) {
        return res.status(400).json({ error: "Invalid start date" })
      }
      dateCond.$gte = start
    }
    if (dateTo) {
      const end = new Date(`${dateTo}T23:59:59.999Z`)
      if (Number.isNaN(end.getTime())) {
        return res.status(400).json({ error: "Invalid end date" })
      }
      dateCond.$lte = end
    }
    queryConditions.push({ eventDate: dateCond })
  }
  for (const term of parsedSearch.terms) {
    const pattern = escapeRegex(term)
    const orClauses = [
      { "customer.name": { $regex: pattern, $options: "i" } },
      { "customer.email": { $regex: pattern, $options: "i" } },
      { "package.name": { $regex: pattern, $options: "i" } },
      { "package.category": { $regex: pattern, $options: "i" } },
      { eventLocation: { $regex: pattern, $options: "i" } },
    ]
    if (ObjectId.isValid(term)) {
      orClauses.push({ _id: new ObjectId(term) })
    }
    queryConditions.push({ $or: orClauses })
  }

  const filter = queryConditions.length ? { $and: queryConditions } : {}
  const sortMap = {
    recent: { createdAt: -1, updatedAt: -1 },
    "event-soon": { eventDate: 1 },
    "amount-high": { totalAmountInPaisa: -1, updatedAt: -1 },
  }

  const [statsFacet, total, documents, managerDocs] = await Promise.all([
    bookingCollection
      .aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            active: {
              $sum: {
                $cond: [
                  {
                    $in: [
                      "$status",
                      ["requested", "confirmed", "preparing", "in_progress"],
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            completed: {
              $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
            },
            cancelled: {
              $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
    bookingCollection.countDocuments(filter),
    bookingCollection
      .find(filter)
      .sort(sortMap[sort])
      .skip((pagination.page - 1) * pagination.limit)
      .limit(pagination.limit)
      .toArray(),
    userCollection
      .find(
        { role: "manager" },
        { projection: { id: 1, name: 1, businessName: 1 } }
      )
      .toArray(),
  ])

  const managerNameMap = new Map()
  const managersList = []
  for (const m of managerDocs) {
    const idKeys = getIdKeys(m)
    const displayName =
      typeof m.businessName === "string" && m.businessName.trim()
        ? m.businessName.trim()
        : typeof m.name === "string" && m.name.trim()
          ? m.name.trim()
          : "Manager"
    for (const key of idKeys) {
      managerNameMap.set(key, displayName)
    }
    if (idKeys[0]) {
      managersList.push({ id: idKeys[0], name: displayName })
    }
  }
  managersList.sort((a, b) => a.name.localeCompare(b.name))

  const stats = statsFacet[0] ?? {
    total: 0,
    active: 0,
    completed: 0,
    cancelled: 0,
  }
  const totalPages = Math.max(1, Math.ceil(total / pagination.limit))

  const bookings = documents.map((booking) => {
    const pkgManagerId =
      typeof booking.managerId === "string"
        ? booking.managerId
        : booking.managerId instanceof ObjectId
          ? booking.managerId.toString()
          : null
    return {
      id: booking._id.toString(),
      reference: `BKG-${booking._id.toString().slice(-6).toUpperCase()}`,
      managerId: pkgManagerId,
      managerName: pkgManagerId
        ? (managerNameMap.get(pkgManagerId) ?? "Unknown manager")
        : "Unknown manager",
      customer: {
        name: booking.customer?.name ?? "Customer",
        email: booking.customer?.email ?? "",
        phoneNumber: booking.customer?.phoneNumber ?? "",
      },
      package: {
        name: booking.package?.name ?? "Catering package",
        category: booking.package?.category ?? "",
        imageUrl: booking.package?.imageUrl ?? null,
      },
      eventDate: toIsoString(booking.eventDate),
      eventLocation: booking.eventLocation ?? "",
      guestCount: Number(booking.guestCount) || 0,
      notes: typeof booking.notes === "string" ? booking.notes : "",
      totalAmountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
      status: booking.status ?? "requested",
      paymentStatus: booking.payment?.status ?? "not_due",
      paymentMethod: booking.payment?.method ?? null,
      providerReference: booking.payment?.providerReference ?? null,
      statusHistory: Array.isArray(booking.statusHistory)
        ? booking.statusHistory.map((entry) => ({
            status: entry.status ?? "requested",
            at: toIsoString(entry.at),
            note: typeof entry.note === "string" ? entry.note : "",
          }))
        : [],
      createdAt: toIsoString(booking.createdAt),
      updatedAt: toIsoString(booking.updatedAt),
    }
  })

  return res.json({
    stats: {
      total: stats.total,
      active: stats.active,
      completed: stats.completed,
      cancelled: stats.cancelled,
    },
    managers: managersList,
    bookings,
    pagination: {
      page: Math.min(pagination.page, totalPages),
      limit: pagination.limit,
      total,
      totalPages,
    },
  })
})

// ---------------------------------------------------------------------------
// GET /api/admin/transactions
// ---------------------------------------------------------------------------
router.get("/transactions", verifyAdminToken, async (req, res) => {
  const keys = ["search", "status", "method", "sort", "page", "limit"]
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

  const status = (req.query.status ?? "all").trim().toLowerCase()
  const method = (req.query.method ?? "all").trim().toLowerCase()
  const sort = (req.query.sort ?? "recent").trim().toLowerCase()

  if (
    ![
      "all",
      "paid",
      "manual_pending",
      "checkout_pending",
      "due",
      "failed",
      "refunded",
      "cancelled",
    ].includes(status)
  ) {
    return res.status(400).json({ error: "Invalid status filter" })
  }
  if (!["all", "stripe", "sslcommerz", "manual"].includes(method)) {
    return res.status(400).json({ error: "Invalid payment method filter" })
  }
  if (!["recent", "amount-high", "amount-low"].includes(sort)) {
    return res.status(400).json({ error: "Invalid sort option" })
  }

  const [statsFacet, allDocs] = await Promise.all([
    bookingCollection
      .aggregate([
        {
          $group: {
            _id: null,
            paidPaisa: {
              $sum: {
                $cond: [
                  { $eq: ["$payment.status", "paid"] },
                  { $ifNull: ["$totalAmountInPaisa", 0] },
                  0,
                ],
              },
            },
            paidCount: {
              $sum: { $cond: [{ $eq: ["$payment.status", "paid"] }, 1, 0] },
            },
            pendingPaisa: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "completed"] },
                      {
                        $in: [
                          "$payment.status",
                          ["due", "manual_pending", "checkout_pending", "failed"],
                        ],
                      },
                    ],
                  },
                  { $ifNull: ["$totalAmountInPaisa", 0] },
                  0,
                ],
              },
            },
            manualPendingCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "completed"] },
                      { $eq: ["$payment.status", "manual_pending"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
    bookingCollection
      .find(
        {},
        {
          projection: {
            _id: 1,
            status: 1,
            guestCount: 1,
            totalAmountInPaisa: 1,
            createdAt: 1,
            updatedAt: 1,
            "customer.name": 1,
            "customer.email": 1,
            "package.name": 1,
            "package.category": 1,
            "payment.status": 1,
            "payment.method": 1,
            "payment.paidAt": 1,
            "payment.confirmedAt": 1,
            "payment.providerReference": 1,
            "payment.transactionId": 1,
          },
        }
      )
      .toArray(),
  ])

  const stats = statsFacet[0] ?? {
    paidPaisa: 0,
    paidCount: 0,
    pendingPaisa: 0,
    manualPendingCount: 0,
  }

  let transactions = allDocs.map((booking) => {
    const id = `TXN-${booking._id.toString().slice(-8).toUpperCase()}`
    const rawDate =
      booking.payment?.paidAt ??
      booking.payment?.confirmedAt ??
      booking.updatedAt ??
      booking.createdAt
    return {
      id,
      bookingId: booking._id.toString(),
      customer: booking.customer?.name ?? "Customer",
      customerEmail: booking.customer?.email ?? "",
      packageName: booking.package?.name ?? "Catering package",
      category: booking.package?.category ?? "",
      method: booking.payment?.method ?? "Unselected",
      rawPaymentStatus: booking.payment?.status ?? "not_due",
      bookingStatus: booking.status ?? "requested",
      status: formatTransactionStatus(booking),
      providerReference:
        booking.payment?.providerReference ??
        booking.payment?.transactionId ??
        null,
      guestCount: Number(booking.guestCount) || null,
      amountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
      date: toIsoString(rawDate),
    }
  })

  // Apply backend filters & search
  transactions = transactions.filter((item) => {
    if (status === "cancelled") {
      if (item.bookingStatus !== "cancelled") return false
    } else if (status !== "all") {
      if (item.bookingStatus === "cancelled") return false
      if (item.rawPaymentStatus !== status) return false
    }
    if (method !== "all") {
      if (item.method.toLowerCase() !== method) return false
    }
    if (parsedSearch.terms.length) {
      const haystack = `${item.id} ${item.customer} ${item.customerEmail} ${item.packageName} ${item.providerReference ?? ""} ${item.method}`.toLowerCase()
      if (!parsedSearch.terms.every((term) => haystack.includes(term.toLowerCase()))) {
        return false
      }
    }
    return true
  })

  transactions.sort((a, b) => {
    if (sort === "amount-high") return b.amountBdt - a.amountBdt
    if (sort === "amount-low") return a.amountBdt - b.amountBdt
    const aTime = a.date ? new Date(a.date).getTime() : 0
    const bTime = b.date ? new Date(b.date).getTime() : 0
    return bTime - aTime
  })

  const total = transactions.length
  const totalPages = Math.max(1, Math.ceil(total / pagination.limit))
  const page = Math.min(pagination.page, totalPages)
  const start = (page - 1) * pagination.limit

  return res.json({
    stats: {
      totalCollectedBdt: Math.round(stats.paidPaisa / 100),
      pendingCollectionBdt: Math.round(stats.pendingPaisa / 100),
      manualPendingCount: stats.manualPendingCount,
      averageTransactionBdt:
        stats.paidCount > 0
          ? Math.round(stats.paidPaisa / 100 / stats.paidCount)
          : 0,
    },
    transactions: transactions.slice(start, start + pagination.limit),
    pagination: {
      page,
      limit: pagination.limit,
      total,
      totalPages,
    },
  })
})

export default router
