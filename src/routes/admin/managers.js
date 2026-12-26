import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyRoleToken } from "../../middleware/verify-role-token.js"
import {
  isManagerSuspensionActive,
  parseDate,
  serializeSuspension,
  syncManagerPackagesSuspension,
} from "../../services/manager-suspension.js"

const router = express.Router()
const verifyAdminToken = verifyRoleToken("admin")

const userCollection = mongoDatabase.collection("user")
const packageCollection = mongoDatabase.collection("cateringPackages")
const bookingCollection = mongoDatabase.collection("bookings")

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_SUSPENSION_DAYS = 3650
const ALLOWED_STATUS_FILTERS = new Set(["all", "active", "suspended"])
const ALLOWED_SORTS = new Set(["recent", "packages-high", "packages-low", "name"])

function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function getManagerIdKeys(manager) {
  const keys = []
  if (typeof manager.id === "string" && manager.id.trim()) {
    keys.push(manager.id.trim())
  }
  if (manager._id !== undefined && manager._id !== null) {
    const str = manager._id.toString()
    if (!keys.includes(str)) keys.push(str)
  }
  return keys
}

function getPrimaryManagerId(manager) {
  if (typeof manager.id === "string" && manager.id.trim()) {
    return manager.id.trim()
  }
  return manager._id.toString()
}

function buildManagerLookupFilter(rawId) {
  const alternatives = [{ _id: rawId }, { id: rawId }]
  if (ObjectId.isValid(rawId)) {
    alternatives.unshift({ _id: new ObjectId(rawId) })
  }
  return { role: "manager", $or: alternatives }
}

async function getCountsByManagerId(allManagerIds) {
  if (!allManagerIds.length) {
    return {
      packageCounts: new Map(),
      bookingCounts: new Map(),
    }
  }

  const [packageGroups, bookingGroups] = await Promise.all([
    packageCollection
      .aggregate([
        { $match: { managerId: { $in: allManagerIds } } },
        { $group: { _id: "$managerId", count: { $sum: 1 } } },
      ])
      .toArray(),
    bookingCollection
      .aggregate([
        { $match: { managerId: { $in: allManagerIds } } },
        { $group: { _id: "$managerId", count: { $sum: 1 } } },
      ])
      .toArray(),
  ])

  return {
    packageCounts: new Map(packageGroups.map((item) => [item._id, item.count])),
    bookingCounts: new Map(bookingGroups.map((item) => [item._id, item.count])),
  }
}

function sumCountsForManager(manager, countMap) {
  let total = 0
  for (const key of getManagerIdKeys(manager)) {
    total += countMap.get(key) ?? 0
  }
  return total
}

function serializeManager(manager, packageCounts, bookingCounts, now) {
  const createdAt = parseDate(manager.createdAt)
  return {
    id: getPrimaryManagerId(manager),
    name:
      typeof manager.name === "string" && manager.name.trim()
        ? manager.name.trim()
        : "Unnamed manager",
    email: typeof manager.email === "string" ? manager.email : "",
    image:
      typeof manager.image === "string" && manager.image.trim()
        ? manager.image.trim()
        : null,
    phoneNumber:
      typeof manager.phoneNumber === "string" ? manager.phoneNumber.trim() : "",
    location:
      typeof manager.location === "string" ? manager.location.trim() : "",
    bio: typeof manager.bio === "string" ? manager.bio.trim() : "",
    createdAt: createdAt ? createdAt.toISOString() : null,
    packageCount: sumCountsForManager(manager, packageCounts),
    bookingCount: sumCountsForManager(manager, bookingCounts),
    suspension: serializeSuspension(manager, now),
  }
}

