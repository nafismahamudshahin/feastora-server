import "dotenv/config"

import { MongoClient } from "mongodb"

const uri = process.env.MONGODB_URI

if (!uri) {
  throw new Error("MONGODB_URI must be set")
}

export const mongoClient = new MongoClient(uri)
export const mongoDatabase = mongoClient.db("feastora")

export async function connectToDatabase() {
  await mongoClient.connect()
}
