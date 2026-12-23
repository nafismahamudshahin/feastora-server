import app from "../src/app.js"
import { connectToDatabase } from "../src/config/database.js"

let connectionPromise = null

async function ensureDatabaseConnection() {
  if (!connectionPromise) {
    connectionPromise = connectToDatabase().catch((error) => {
      connectionPromise = null
      throw error
    })
  }
  return connectionPromise
}

export default async function handler(req, res) {
  try {
    await ensureDatabaseConnection()
    return app(req, res)
  } catch (error) {
    console.error("Feastora server startup error:", error)
    if (res.headersSent) return
    return res.status(500).json({
      error: "Backend failed to start",
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}
