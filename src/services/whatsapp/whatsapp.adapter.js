import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';

/**
 * WhatsApp Cloud API.
 *
 * Server-side only, by design: the access token can send messages as the
 * business and bill the account, so it never leaves the backend. Meta's
 * browser SDK (FB.api) cannot do this — it authenticates a Facebook user,
 * not a business phone number.
 */

const GRAPH = 'https://graph.facebook.com';

/** Meta rejects free-form text more than 24 hours after the customer wrote. */
export const CUSTOMER_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Hints for Cloud API error codes. These are added to Meta's own message,
 * never used in place of it: Meta says which object was not found or which
 * template was missing, and that detail is the whole diagnosis.
 */
const KNOWN_ERRORS = {
  131047: 'Outside the 24-hour window — only an approved template can be sent now.',
  131026: 'That number cannot receive WhatsApp messages — it may not be on WhatsApp.',
  131030:
    'That number is not on this app\'s allowed recipient list. While the app is in development, add it under WhatsApp > API Setup.',
  131031:
    'The WhatsApp Business Account is locked by Meta, so no message can be delivered. Check Account Quality in WhatsApp Manager and request a review there.',
  131049: 'Meta held this message back to protect the user experience — a per-user marketing limit.',
  131051: 'Unsupported message type.',
  132000: 'The template exists but the number of variables supplied does not match it.',
  132001: 'No approved template with that name and language. hello_world exists only in en_US.',
  133010: 'This phone number is not registered with the Cloud API.',
  190: 'The WhatsApp access token is invalid or has expired.',
  100: 'Check WHATSAPP_PHONE_NUMBER_ID — this is what Meta returns when the id does not exist.',
  80007: 'Rate limit reached for this phone number.',
};

/**
 * One sentence a person can act on, from Meta's own words plus our hint.
 * Used for both a rejected send and a failed delivery: the second is the one
 * that matters most, because the API already answered 200 and the message
 * would otherwise sit at "sent" forever with no reason attached.
 */
export function describeGraphError(err) {
  if (!err) return null;
  const parts = [err.error_data?.details, err.message ?? err.title].filter(Boolean);
  const hint = KNOWN_ERRORS[err.code];
  if (hint) parts.push(hint);
  const text = [...new Set(parts)].join(' — ');
  return err.code ? `(#${err.code}) ${text}` : text || null;
}

function graphUrl(path) {
  return `${GRAPH}/${env.WHATSAPP_GRAPH_VERSION}/${path}`;
}

function assertConfigured() {
  if (!env.HAS_WHATSAPP) {
    throw new AppError(
      503,
      ERROR_CODES.SERVICE_UNAVAILABLE,
      'WhatsApp is not configured. Set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.'
    );
  }
}

async function callGraph(path, { method = 'POST', body } = {}) {
  assertConfigured();
  const res = await fetch(graphUrl(path), {
    method,
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const err = payload?.error ?? {};
    const code = err.code;

    // Meta's own words come first and are never dropped: error 100 alone says
    // only "something is wrong", while the message underneath names the
    // object that was not found. Logged in full so the cause survives even
    // when the user only sees the short form.
    logger.warn({
      message: 'WhatsApp Cloud API rejected a request',
      path,
      status: res.status,
      code,
      subcode: err.error_subcode,
      metaMessage: err.message,
      metaDetails: err.error_data?.details,
      traceId: err.fbtrace_id,
    });

    const parts = [err.error_data?.details, err.message].filter(Boolean);
    const hint = KNOWN_ERRORS[code];
    if (hint) parts.push(hint);
    const detail = parts.length > 0 ? parts.join(' — ') : `HTTP ${res.status}`;

    throw new AppError(502, ERROR_CODES.MESSAGING_PROVIDER_ERROR, `WhatsApp: ${detail}`, {
      code,
      subcode: err.error_subcode,
      traceId: err.fbtrace_id,
    });
  }
  return payload;
}

export const whatsappAdapter = {
  isConfigured() {
    return Boolean(env.HAS_WHATSAPP);
  },

  /**
   * Verifies X-Hub-Signature-256 over the exact bytes Meta sent. The parsed
   * body cannot be used: re-serialising changes key order and whitespace, so
   * the digest would never match.
   */
  verifySignature(rawBody, signatureHeader) {
    if (!env.WHATSAPP_APP_SECRET || !rawBody || !signatureHeader) return false;

    const provided = String(signatureHeader).replace(/^sha256=/i, '');
    const expected = crypto
      .createHmac('sha256', env.WHATSAPP_APP_SECRET)
      .update(rawBody)
      .digest('hex');

    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    // timingSafeEqual throws when lengths differ, so compare those first.
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  },

  /** Meta's GET handshake, performed once when the webhook URL is saved. */
  verifyWebhookChallenge({ mode, token, challenge }) {
    if (!env.WHATSAPP_VERIFY_TOKEN) return null;
    if (mode !== 'subscribe') return null;
    if (token !== env.WHATSAPP_VERIFY_TOKEN) return null;
    return challenge ?? '';
  },

  async sendText(to, body, { previewUrl = false } = {}) {
    return callGraph(`${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: previewUrl, body },
      },
    });
  },

  /** The only message type allowed outside the 24-hour window. */
  async sendTemplate(to, templateName, languageCode = 'en_US', components = []) {
    return callGraph(`${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
          name: templateName,
          language: { code: languageCode },
          ...(components.length ? { components } : {}),
        },
      },
    });
  },

  async markRead(messageId) {
    return callGraph(`${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      body: { messaging_product: 'whatsapp', status: 'read', message_id: messageId },
    });
  },
};

/**
 * Flattens Meta's nested webhook envelope into the messages and delivery
 * statuses it carries: entry[].changes[].value.{messages,statuses,contacts}
 */
export function parseWebhookPayload(payload) {
  const messages = [];
  const statuses = [];

  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value ?? {};
      const contactName = value?.contacts?.[0]?.profile?.name ?? null;

      for (const m of value.messages ?? []) {
        messages.push({
          waMessageId: m.id,
          from: m.from,
          contactName,
          type: m.type,
          // Only a few types carry text a person could read.
          body:
            m.text?.body ??
            m.button?.text ??
            m.interactive?.list_reply?.title ??
            m.interactive?.button_reply?.title ??
            null,
          timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : null,
        });
      }

      for (const s of value.statuses ?? []) {
        statuses.push({
          waMessageId: s.id,
          recipient: s.recipient_id,
          status: s.status,
          timestamp: s.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : null,
          errorMessage: describeGraphError(s.errors?.[0]),
        });
      }
    }
  }

  return { messages, statuses };
}

/** True while a free-form reply is still allowed for this conversation. */
export function isWithinCustomerWindow(lastInboundAt, now = Date.now()) {
  if (!lastInboundAt) return false;
  const last = new Date(lastInboundAt).getTime();
  if (Number.isNaN(last)) return false;
  return now - last < CUSTOMER_WINDOW_MS;
}
