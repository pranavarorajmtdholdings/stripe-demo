'use strict';

const request = require('supertest');

// ---------------------------------------------------------------------------
// Stripe mock — must be declared before server.js is required so Jest's
// module registry intercepts the real SDK.
// ---------------------------------------------------------------------------
const mockConstructEvent = jest.fn();
const mockSessionCreate   = jest.fn();
const mockSessionRetrieve = jest.fn();
const mockSetupCreate     = jest.fn();

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create:   mockSessionCreate,
        retrieve: mockSessionRetrieve,
      },
    },
    setupIntents: { create: mockSetupCreate },
    webhooks:     { constructEvent: mockConstructEvent },
  })),
);

// ---------------------------------------------------------------------------
// Set required env vars before importing the server module.
// ---------------------------------------------------------------------------
process.env.STRIPE_RESTRICTED_KEY = 'rk_test_mock_key';
process.env.STRIPE_WEBHOOK_SECRET  = 'whsec_mock_secret';
process.env.APP_BASE_URL           = 'http://localhost:3000';

const { app } = require('../server');

// Snapshot Stripe constructor args immediately after module load.
// jest.clearAllMocks() (run in beforeEach) wipes mock.calls in-place, so
// we capture primitives now rather than reading the array later.
const StripeModule        = require('stripe');
const STRIPE_INIT_KEY     = StripeModule.mock.calls[0]?.[0];
const STRIPE_INIT_OPTIONS = { ...StripeModule.mock.calls[0]?.[1] };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a raw webhook payload Buffer and a fake stripe-signature header.
 * constructEvent is mocked, so the signature value doesn't need to be real.
 */
function makeWebhookRequest(eventType, dataObject = {}) {
  const payload = JSON.stringify({
    id: `evt_test_${eventType}`,
    type: eventType,
    data: { object: dataObject },
  });
  return {
    body:  Buffer.from(payload),
    sig:   't=1234567890,v1=fake_sig',
    event: { type: eventType, data: { object: dataObject } },
  };
}

// ---------------------------------------------------------------------------
// Reset mocks between every test so state never leaks.
// ---------------------------------------------------------------------------
beforeEach(() => {
  jest.clearAllMocks();
});

// ===========================================================================
// 1. Environment variable guard
// ===========================================================================
describe('startup - environment variable guard', () => {
  test('server module loads cleanly with all required env vars set', () => {
    expect(app).toBeDefined();
  });

  test('Stripe client is initialised with a restricted key (rk_ prefix)', () => {
    expect(STRIPE_INIT_KEY).toBe('rk_test_mock_key');
    expect(STRIPE_INIT_KEY).toMatch(/^rk_/);
  });

  test('Stripe client is pinned to the latest API version', () => {
    expect(STRIPE_INIT_OPTIONS.apiVersion).toBe('2026-05-27.dahlia');
  });
});

// ===========================================================================
// 2. POST /webhook - signature verification (security critical)
// ===========================================================================
describe('POST /webhook - signature verification', () => {
  test('returns 200 for a valid signature on checkout.session.completed', async () => {
    const { body, sig, event } = makeWebhookRequest('checkout.session.completed', {
      id: 'cs_test_abc',
    });
    mockConstructEvent.mockReturnValueOnce(event);

    const res = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(body);

    expect(res.status).toBe(200);
    expect(mockConstructEvent).toHaveBeenCalledTimes(1);
    const [passedBody] = mockConstructEvent.mock.calls[0];
    expect(Buffer.isBuffer(passedBody)).toBe(true);
  });

  test('returns 400 and does NOT process the event when signature is invalid', async () => {
    mockConstructEvent.mockImplementationOnce(() => {
      throw new Error('No signatures found matching the expected signature for payload');
    });

    const res = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 'bad_sig')
      .send(Buffer.from('{}'));

    expect(res.status).toBe(400);
    expect(res.text).toMatch(/Webhook Error/);
  });

  test('returns 400 when stripe-signature header is missing entirely', async () => {
    mockConstructEvent.mockImplementationOnce(() => {
      throw new Error('No stripe-signature header value was provided');
    });

    const res = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      // intentionally omit stripe-signature
      .send(Buffer.from('{}'));

    expect(res.status).toBe(400);
  });

  test('passes the raw Buffer body, signature, and webhook secret to constructEvent', async () => {
    const { body, sig, event } = makeWebhookRequest('checkout.session.completed');
    mockConstructEvent.mockReturnValueOnce(event);

    await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(body);

    const [passedBody, passedSig, passedSecret] = mockConstructEvent.mock.calls[0];
    // Buffer.isBuffer is correct - typeof Buffer is 'object' in JS
    expect(Buffer.isBuffer(passedBody)).toBe(true);
    expect(passedSig).toBe(sig);
    expect(passedSecret).toBe('whsec_mock_secret');
  });
});

