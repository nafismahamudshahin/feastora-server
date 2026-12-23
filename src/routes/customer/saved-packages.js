import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import { verifyCustomerToken } from "../../middleware/verify-customer-token.js"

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
  const packages = objectIds.length
    ? await packageCollection
        .find(
          { _id: { $in: objectIds } },
          { projection: { managerId: 0, demoBatchId: 0 } }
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

export default router
