import crypto from 'node:crypto';
import { env } from '../../../../config/env.js';

const NOTICE = 'This call is being recorded.';
const LINK_TTL_MS = 60 * 60 * 1000;

/**
 * Starts recording a conversation and says so. Only spoken conversations are wrapped:
 * voicemail already has its own <Record>, and forwarded or rejected calls are left alone.
 */
export function withRecording(twiml, requestUrl) {
  if (env.CALL_RECORDING === 'false' || !/<Gather|<Connect/.test(twiml)) return twiml;
  const callback = new URL('/api/v1/webhooks/telephony/recording', requestUrl).toString();
  const told = /being recorded|may be recorded/i.test(twiml);
  return twiml.replace(
    '<Response>',
    `<Response>\n  <Start><Recording recordingStatusCallback="${callback}" recordingStatusCallbackEvent="completed" /></Start>` +
      (told ? '' : `\n  <Say voice="${env.TELEPHONY_VOICE || 'Polly.Aditi'}" language="${env.TELEPHONY_LANGUAGE || 'en-IN'}">${NOTICE}</Say>`)
  );
}

// Outside production a fixed fallback keeps local runs working without secrets
const secret = () => env.JWT_ACCESS_SECRET || env.TWILIO_AUTH_TOKEN || (env.NODE_ENV !== 'production' ? 'dev-recordings' : null);

const sign = (callId, expires) => crypto.createHmac('sha256', secret()).update(`${callId}.${expires}`).digest('base64url');

/** A short-lived address an audio player can open without sending a login header. */
export function recordingLink(callId) {
  const expires = Date.now() + LINK_TTL_MS;
  const url = new URL(`/api/v1/recordings/${callId}`, env.APP_URL);
  url.searchParams.set('expires', String(expires));
  url.searchParams.set('token', sign(callId, expires));
  return url.toString();
}

export function isValidRecordingToken(callId, expires, token) {
  if (!secret() || !(Number(expires) > Date.now())) return false;
  const expected = Buffer.from(sign(callId, Number(expires)));
  const given = Buffer.from(String(token || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
