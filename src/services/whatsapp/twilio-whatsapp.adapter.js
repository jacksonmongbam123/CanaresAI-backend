import { env } from '../../../config/env.js';
import { whatsappSender } from '../telephony/numbers.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';

/**
 * WhatsApp over Twilio's Messaging API — a second provider alongside Meta's
 * own WhatsApp Cloud API (whatsapp.adapter.js). Both are kept: Meta's number
 * stays the existing WhatsApp Business inbox exactly as before, and this
 * lets a Twilio WhatsApp-enabled number carry the same features (inbox,
 * auto-reply, agent bridge, reminders-to-a-contact) as a second channel.
 * Picked per-conversation/per-call by src/services/whatsapp/whatsapp-provider.js —
 * nothing here decides when it's used.
 *
 * Plain fetch + HTTP Basic Auth against the Account SID/Auth Token, matching
 * twilioRest.adapter.js (Calls/SMS/Verify) rather than the `twilio` SDK — no
 * new dependency, same pattern the rest of this codebase's Twilio calls use.
 */

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

function assertConfigured() {
  if (!env.HAS_TWILIO_WHATSAPP) {
    throw new AppError(
      503,
      ERROR_CODES.SERVICE_UNAVAILABLE,
      'Twilio WhatsApp is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_WHATSAPP_NUMBER.'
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

/** Twilio addresses WhatsApp numbers as `whatsapp:+<E.164>` — accepts either
 *  digits-only (this codebase's usual storage form) or an already-prefixed value. */
function waAddress(number) {
  const digits = String(number || '')
    .replace(/^whatsapp:/i, '')
    .replace(/[^\d+]/g, '');
  if (!digits) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'A valid WhatsApp phone number is required');
  }
  return `whatsapp:${digits.startsWith('+') ? digits : `+${digits}`}`;
}

async function callTwilio(body) {
  assertConfigured();
  const res = await fetch(`${TWILIO_API_BASE}/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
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
    const message = payload?.message || `Twilio WhatsApp request failed with HTTP ${res.status}`;
    logger.warn('Twilio WhatsApp API rejected a request', {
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

export const twilioWhatsappAdapter = {
  isConfigured() {
    return Boolean(env.HAS_TWILIO_WHATSAPP);
  },

  /** Shape-compatible with whatsapp.adapter.js's sendText — both are called the
   *  same way by whatsapp.service.js via whatsapp-provider.js. */
  async sendText(to, body) {
    const payload = await callTwilio({
      From: waAddress(whatsappSender() || env.TWILIO_WHATSAPP_NUMBER),
      To: waAddress(to),
      Body: body,
      StatusCallback: env.TWILIO_WHATSAPP_STATUS_CALLBACK_URL || undefined,
    });
    return { messages: [{ id: payload.sid }] };
  },

  /**
   * Twilio WhatsApp templates are Content API templates addressed by
   * ContentSid, not Meta's name+language pair — `templateName` here IS the
   * ContentSid. `languageCode`/`components` are accepted (for call-site
   * parity with whatsapp.adapter.js's sendTemplate) but unused: every
   * template this codebase sends outside the 24-hour window is already
   * documented as plain, variable-free (see WHATSAPP_AGENT_TEMPLATE_NAME,
   * TWILIO_WHATSAPP_AGENT_CONTENT_SID and TWILIO_WHATSAPP_REMINDER_CONTENT_SID
   * in config/env.js), so there is nothing to fill in.
   */
  async sendTemplate(to, contentSid, languageCode, variables) {
    const payload = await callTwilio({
      From: waAddress(whatsappSender() || env.TWILIO_WHATSAPP_NUMBER),
      To: waAddress(to),
      ContentSid: contentSid,
      // {"1": "..."} fills {{1}} in the template. Meta's `components` array is not used here.
      ContentVariables: variables && !Array.isArray(variables) ? JSON.stringify(variables) : undefined,
      StatusCallback: env.TWILIO_WHATSAPP_STATUS_CALLBACK_URL || undefined,
    });
    return { messages: [{ id: payload.sid }] };
  },

  /**
   * Meta's Cloud API can send ad-hoc tappable quick-reply buttons inside the
   * 24-hour window with no pre-approval; Twilio's WhatsApp API cannot — real
   * buttons there only come from a Content Template with quick-reply actions,
   * pre-approved in the Twilio Console, which this codebase has no way to
   * register on the user's behalf. Parity fallback: send the same body text
   * plus an explicit instruction to reply with each button's own id (e.g.
   * "approve:<id>") — whatsapp-bridge.service.js's handleApprovalReply
   * already matches that pattern against a typed reply, not only a true
   * button payload, so approvals still work end to end over Twilio, just by
   * typing instead of tapping.
   */
  async sendInteractiveButtons(to, bodyText, buttons) {
    const instructions = buttons
      .slice(0, 3)
      .map((b) => `Reply "${b.id}" to ${String(b.title).toLowerCase()}.`)
      .join('\n');
    return this.sendText(to, `${bodyText}\n\n${instructions}`);
  },

  /**
   * Twilio serves inbound media straight from an authenticated URL carried on
   * the webhook payload — no separate id-to-URL resolution step like Meta's
   * two-call download. `mediaUrl` here is exactly the `mediaId` field
   * parseInboundMessage below puts on the normalised message (it IS the URL).
   */
  async downloadMedia(mediaUrl) {
    assertConfigured();
    const res = await fetch(mediaUrl, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new AppError(
        502,
        ERROR_CODES.MESSAGING_PROVIDER_ERROR,
        `Twilio WhatsApp: media download failed (HTTP ${res.status})`
      );
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    return { buffer, mimeType: res.headers.get('content-type') || 'application/octet-stream' };
  },
};

/**
 * Normalises one Twilio inbound-message webhook POST into the same shape
 * whatsapp.service.js already consumes from Meta's parseWebhookPayload
 * (whatsapp.adapter.js) — one message per call, since unlike Meta, Twilio
 * never batches several inbound messages into a single webhook delivery.
 */
export function parseInboundMessage(payload) {
  const from = String(payload.From || '')
    .replace(/^whatsapp:/i, '')
    .replace(/^\+/, '');
  const numMedia = Number(payload.NumMedia || 0);
  const hasMedia = numMedia > 0 && Boolean(payload.MediaUrl0);
  const mediaMimeType = payload.MediaContentType0 || null;
  const type = !hasMedia
    ? 'text'
    : mediaMimeType?.startsWith('audio')
      ? 'audio'
      : mediaMimeType?.startsWith('image')
        ? 'image'
        : 'document';

  return {
    waMessageId: payload.MessageSid || payload.SmsMessageSid || null,
    from,
    contactName: payload.ProfileName || null,
    type,
    body: payload.Body || null,
    // Twilio Content API quick-reply buttons echo back the payload we defined
    // for them on ButtonPayload — the Twilio equivalent of Meta's button_reply.id.
    interactiveReplyId: payload.ButtonPayload || null,
    mediaId: hasMedia ? payload.MediaUrl0 : null,
    mediaMimeType,
    mediaFilename: null,
    // Twilio's inbound webhook carries no message timestamp field of its own.
    timestamp: new Date().toISOString(),
  };
}

/** Normalises Twilio's separate status-callback webhook into the same shape as
 *  one entry of Meta's `statuses` array. */
export function parseStatusCallback(payload) {
  return {
    waMessageId: payload.MessageSid || payload.SmsSid || null,
    recipient: String(payload.To || '')
      .replace(/^whatsapp:/i, '')
      .replace(/^\+/, ''),
    status: String(payload.MessageStatus || '').toLowerCase(),
    timestamp: new Date().toISOString(),
    errorMessage: payload.ErrorCode ? `(#${payload.ErrorCode}) ${payload.ErrorMessage || 'Twilio delivery error'}` : null,
  };
}
