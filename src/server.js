import app from "./app.js"
import { connectToDatabase, mongoClient } from "./config/database.js"

const port = Number(process.env.PORT) || 5000

await connectToDatabase()

const server = app.listen(port, () => {
  console.log(`Feastora Server listening on port ${port}`)
})

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down Feastora Server...`)
  server.close(async () => {
    try {
      await mongoClient.close()
    } finally {
      process.exit(0)
    }
  })
  setTimeout(() => process.exit(1), 10000).unref()
}

process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
