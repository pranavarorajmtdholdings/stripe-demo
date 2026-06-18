# stripe-demo

A production-ready Node.js payment integration built on [Stripe Checkout Sessions](https://docs.stripe.com/payments/checkout), following all current Stripe best practices.

## What this demonstrates

| Practice | Implementation |
|---|---|
| Restricted API key (`rk_`) | Loaded from environment — never hardcoded |
| Pinned API version | `2026-05-27.dahlia` set in Stripe client constructor |
| Dynamic payment methods | `payment_method_types` omitted on all API calls |
| Modern payments API | Checkout Sessions replaces deprecated Charges API |
| Saved payment methods | Setup Intents replaces deprecated Sources/Tokens APIs |
| Webhook security | `stripe.webhooks.constructEvent` + raw body middleware |
| Secret hygiene | `.env.example` template; `.env` in `.gitignore` |

## Endpoints

| Method | Path | Description |
|---|---|---|
| `POST` | `/create-checkout-session` | Creates a Stripe Checkout Session and returns the hosted URL |
| `POST` | `/create-setup-intent` | Creates a Setup Intent for saving a payment method |
| `GET` | `/session-status?session_id=` | Retrieves payment status after a Checkout redirect |
| `POST` | `/webhook` | Receives and verifies Stripe webhook events |

## Project structure

```
stripe-demo/
├── server.js              # Express app (exported separately from listen())
├── __tests__/
│   └── server.test.js     # Jest + Supertest suite (32 tests)
├── .env.example           # Required environment variable template
├── .gitignore             # Excludes .env and node_modules
└── package.json
```

## Getting started

### 1. Prerequisites

- Node.js 18+
- A Stripe account, or run `stripe sandbox create` (no account needed)

Install the Stripe CLI if you don't have it:

```bash
npm i -g @stripe/cli
```

### 2. Clone and install

```bash
git clone <repo-url>
cd stripe-demo
npm install
```

### 3. Configure environment variables

```bash
cp .env.example .env
```

Open `.env` and fill in the three required values:

| Variable | How to get it |
|---|---|
| `STRIPE_RESTRICTED_KEY` | Dashboard → Developers → API keys → Create restricted key. Grant: Checkout Sessions (write), Payment Intents (write), Setup Intents (write), Customers (read). |
| `STRIPE_WEBHOOK_SECRET` | Run `stripe listen --print-secret` (CLI) or Dashboard → Developers → Webhooks → Add endpoint. |
| `APP_BASE_URL` | Your server's public base URL, e.g. `http://localhost:3000` in development. |

> **Why a restricted key?**  A Restricted API Key (`rk_`) has only the permissions you assign. A compromised `rk_` key can do far less damage than a full secret key (`sk_`).

### 4. Run the server

```bash
npm start          # production
npm run dev        # development (file watching, Node 18+)
```

The server binds to `PORT` (default `3000`).

### 5. Forward webhooks locally (development)

```bash
stripe listen --forward-to http://localhost:3000/webhook
```

This prints a `whsec_...` signing secret — paste it into your `.env` as `STRIPE_WEBHOOK_SECRET`.

## API reference

### `POST /create-checkout-session`

Creates a Stripe-hosted payment page for a one-time purchase.

**Request body**

```json
{ "priceId": "price_xxx", "quantity": 1 }
```

`priceId` is required. `quantity` defaults to `1`.

**Success response** `200`

```json
{ "url": "https://checkout.stripe.com/pay/cs_test_..." }
```

Redirect the user to this URL. On completion, Stripe redirects back to `APP_BASE_URL/success?session_id=...`.

**Error responses**

| Status | Cause |
|---|---|
| `400` | `priceId` missing |
| `500` | Stripe API error |

---

### `POST /create-setup-intent`

Saves a payment method for future off-session charges.

**Request body**

```json
{ "customerId": "cus_xxx" }
```

**Success response** `200`

```json
{ "clientSecret": "seti_...secret_..." }
```

Pass `clientSecret` to [Stripe.js Payment Element](https://docs.stripe.com/payments/payment-element) on the frontend. Only `clientSecret` is returned — the full Setup Intent object is never forwarded to the client.

---

### `GET /session-status?session_id=<id>`

Confirms payment status after a Checkout redirect. Prefer this over reading query params from the success URL alone.

**Success response** `200`

```json
{ "status": "paid", "customerEmail": "user@example.com" }
```

`customerEmail` is `undefined` for guest checkouts.

**Error responses**

| Status | Cause |
|---|---|
| `400` | `session_id` missing |
| `500` | Stripe API error |

---

### `POST /webhook`

Receives signed Stripe events. **Must** receive the raw request body — do not place `express.json()` before this route.

Handled events:

| Event | Action |
|---|---|
| `checkout.session.completed` | Synchronous payment succeeded — fulfil order |
| `checkout.session.async_payment_succeeded` | Delayed payment (bank transfer, etc.) settled |
| `checkout.session.async_payment_failed` | Delayed payment failed — notify customer |

All other event types are silently ignored (returning `200`) so new Stripe event types don't break the handler.

## Running tests

```bash
npm test             # run suite once
npm run test:coverage  # with coverage report
```

The suite has 32 tests across 7 describe blocks with no live Stripe API calls (the SDK is fully mocked):

| Block | Tests |
|---|---|
| Startup — env var guard | 3 |
| `/webhook` — signature verification | 4 |
| `/webhook` — event routing | 4 |
| `/create-checkout-session` | 7 |
| `/create-setup-intent` | 5 |
| `/session-status` | 4 |
| Security invariants | 5 |

### What the security invariant tests enforce

- `constructEvent` always receives a raw `Buffer` (not a parsed object) — proving the `express.raw()` middleware is wired correctly
- Neither `create-checkout-session` nor `create-setup-intent` ever send `payment_method_types` to Stripe
- `/session-status` never leaks internal Stripe fields (`client_secret`, `payment_intent`, `livemode`) to the client
- Stripe is initialised with the env var key — the source contains no hardcoded `sk_` string

## Security notes

- **Never commit `.env`** — it is in `.gitignore`. Use a secrets manager (AWS Secrets Manager, HashiCorp Vault) in production.
- **Rotate keys** when team members with access depart.
- **Add an IP allowlist** to your Stripe API key in the Dashboard (Developers → API keys → edit) so the key only works from your servers.
- See [Stripe security best practices](https://docs.stripe.com/keys-best-practices) for the full checklist.

## References

- [Stripe Checkout Sessions](https://docs.stripe.com/payments/checkout)
- [Dynamic payment methods](https://docs.stripe.com/payments/payment-methods/dynamic-payment-methods)
- [Stripe webhooks](https://docs.stripe.com/webhooks)
- [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys)
- [Setup Intents](https://docs.stripe.com/api/setup_intents)
- [Stripe API changelog](https://docs.stripe.com/changelog)
