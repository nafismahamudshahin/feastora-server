import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"

const router = express.Router()
const packageCollection = mongoDatabase.collection("cateringPackages")
const reviewCollection = mongoDatabase.collection("reviews")
const userCollection = mongoDatabase.collection("user")

router.get("/packages", async (req, res) => {
  const queryValues = [
    "search",
    "category",
    "minPrice",
    "maxPrice",
    "sort",
    "page",
    "limit",
  ]
  const hasInvalidQueryValue = queryValues.some(
    (key) =>
      req.query[key] !== undefined &&
      typeof req.query[key] !== "string",
  )

  if (hasInvalidQueryValue) {
    return res
      .status(400)
      .json({ error: "Query parameters must be provided once" })
  }

  const search = (req.query.search ?? "").trim()
  const category = (req.query.category ?? "").trim()
  const requestedLimit =
    req.query.limit === undefined ? undefined : Number(req.query.limit)
  const requestedPage =
    req.query.page === undefined ? 1 : Number(req.query.page)
  const minPrice =
    req.query.minPrice === undefined
      ? undefined
      : req.query.minPrice.trim() === ""
        ? Number.NaN
        : Number(req.query.minPrice)
  const maxPrice =
    req.query.maxPrice === undefined
      ? undefined
      : req.query.maxPrice.trim() === ""
        ? Number.NaN
        : Number(req.query.maxPrice)
  const sort = req.query.sort ?? "recent"

  if (search.length > 100) {
    return res
      .status(400)
      .json({ error: "Search must be 100 characters or fewer" })
  }

  if (category.length > 100) {
    return res
      .status(400)
      .json({ error: "Category must be 100 characters or fewer" })
  }

  if (
    requestedLimit !== undefined &&
    (!Number.isSafeInteger(requestedLimit) ||
      requestedLimit < 1 ||
      requestedLimit > 100)
  ) {
    return res.status(400).json({ error: "Limit must be between 1 and 100" })
  }

  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
    return res.status(400).json({ error: "Page must be a positive integer" })
  }

  if (requestedLimit === undefined && requestedPage > 1) {
    return res
      .status(400)
      .json({ error: "Limit is required when requesting later pages" })
  }

  if (
    (minPrice !== undefined && (!Number.isFinite(minPrice) || minPrice < 0)) ||
    (maxPrice !== undefined && (!Number.isFinite(maxPrice) || maxPrice < 0)) ||
    (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice)
  ) {
    return res.status(400).json({ error: "Invalid price range" })
  }

  const sortOptions = {
    recent: { updatedAt: -1, createdAt: -1 },
    "price-low": { pricePerPerson: 1, updatedAt: -1 },
    "price-high": { pricePerPerson: -1, updatedAt: -1 },
  }

  if (!Object.hasOwn(sortOptions, sort)) {
    return res
      .status(400)
      .json({ error: "Sort must be recent, price-low, or price-high" })
  }

  const conditions = []
  const searchTerms = search.split(/\s+/).filter(Boolean)

  if (searchTerms.length) {
    conditions.push({
      $and: searchTerms.map((term) => {
        const pattern = escapeRegularExpression(term)
        return {
          $or: [
            { name: { $regex: pattern, $options: "i" } },
            { category: { $regex: pattern, $options: "i" } },
            { description: { $regex: pattern, $options: "i" } },
            { "menuItems.name": { $regex: pattern, $options: "i" } },
            { "menuItems.category": { $regex: pattern, $options: "i" } },
            { "menuItems.description": { $regex: pattern, $options: "i" } },
          ],
        }
      }),
    })
  }

  if (category) {
    conditions.push({
      category: {
        $regex: `^${escapeRegularExpression(category)}$`,
        $options: "i",
      },
    })
  }

  const priceRange = {}
  if (minPrice !== undefined) priceRange.$gte = minPrice
  if (maxPrice !== undefined) priceRange.$lte = maxPrice
  if (Object.keys(priceRange).length) {
    conditions.push({ pricePerPerson: priceRange })
  }

  const filter = conditions.length ? { $and: conditions } : {}
  const [total, facetResults] = await Promise.all([
    packageCollection.countDocuments(filter),
    packageCollection
      .aggregate([
        {
          $facet: {
            categories: [
              { $group: { _id: "$category", count: { $sum: 1 } } },
              { $sort: { _id: 1 } },
            ],
            prices: [
              {
                $group: {
                  _id: null,
                  min: { $min: "$pricePerPerson" },
                  max: { $max: "$pricePerPerson" },
                },
              },
            ],
          },
        },
      ])
      .toArray(),
  ])
  const totalPages = requestedLimit
    ? Math.max(1, Math.ceil(total / requestedLimit))
    : 1
  const page = Math.min(requestedPage, totalPages)
  let cursor = packageCollection
    .find(filter, { projection: { managerId: 0, demoBatchId: 0 } })
    .sort(sortOptions[sort])

  if (requestedLimit !== undefined) {
    cursor = cursor.skip((page - 1) * requestedLimit).limit(requestedLimit)
  }

  const documents = await cursor.toArray()
  const packages = documents.map(({ _id, ...managerPackage }) => ({
    ...managerPackage,
    id: _id.toString(),
  }))
  const facets = facetResults[0] ?? { categories: [], prices: [] }
  const priceBounds = facets.prices[0] ?? { min: null, max: null }

  return res.json({
    packages,
    pagination: {
      page,
      limit: requestedLimit ?? total,
      total,
      totalPages,
    },
    facets: {
      categories: facets.categories.map(({ _id, count }) => ({
        name: _id,
        count,
      })),
      minPrice: priceBounds.min,
      maxPrice: priceBounds.max,
    },
  })
})

router.get("/packages/:id", async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const packageDocument = await packageCollection.findOne(
    { _id: new ObjectId(req.params.id) },
    { projection: { managerId: 0, demoBatchId: 0 } }
  )

  if (!packageDocument) {
    return res.status(404).json({ error: "Package not found" })
  }

  const { _id, ...managerPackage } = packageDocument
  return res.json({
    package: { ...managerPackage, id: _id.toString() },
  })
})


export default router
