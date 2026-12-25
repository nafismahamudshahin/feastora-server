import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyCustomerToken } from "../../middleware/verify-customer-token.js"
import {
  PUBLIC_PACKAGE_HIDDEN_FIELDS,
  getPackageVisibilityCondition,
  isPackageCurrentlyHidden,
} from "../../services/manager-suspension.js"

const router = express.Router()
const savedCollection = mongoDatabase.collection("savedPackages")
const packageCollection = mongoDatabase.collection("cateringPackages")

function savedDocumentId(customerId) {
  return `saved:${customerId}`
}

async function getSavedState(customerId) {
  const document = await savedCollection.findOne({
    _id: savedDocumentId(customerId),
  })
  const packageIds = Array.isArray(document?.packageIds)
    ? document.packageIds.filter((id) => typeof id === "string")
    : []

  const objectIds = packageIds
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id))
  const visibilityCondition = await getPackageVisibilityCondition()
  const packages = objectIds.length
    ? await packageCollection
        .find(
          {
            $and: [{ _id: { $in: objectIds } }, visibilityCondition],
          },
          { projection: PUBLIC_PACKAGE_HIDDEN_FIELDS }
        )
        .toArray()
    : []

  const byId = new Map(
    packages.map(({ _id, ...item }) => [_id.toString(), { ...item, id: _id.toString() }])
  )

  return {
    packageIds,
    packages: packageIds
      .map((id) => byId.get(id))
      .filter((item) => Boolean(item)),
  }
}

router.get("/", verifyCustomerToken, async (req, res) => {
  return res.json(await getSavedState(req.customerId))
})

router.post("/", verifyCustomerToken, async (req, res) => {
  const packageId = req.body?.packageId
  if (typeof packageId !== "string" || !ObjectId.isValid(packageId)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const exists = await packageCollection.findOne(
    { _id: new ObjectId(packageId) },
    {
      projection: {
        _id: 1,
        managerId: 1,
        adminHidden: 1,
        managerSuspended: 1,
        managerSuspendedType: 1,
        managerSuspendedUntil: 1,
      },
    }
  )
  if (!exists || (await isPackageCurrentlyHidden(exists))) {
    return res.status(404).json({ error: "Package not found" })
  }

  const now = new Date()
  await savedCollection.updateOne(
    { _id: savedDocumentId(req.customerId) },
    {
      $addToSet: { packageIds: packageId },
      $setOnInsert: { customerId: req.customerId, createdAt: now },
      $set: { updatedAt: now },
    },
    { upsert: true }
  )

  return res.status(201).json(await getSavedState(req.customerId))
})

router.delete("/:packageId", verifyCustomerToken, async (req, res) => {
  const packageId = req.params.packageId
  if (!ObjectId.isValid(packageId)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  await savedCollection.updateOne(
    { _id: savedDocumentId(req.customerId) },
    {
      $pull: { packageIds: packageId },
      $set: { updatedAt: new Date() },
    }
  )

  return res.json(await getSavedState(req.customerId))
})

export default router