// ===========================================================================
// 3. POST /webhook - event routing
// ===========================================================================
describe('POST /webhook - event routing', () => {
  async function sendWebhookEvent(eventType, dataObject = {}) {
    const { body, sig, event } = makeWebhookRequest(eventType, dataObject);
    mockConstructEvent.mockReturnValueOnce(event);
    return request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(body);
  }

  test('handles checkout.session.completed and returns 200', async () => {
    const res = await sendWebhookEvent('checkout.session.completed', { id: 'cs_test_1' });
    expect(res.status).toBe(200);
  });

  test('handles checkout.session.async_payment_succeeded and returns 200', async () => {
    const res = await sendWebhookEvent('checkout.session.async_payment_succeeded');
    expect(res.status).toBe(200);
  });

  test('handles checkout.session.async_payment_failed and returns 200', async () => {
    const res = await sendWebhookEvent('checkout.session.async_payment_failed');
    expect(res.status).toBe(200);
  });

  test('returns 200 for unknown event types without throwing (graceful no-op)', async () => {
    const res = await sendWebhookEvent('some.future.event');
    expect(res.status).toBe(200);
  });
});

// ===========================================================================
// 4. POST /create-checkout-session
// ===========================================================================
describe('POST /create-checkout-session', () => {
  test('returns 200 and a checkout URL when priceId is provided', async () => {
    mockSessionCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/pay/cs_test_abc' });

    const res = await request(app)
      .post('/create-checkout-session')
      .send({ priceId: 'price_test_123', quantity: 2 });

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://checkout.stripe.com/pay/cs_test_abc');
  });

  test('calls sessions.create with correct parameters', async () => {
    mockSessionCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/pay/cs_test_abc' });

    await request(app)
      .post('/create-checkout-session')
      .send({ priceId: 'price_test_123', quantity: 3 });

    const callArgs = mockSessionCreate.mock.calls[0][0];
    expect(callArgs.mode).toBe('payment');
    expect(callArgs.line_items).toEqual([{ price: 'price_test_123', quantity: 3 }]);
    expect(callArgs.success_url).toContain('{CHECKOUT_SESSION_ID}');
    expect(callArgs.cancel_url).toBeDefined();
  });

  test('does NOT pass payment_method_types (dynamic methods must be active)', async () => {
    mockSessionCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/pay/cs_test' });

    await request(app)
      .post('/create-checkout-session')
      .send({ priceId: 'price_test_123' });

    expect(mockSessionCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_types');
  });

  test('defaults quantity to 1 when not supplied', async () => {
    mockSessionCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/pay/cs_test' });

    await request(app)
      .post('/create-checkout-session')
      .send({ priceId: 'price_test_123' });

    expect(mockSessionCreate.mock.calls[0][0].line_items[0].quantity).toBe(1);
  });

  test('returns 400 when priceId is missing', async () => {
    const res = await request(app)
      .post('/create-checkout-session')
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/priceId is required/);
    expect(mockSessionCreate).not.toHaveBeenCalled();
  });

  test('returns 500 when the Stripe API throws', async () => {
    mockSessionCreate.mockRejectedValueOnce(new Error('Stripe API error'));

    const res = await request(app)
      .post('/create-checkout-session')
      .send({ priceId: 'price_test_123' });

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Failed to create checkout session/);
  });

  test('success_url and cancel_url include APP_BASE_URL from env', async () => {
    mockSessionCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/pay/cs_test' });

    await request(app)
      .post('/create-checkout-session')
      .send({ priceId: 'price_test_123' });

    const { success_url, cancel_url } = mockSessionCreate.mock.calls[0][0];
    expect(success_url).toContain('http://localhost:3000');
    expect(cancel_url).toContain('http://localhost:3000');
  });
});

