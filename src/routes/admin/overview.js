import express from "express"

import { mongoDatabase } from "../../config/database.js"
import { verifyRoleToken } from "../../middleware/verify-role-token.js"

const router = express.Router()
const verifyAdminToken = verifyRoleToken("admin")

const userCollection = mongoDatabase.collection("user")
const packageCollection = mongoDatabase.collection("cateringPackages")
const bookingCollection = mongoDatabase.collection("bookings")

const RANGE_MONTHS = {
  "3m": 3,
  "6m": 6,
  "12m": 12,
}

const BOOKING_STATUS_ORDER = [
  "requested",
  "confirmed",
  "preparing",
  "in_progress",
  "completed",
  "cancelled",
]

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

function buildMonthSeries(monthCount, now = new Date()) {
  const months = []
  for (let offset = monthCount - 1; offset >= 0; offset -= 1) {
    const date = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)
    )
    months.push({
      key: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`,
      month: date.toLocaleString("en-US", { month: "short", timeZone: "UTC" }),
      year: date.getUTCFullYear(),
    })
  }
  return months
}

function monthKeyExpr(dateExpr) {
  return {
    $dateToString: {
      format: "%Y-%m",
      date: dateExpr,
      timezone: "UTC",
    },
  }
}

function safeDateExpr(fieldExpr) {
  return {
    $convert: {
      input: fieldExpr,
      to: "date",
      onError: null,
      onNull: null,
    },
  }
}

function calculatePercentChange(current, previous) {
  if (previous > 0) {
    return Math.round(((current - previous) / previous) * 1000) / 10
  }
  if (current > 0) return 100
  return 0
}

router.get("/", verifyAdminToken, async (req, res) => {
  const requestedRange =
    typeof req.query.range === "string" ? req.query.range.trim() : "6m"
  const range = Object.hasOwn(RANGE_MONTHS, requestedRange)
    ? requestedRange
    : "6m"
  const monthCount = RANGE_MONTHS[range]

  const now = new Date()
  const months = buildMonthSeries(monthCount, now)
  const rangeStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (monthCount - 1), 1)
  )
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)

  const [userFacetResult, packageFacetResult, bookingFacetResult] =
    await Promise.all([
      userCollection
        .aggregate([
          {
            $facet: {
              roles: [{ $group: { _id: "$role", count: { $sum: 1 } } }],
              recentCustomers: [
                {
                  $match: {
                    role: "customer",
                    createdAt: { $gte: thirtyDaysAgo },
                  },
                },
                { $count: "count" },
              ],
            },
          },
        ])
        .toArray(),
      packageCollection
        .aggregate([
          {
            $facet: {
              total: [{ $count: "count" }],
              categories: [
                {
                  $match: {
                    category: { $type: "string", $ne: "" },
                  },
                },
                { $group: { _id: { $toLower: "$category" } } },
                { $count: "count" },
              ],
            },
          },
        ])
        .toArray(),
      bookingCollection
        .aggregate([
          {
            $addFields: {
              _amountPaisa: { $ifNull: ["$totalAmountInPaisa", 0] },
              _effectivePaidDate: safeDateExpr({
                $ifNull: [
                  "$payment.paidAt",
                  { $ifNull: ["$payment.confirmedAt", "$updatedAt"] },
                ],
              }),
              _effectiveCreatedDate: safeDateExpr({
                $ifNull: ["$createdAt", "$updatedAt"],
              }),
            },
          },
          {
            $facet: {
              totals: [
                {
                  $group: {
                    _id: null,
                    bookings: { $sum: 1 },
                    completedEvents: {
                      $sum: {
                        $cond: [{ $eq: ["$status", "completed"] }, 1, 0],
                      },
                    },
                    cancelledBookings: {
                      $sum: {
                        $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0],
                      },
                    },
                    activeBookings: {
                      $sum: {
                        $cond: [
                          {
                            $in: [
                              "$status",
                              [
                                "requested",
                                "confirmed",
                                "preparing",
                                "in_progress",
                              ],
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    paidBookings: {
                      $sum: {
                        $cond: [{ $eq: ["$payment.status", "paid"] }, 1, 0],
                      },
                    },
                    revenuePaisa: {
                      $sum: {
                        $cond: [
                          { $eq: ["$payment.status", "paid"] },
                          "$_amountPaisa",
                          0,
                        ],
                      },
                    },
                    pendingCollectionCount: {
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
                          1,
                          0,
                        ],
                      },
                    },
                    pendingCollectionPaisa: {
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
                          "$_amountPaisa",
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
              ],
              monthlyRevenue: [
                {
                  $match: {
                    "payment.status": "paid",
                    _effectivePaidDate: { $gte: rangeStart },
                  },
                },
                {
                  $group: {
                    _id: monthKeyExpr("$_effectivePaidDate"),
                    revenuePaisa: { $sum: "$_amountPaisa" },
                    paidCount: { $sum: 1 },
                  },
                },
              ],
              monthlyBookings: [
                {
                  $match: {
                    _effectiveCreatedDate: { $gte: rangeStart },
                  },
                },
                {
                  $group: {
                    _id: monthKeyExpr("$_effectiveCreatedDate"),
                    bookings: { $sum: 1 },
                  },
                },
              ],
              statusBreakdown: [
                {
                  $group: {
                    _id: "$status",
                    count: { $sum: 1 },
                  },
                },
              ],
              paymentMethods: [
                {
                  $match: {
                    "payment.status": "paid",
                  },
                },
                {
                  $group: {
                    _id: { $ifNull: ["$payment.method", "other"] },
                    count: { $sum: 1 },
                    revenuePaisa: { $sum: "$_amountPaisa" },
                  },
                },
                { $sort: { revenuePaisa: -1 } },
              ],
              popularPackages: [
                {
                  $match: {
                    status: { $ne: "cancelled" },
                  },
                },
                {
                  $group: {
                    _id: "$packageId",
                    name: { $first: "$package.name" },
                    category: { $first: "$package.category" },
                    bookings: { $sum: 1 },
                    revenuePaisa: { $sum: "$_amountPaisa" },
                  },
                },
                { $sort: { bookings: -1, revenuePaisa: -1 } },
                { $limit: 5 },
              ],
              recentTransactions: [
                { $sort: { updatedAt: -1 } },
                { $limit: 8 },
                {
                  $project: {
                    _id: 1,
                    status: 1,
                    guestCount: 1,
                    eventDate: 1,
                    updatedAt: 1,
                    createdAt: 1,
                    totalAmountInPaisa: "$_amountPaisa",
                    "customer.name": 1,
                    "package.name": 1,
                    "package.category": 1,
                    "payment.status": 1,
                    "payment.method": 1,
                  },
                },
              ],
            },
          },
        ])
        .toArray(),
    ])

  const userFacet = userFacetResult[0] ?? {}
  const roleCounts = new Map(
    (userFacet.roles ?? []).map((item) => [item._id, item.count])
  )
  const customers = roleCounts.get("customer") ?? 0
  const managers = roleCounts.get("manager") ?? 0
  const newCustomers30d = userFacet.recentCustomers?.[0]?.count ?? 0

  const packageFacet = packageFacetResult[0] ?? {}
  const packages = packageFacet.total?.[0]?.count ?? 0
  const categories = packageFacet.categories?.[0]?.count ?? 0

  const bookingFacet = bookingFacetResult[0] ?? {}
  const totals = bookingFacet.totals?.[0] ?? {
    bookings: 0,
    completedEvents: 0,
    cancelledBookings: 0,
    activeBookings: 0,
    paidBookings: 0,
    revenuePaisa: 0,
    pendingCollectionCount: 0,
    pendingCollectionPaisa: 0,
    manualPendingCount: 0,
  }

  const revenueReceivedBdt = Math.round((totals.revenuePaisa ?? 0) / 100)
  const pendingCollectionBdt = Math.round(
    (totals.pendingCollectionPaisa ?? 0) / 100
  )
  const averageBookingValueBdt =
    totals.paidBookings > 0
      ? Math.round(totals.revenuePaisa / 100 / totals.paidBookings)
      : 0
  const completionRate =
    totals.bookings > 0
      ? Math.round((totals.completedEvents / totals.bookings) * 1000) / 10
      : 0

  const revenueByMonth = new Map(
    (bookingFacet.monthlyRevenue ?? []).map((item) => [
      item._id,
      Math.round((item.revenuePaisa ?? 0) / 100),
    ])
  )
  const bookingsByMonth = new Map(
    (bookingFacet.monthlyBookings ?? []).map((item) => [item._id, item.bookings])
  )

  const monthlyRevenue = months.map(({ key, month, year }) => ({
    month,
    label: range === "12m" ? `${month} '${String(year).slice(-2)}` : month,
    revenue: revenueByMonth.get(key) ?? 0,
    bookings: bookingsByMonth.get(key) ?? 0,
  }))

  const lastMonthRevenue = monthlyRevenue.at(-1)?.revenue ?? 0
  const previousMonthRevenue = monthlyRevenue.at(-2)?.revenue ?? 0
  const revenueChangePercent = calculatePercentChange(
    lastMonthRevenue,
    previousMonthRevenue
  )

  const lastMonthBookings = monthlyRevenue.at(-1)?.bookings ?? 0
  const previousMonthBookings = monthlyRevenue.at(-2)?.bookings ?? 0
  const bookingsChangePercent = calculatePercentChange(
    lastMonthBookings,
    previousMonthBookings
  )

  const statusMap = new Map(
    (bookingFacet.statusBreakdown ?? []).map((item) => [item._id, item.count])
  )
  const statusBreakdown = BOOKING_STATUS_ORDER.map((status) => ({
    status,
    count: statusMap.get(status) ?? 0,
  })).filter((item) => item.count > 0 || totals.bookings === 0)

  const paymentMethods = (bookingFacet.paymentMethods ?? []).map((item) => ({
    method: typeof item._id === "string" ? item._id : "other",
    count: item.count ?? 0,
    amountBdt: Math.round((item.revenuePaisa ?? 0) / 100),
  }))

  const popularPackages = (bookingFacet.popularPackages ?? []).map((item) => ({
    id: item._id?.toString() ?? "",
    name: item.name ?? "Catering package",
    category: item.category ?? "Catering",
    bookings: item.bookings ?? 0,
    revenueBdt: Math.round((item.revenuePaisa ?? 0) / 100),
  }))

  const transactions = (bookingFacet.recentTransactions ?? []).map((booking) => {
    const rawDate = booking.updatedAt ?? booking.createdAt ?? null
    return {
      id: `TXN-${booking._id.toString().slice(-8).toUpperCase()}`,
      customer: booking.customer?.name ?? "Customer",
      caterer: booking.package?.name ?? "Catering package",
      category: booking.package?.category ?? "",
      method: booking.payment?.method ?? "Unselected",
      amountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
      guestCount: booking.guestCount ?? null,
      status: formatTransactionStatus(booking),
      updatedAt:
        rawDate instanceof Date
          ? rawDate.toISOString()
          : typeof rawDate === "string"
            ? rawDate
            : null,
    }
  })

  return res.json({
    range,
    generatedAt: now.toISOString(),
    stats: {
      customers,
      newCustomers30d,
      managers,
      packages,
      categories,
      bookings: totals.bookings,
      activeBookings: totals.activeBookings,
      cancelledBookings: totals.cancelledBookings,
      completedEvents: totals.completedEvents,
      completionRate,
      paidBookings: totals.paidBookings,
      revenueReceivedBdt,
      averageBookingValueBdt,
      pendingCollectionCount: totals.pendingCollectionCount,
      pendingCollectionBdt,
      manualPendingCount: totals.manualPendingCount,
      revenueChangePercent,
      bookingsChangePercent,
    },
    monthlyRevenue,
    statusBreakdown,
    paymentMethods,
    popularPackages,
    transactions,
  })
})

export default router
