import "dotenv/config"

import cors from "cors"
import express from "express"

import customerRoutes from "./routes/customer/customer.js"
import managerRoutes from "./routes/manager/manager.js"
import managerBookingRoutes from "./routes/manager/bookings.js"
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

app.use("/api", publicApiRoutes)
app.use("/api/manager", managerRoutes)
app.use("/api/manager", managerBookingRoutes)
app.use("/api/customer", customerRoutes)
app.use("/api/shared", sharedApiRoutes)

export default app
