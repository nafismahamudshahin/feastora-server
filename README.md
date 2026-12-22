# Feastora Server

Express backend for Feastora with Better Auth email/password authentication, MongoDB persistence, optional Google sign-in, and reusable session and role middleware. Other application API routes are not implemented yet.

## Getting started

```bash
npm install
cp .env.example .env
npm run dev
```

Set `MONGODB_URI` to your MongoDB Atlas connection string; the server uses the `feastora` database. Replace `BETTER_AUTH_SECRET` with a secure random value of at least 32 characters. The server listens on `http://localhost:5000` by default. Set `CLIENT_URL` to the frontend origin. Google sign-in is enabled when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set.

Better Auth endpoints are mounted at `/api/auth/*`, including email/password sign-up, sign-in, sign-out, and session operations. New users receive the `customer` role; the role is server-owned and cannot be set during registration. Use `requireAuth` and `requireRole` from `src/middleware/require-auth.js` to protect future Express routes.

For the Next.js frontend, set `NEXT_PUBLIC_AUTH_URL=http://localhost:5000` and import `authClient` from `lib/auth-client`.

## Structure

```text
src/
  auth/          Better Auth configuration
  config/        Environment and database configuration
  controllers/   Request handlers
  middleware/    Express middleware
  models/        Database models
  routes/        API route definitions
  services/      Business logic
  utils/         Shared helpers
  app.js         Express application and Better Auth handler
  server.js      Server startup
```

The placeholder folders are for future implementation; no API endpoints or database models are included.
# feastora-server
