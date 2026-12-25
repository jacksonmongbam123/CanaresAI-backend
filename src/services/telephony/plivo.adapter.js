/**
 * Plivo front end for the Twilio call handlers: incoming Plivo requests are put
 * into Twilio's shape, and the TwiML they answer with is translated to Plivo XML.
 * Used for calls that arrive on the Plivo number (forwarded missed/declined calls).
 */
import crypto from 'crypto';
import { env } from '../../../config/env.js';

/** Marks a request whose Plivo signature was already checked. HTTP headers can only be strings. */
export const PLIVO_VERIFIED = Symbol('plivo-verified');

/** V3 signature, built the same way as Plivo's own SDK builds it for a POST. */
export function plivoSignature({ url, params, nonce, authToken }) {
  const u = new URL(url);
  let base = `${u.protocol}//${u.host}${u.pathname}`;
  const query = [...u.searchParams.entries()].map(([k, v]) => `${k}=${v}`).sort().join('&');
  const posted = Object.keys(params).sort().map((k) => `${k}${params[k]}`).join('');
  if (query || posted) base += `?${query}`;
  if (query && posted) base += '.';
  return crypto.createHmac('sha256', authToken).update(`${base}${posted}.${nonce}`).digest('base64');
}

export function verifyPlivoSignature({ url, params, nonce, signature }) {
  if (!env.PLIVO_AUTH_TOKEN) return env.NODE_ENV !== 'production';
  if (!nonce || !signature) return false;
  const expected = Buffer.from(plivoSignature({ url, params, nonce, authToken: env.PLIVO_AUTH_TOKEN }));
  return String(signature)
    .split(',')
    .some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), expected));
}

const e164 = (n) => (n && /^\d{8,15}$/.test(n) ? `+${n}` : n);

/** Plivo's field names and numbers, as the Twilio handlers expect them. */
export function toTwilioPayload(body = {}) {
  return {
    ...body,
    CallSid: body.CallUUID,
    From: e164(body.From),
    To: e164(body.To),
    ...(body.ForwardedFrom ? { ForwardedFrom: e164(body.ForwardedFrom) } : {}),
    ...(body.Speech !== undefined ? { SpeechResult: body.Speech, Confidence: body.SpeechConfidenceScore } : {}),
    ...(body.RecordUrl ? { RecordingUrl: body.RecordUrl } : {}),
    ...(body.Duration !== undefined ? { CallDuration: body.Duration } : {}),
  };
}

const attr = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const toPlivoUrl = (url) => url.replace('/webhooks/telephony/', '/webhooks/plivo/');

/** Translates the TwiML this app generates (and only that) into Plivo XML. */
export function toPlivoXml(twiml, { requestUrl }) {
  const voice = env.PLIVO_VOICE;
  const language = env.TELEPHONY_LANGUAGE;
  const listen = (action, lang = language) =>
    `<GetInput inputType="speech" action="${action}" method="POST" language="${lang}" executionTimeout="15" speechEndTimeout="auto">`;

  const recorded = new URL('/api/v1/webhooks/plivo/recording', requestUrl).toString();

  return (
    twiml
      .replace(/<Start><Recording\b[^>]*\/><\/Start>/, `<Record recordSession="true" maxLength="3600" redirect="false" callbackUrl="${recorded}" />`)
      // Conversation Relay is Twilio-only: hold the same conversation turn by turn instead.
      .replace(/<Connect>\s*<ConversationRelay[\s\S]*?<\/Connect>/, (block) => {
        const action = new URL('/api/v1/webhooks/plivo/gather', requestUrl).toString();
        const greeting = attr(block, 'welcomeGreeting') || '';
        return `${listen(action)}\n  <Speak voice="${voice}" language="${language}">${greeting}</Speak>\n</GetInput>\n<Redirect method="POST">${action}?noinput=1</Redirect>`;
      })
      .replace(/<Gather\b[^>]*>/g, (tag) => listen(toPlivoUrl(attr(tag, 'action')), attr(tag, 'language')))
      .replace(/<\/Gather>/g, '</GetInput>')
      .replace(/<Say\b[^>]*>/g, `<Speak voice="${voice}" language="${language}">`)
      .replace(/<\/Say>/g, '</Speak>')
      .replace(/<Redirect\b[^>]*>([^<]*)<\/Redirect>/g, (_, url) => `<Redirect method="POST">${toPlivoUrl(url)}</Redirect>`)
      .replace(/<Pause length=/g, '<Wait length=')
      .replace(/<Reject\b[^>]*\/>/g, '<Hangup reason="rejected" />')
      .replace(/<Record\b(?![^>]*recordSession)[^>]*\/>/g, (tag) => `<Record maxLength="${attr(tag, 'maxLength') || 120}" playBeep="true" redirect="false" callbackUrl="${recorded}" />`)
      .replace(/<Dial>([^<]*)<\/Dial>/g, '<Dial><Number>$1</Number></Dial>')
  );
}
