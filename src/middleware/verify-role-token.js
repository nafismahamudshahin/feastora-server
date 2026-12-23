import jwt from "jsonwebtoken"
import jwksRsa from "jwks-rsa"

const authOrigin = new URL(process.env.CLIENT_URL ?? "http://localhost:3000")
  .origin
const jwksClient = jwksRsa({
  jwksUri: `${authOrigin}/api/auth/jwks`,
  cache: true,
  rateLimit: true,
})

function getSigningKey(header, callback) {
  if (!header.kid) {
    return callback(new Error("JWT is missing its signing key ID"))
  }

  jwksClient.getSigningKey(header.kid, (error, key) => {
    if (error || !key) {
      return callback(error ?? new Error("JWT signing key was not found"))
    }

    callback(null, key.getPublicKey())
  })
}

export function verifyRoleToken(role) {
  return (req, res, next) => {
    const authorization = req.get("authorization")
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : ""

    if (!token) {
      return res.status(401).json({ error: "Authentication token required" })
    }

    jwt.verify(
      token,
      getSigningKey,
      {
        algorithms: ["ES256"],
        issuer: authOrigin,
        audience: authOrigin,
      },
      (error, payload) => {
        if (error || !payload || typeof payload === "string") {
          return res.status(401).json({ error: "Invalid or expired token" })
        }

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
      }
    )
  }
}