router.get("/", verifyAdminToken, async (req, res) => {
  const queryKeys = ["search", "status", "sort", "page", "limit"]
  if (
    queryKeys.some(
      (key) => req.query[key] !== undefined && typeof req.query[key] !== "string"
    )
  ) {
    return res
      .status(400)
      .json({ error: "Query parameters must be provided once" })
  }

  const search = (req.query.search ?? "").trim()
  const status = (req.query.status ?? "all").trim().toLowerCase()
  const sort = (req.query.sort ?? "recent").trim().toLowerCase()
  const requestedPage = req.query.page === undefined ? 1 : Number(req.query.page)
  const requestedLimit =
    req.query.limit === undefined ? 12 : Number(req.query.limit)

  if (search.length > 100) {
    return res
      .status(400)
      .json({ error: "Search must be 100 characters or fewer" })
  }

  if (!ALLOWED_STATUS_FILTERS.has(status)) {
    return res
      .status(400)
      .json({ error: "Status must be all, active, or suspended" })
  }

  if (!ALLOWED_SORTS.has(sort)) {
    return res.status(400).json({
      error: "Sort must be recent, packages-high, packages-low, or name",
    })
  }

  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
    return res.status(400).json({ error: "Page must be a positive integer" })
  }

  if (
    !Number.isSafeInteger(requestedLimit) ||
    requestedLimit < 1 ||
    requestedLimit > 50
  ) {
    return res.status(400).json({ error: "Limit must be between 1 and 50" })
  }

  const now = new Date()

  // Search filter is evaluated purely on the backend MongoDB query
  const searchTerms = search.split(/\s+/).filter(Boolean)
  const searchConditions = searchTerms.map((term) => {
    const pattern = escapeRegularExpression(term)
    return {
      $or: [
        { name: { $regex: pattern, $options: "i" } },
        { email: { $regex: pattern, $options: "i" } },
        { phoneNumber: { $regex: pattern, $options: "i" } },
        { location: { $regex: pattern, $options: "i" } },
      ],
    }
  })

  const statusCondition =
    status === "suspended"
      ? {
          "suspension.active": true,
          $or: [
            { "suspension.type": "lifetime" },
            { "suspension.until": { $gt: now } },
          ],
        }
      : status === "active"
        ? {
            $or: [
              { "suspension.active": { $ne: true } },
              {
                "suspension.type": { $ne: "lifetime" },
                "suspension.until": { $lte: now },
              },
              {
                "suspension.type": { $ne: "lifetime" },
                "suspension.until": { $exists: false },
              },
              {
                "suspension.type": { $ne: "lifetime" },
                "suspension.until": null,
              },
            ],
          }
        : null

  const filteredQuery = {
    role: "manager",
    ...(searchConditions.length || statusCondition
      ? {
          $and: [
            ...searchConditions,
            ...(statusCondition ? [statusCondition] : []),
          ],
        }
      : {}),
  }

  const projection = {
    id: 1,
    name: 1,
    email: 1,
    image: 1,
    phoneNumber: 1,
    location: 1,
    bio: 1,
    createdAt: 1,
    suspension: 1,
  }

  const [allManagers, matchedManagers] = await Promise.all([
    userCollection
      .find({ role: "manager" }, { projection: { id: 1, suspension: 1 } })
      .toArray(),
    userCollection.find(filteredQuery, { projection }).toArray(),
  ])

  const allManagerIdSet = new Set()
  for (const manager of allManagers) {
    for (const key of getManagerIdKeys(manager)) {
      allManagerIdSet.add(key)
    }
  }
  const { packageCounts, bookingCounts } = await getCountsByManagerId([
    ...allManagerIdSet,
  ])

  // Global stats across all managers
  let activeCount = 0
  let suspendedCount = 0
  let lifetimeSuspended = 0
  let temporarySuspended = 0
  let totalPackages = 0
  let hiddenPackages = 0

  for (const manager of allManagers) {
    const pkgCount = sumCountsForManager(manager, packageCounts)
    totalPackages += pkgCount
    if (isManagerSuspensionActive(manager, now)) {
      suspendedCount += 1
      hiddenPackages += pkgCount
      if (manager.suspension?.type === "lifetime") {
        lifetimeSuspended += 1
      } else {
        temporarySuspended += 1
      }
    } else {
      activeCount += 1
    }
  }

  // Serialize, sort, and paginate matched managers
  const serializedMatched = matchedManagers.map((manager) =>
    serializeManager(manager, packageCounts, bookingCounts, now)
  )

  serializedMatched.sort((a, b) => {
    if (sort === "packages-high") {
      return b.packageCount - a.packageCount || a.name.localeCompare(b.name)
    }
    if (sort === "packages-low") {
      return a.packageCount - b.packageCount || a.name.localeCompare(b.name)
    }
    if (sort === "name") {
      return a.name.localeCompare(b.name)
    }
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0
    return bTime - aTime || a.name.localeCompare(b.name)
  })

  const total = serializedMatched.length
  const totalPages = Math.max(1, Math.ceil(total / requestedLimit))
  const page = Math.min(requestedPage, totalPages)
  const start = (page - 1) * requestedLimit
  const managers = serializedMatched.slice(start, start + requestedLimit)

  return res.json({
    stats: {
      total: allManagers.length,
      active: activeCount,
      suspended: suspendedCount,
      lifetimeSuspended,
      temporarySuspended,
      totalPackages,
      hiddenPackages,
    },
    managers,
    pagination: {
      page,
      limit: requestedLimit,
      total,
      totalPages,
    },
    filters: {
      search,
      status,
      sort,
    },
  })
})

