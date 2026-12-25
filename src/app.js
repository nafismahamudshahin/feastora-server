import "dotenv/config"

import cors from "cors"
import express from "express"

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

app.use(cors())
app.use("/api/payments", paymentRoutes)
app.use(express.json())

app.get("/", (_req, res) => {
  res.send("Feastora Server is running")
})

app.get("/api/health", async (_req, res) => {
  try {
    await mongoDatabase.command({ ping: 1 })
    return res.json({ status: "ok", database: "connected", version: "ai-v1" })
  } catch (error) {
    console.error("Feastora health check failed:", error)
    return res.status(503).json({
      status: "error",
      database: "disconnected",
      error: error instanceof Error ? error.message : String(error),
    })
  }
})

app.use("/api/admin/managers", adminManagersRoutes)
app.use("/api/admin/overview", adminOverviewRoutes)
app.use("/api/admin", adminRoutes)
app.use("/api/ai/assistant", aiAssistantRoutes)
app.use("/api", publicApiRoutes)
app.use("/api/manager/overview", managerOverviewRoutes)
app.use("/api/manager", managerRoutes)
app.use("/api/manager", managerBookingRoutes)
app.use("/api/customer/saved-packages", savedPackagesRoutes)
app.use("/api/customer", customerRoutes)
app.use("/api/shared", sharedApiRoutes)

app.use((error, _req, res, _next) => {
  console.error("Feastora request failed:", error)
  if (res.headersSent) return
  res.status(500).json({
    error: "Internal server error",
    detail: error instanceof Error ? error.message : String(error),
  })
})

export default app
