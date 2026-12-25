import express from "express"

import { mongoDatabase } from "../../config/database.js"
import { verifyManagerToken } from "../../middleware/verify-manager-token.js"
import {
  getManagerSuspensionStatus,
  parseDate,
} from "../../services/manager-suspension.js"

const router = express.Router()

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

function toIsoString(value) {
  const parsed = parseDate(value)
  return parsed ? parsed.toISOString() : null
}

router.get("/", verifyManagerToken, async (req, res) => {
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

  const [suspension, managerPackages, bookingFacetResult] = await Promise.all([
    getManagerSuspensionStatus(req.managerId, now),
    packageCollection
      .find(
        { managerId: req.managerId },
        {
          projection: {
            name: 1,
            category: 1,
            pricePerPerson: 1,
            minimumGuests: 1,
            imageUrl: 1,
            adminHidden: 1,
            updatedAt: 1,
            createdAt: 1,
          },
        }
      )
      .toArray(),
    bookingCollection
      .aggregate([
        { $match: { managerId: req.managerId } },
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
            _effectiveEventDate: safeDateExpr("$eventDate"),
          },
        },
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  totalBookings: { $sum: 1 },
                  pendingRequests: {
                    $sum: { $cond: [{ $eq: ["$status", "requested"] }, 1, 0] },
                  },
                  upcomingEvents: {
                    $sum: {
                      $cond: [
                        {
                          $in: ["$status", ["confirmed", "preparing", "in_progress"]],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                  completedEvents: {
                    $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
                  },
                  cancelledBookings: {
                    $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] },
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
                  pendingCollectionPaisa: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "completed"] },
                            {
                              $in: [
                                "$payment.status",
                                ["due", "manual_pending", "checkout_pending"],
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
                  totalGuestsServed: {
                    $sum: {
                      $cond: [
                        { $ne: ["$status", "cancelled"] },
                        { $ifNull: ["$guestCount", 0] },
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
            packageStats: [
              {
                $match: {
                  status: { $ne: "cancelled" },
                },
              },
              {
                $group: {
                  _id: "$packageId",
                  bookings: { $sum: 1 },
                  revenuePaisa: {
                    $sum: {
                      $cond: [
                        { $eq: ["$payment.status", "paid"] },
                        "$_amountPaisa",
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            pendingActions: [
              {
                $match: {
                  $or: [
                    { status: "requested" },
                    {
                      status: "completed",
                      "payment.status": "manual_pending",
                    },
                  ],
                },
              },
              { $sort: { updatedAt: -1, createdAt: -1 } },
              { $limit: 5 },
              {
                $project: {
                  _id: 1,
                  status: 1,
                  eventDate: 1,
                  eventLocation: 1,
                  guestCount: 1,
                  totalAmountInPaisa: "$_amountPaisa",
                  "customer.name": 1,
                  "customer.phoneNumber": 1,
                  "package.name": 1,
                  "package.category": 1,
                  "payment.status": 1,
                  "payment.method": 1,
                  createdAt: 1,
                },
              },
            ],
            upcomingSchedule: [
              {
                $match: {
                  status: { $in: ["confirmed", "preparing", "in_progress"] },
                },
              },
              { $sort: { _effectiveEventDate: 1, eventDate: 1 } },
              { $limit: 4 },
              {
                $project: {
                  _id: 1,
                  status: 1,
                  eventDate: 1,
                  eventLocation: 1,
                  guestCount: 1,
                  totalAmountInPaisa: "$_amountPaisa",
                  "customer.name": 1,
                  "package.name": 1,
                  "package.category": 1,
                },
              },
            ],
          },
        },
      ])
      .toArray(),
  ])

  const facet = bookingFacetResult[0] ?? {}
  const totals = facet.totals?.[0] ?? {
    totalBookings: 0,
    pendingRequests: 0,
    upcomingEvents: 0,
    completedEvents: 0,
    cancelledBookings: 0,
    paidBookings: 0,
    revenuePaisa: 0,
    pendingCollectionPaisa: 0,
    manualPendingCount: 0,
    totalGuestsServed: 0,
  }

  const revenueReceivedBdt = Math.round((totals.revenuePaisa ?? 0) / 100)
  const pendingCollectionBdt = Math.round(
    (totals.pendingCollectionPaisa ?? 0) / 100
  )
  const completionRate =
    totals.totalBookings > 0
      ? Math.round((totals.completedEvents / totals.totalBookings) * 1000) / 10
      : 0

  const revenueByMonth = new Map(
    (facet.monthlyRevenue ?? []).map((item) => [
      item._id,
      Math.round((item.revenuePaisa ?? 0) / 100),
    ])
  )
  const bookingsByMonth = new Map(
    (facet.monthlyBookings ?? []).map((item) => [item._id, item.bookings])
  )

  const monthlyTrend = months.map(({ key, month, year }) => ({
    month,
    label: range === "12m" ? `${month} '${String(year).slice(-2)}` : month,
    revenue: revenueByMonth.get(key) ?? 0,
    bookings: bookingsByMonth.get(key) ?? 0,
  }))

  const lastMonthRevenue = monthlyTrend.at(-1)?.revenue ?? 0
  const previousMonthRevenue = monthlyTrend.at(-2)?.revenue ?? 0
  const lastMonthBookings = monthlyTrend.at(-1)?.bookings ?? 0
  const previousMonthBookings = monthlyTrend.at(-2)?.bookings ?? 0

  const statusMap = new Map(
    (facet.statusBreakdown ?? []).map((item) => [item._id, item.count])
  )
  const statusBreakdown = BOOKING_STATUS_ORDER.map((status) => ({
    status,
    count: statusMap.get(status) ?? 0,
  })).filter((item) => item.count > 0 || totals.totalBookings === 0)

  const pkgStatsMap = new Map(
    (facet.packageStats ?? []).map((item) => [item._id, item])
  )

  let hiddenPackages = 0
  const topPackages = managerPackages
    .map((pkg) => {
      const id = pkg._id.toString()
      const adminHidden = pkg.adminHidden === true
      const isHidden = adminHidden || suspension.active
      if (isHidden) hiddenPackages += 1
      const stat = pkgStatsMap.get(id)
      return {
        id,
        name: pkg.name ?? "Catering package",
        category: pkg.category ?? "Catering",
        imageUrl: typeof pkg.imageUrl === "string" ? pkg.imageUrl : null,
        pricePerPerson: Number(pkg.pricePerPerson) || 0,
        minimumGuests: Number(pkg.minimumGuests) || 1,
        bookingCount: stat?.bookings ?? 0,
        revenueBdt: Math.round((stat?.revenuePaisa ?? 0) / 100),
        adminHidden,
        isHidden,
      }
    })
    .sort((a, b) => b.bookingCount - a.bookingCount || b.revenueBdt - a.revenueBdt)
    .slice(0, 5)

  const pendingActions = (facet.pendingActions ?? []).map((booking) => ({
    id: booking._id.toString(),
    actionType:
      booking.status === "completed" &&
      booking.payment?.status === "manual_pending"
        ? "manual_payment"
        : "booking_request",
    status: booking.status ?? "requested",
    customerName: booking.customer?.name ?? "Customer",
    customerPhone: booking.customer?.phoneNumber ?? "",
    packageName: booking.package?.name ?? "Catering package",
    packageCategory: booking.package?.category ?? "",
    eventDate: toIsoString(booking.eventDate),
    eventLocation: booking.eventLocation ?? "",
    guestCount: Number(booking.guestCount) || 0,
    amountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
  }))

  const upcomingSchedule = (facet.upcomingSchedule ?? []).map((booking) => ({
    id: booking._id.toString(),
    status: booking.status ?? "confirmed",
    customerName: booking.customer?.name ?? "Customer",
    packageName: booking.package?.name ?? "Catering package",
    packageCategory: booking.package?.category ?? "",
    eventDate: toIsoString(booking.eventDate),
    eventLocation: booking.eventLocation ?? "",
    guestCount: Number(booking.guestCount) || 0,
    amountBdt: Math.round((booking.totalAmountInPaisa ?? 0) / 100),
  }))

  return res.json({
    range,
    generatedAt: now.toISOString(),
    suspension,
    stats: {
      totalPackages: managerPackages.length,
      visiblePackages: managerPackages.length - hiddenPackages,
      hiddenPackages,
      totalBookings: totals.totalBookings,
      pendingRequests: totals.pendingRequests,
      upcomingEvents: totals.upcomingEvents,
      completedEvents: totals.completedEvents,
      cancelledBookings: totals.cancelledBookings,
      completionRate,
      paidBookings: totals.paidBookings,
      revenueReceivedBdt,
      pendingCollectionBdt,
      manualPendingCount: totals.manualPendingCount,
      totalGuestsServed: totals.totalGuestsServed,
      revenueChangePercent: calculatePercentChange(
        lastMonthRevenue,
        previousMonthRevenue
      ),
      bookingsChangePercent: calculatePercentChange(
        lastMonthBookings,
        previousMonthBookings
      ),
    },
    monthlyTrend,
    statusBreakdown,
    topPackages,
    pendingActions,
    upcomingSchedule,
  })
})

export default router
