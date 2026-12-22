import "dotenv/config"

import cors from "cors"
import express from "express"
import { toNodeHandler } from "better-auth/node"

import { auth } from "./auth/index.js"

const app = express()

app.use(
  cors({
    origin: process.env.CLIENT_URL ?? "http://localhost:3000",
    credentials: true,
  }),
)
app.all("/api/auth/*splat", toNodeHandler(auth))
app.use(express.json())

app.get("/", (_req, res) => {
  res.send("Feastora Server is running")
})

export default app
