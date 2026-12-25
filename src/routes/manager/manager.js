import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyManagerToken } from "../../middleware/verify-manager-token.js"
import { getManagerSuspensionStatus } from "../../services/manager-suspension.js"

const router = express.Router()
const packageCollection = mongoDatabase.collection("cateringPackages")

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
    ...(!packageData.imageUrl ? { $unset: { imageUrl: "" } } : {}),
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
    menuItems.every(
      (item) =>
        item &&
        typeof item.name === "string" &&
        item.name.trim() &&
        typeof item.category === "string" &&
        item.category.trim(),
    )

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
    (hasImageUrl && (!imageUrl || !isHttpUrl(imageUrl)))
  ) {
    return null
  }

  return {
    name: name.trim(),
    category: category.trim(),
    description: description.trim(),
    pricePerPerson,
    minimumGuests,
    ...(imageUrl ? { imageUrl } : {}),
    menuItems: menuItems.map((item) => ({
      name: item.name.trim(),
      category: item.category.trim(),
      description:
        typeof item.description === "string" ? item.description.trim() : "",
    })),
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