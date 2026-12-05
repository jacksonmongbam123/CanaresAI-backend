// Razorpay subscription payments, tested against a local stand-in for the Razorpay API.
// Uses throwaway keys; no real Razorpay account or network access is involved.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

const KEY_ID = 'rzp_test_unit';
const KEY_SECRET = 'unit-test-key-secret';
const WEBHOOK_SECRET = 'unit-test-webhook-secret';

let h;
let fake;
const orders = [];

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

function startFakeRazorpay() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const expectedAuth = `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`;
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { description: 'Authentication failed' } }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const order = { id: `order_${orders.length + 1}`, status: 'created', ...body };
      orders.push(order);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(order));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

before(async () => {
  fake = await startFakeRazorpay();
  Object.assign(process.env, {
    RAZORPAY_KEY_ID: KEY_ID,
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RAZORPAY_API_BASE_URL: fake.url,
  });
  h = await startHarness();
});

after(async () => {
  await h.stop();
  fake.server.close();
});

async function checkout(user, planId = 'pro') {
  return h.api('POST', '/subscriptions/checkout', { token: user.token, body: { planId } });
}

function webhook(eventName, { orderId, paymentId, amount = 249900, currency = 'INR', eventId, secret = WEBHOOK_SECRET }) {
  const raw = JSON.stringify({
    event: eventName,
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency } } },
  });
  return h.api('POST', '/webhooks/razorpay', {
    raw,
    headers: { 'x-razorpay-signature': hmac(secret, raw), ...(eventId ? { 'x-razorpay-event-id': eventId } : {}) },
  });
}

describe('razorpay checkout', () => {
  it('creates an order with a server-side amount and returns the public key only', async () => {
    const user = await h.newUser();
    const res = await checkout(user, 'pro');
    assert.equal(res.status, 201);
    assert.equal(res.data.keyId, KEY_ID);
    assert.equal(res.data.amount, 249900);
    assert.equal(res.data.currency, 'INR');
    assert.ok(!JSON.stringify(res.json).includes(KEY_SECRET));
    assert.ok(orders.at(-1).receipt.length <= 40);
  });

  it('rejects the free plan and ignores any client-supplied amount', async () => {
    const user = await h.newUser();
    assert.equal((await checkout(user, 'free')).status, 400);
    const res = await h.api('POST', '/subscriptions/checkout', {
      token: user.token,
      body: { planId: 'pro', amount: 1 },
    });
    assert.equal(res.data.amount, 249900);
  });

  it('requires login', async () => {
    const res = await h.api('POST', '/subscriptions/checkout', { body: { planId: 'pro' } });
    assert.equal(res.status, 401);
  });

  it('blocks self-service upgrades through change-plan once Razorpay is configured', async () => {
    const user = await h.newUser();
    const res = await h.api('POST', '/subscriptions/change-plan', { token: user.token, body: { planId: 'pro' } });
    assert.equal(res.status, 402);
  });
});

describe('razorpay payment verification', () => {
  it('activates the plan for a valid signature and is idempotent', async () => {
    const user = await h.newUser();
    const { orderId } = (await checkout(user)).data;
    const paymentId = 'pay_ok1';
    const body = {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: hmac(KEY_SECRET, `${orderId}|${paymentId}`),
    };
    const first = await h.api('POST', '/subscriptions/verify-payment', { token: user.token, body });
    assert.equal(first.status, 200);
    assert.equal(first.data.subscription.planId, 'pro');
    assert.equal(first.data.alreadyProcessed, false);

    const again = await h.api('POST', '/subscriptions/verify-payment', { token: user.token, body });
    assert.equal(again.status, 200);
    assert.equal(again.data.alreadyProcessed, true);

    const payments = (await h.api('GET', '/subscriptions/payments', { token: user.token })).data.payments;
    assert.equal(payments.length, 1);
    assert.equal(payments[0].status, 'succeeded');
  });

  it('rejects a bad signature without changing the plan', async () => {
    const user = await h.newUser();
    const { orderId } = (await checkout(user)).data;
    const res = await h.api('POST', '/subscriptions/verify-payment', {
      token: user.token,
      body: { razorpay_order_id: orderId, razorpay_payment_id: 'pay_x', razorpay_signature: 'f'.repeat(64) },
    });
    assert.equal(res.status, 400);
    const current = await h.api('GET', '/subscriptions/current', { token: user.token });
    assert.equal(current.data.subscription.planId, 'free');
  });

  it("does not let one user confirm another user's order", async () => {
    const owner = await h.newUser();
    const attacker = await h.newUser();
    const { orderId } = (await checkout(owner)).data;
    const res = await h.api('POST', '/subscriptions/verify-payment', {
      token: attacker.token,
      body: {
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_y',
        razorpay_signature: hmac(KEY_SECRET, `${orderId}|pay_y`),
      },
    });
    assert.equal(res.status, 404);
    const current = await h.api('GET', '/subscriptions/current', { token: attacker.token });
    assert.equal(current.data.subscription.planId, 'free');
  });
});

describe('razorpay webhook', () => {
  it('rejects a missing or wrong signature', async () => {
    const bad = await webhook('payment.captured', { orderId: 'order_1', paymentId: 'pay_1', secret: 'wrong' });
    assert.equal(bad.status, 401);
    const missing = await h.api('POST', '/webhooks/razorpay', { raw: '{"event":"payment.captured"}' });
    assert.equal(missing.status, 401);
  });

  it('activates the plan on payment.captured and ignores duplicate deliveries', async () => {
    const user = await h.newUser();
    const { orderId } = (await checkout(user, 'enterprise')).data;
    const args = { orderId, paymentId: 'pay_wh1', amount: 1249900, eventId: 'evt_1' };
    assert.equal((await webhook('payment.captured', args)).status, 200);
    const current = await h.api('GET', '/subscriptions/current', { token: user.token });
    assert.equal(current.data.subscription.planId, 'enterprise');

    const dup = await webhook('payment.captured', args);
    assert.equal(dup.data.duplicate, true);
    const payments = (await h.api('GET', '/subscriptions/payments', { token: user.token })).data.payments;
    assert.equal(payments.length, 1);
  });

  it('ignores a captured amount that does not match the order', async () => {
    const user = await h.newUser();
    const { orderId } = (await checkout(user)).data;
    await webhook('payment.captured', { orderId, paymentId: 'pay_cheap', amount: 100, eventId: 'evt_2' });
    const current = await h.api('GET', '/subscriptions/current', { token: user.token });
    assert.equal(current.data.subscription.planId, 'free');
  });

  it('records payment.failed without activating the plan', async () => {
    const user = await h.newUser();
    const { orderId } = (await checkout(user)).data;
    await webhook('payment.failed', { orderId, paymentId: 'pay_f1', eventId: 'evt_3' });
    const payments = (await h.api('GET', '/subscriptions/payments', { token: user.token })).data.payments;
    assert.equal(payments[0].status, 'failed');
    const current = await h.api('GET', '/subscriptions/current', { token: user.token });
    assert.equal(current.data.subscription.planId, 'free');
  });
});
