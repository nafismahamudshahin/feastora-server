import Stripe from "stripe"

const clientOrigin = new URL(
  process.env.CLIENT_URL ?? "http://localhost:3000"
).origin

function getSslCommerzConfig() {
  const storeId = process.env.SSLCOMMERZ_STORE_ID
  const storePassword = process.env.SSLCOMMERZ_STORE_PASSWORD

  if (!storeId || !storePassword) return null

  const isLive = process.env.SSLCOMMERZ_IS_LIVE === "true"
  return {
    storeId,
    storePassword,
    apiUrl: isLive
      ? "https://securepay.sslcommerz.com/gwprocess/v4/api.php"
      : "https://sandbox.sslcommerz.com/gwprocess/v4/api.php",
    validationUrl: isLive
      ? "https://securepay.sslcommerz.com/validator/api/validationserverAPI.php"
      : "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php",
  }
}

export async function createStripeCheckout(booking, bookingId, attemptId) {
  const secretKey = process.env.STRIPE_SECRET_KEY
  if (!secretKey) {
    return {
      error: "Stripe is not configured. Set STRIPE_SECRET_KEY on the server.",
      status: 503,
    }
  }

  const stripe = new Stripe(secretKey)
  const amountInPaisa = booking.totalAmountInPaisa
  const checkout = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: "bdt",
            product_data: {
              name: booking.package.name,
              description: `${booking.guestCount} guests · ${booking.package.category}`,
            },
            unit_amount: amountInPaisa,
          },
          quantity: 1,
        },
      ],
      metadata: {
        bookingId,
        customerId: booking.customerId,
        paymentAttemptId: attemptId,
      },
      payment_intent_data: {
        metadata: {
          bookingId,
          customerId: booking.customerId,
          paymentAttemptId: attemptId,
        },
      },
      success_url: `${clientOrigin}/dashboard/customer/bookings?payment=success&bookingId=${encodeURIComponent(bookingId)}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientOrigin}/dashboard/customer/bookings?payment=cancelled&bookingId=${encodeURIComponent(bookingId)}`,
    },
    { idempotencyKey: `booking:${bookingId}:${attemptId}` }
  )

  if (!checkout.url) {
    return {
      error: "Stripe did not return a checkout URL",
      status: 502,
    }
  }

  return { checkoutUrl: checkout.url, checkoutSessionId: checkout.id }
}

export async function retrieveStripeCheckout(sessionId) {
  const secretKey = process.env.STRIPE_SECRET_KEY
  if (!secretKey) {
    return {
      error: "Stripe is not configured. Set STRIPE_SECRET_KEY on the server.",
      status: 503,
    }
  }

  const checkout = await new Stripe(secretKey).checkout.sessions.retrieve(
    sessionId
  )
  return { checkout }
}

