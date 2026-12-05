import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';

function assertConfigured() {
  if (!env.HAS_RAZORPAY) {
    throw new AppError(503, ERROR_CODES.PAYMENT_PROVIDER_ERROR, 'Online payments are not configured on this server');
  }
}

function safeEqualHex(expectedHex, actualHex) {
  const a = Buffer.from(String(expectedHex), 'utf8');
  const b = Buffer.from(String(actualHex ?? ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export const razorpayAdapter = {
  isConfigured: () => env.HAS_RAZORPAY,

  /** Public key id, safe to send to the browser for Razorpay Checkout. */
  getKeyId: () => env.RAZORPAY_KEY_ID,

  /** Creates a Razorpay order. `amountMinor` is in paise for INR. */
  async createOrder({ amountMinor, currency, receipt, notes }) {
    assertConfigured();
    const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
    let response;
    try {
      response = await fetch(`${env.RAZORPAY_API_BASE_URL}/orders`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: amountMinor, currency, receipt, notes }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(502, ERROR_CODES.PAYMENT_PROVIDER_ERROR, 'Could not reach the payment provider');
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.id) {
      throw new AppError(
        502,
        ERROR_CODES.PAYMENT_PROVIDER_ERROR,
        body?.error?.description || 'The payment provider rejected the order'
      );
    }
    return body;
  },

  /** Checkout signature: HMAC-SHA256 of "<order_id>|<payment_id>" with the key secret. */
  verifyPaymentSignature({ orderId, paymentId, signature }) {
    assertConfigured();
    return safeEqualHex(hmacHex(env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), signature);
  },

  /** Webhook signature: HMAC-SHA256 of the raw request body with the webhook secret. */
  verifyWebhookSignature(rawBody, signature) {
    if (!env.RAZORPAY_WEBHOOK_SECRET || !rawBody) return false;
    return safeEqualHex(hmacHex(env.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);
  },
};
