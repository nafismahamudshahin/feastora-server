# Feastora Server

Express backend for Feastora APIs and MongoDB persistence. Authentication is hosted by the Next.js frontend; the backend verifies Better Auth JWTs and requires the manager role.

## Getting started

```bash
npm install
cp .env.example .env
npm run dev
```

Set `MONGODB_URI` to your MongoDB Atlas connection string; the server uses the `feastora` database. Set `CLIENT_URL` to the frontend origin so the backend can fetch Better Auth's JWKS. The server listens on `http://localhost:5000` by default.

The public catering catalog is available at `GET /api/packages`; it returns all packages, or accepts `?limit=4` for the latest four by `updatedAt`. Manager package APIs under `/api/manager/packages` require a valid Better Auth JWT with the `manager` role. Packages are stored in the `cateringPackages` collection and scoped to the token subject.

## Structure

```text
src/
  app.js                Express app and manager package routes
  server.js             Server startup
  config/database.js    MongoDB connection
  middleware/           JWT verification and manager-role checks
```

# feastora-server
