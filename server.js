'use strict';

// ---------------------------------------------------------------------------
// Load env vars before anything else.
// In production use a secrets vault (AWS Secrets Manager, HashiCorp Vault, …).
// Locally, copy .env.example → .env and fill in your values.
// ---------------------------------------------------------------------------
const requiredEnv = ['STRIPE_RESTRICTED_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_BASE_URL'];
for (const key of requiredEnv) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

// FIX 1: Use a Restricted API Key (rk_) loaded from the environment —
//         never hardcode sk_live_* or rk_live_* in source code.
// FIX 2: Pin to the latest API version so behaviour is explicit and stable.
const stripe = require('stripe')(process.env.STRIPE_RESTRICTED_KEY, {
  apiVersion: '2026-05-27.dahlia',
});

const express = require('express');
const app = express();

// ---------------------------------------------------------------------------
// IMPORTANT: Register the raw-body middleware for /webhook BEFORE
// express.json() so Stripe signature verification receives the raw Buffer.
// express.json() would parse the body and break constructEvent().
// ---------------------------------------------------------------------------

// FIX 3: Verify webhook signatures using the raw request body.
app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,                            // raw Buffer — required for HMAC verification
      sig,
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      console.log(`Payment succeeded for session: ${session.id}`);
      // TODO: fulfil order, update database, send confirmation email, …
      break;
    }
    case 'checkout.session.async_payment_succeeded': {
      // Covers delayed payment methods (bank transfers, etc.)
      const session = event.data.object;
      console.log(`Async payment succeeded for session: ${session.id}`);
      break;
    }
    case 'checkout.session.async_payment_failed': {
      const session = event.data.object;
      console.warn(`Async payment failed for session: ${session.id}`);
      break;
    }
    default:
      // Ignore event types you don't handle — never throw here.
      break;
  }

  res.sendStatus(200);
});

// All other routes can use JSON body parsing.
app.use(express.json());

// ---------------------------------------------------------------------------
// POST /create-checkout-session
// FIX 4: Replace the deprecated Charges API with Checkout Sessions.
// FIX 5: Remove payment_method_types so dynamic payment methods are active —
//         Stripe automatically surfaces the best options per transaction.
// ---------------------------------------------------------------------------
app.post('/create-checkout-session', async (req, res) => {
  const { priceId, quantity = 1 } = req.body;

  if (!priceId) {
    return res.status(400).json({ error: 'priceId is required' });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: priceId, quantity }],

      // Dynamic payment methods are the default when payment_method_types
      // is omitted — Stripe evaluates 100+ signals per transaction to show
      // the most relevant methods (cards, Apple Pay, SEPA, …).

      success_url: `${process.env.APP_BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${process.env.APP_BASE_URL}/cancel`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Error creating Checkout Session:', err.message);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

// ---------------------------------------------------------------------------
// POST /create-setup-intent
// FIX 6: Replace the deprecated Sources / Tokens APIs with Setup Intents
//         when the goal is saving a payment method for later use.
// ---------------------------------------------------------------------------
app.post('/create-setup-intent', async (req, res) => {
  const { customerId } = req.body;

  try {
    const setupIntent = await stripe.setupIntents.create({
      customer: customerId,
      // Omit payment_method_types — dynamic methods apply here too.
    });

    // Return only the client_secret; never send the full object to the client.
    res.json({ clientSecret: setupIntent.client_secret });
  } catch (err) {
    console.error('Error creating Setup Intent:', err.message);
    res.status(500).json({ error: 'Failed to create setup intent' });
  }
});

// ---------------------------------------------------------------------------
// GET /session-status?session_id=…
// Lets the frontend confirm payment status after a redirect from Checkout.
// ---------------------------------------------------------------------------
app.get('/session-status', async (req, res) => {
  const { session_id } = req.query;

  if (!session_id) {
    return res.status(400).json({ error: 'session_id is required' });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(session_id);
    res.json({ status: session.payment_status, customerEmail: session.customer_details?.email });
  } catch (err) {
    console.error('Error retrieving session:', err.message);
    res.status(500).json({ error: 'Failed to retrieve session' });
  }
});

const PORT = parseInt(process.env.PORT ?? '3000', 10);

// Only bind to a port when run directly (node server.js).
// When imported by tests, the caller controls lifecycle.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

module.exports = { app };
