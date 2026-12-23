let startupPromise = null

async function getApp() {
  if (!startupPromise) {
    startupPromise = (async () => {
      const { default: app } = await import("../src/app.js")
      const { connectToDatabase } = await import("../src/config/database.js")
      await connectToDatabase()
      return app
    })().catch((error) => {
      startupPromise = null
      throw error
    })
  }
  return startupPromise
}

export default async function handler(req, res) {
  try {
    const app = await getApp()
    return app(req, res)
  } catch (error) {
    console.error("Feastora server startup error:", error)
    if (res.headersSent) return
    res.statusCode = 500
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        error: "Backend failed to start",
        detail: error instanceof Error ? error.message : String(error),
      })
    )
    return
  }
}
