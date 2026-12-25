import { ObjectId } from "mongodb"

import { mongoDatabase } from "../config/database.js"

const userCollection = mongoDatabase.collection("user")
const packageCollection = mongoDatabase.collection("cateringPackages")

const DAY_MS = 24 * 60 * 60 * 1000

export function parseDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return null
}

export function isManagerSuspensionActive(userDoc, now = new Date()) {
  const suspension = userDoc?.suspension
  if (!suspension || suspension.active !== true) return false
  if (suspension.type === "lifetime") return true

  const until = parseDate(suspension.until)
  return Boolean(until && until.getTime() > now.getTime())
}

export function serializeSuspension(userDoc, now = new Date()) {
  const suspension = userDoc?.suspension
  if (!isManagerSuspensionActive(userDoc, now)) {
    return {
      active: false,
      type: null,
      days: null,
      suspendedAt: null,
      until: null,
      reason: "",
      remainingDays: null,
    }
  }

  const isLifetime = suspension.type === "lifetime"
  const suspendedAt = parseDate(suspension.suspendedAt)
  const until = isLifetime ? null : parseDate(suspension.until)
  const remainingDays =
    until !== null
      ? Math.max(1, Math.ceil((until.getTime() - now.getTime()) / DAY_MS))
      : null

  return {
    active: true,
    type: isLifetime ? "lifetime" : "temporary",
    days:
      !isLifetime && typeof suspension.days === "number"
        ? suspension.days
        : null,
    suspendedAt: suspendedAt ? suspendedAt.toISOString() : null,
    until: until ? until.toISOString() : null,
    reason: typeof suspension.reason === "string" ? suspension.reason : "",
    remainingDays,
  }
}

export function buildManagerIdMatchValues(rawIds) {
  const values = []
  const seen = new Set()

  for (const rawId of rawIds) {
    const normalized =
      typeof rawId === "string"
        ? rawId.trim()
        : rawId instanceof ObjectId
          ? rawId.toString()
          : ""
    if (!normalized) continue

    if (!seen.has(`s:${normalized}`)) {
      seen.add(`s:${normalized}`)
      values.push(normalized)
    }

    if (ObjectId.isValid(normalized) && !seen.has(`o:${normalized}`)) {
      seen.add(`o:${normalized}`)
      values.push(new ObjectId(normalized))
    }
  }

  return values
}

export async function syncManagerPackagesSuspension(
  managerIdKeys,
  suspension,
  now = new Date()
) {
  const matchValues = buildManagerIdMatchValues(managerIdKeys)
  if (!matchValues.length) return { matchedCount: 0, modifiedCount: 0 }

  if (!suspension || suspension.active !== true) {
    return packageCollection.updateMany(
      { managerId: { $in: matchValues } },
      {
        $unset: {
          managerSuspended: "",
          managerSuspendedType: "",
          managerSuspendedAt: "",
          managerSuspendedUntil: "",
        },
      }
    )
  }

  const isLifetime = suspension.type === "lifetime"
  const suspendedAt = parseDate(suspension.suspendedAt) ?? now
  const until = isLifetime ? null : parseDate(suspension.until)

  return packageCollection.updateMany(
    { managerId: { $in: matchValues } },
    {
      $set: {
        managerSuspended: true,
        managerSuspendedType: isLifetime ? "lifetime" : "temporary",
        managerSuspendedAt: suspendedAt,
        managerSuspendedUntil: until,
      },
    }
  )
}

export async function getSuspendedManagerIds(now = new Date()) {
  const suspendedManagers = await userCollection
    .find(
      {
        "suspension.active": true,
      },
      { projection: { _id: 1, id: 1, suspension: 1 } }
    )
    .toArray()

  const ids = new Set()
  const expiredManagerIds = new Set()

  for (const manager of suspendedManagers) {
    const keys = []
    if (typeof manager.id === "string" && manager.id.trim()) {
      keys.push(manager.id.trim())
    }
    if (manager._id !== undefined && manager._id !== null) {
      keys.push(manager._id.toString())
    }

    if (isManagerSuspensionActive(manager, now)) {
      for (const key of keys) ids.add(key)
    } else {
      for (const key of keys) expiredManagerIds.add(key)
    }
  }

  // Keep denormalized package flags clean once a temporary suspension expires.
  if (expiredManagerIds.size) {
    const expiredMatchValues = buildManagerIdMatchValues([...expiredManagerIds])
    if (expiredMatchValues.length) {
      await packageCollection.updateMany(
        { managerId: { $in: expiredMatchValues }, managerSuspended: true },
        {
          $unset: {
            managerSuspended: "",
            managerSuspendedType: "",
            managerSuspendedAt: "",
            managerSuspendedUntil: "",
          },
        }
      )
    }
  }

  return [...ids]
}

export async function getPackageVisibilityCondition(now = new Date()) {
  const suspendedIds = await getSuspendedManagerIds(now)
  const matchValues = buildManagerIdMatchValues(suspendedIds)

  const conditions = [
    { adminHidden: { $ne: true } },
    {
      $or: [
        { managerSuspended: { $ne: true } },
        {
          managerSuspendedType: "temporary",
          managerSuspendedUntil: { $lte: now },
        },
      ],
    },
  ]

  if (matchValues.length) {
    conditions.push({ managerId: { $nin: matchValues } })
  }

  return { $and: conditions }
}

export async function getManagerSuspensionStatus(managerId, now = new Date()) {
  const normalized =
    typeof managerId === "string"
      ? managerId.trim()
      : managerId instanceof ObjectId
        ? managerId.toString()
        : ""
  if (!normalized) {
    return serializeSuspension(null, now)
  }

  const alternatives = [{ _id: normalized }, { id: normalized }]
  if (ObjectId.isValid(normalized)) {
    alternatives.unshift({ _id: new ObjectId(normalized) })
  }

  const manager = await userCollection.findOne(
    { $or: alternatives },
    { projection: { suspension: 1 } }
  )

  return serializeSuspension(manager, now)
}

export async function isManagerCurrentlySuspended(managerId, now = new Date()) {
  const status = await getManagerSuspensionStatus(managerId, now)
  return status.active
}

export async function isPackageCurrentlyHidden(pkg, now = new Date()) {
  if (!pkg) return true
  if (pkg.adminHidden === true) return true

  if (pkg.managerSuspended === true) {
    if (pkg.managerSuspendedType === "lifetime") return true
    const until = parseDate(pkg.managerSuspendedUntil)
    if (!until || until.getTime() > now.getTime()) return true
  }

  return isManagerCurrentlySuspended(pkg.managerId, now)
}

export const PUBLIC_PACKAGE_HIDDEN_FIELDS = {
  managerId: 0,
  demoBatchId: 0,
  adminHidden: 0,
  adminHiddenAt: 0,
  adminHiddenBy: 0,
  adminHiddenReason: 0,
  managerSuspended: 0,
  managerSuspendedType: 0,
  managerSuspendedAt: 0,
  managerSuspendedUntil: 0,
}
