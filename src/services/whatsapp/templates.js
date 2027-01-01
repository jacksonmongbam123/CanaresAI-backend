import { env } from '../../../config/env.js';
import { logger } from '../../utils/logger.js';

/**
 * The approved Twilio templates for each kind of message. A template's id is
 * not a secret, so each has its built-in value and an environment variable that
 * replaces it. Each takes one variable, {{1}}.
 */
const TEMPLATES = {
  event: ['TWILIO_WHATSAPP_EVENT_CONTENT_SID', 'HXca55bc2759789b2f337c88e6417be9fe'],
  task: ['TWILIO_WHATSAPP_TASK_CONTENT_SID', 'HX023966aa350a39a2e483e6b051ae08d5'],
  invitation: ['TWILIO_WHATSAPP_INVITATION_CONTENT_SID', 'HX416709de15b815adc391dbc4f39821cb'],
  friend: ['TWILIO_WHATSAPP_FRIEND_CONTENT_SID', 'HXe62ccd7776ff86bc46526a1430ca1107'],
  note: ['TWILIO_WHATSAPP_NOTE_CONTENT_SID', 'HXa848d64115e4fe32a5aa910a7d0691f1'],
};

const RECHECK_MS = 10 * 60_000;
const checked = new Map();

/** Asks Twilio whether WhatsApp has approved the template. An approval is remembered; anything else is asked again later. */
async function isApproved(sid) {
  const last = checked.get(sid);
  if (last && (last.approved || Date.now() - last.at < RECHECK_MS)) return last.approved;
  let approved = false;
  try {
    const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const res = await fetch(`https://content.twilio.com/v1/Content/${sid}/ApprovalRequests`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(5_000),
    });
    const payload = res.ok ? await res.json() : null;
    approved = payload?.whatsapp?.status === 'approved';
  } catch (err) {
    logger.warn('Could not check a WhatsApp template', { sid, error: err instanceof Error ? err.message : String(err) });
  }
  checked.set(sid, { approved, at: Date.now() });
  return approved;
}

/**
 * The template for this kind of message, or null when there is none WhatsApp
 * has approved, so the caller falls back to the reminder template. Without the
 * reminder template, templates are not set up on this server at all.
 */
export async function approvedTemplate(kind) {
  if (!env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return null;
  const entry = TEMPLATES[kind];
  if (!entry) return null;
  const sid = env[entry[0]] || entry[1];
  return (await isApproved(sid)) ? sid : null;
}
