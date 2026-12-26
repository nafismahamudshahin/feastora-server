# Feastora Server — Express & MongoDB API

**Live API URL:** https://feastora-server.vercel.app  
**Client Repository:** https://github.com/nafismahamudshahin/feastora-client

## Purpose

Express 5 ES-module REST API powering Feastora. It handles MongoDB persistence (`feastora` database), Better Auth ES256 JWT verification via remote JWKS, strict role-based authorization (`customer`, `manager`, `admin`), server-side package search/filtering/sorting/pagination, MongoDB `$facet` analytics aggregations, package visibility & manager suspension enforcement, Stripe and SSLCommerz payment verification, reviews, wishlist, and the AI Catering Assistant.

## Key Features & Security Rules

- **JWT & Role-Based Middleware (`src/middleware/verify-role-token.js`)**
  - Verifies Better Auth ES256 bearer tokens against `${CLIENT_URL}/api/auth/jwks` using `jose`.
  - Enforces issuer, audience, subject, and role (`customer`, `manager`, `admin`).
- **Server-Side Pricing & Verified Payments (`src/routes/customer/customer.js`, `src/routes/payments/payments.js`, `src/services/booking-payments.js`)**
  - Calculates `totalAmountInPaisa` strictly on the server from the package's database `pricePerPerson × guestCount`.
  - Locks payment initiation until `booking.status === "completed"`.
  - Integrates **Stripe Checkout + webhooks + session verification** and **SSLCommerz + IPN + validation server API** with unique transaction IDs and atomic duplicate-payment guards.
  - Managers **cannot** manually mark bookings as Paid (`PATCH /api/manager/bookings/:id/payment` returns `403`).
- **MongoDB Aggregation Analytics**
  - Admin Overview (`/api/admin/overview`) and Manager Overview (`/api/manager/overview`) compute KPIs, `3m`/`6m`/`12m` monthly revenue/booking trends, status distributions, gateway splits, pending collections, and top packages via MongoDB `$facet` pipelines.
- **Suspension & Package Visibility Enforcement (`src/services/manager-suspension.js`)**
  - Admins can suspend managers temporarily (1–3,650 days with auto-expiry) or for lifetime, syncing flags onto `cateringPackages` and excluding hidden packages from public catalog, package details, reviews, saved lists, bookings, and the AI assistant.
  - Admins can also hide/unhide individual packages and create/delete custom categories.
- **AI Catering Assistant (`src/routes/ai/assistant.js`)**
  - Uses `GEMINI_API_KEY` (with model fallback chain) or `OPENAI_API_KEY` securely on the server, grounded strictly on live non-hidden packages from MongoDB.

## API Overview

- **Health:** `GET /`, `GET /api/health`
- **Public Catalog & Reviews:** `GET /api/packages`, `GET /api/packages/:id`, `GET /api/reviews/company`, `GET /api/reviews/packages/:id`
- **AI Assistant:** `POST /api/ai/assistant`
- **Customer (`customer` role):** `POST/GET /api/customer/bookings`, `POST /api/customer/bookings/:id/payment`, `POST /api/customer/bookings/:id/payment/verify`, `GET/POST/DELETE /api/customer/saved-packages`, `GET /api/customer/reviews/eligibility`, `POST /api/customer/reviews/packages`, `POST /api/customer/reviews/company`
- **Manager (`manager` role):** `GET /api/manager/overview`, `GET/POST /api/manager/packages`, `GET/PATCH /api/manager/packages/:id`, `GET /api/manager/bookings`, `PATCH /api/manager/bookings/:id/status`
- **Admin (`admin` role):** `GET /api/admin/overview`, `GET /api/admin/managers`, `PATCH /api/admin/managers/:id/suspension`, `GET /api/admin/customers`, `GET /api/admin/packages`, `PATCH /api/admin/packages/:id/visibility`, `DELETE /api/admin/packages/:id`, `GET/POST /api/admin/categories`, `DELETE /api/admin/categories/:id`, `GET /api/admin/bookings`, `GET /api/admin/transactions`
- **Payment Callbacks:** `POST /api/payments/stripe`, `POST /api/payments/sslcommerz/success|ipn|fail|cancel`

## Environment Variables

Copy `.env.example` to `.env` (never commit real secrets):

```env
PORT=5000
CLIENT_URL=http://localhost:3000
FEASTORA_SERVER_PUBLIC_URL=http://localhost:5000
MONGODB_URI=<your-mongodb-connection-string>
STRIPE_SECRET_KEY=<optional-stripe-secret-key>
STRIPE_WEBHOOK_SECRET=<optional-stripe-webhook-secret>
SSLCOMMERZ_STORE_ID=<optional-sslcommerz-store-id>
SSLCOMMERZ_STORE_PASSWORD=<optional-sslcommerz-store-password>
SSLCOMMERZ_IS_LIVE=false
GEMINI_API_KEY=<optional-gemini-api-key>
OPENAI_API_KEY=<optional-openai-api-key>
```

## Getting Started

```bash
npm install
cp .env.example .env
npm run dev
```

Deployed on Vercel via `api/index.js` and `vercel.json`.

## NPM Packages Used

### Dependencies
- `express` (`^5.3.0`), `cors` (`^2.8.6`), `dotenv` (`^16.6.1`)
- `mongodb` (`^7.10.1`), `jose` (`^6.3.1`), `stripe` (`^23.4.0`)
- `@google/generative-ai` (`^0.24.1`), `helmet` (`^9.0.0`), `morgan` (`^1.12.1`), `express-rate-limit` (`^8.7.6`)

### Dev Dependencies
- `nodemon` (`^3.1.10`)
