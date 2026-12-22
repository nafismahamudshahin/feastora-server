# Feastora Server

Simple Express backend scaffold for the Feastora project. It starts the server and applies JSON and CORS middleware; API routes and database integration are intentionally not implemented yet.

## Getting started

```bash
npm install
cp .env.example .env
npm run dev
```

The server listens on `http://localhost:5000` by default. Configure `PORT` and the frontend origin with `CLIENT_URL` in `.env`.

## Structure

```text
src/
  config/        Environment and service configuration
  controllers/   Request handlers
  middleware/    Express middleware
  models/        Database models
  routes/        API route definitions
  services/      Business logic
  utils/         Shared helpers
  app.js         Express application and middleware
  server.js      Server startup
```

The placeholder folders are for future implementation; no API endpoints or database models are included.
# feastora-server
