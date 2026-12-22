import app from "./app.js"
import { connectToDatabase } from "./config/database.js"

const port = process.env.PORT ?? 5000

await connectToDatabase()

app.listen(port, () => {
  console.log(`Feastora Server listening on port ${port}`)
})