router.get("/:id", verifyAdminToken, async (req, res) => {
  const managerId = typeof req.params.id === "string" ? req.params.id.trim() : ""
  if (!managerId || managerId.length > 128) {
    return res.status(400).json({ error: "Invalid manager ID" })
  }

  const manager = await userCollection.findOne(buildManagerLookupFilter(managerId), {
    projection: {
      id: 1,
      name: 1,
      email: 1,
      image: 1,
      phoneNumber: 1,
      location: 1,
      bio: 1,
      businessName: 1,
      businessAddress: 1,
      createdAt: 1,
      suspension: 1,
    },
  })

  if (!manager) {
    return res.status(404).json({ error: "Manager not found" })
  }

  const now = new Date()
  const idKeys = getManagerIdKeys(manager)
  const [packages, bookings] = await Promise.all([
    packageCollection
      .find(
        { managerId: { $in: idKeys } },
        {
          projection: {
            name: 1,
            category: 1,
            pricePerPerson: 1,
            minimumGuests: 1,
            imageUrl: 1,
            adminHidden: 1,
            menuItems: 1,
            updatedAt: 1,
          },
        }
      )
      .sort({ updatedAt: -1 })
      .limit(50)
      .toArray(),
    bookingCollection
      .find(
        { managerId: { $in: idKeys } },
        {
          projection: {
            "customer.name": 1,
            "package.name": 1,
            eventDate: 1,
            guestCount: 1,
            status: 1,
            "payment.status": 1,
            totalAmountInPaisa: 1,
            createdAt: 1,
          },
        }
      )
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray(),
  ])

  const { packageCounts, bookingCounts } = await getCountsByManagerId(idKeys)
  const base = serializeManager(manager, packageCounts, bookingCounts, now)

  return res.json({
    manager: {
      ...base,
      businessName:
        typeof manager.businessName === "string"
          ? manager.businessName.trim()
          : "",
      businessAddress:
        typeof manager.businessAddress === "string"
          ? manager.businessAddress.trim()
          : "",
    },
    packages: packages.map((pkg) => ({
      id: pkg._id.toString(),
      name: pkg.name ?? "Untitled package",
      category: pkg.category ?? "Uncategorized",
      pricePerPerson: Number(pkg.pricePerPerson) || 0,
      minimumGuests: Number(pkg.minimumGuests) || 1,
      menuItemCount: Array.isArray(pkg.menuItems) ? pkg.menuItems.length : 0,
      imageUrl: typeof pkg.imageUrl === "string" ? pkg.imageUrl : null,
      adminHidden: pkg.adminHidden === true,
      isHidden: pkg.adminHidden === true || base.suspension.active,
    })),
    bookings: bookings.map((booking) => ({
      id: booking._id.toString(),
      customerName: booking.customer?.name ?? "Customer",
      packageName: booking.package?.name ?? "Catering package",
      eventDate: parseDate(booking.eventDate)?.toISOString() ?? null,
      guestCount: Number(booking.guestCount) || 0,
      status: booking.status ?? "requested",
      paymentStatus: booking.payment?.status ?? "not_due",
      totalAmountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
      createdAt: parseDate(booking.createdAt)?.toISOString() ?? null,
    })),
  })
})

