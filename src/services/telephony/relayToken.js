import crypto from 'node:crypto';
import { env } from '../../../config/env.js';

/**
 * Proof that a Conversation Relay socket belongs to a call we answered. It goes
 * to Twilio inside the signed webhook reply and comes back in the socket's
 * first message, so someone who only knows a call's ID cannot join it.
 */
export const relayToken = (callSid) =>
  crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(`relay:${callSid}`).digest('hex');

export function isValidRelayToken(callSid, token) {
  const expected = Buffer.from(relayToken(callSid));
  const given = Buffer.from(String(token || ''));
  return Boolean(callSid) && given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
