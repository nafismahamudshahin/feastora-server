import { fromNodeHeaders } from "better-auth/node"

import { auth } from "../auth/index.js"

export async function requireAuth(req, res, next) {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    })

    if (!session) {
      res.status(401).json({ error: "Authentication required" })
      return
    }

    req.authSession = session
    next()
  } catch (error) {
    next(error)
  }
}

export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    const role = req.authSession?.user?.role

    if (!role || !allowedRoles.includes(role)) {
      res.status(403).json({ error: "Insufficient permissions" })
      return
    }

    next()
  }
}
