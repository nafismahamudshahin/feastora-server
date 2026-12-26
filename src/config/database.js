import "dotenv/config"

import { MongoClient } from "mongodb"

const uri = process.env.MONGODB_URI

if (!uri) {
  throw new Error("MONGODB_URI must be set")
}

export const mongoClient = new MongoClient(uri, {
  serverSelectionTimeoutMS: 10000,
  connectTimeoutMS: 10000,
  socketTimeoutMS: 30000,
  maxPoolSize: 10,
})

export const mongoDatabase = mongoClient.db("feastora")

export async function connectToDatabase() {
  await mongoClient.connect()
}
