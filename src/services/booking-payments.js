import Stripe from "stripe"

const rawClientUrl = (
  process.env.CLIENT_URL ||
  process.env.BETTER_AUTH_URL ||
  "http://localhost:3000"
).trim()
const clientOrigin = new URL(rawClientUrl).origin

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

export async function createSslCommerzCheckout(
  booking,
  bookingId,
  transactionId
) {
  const config = getSslCommerzConfig()
  if (!config) {
    return {
      error:
        "SSLCommerz is not configured. Set SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD on the server.",
      status: 503,
    }
  }

  const publicServerUrl =
    process.env.FEASTORA_SERVER_PUBLIC_URL ||
    (process.env.NODE_ENV === "development"
      ? "http://localhost:5000"
      : undefined)

  if (!publicServerUrl) {
    return {
      error:
        "Set FEASTORA_SERVER_PUBLIC_URL to the publicly reachable server origin",
      status: 503,
    }
  }

  let serverOrigin
  try {
    const url = new URL(publicServerUrl)
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error("Invalid server origin")
    }
    serverOrigin = url.origin
  } catch {
    return {
      error:
        "FEASTORA_SERVER_PUBLIC_URL must be an HTTP(S) server origin",
      status: 503,
    }
  }

  const callbackUrl = (result) =>
    `${serverOrigin}/api/payments/sslcommerz/${result}`
  const form = new URLSearchParams({
    store_id: config.storeId,
    store_passwd: config.storePassword,
    total_amount: (booking.totalAmountInPaisa / 100).toFixed(2),
    currency: "BDT",
    tran_id: transactionId,
    success_url: callbackUrl("success"),
    fail_url: callbackUrl("fail"),
    cancel_url: callbackUrl("cancel"),
    ipn_url: callbackUrl("ipn"),
    cus_name: booking.customer.name,
    cus_email: booking.customer.email,
    cus_phone: booking.customer.phoneNumber,
    cus_add1: booking.eventLocation,
    cus_city: booking.eventLocation,
    cus_country: "Bangladesh",
    cus_postcode: "0000",
    shipping_method: "NO",
    product_name: booking.package.name,
    product_category: "Catering",
    product_profile: "non-physical-goods",
    value_a: bookingId,
  })

  const response = await fetch(config.apiUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(15000),
  })

  let result
  try {
    result = await response.json()
  } catch {
    return {
      error: "SSLCommerz returned an invalid response",
      status: 502,
    }
  }

  if (
    !response.ok ||
    !result ||
    typeof result !== "object" ||
    result.status !== "SUCCESS" ||
    typeof result.GatewayPageURL !== "string"
  ) {
    return {
      error:
        typeof result.failedreason === "string"
          ? result.failedreason
          : "Could not start SSLCommerz checkout",
      status: 502,
    }
  }

  let checkoutUrl
  try {
    checkoutUrl = new URL(result.GatewayPageURL)
  } catch {
    return {
      error: "SSLCommerz returned an invalid checkout URL",
      status: 502,
    }
  }

  if (checkoutUrl.protocol !== "https:") {
    return {
      error: "SSLCommerz returned an insecure checkout URL",
      status: 502,
    }
  }

  return { checkoutUrl: checkoutUrl.href }
}

export async function validateSslCommerzPayment({
  validationId,
  transactionId,
}) {
  const config = getSslCommerzConfig()
  if (!config) {
    throw new Error("SSLCommerz is not configured")
  }

  const validationUrl = new URL(config.validationUrl)
  validationUrl.searchParams.set("val_id", validationId)
  validationUrl.searchParams.set("store_id", config.storeId)
  validationUrl.searchParams.set("store_passwd", config.storePassword)
  validationUrl.searchParams.set("format", "json")

  const response = await fetch(validationUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    throw new Error("SSLCommerz payment validation failed")
  }

  const result = await response.json()
  if (
    !result ||
    typeof result !== "object" ||
    (result.status !== "VALID" && result.status !== "VALIDATED") ||
    result.tran_id !== transactionId
  ) {
    throw new Error("SSLCommerz payment could not be verified")
  }

  return result
}

export function getStripeWebhookSecret() {
  return process.env.STRIPE_WEBHOOK_SECRET
}

export function getSslCommerzClientOrigin() {
  return clientOrigin
}
