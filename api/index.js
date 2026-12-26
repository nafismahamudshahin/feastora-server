import app from "../src/app.js"

const isProduction = process.env.NODE_ENV === "production"
let connectionPromise = null

async function ensureDatabaseConnection() {
  if (!connectionPromise) {
    connectionPromise = import("../src/config/database.js")
      .then(({ connectToDatabase }) => connectToDatabase())
      .catch((error) => {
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
    res.statusCode = 503
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        error: "Service temporarily unavailable",
        ...(isProduction
          ? {}
          : { detail: error instanceof Error ? error.message : String(error) }),
      })
    )
  }
}
