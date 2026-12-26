import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyManagerToken } from "../../middleware/verify-manager-token.js"
import { getManagerSuspensionStatus } from "../../services/manager-suspension.js"

const router = express.Router()
const packageCollection = mongoDatabase.collection("cateringPackages")
const bookingCollection = mongoDatabase.collection("bookings")
const savedCollection = mongoDatabase.collection("savedPackages")
const categoryCollection = mongoDatabase.collection("packageCategories")

const DEFAULT_CATEGORIES = [
  "Wedding Catering",
  "Corporate Catering",
  "Birthday Catering",
  "Outdoor Catering",
  "Family Gathering",
  "Other",
]

router.get("/categories", verifyManagerToken, async (_req, res) => {
  const [customCats, packageCats] = await Promise.all([
    categoryCollection.find({}, { projection: { name: 1 } }).toArray(),
    packageCollection.distinct("category"),
  ])

  const seen = new Set()
  const categories = []
  for (const raw of [
    ...DEFAULT_CATEGORIES,
    ...customCats.map((item) => item.name),
    ...packageCats,
  ]) {
    if (typeof raw !== "string") continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    categories.push(trimmed)
  }

  return res.json({ categories })
})

function formatSuspendedMessage(suspension) {
  if (suspension.type === "lifetime") {
    return "Your manager account is suspended permanently. Your packages are hidden from the public site."
  }
  const untilLabel = suspension.until
    ? new Date(suspension.until).toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : null
  return untilLabel
    ? `Your manager account is suspended until ${untilLabel}. Your packages are hidden from the public site.`
    : "Your manager account is currently suspended. Your packages are hidden from the public site."
}

router.get("/packages", verifyManagerToken, async (req, res) => {
  const [packages, suspension] = await Promise.all([
    packageCollection
      .find({ managerId: req.managerId })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray(),
    getManagerSuspensionStatus(req.managerId),
  ])

  res.json({
    packages: packages.map(({ _id, ...managerPackage }) => ({
      ...managerPackage,
      id: _id.toString(),
    })),
    suspension,
  })
})

router.post("/packages", verifyManagerToken, async (req, res) => {
  const suspension = await getManagerSuspensionStatus(req.managerId)
  if (suspension.active) {
    return res.status(403).json({
      error: formatSuspendedMessage(suspension),
      suspension,
    })
  }

  const packageData = normalizePackageData(req.body)
  if (!packageData) {
    return res.status(400).json({ error: "Invalid package details" })
  }

  const now = new Date()
  const managerPackage = {
    ...packageData,
    managerId: req.managerId,
    createdAt: now,
    updatedAt: now,
  }
  const result = await packageCollection.insertOne(managerPackage)

  return res.status(201).json({
    package: {
      ...managerPackage,
      id: result.insertedId.toString(),
    },
  })
})

router.get("/packages/:id", verifyManagerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const managerPackage = await packageCollection.findOne({
    _id: new ObjectId(req.params.id),
    managerId: req.managerId,
  })

  if (!managerPackage) {
    return res.status(404).json({ error: "Package not found" })
  }

  const { _id, ...packageData } = managerPackage
  return res.json({
    package: { ...packageData, id: _id.toString() },
  })
})

router.patch("/packages/:id", verifyManagerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const suspension = await getManagerSuspensionStatus(req.managerId)
  if (suspension.active) {
    return res.status(403).json({
      error: formatSuspendedMessage(suspension),
      suspension,
    })
  }

  const packageData = normalizePackageData(req.body)
  if (!packageData) {
    return res.status(400).json({ error: "Invalid package details" })
  }

  const filter = {
    _id: new ObjectId(req.params.id),
    managerId: req.managerId,
  }
  const existingPackage = await packageCollection.findOne(filter)

  if (!existingPackage) {
    return res.status(404).json({ error: "Package not found" })
  }

  const updatedAt = new Date()
  const update = {
    $set: { ...packageData, updatedAt },
    $unset: {
      ...(!packageData.imageUrl ? { imageUrl: "" } : {}),
      ...(!packageData.imageUrls ? { imageUrls: "" } : {}),
    },
  }
  if (!Object.keys(update.$unset).length) {
    delete update.$unset
  }
  const result = await packageCollection.updateOne(filter, update)
  if (!result.matchedCount) {
    return res.status(404).json({ error: "Package not found" })
  }

  const { _id, ...existingData } = existingPackage

  return res.json({
    package: {
      ...existingData,
      ...packageData,
      updatedAt,
      id: _id.toString(),
    },
  })
})

router.delete("/packages/:id", verifyManagerToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const packageId = req.params.id
  const filter = {
    _id: new ObjectId(packageId),
    managerId: req.managerId,
  }
  const existingPackage = await packageCollection.findOne(filter, {
    projection: { _id: 1, name: 1 },
  })
  if (!existingPackage) {
    return res.status(404).json({ error: "Package not found" })
  }

  const linkedBookingsCount = await bookingCollection.countDocuments({
    packageId,
  })
  if (linkedBookingsCount > 0) {
    return res.status(409).json({
      error: `Cannot delete "${existingPackage.name}" because ${linkedBookingsCount} existing ${linkedBookingsCount === 1 ? "booking references" : "bookings reference"} it. Contact an admin to hide it instead.`,
    })
  }

  await packageCollection.deleteOne(filter)
  await savedCollection.updateMany(
    { packageIds: packageId },
    { $pull: { packageIds: packageId } }
  )

  return res.json({ deleted: true, id: packageId })
})

function normalizePackageData(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null
  }

  const { name, category, description, pricePerPerson, minimumGuests } = body
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : ""
  const hasImageUrl =
    body.imageUrl !== undefined &&
    body.imageUrl !== null &&
    body.imageUrl !== ""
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
      if (item.imageUrl !== undefined && item.imageUrl !== null && item.imageUrl !== "") {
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

function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

export default router