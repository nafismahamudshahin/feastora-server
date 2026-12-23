import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"

const router = express.Router()
const packageCollection = mongoDatabase.collection("cateringPackages")
const reviewCollection = mongoDatabase.collection("reviews")
const userCollection = mongoDatabase.collection("user")


router.get("/packages", async (_req, res) => {
  const packages = await packageCollection.find({}).sort({ updatedAt: -1 }).toArray()
  return res.json({
    packages: packages.map(({ _id, ...item }) => ({ ...item, id: _id.toString() })),
  })
})

export default router