router.post("/authorize", verifyAdminToken, async (req, res) => {
  const email =
    typeof req.body?.email === "string"
      ? req.body.email.trim().toLowerCase()
      : ""
  if (!email || !email.includes("@") || email.length > 200) {
    return res.status(400).json({ error: "Enter a valid email address" })
  }

  const user = await userCollection.findOne({
    email: { $regex: `^${escapeRegularExpression(email)}$`, $options: "i" },
  })
  if (!user) {
    return res
      .status(404)
      .json({ error: "No user account found with that email address" })
  }
  if (user.role === "admin") {
    return res
      .status(409)
      .json({ error: "Admin accounts cannot be changed to manager here" })
  }
  if (user.role === "manager") {
    return res.status(409).json({ error: "This user is already a manager" })
  }

  const filter = { _id: user._id }
  await userCollection.updateOne(filter, {
    $set: { role: "manager", updatedAt: new Date() },
  })

  const updated = await userCollection.findOne(filter, {
    projection: {
      id: 1,
      name: 1,
      email: 1,
      image: 1,
      phoneNumber: 1,
      location: 1,
      bio: 1,
      createdAt: 1,
      suspension: 1,
    },
  })
  const idKeys = getManagerIdKeys(updated)
  const { packageCounts, bookingCounts } = await getCountsByManagerId(idKeys)
  return res.json({
    manager: serializeManager(updated, packageCounts, bookingCounts, new Date()),
  })
})

router.patch("/:id/suspension", verifyAdminToken, async (req, res) => {
  const managerId = typeof req.params.id === "string" ? req.params.id.trim() : ""
  if (!managerId || managerId.length > 128) {
    return res.status(400).json({ error: "Invalid manager ID" })
  }

  const filter = buildManagerLookupFilter(managerId)
  const manager = await userCollection.findOne(filter, {
    projection: {
      id: 1,
      name: 1,
      email: 1,
      image: 1,
      phoneNumber: 1,
      location: 1,
      bio: 1,
      createdAt: 1,
      suspension: 1,
    },
  })

  if (!manager) {
    return res.status(404).json({ error: "Manager not found" })
  }

  const action = req.body?.action
  if (action !== "suspend" && action !== "unsuspend") {
    return res
      .status(400)
      .json({ error: "Action must be either suspend or unsuspend" })
  }

  const now = new Date()
  let update

  if (action === "unsuspend") {
    update = {
      $unset: { suspension: "" },
    }
  } else {
    const type = req.body?.type
    if (type !== "temporary" && type !== "lifetime") {
      return res
        .status(400)
        .json({ error: "Suspension type must be temporary or lifetime" })
    }

    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : ""
    if (reason.length > 300) {
      return res
        .status(400)
        .json({ error: "Reason must be 300 characters or fewer" })
    }

    let days = null
    let until = null

    if (type === "temporary") {
      const parsedDays = req.body?.days
      if (
        !Number.isInteger(parsedDays) ||
        parsedDays < 1 ||
        parsedDays > MAX_SUSPENSION_DAYS
      ) {
        return res.status(400).json({
          error: `Choose between 1 and ${MAX_SUSPENSION_DAYS} suspension days`,
        })
      }
      days = parsedDays
      until = new Date(now.getTime() + days * DAY_MS)
    }

    update = {
      $set: {
        suspension: {
          active: true,
          type,
          days,
          suspendedAt: now,
          until,
          reason,
          suspendedBy: req.authenticatedUserId,
        },
      },
    }
  }

  await userCollection.updateOne(filter, update)

  const updatedManager = await userCollection.findOne(filter, {
    projection: {
      id: 1,
      name: 1,
      email: 1,
      image: 1,
      phoneNumber: 1,
      location: 1,
      bio: 1,
      createdAt: 1,
      suspension: 1,
    },
  })

  const idKeys = getManagerIdKeys(updatedManager)
  await syncManagerPackagesSuspension(
    idKeys,
    action === "unsuspend" ? null : updatedManager.suspension,
    now
  )
  const { packageCounts, bookingCounts } = await getCountsByManagerId(idKeys)
  const serialized = serializeManager(
    updatedManager,
    packageCounts,
    bookingCounts,
    now
  )

  return res.json({
    manager: serialized,
    affectedPackageCount: serialized.packageCount,
  })
})

export default router
