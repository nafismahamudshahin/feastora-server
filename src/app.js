import "dotenv/config"

import cors from "cors"
import express from "express"
import rateLimit from "express-rate-limit"
import helmet from "helmet"
import morgan from "morgan"

import { mongoDatabase } from "./config/database.js"
import adminRoutes from "./routes/admin/admin.js"
import adminManagersRoutes from "./routes/admin/managers.js"
import adminOverviewRoutes from "./routes/admin/overview.js"
import aiAssistantRoutes from "./routes/ai/assistant.js"
import customerRoutes from "./routes/customer/customer.js"
import savedPackagesRoutes from "./routes/customer/saved-packages.js"
import managerRoutes from "./routes/manager/manager.js"
import managerBookingRoutes from "./routes/manager/bookings.js"
import managerOverviewRoutes from "./routes/manager/overview.js"
import paymentRoutes from "./routes/payments/payments.js"
import publicApiRoutes from "./routes/public/publicapi.js"
import sharedApiRoutes from "./routes/shared/sharedapi.js"

const app = express()
const isProduction = process.env.NODE_ENV === "production"

function buildAllowedOrigins() {
  const candidates = [
    process.env.CLIENT_URL,
    process.env.BETTER_AUTH_URL,
    ...(process.env.ALLOWED_ORIGINS ?? "").split(","),
    ...(!isProduction ? ["http://localhost:3000", "http://127.0.0.1:3000"] : []),
  ]
  const origins = new Set()

  for (const raw of candidates) {
    if (typeof raw !== "string") continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin)
      }
    } catch {
      console.warn(`Ignoring invalid CORS origin entry: ${trimmed}`)
    }
  }

  return origins
}

const allowedOrigins = buildAllowedOrigins()

app.disable("x-powered-by")
app.set("trust proxy", 1)

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
)
app.use(morgan(isProduction ? "combined" : "dev"))
app.use(
  cors({
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    origin(origin, callback) {
      // Allow server-to-server calls, webhooks, health checks, and same-origin proxies.
      if (!origin) return callback(null, true)
      if (allowedOrigins.has(origin)) return callback(null, true)
      return callback(null, false)
    },
  })
)

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 300 : 1000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) =>
    req.path === "/health" || req.path.startsWith("/payments/"),
  message: { error: "Too many requests. Please try again shortly." },
})

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 20 : 100,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many AI requests. Please wait a minute and retry." },
})

app.use("/api", apiLimiter)
app.use("/api/payments", paymentRoutes)
app.use(express.json({ limit: "1mb" }))

app.get("/", (_req, res) => {
  res.json({ status: "ok", service: "Feastora API" })
})

app.get("/api/health", async (_req, res) => {
  try {
    await mongoDatabase.command({ ping: 1 })
    return res.json({ status: "ok", database: "connected" })
  } catch (error) {
    console.error("Feastora health check failed:", error)
    return res.status(503).json({
      status: "error",
      database: "disconnected",
      ...(isProduction
        ? {}
        : { error: error instanceof Error ? error.message : String(error) }),
    })
  }
})

app.use("/api/admin/managers", adminManagersRoutes)
app.use("/api/admin/overview", adminOverviewRoutes)
app.use("/api/admin", adminRoutes)
app.use("/api/ai/assistant", aiLimiter, aiAssistantRoutes)
app.use("/api", publicApiRoutes)
app.use("/api/manager/overview", managerOverviewRoutes)
app.use("/api/manager", managerRoutes)
app.use("/api/manager", managerBookingRoutes)
app.use("/api/customer/saved-packages", savedPackagesRoutes)
app.use("/api/customer", customerRoutes)
app.use("/api/shared", sharedApiRoutes)

app.use((_req, res) => {
  return res.status(404).json({ error: "Route not found" })
})

app.use((error, _req, res, _next) => {
  console.error("Feastora request failed:", error)
  if (res.headersSent) return

  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Request body must be valid JSON" })
  }

  if (error?.type === "entity.too.large") {
    return res.status(413).json({ error: "Request payload is too large" })
  }

  return res.status(500).json({
    error: "Internal server error",
    ...(isProduction
      ? {}
      : { detail: error instanceof Error ? error.message : String(error) }),
  })
})

export default app
