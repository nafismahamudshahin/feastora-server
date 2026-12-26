import express from "express"
import { ObjectId } from "mongodb"

import { mongoDatabase } from "../../config/database.js"
import {
  PUBLIC_PACKAGE_HIDDEN_FIELDS,
  getPackageVisibilityCondition,
  isPackageCurrentlyHidden,
} from "../../services/manager-suspension.js"

const router = express.Router()
const packageCollection = mongoDatabase.collection("cateringPackages")
const reviewCollection = mongoDatabase.collection("reviews")
const userCollection = mongoDatabase.collection("user")

const CATEGORY_ALIASES = {
  wedding: "wedding",
  weddings: "wedding",
  "wedding catering": "wedding",
  birthday: "birthday",
  birthdays: "birthday",
  "birthday catering": "birthday",
  "birthday party catering": "birthday",
  corporate: "corporate",
  "corporate catering": "corporate",
  outdoor: "outdoor",
  "outdoor catering": "outdoor",
  "outdoor event catering": "outdoor",
  family: "family",
  "family gathering": "family",
  "family event catering": "family",
  "family gathering catering": "family",
}

function buildCategoryFilter(category) {
  const stem = CATEGORY_ALIASES[category.toLowerCase()]
  if (stem) {
    return {
      category: {
        $regex: escapeRegularExpression(stem),
        $options: "i",
      },
    }
  }
  return {
    category: {
      $regex: `^${escapeRegularExpression(category)}$`,
      $options: "i",
    },
  }
}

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

  const visibilityCondition = await getPackageVisibilityCondition()
  const conditions = [visibilityCondition]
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
    conditions.push(buildCategoryFilter(category))
  }

  const priceRange = {}
  if (minPrice !== undefined) priceRange.$gte = minPrice
  if (maxPrice !== undefined) priceRange.$lte = maxPrice
  if (Object.keys(priceRange).length) {
    conditions.push({ pricePerPerson: priceRange })
  }

  const filter = conditions.length ? { $and: conditions } : {}
  const facetPipeline = [
    { $match: visibilityCondition },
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
  ]
  const [total, facetResults] = await Promise.all([
    packageCollection.countDocuments(filter),
    packageCollection.aggregate(facetPipeline).toArray(),
  ])
  const totalPages = requestedLimit
    ? Math.max(1, Math.ceil(total / requestedLimit))
    : 1
  const page = Math.min(requestedPage, totalPages)
  let cursor = packageCollection
    .find(filter, { projection: PUBLIC_PACKAGE_HIDDEN_FIELDS })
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
    { projection: { demoBatchId: 0 } }
  )

  if (!packageDocument || (await isPackageCurrentlyHidden(packageDocument))) {
    return res.status(404).json({ error: "Package not found" })
  }

  const {
    _id,
    managerId,
    adminHidden: _ignoredHidden,
    adminHiddenAt: _ignoredHiddenAt,
    adminHiddenBy: _ignoredHiddenBy,
    adminHiddenReason: _ignoredHiddenReason,
    managerSuspended: _ignoredManagerSuspended,
    managerSuspendedType: _ignoredManagerSuspendedType,
    managerSuspendedAt: _ignoredManagerSuspendedAt,
    managerSuspendedUntil: _ignoredManagerSuspendedUntil,
    ...managerPackage
  } = packageDocument

  let managerInfo = null
  const rawManagerId =
    typeof managerId === "string"
      ? managerId.trim()
      : managerId instanceof ObjectId
        ? managerId.toString()
        : ""

  if (rawManagerId) {
    const alternatives = [{ _id: rawManagerId }, { id: rawManagerId }]
    if (ObjectId.isValid(rawManagerId)) {
      alternatives.unshift({ _id: new ObjectId(rawManagerId) })
    }
    const managerDoc = await userCollection.findOne(
      { $or: alternatives },
      {
        projection: {
          name: 1,
          image: 1,
          location: 1,
          bio: 1,
          phoneNumber: 1,
          businessName: 1,
          businessAddress: 1,
        },
      }
    )
    if (managerDoc) {
      const displayName =
        typeof managerDoc.businessName === "string" &&
        managerDoc.businessName.trim()
          ? managerDoc.businessName.trim()
          : typeof managerDoc.name === "string" && managerDoc.name.trim()
            ? managerDoc.name.trim()
            : "Feastora Catering Partner"
      const displayLocation =
        typeof managerDoc.businessAddress === "string" &&
        managerDoc.businessAddress.trim()
          ? managerDoc.businessAddress.trim()
          : typeof managerDoc.location === "string" &&
              managerDoc.location.trim()
            ? managerDoc.location.trim()
            : null
      managerInfo = {
        name: displayName,
        image:
          typeof managerDoc.image === "string" && managerDoc.image.trim()
            ? managerDoc.image.trim()
            : null,
        location: displayLocation,
        bio:
          typeof managerDoc.bio === "string" && managerDoc.bio.trim()
            ? managerDoc.bio.trim()
            : null,
        phoneNumber:
          typeof managerDoc.phoneNumber === "string" &&
          managerDoc.phoneNumber.trim()
            ? managerDoc.phoneNumber.trim()
            : null,
      }
    }
  }

  return res.json({
    package: {
      ...managerPackage,
      id: _id.toString(),
      ...(managerInfo ? { manager: managerInfo } : {}),
    },
  })
})

router.get("/reviews/company", async (_req, res) => {
  return res.json(await getPublicReviews({ type: "company" }))
})

router.get("/reviews/packages/:id", async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid package ID" })
  }

  const packageDocument = await packageCollection.findOne(
    { _id: new ObjectId(req.params.id) },
    {
      projection: {
        managerId: 1,
        adminHidden: 1,
        managerSuspended: 1,
        managerSuspendedType: 1,
        managerSuspendedUntil: 1,
      },
    }
  )
  if (!packageDocument || (await isPackageCurrentlyHidden(packageDocument))) {
    return res.json({ reviews: [], reviewCount: 0, averageRating: 0 })
  }

  return res.json(
    await getPublicReviews({
      type: "package",
      packageId: new ObjectId(req.params.id).toString(),
    }),
  )
})

async function getPublicReviews(filter) {
  const [documents, summaries] = await Promise.all([
    reviewCollection
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray(),
    reviewCollection
      .aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            reviewCount: { $sum: 1 },
            averageRating: { $avg: "$rating" },
          },
        },
      ])
      .toArray(),
  ])
  const customerIds = [...new Set(documents.map((review) => review.customerId))]
  const userConditions = customerIds.flatMap((id) => [
    { _id: id },
    { id },
    ...(ObjectId.isValid(id) ? [{ _id: new ObjectId(id) }] : []),
  ])
  const users = userConditions.length
    ? await userCollection
        .find(
          { $or: userConditions },
          { projection: { id: 1, name: 1, image: 1 } },
        )
        .toArray()
    : []
  const usersById = new Map(
    users.flatMap((user) => {
      const ids = [user.id, user._id?.toString()].filter(Boolean)
      return ids.map((id) => [id, user])
    }),
  )
  const summary = summaries[0]

  return {
    reviews: documents.map((review) => {
      const author = usersById.get(review.customerId)
      return {
        id: review._id.toString(),
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        author: {
          name: author?.name || "Feastora customer",
          image: author?.image || null,
        },
      }
    }),
    reviewCount: summary?.reviewCount ?? 0,
    averageRating: summary ? Math.round(summary.averageRating * 10) / 10 : 0,
  }
}

function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export default router