// ===========================================================================
// 5. POST /create-setup-intent
// ===========================================================================
describe('POST /create-setup-intent', () => {
  test('returns 200 with clientSecret when called successfully', async () => {
    mockSetupCreate.mockResolvedValueOnce({
      id: 'seti_test_abc',
      client_secret: 'seti_test_abc_secret_xyz',
    });

    const res = await request(app)
      .post('/create-setup-intent')
      .send({ customerId: 'cus_test_123' });

    expect(res.status).toBe(200);
    expect(res.body.clientSecret).toBe('seti_test_abc_secret_xyz');
  });

  test('does NOT expose the full Setup Intent object to the client', async () => {
    mockSetupCreate.mockResolvedValueOnce({
      id: 'seti_test_abc',
      client_secret: 'seti_test_abc_secret_xyz',
      payment_method: null,
      status: 'requires_payment_method',
    });

    const res = await request(app)
      .post('/create-setup-intent')
      .send({ customerId: 'cus_test_123' });

    expect(Object.keys(res.body)).toEqual(['clientSecret']);
  });

  test('does NOT pass payment_method_types (dynamic methods must be active)', async () => {
    mockSetupCreate.mockResolvedValueOnce({ client_secret: 'seti_secret' });

    await request(app)
      .post('/create-setup-intent')
      .send({ customerId: 'cus_test_123' });

    expect(mockSetupCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_types');
  });

  test('passes customerId to stripe.setupIntents.create', async () => {
    mockSetupCreate.mockResolvedValueOnce({ client_secret: 'seti_secret' });

    await request(app)
      .post('/create-setup-intent')
      .send({ customerId: 'cus_test_456' });

    expect(mockSetupCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_test_456' }),
    );
  });

  test('returns 500 when the Stripe API throws', async () => {
    mockSetupCreate.mockRejectedValueOnce(new Error('Stripe API error'));

    const res = await request(app)
      .post('/create-setup-intent')
      .send({ customerId: 'cus_test_123' });

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Failed to create setup intent/);
  });
});

// ===========================================================================
// 6. GET /session-status
// ===========================================================================
describe('GET /session-status', () => {
  test('returns payment_status and customerEmail for a valid session_id', async () => {
    mockSessionRetrieve.mockResolvedValueOnce({
      payment_status: 'paid',
      customer_details: { email: 'user@example.com' },
    });

    const res = await request(app).get('/session-status?session_id=cs_test_abc');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('paid');
    expect(res.body.customerEmail).toBe('user@example.com');
  });

  test('returns 400 when session_id query param is missing', async () => {
    const res = await request(app).get('/session-status');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/session_id is required/);
    expect(mockSessionRetrieve).not.toHaveBeenCalled();
  });

  test('returns 500 when the Stripe API throws', async () => {
    mockSessionRetrieve.mockRejectedValueOnce(new Error('No such checkout session'));

    const res = await request(app).get('/session-status?session_id=cs_bad');

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Failed to retrieve session/);
  });

  test('handles sessions where customer_details is null (guest checkout)', async () => {
    mockSessionRetrieve.mockResolvedValueOnce({
      payment_status: 'paid',
      customer_details: null,
    });

    const res = await request(app).get('/session-status?session_id=cs_test_guest');

    expect(res.status).toBe(200);
    expect(res.body.customerEmail).toBeUndefined();
  });
});

// ===========================================================================
// 7. Cross-cutting security invariants
// ===========================================================================
describe('security invariants', () => {
  test('webhook constructEvent receives a raw Buffer, not a parsed JS object', async () => {
    const { body, sig, event } = makeWebhookRequest('checkout.session.completed');
    mockConstructEvent.mockReturnValueOnce(event);

    await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(body);

    const [passedBody] = mockConstructEvent.mock.calls[0];
    // Buffer.isBuffer is the right check - typeof Buffer is 'object' in JS
    expect(Buffer.isBuffer(passedBody)).toBe(true);
  });

  test('create-checkout-session never includes payment_method_types', async () => {
    mockSessionCreate.mockResolvedValueOnce({ url: 'https://checkout.stripe.com' });
    await request(app).post('/create-checkout-session').send({ priceId: 'price_1' });
    expect(mockSessionCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_types');
  });

  test('create-setup-intent never includes payment_method_types', async () => {
    mockSetupCreate.mockResolvedValueOnce({ client_secret: 'secret' });
    await request(app).post('/create-setup-intent').send({ customerId: 'cus_1' });
    expect(mockSetupCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_types');
  });

  test('session-status response never leaks internal Stripe session fields', async () => {
    mockSessionRetrieve.mockResolvedValueOnce({
      payment_status: 'paid',
      customer_details: { email: 'user@example.com' },
      // Internal fields that must NOT be forwarded to the client
      client_secret:  'pi_secret_should_not_leak',
      payment_intent: 'pi_abc123',
      livemode:       true,
    });

    const res = await request(app).get('/session-status?session_id=cs_test_abc');

    expect(res.body).not.toHaveProperty('client_secret');
    expect(res.body).not.toHaveProperty('payment_intent');
    expect(res.body).not.toHaveProperty('livemode');
    expect(Object.keys(res.body)).toEqual(['status', 'customerEmail']);
  });

  test('Stripe is initialised with env var key - never a hardcoded sk_ string', () => {
    expect(STRIPE_INIT_KEY).not.toMatch(/^sk_/);
    expect(STRIPE_INIT_KEY).toBe(process.env.STRIPE_RESTRICTED_KEY);
  });
});
