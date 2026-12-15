import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';

/**
 * Twilio's REST API (outbound calls, SMS, Verify). Server-side only — the
 * Account SID / Auth Token can place calls and send messages that bill the
 * account, so they never leave the backend.
 *
 * Plain fetch + HTTP Basic Auth, no `twilio` SDK dependency, matching the
 * rest of this codebase's provider adapters (see whatsapp.adapter.js).
 */

function assertConfigured() {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    throw new AppError(
      503,
      ERROR_CODES.SERVICE_UNAVAILABLE,
      'Twilio is not configured. Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.'
    );
  }
}

function authHeader() {
  const token = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  return `Basic ${token}`;
}

function toForm(body) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  return params;
}

async function callTwilio(path, body, { base = 'https://api.twilio.com/2010-04-01' } = {}) {
  assertConfigured();
  const url = `${base}${path}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: toForm(body),
    signal: AbortSignal.timeout(20_000),
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const message = payload?.message || `Twilio request failed with HTTP ${res.status}`;
    logger.warn({
      message: 'Twilio REST API rejected a request',
      path,
      status: res.status,
      code: payload?.code,
      twilioMessage: payload?.message,
      moreInfo: payload?.more_info,
    });
    throw new AppError(
      502,
      ERROR_CODES.MESSAGING_PROVIDER_ERROR,
      payload?.code ? `(#${payload.code}) ${message}` : message
    );
  }
  return payload;
}

export const twilioRestAdapter = {
  isConfigured() {
    return Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
  },

  /** Places an outbound call; Twilio requests `url` for TwiML once the callee answers. */
  async createCall({ to, from, url, statusCallback }) {
    const payload = await callTwilio(`/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json`, {
      To: to,
      From: from,
      Url: url,
      StatusCallback: statusCallback,
      StatusCallbackEvent: 'initiated ringing answered completed',
      StatusCallbackMethod: 'POST',
    });
    return { sid: payload.sid, status: payload.status };
  },

  /** Sends a plain SMS. */
  async sendSms({ to, from, body, statusCallback }) {
    const payload = await callTwilio(`/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
      To: to,
      From: from,
      Body: body,
      StatusCallback: statusCallback,
    });
    return { sid: payload.sid, status: payload.status };
  },

  /** Verify v2 — starts an OTP challenge over SMS or voice call. */
  async startVerification({ to, channel = 'sms' }) {
    if (!env.TWILIO_VERIFY_SERVICE_SID) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Twilio Verify is not configured. Set TWILIO_VERIFY_SERVICE_SID.'
      );
    }
    const payload = await callTwilio(
      `/Services/${env.TWILIO_VERIFY_SERVICE_SID}/Verifications`,
      { To: to, Channel: channel },
      { base: 'https://verify.twilio.com/v2' }
    );
    return { sid: payload.sid, status: payload.status };
  },

  /** Verify v2 — checks the code the caller/texter read back. */
  async checkVerification({ to, code }) {
    if (!env.TWILIO_VERIFY_SERVICE_SID) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Twilio Verify is not configured. Set TWILIO_VERIFY_SERVICE_SID.'
      );
    }
    const payload = await callTwilio(
      `/Services/${env.TWILIO_VERIFY_SERVICE_SID}/VerificationCheck`,
      { To: to, Code: code },
      { base: 'https://verify.twilio.com/v2' }
    );
    return { status: payload.status, valid: payload.status === 'approved' };
  },
};
