import { createRemoteJWKSet, jwtVerify } from "jose"

const rawOrigin = (
  process.env.CLIENT_URL ||
  process.env.BETTER_AUTH_URL ||
  "http://localhost:3000"
).trim()

let authOrigin
try {
  authOrigin = new URL(rawOrigin).origin
} catch {
  throw new Error(
    "CLIENT_URL (or BETTER_AUTH_URL) must be a valid HTTP(S) origin"
  )
}

const jwks = createRemoteJWKSet(new URL(`${authOrigin}/api/auth/jwks`), {
  timeoutDuration: 8000,
  cooldownDuration: 30000,
})

export function verifyRoleToken(role) {
  return async (req, res, next) => {
    const authorization = req.get("authorization")
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : ""

    if (!token) {
      return res.status(401).json({ error: "Authentication token required" })
    }

    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ["ES256"],
        issuer: authOrigin,
        audience: authOrigin,
      })

      if (payload.role !== role) {
        return res.status(403).json({ error: `${role} access required` })
      }

      if (typeof payload.sub !== "string") {
        return res.status(401).json({ error: "Invalid token subject" })
      }

      req.authenticatedUserId = payload.sub
      if (role === "manager") req.managerId = payload.sub
      if (role === "customer") req.customerId = payload.sub
      next()
    } catch (error) {
      console.error("Token verification failed:", error)
      return res.status(401).json({ error: "Invalid or expired token" })
    }
  }
}
