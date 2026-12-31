/**
 * Plivo front end for the Twilio call handlers: incoming Plivo requests are put
 * into Twilio's shape, and the TwiML they answer with is translated to Plivo XML.
 * Used for calls that arrive on the Plivo number (forwarded missed/declined calls).
 */
import crypto from 'crypto';
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';
import { isDevanagari, multilingualCalls, needsGeneratedVoice, prepareClip } from './callSpeech.js';

/** Marks a request whose Plivo signature was already checked. HTTP headers can only be strings. */
export const PLIVO_VERIFIED = Symbol('plivo-verified');

/** Placing calls from the Plivo number. */
export const plivoRestAdapter = {
  isConfigured() {
    return Boolean(env.PLIVO_AUTH_ID && env.PLIVO_AUTH_TOKEN && env.PLIVO_PHONE_NUMBER);
  },

  /** An Indian Plivo number is for calls within India; anyone abroad is rung through Twilio. */
  canCall(to) {
    if (!this.isConfigured()) return false;
    return !env.PLIVO_PHONE_NUMBER.startsWith('+91') || String(to).startsWith('+91');
  },

  async createCall({ to, from, url, statusCallback }) {
    const res = await fetch(`https://api.plivo.com/v1/Account/${env.PLIVO_AUTH_ID}/Call/`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.PLIVO_AUTH_ID}:${env.PLIVO_AUTH_TOKEN}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: from.replace('+', ''),
        to: to.replace('+', ''),
        answer_url: url,
        answer_method: 'POST',
        hangup_url: statusCallback,
        hangup_method: 'POST',
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      const message = payload?.error || `Plivo request failed with HTTP ${res.status}`;
      logger.warn('Plivo rejected a call', { status: res.status, plivoMessage: message });
      throw new AppError(502, ERROR_CODES.MESSAGING_PROVIDER_ERROR, `Plivo: ${message}`);
    }
    const id = payload.request_uuid;
    return { sid: Array.isArray(id) ? id[0] : id, status: 'queued' };
  },
};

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
    // Plivo's words for a call nobody picked up.
    ...(body.CallStatus === 'timeout' ? { CallStatus: 'no-answer' } : {}),
    ...(body.CallStatus === 'cancel' ? { CallStatus: 'canceled' } : {}),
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
const unescapeXml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/**
 * Listen by recording: the prompt is spoken, then one utterance is recorded and
 * posted to the address that also counts silences, so a silent recording is
 * re-prompted like any other missed reply.
 */
function listenByRecording(xml) {
  // Seconds of silence that end a reply: each one is dead air before the answer.
  const silence = Number(process.env.CALL_SILENCE_SECONDS) || 2;
  return xml.replace(
    /<GetInput\b[^>]*>\s*([\s\S]*?)\s*<\/GetInput>\s*<Redirect method="POST">([^<]*)<\/Redirect>/g,
    (_, prompt, url) =>
      `${prompt}\n  <Record action="${url}" method="POST" fileFormat="mp3" timeout="${silence}" maxLength="30" playBeep="false" redirect="true" />\n  <Redirect method="POST">${url}</Redirect>`
  );
}

/** Speaks text in scripts Plivo's voice cannot read from audio generated for it. */
export function speakAnyLanguage(xml, requestUrl) {
  return xml.replace(/<Speak\b([^>]*)>([\s\S]*?)<\/Speak>/g, (whole, attrs, inner) => {
    if (needsGeneratedVoice(inner)) {
      const id = prepareClip(unescapeXml(inner));
      return `<Play>${new URL(`/api/v1/webhooks/plivo/tts/${id}.wav`, requestUrl)}</Play>`;
    }
    return isDevanagari(inner) ? whole.replace(/language="[^"]*"/, 'language="hi-IN"') : whole;
  });
}

/** Translates the TwiML this app generates (and only that) into Plivo XML. */
export function toPlivoXml(twiml, { requestUrl, keepSpeak = false }) {
  const voice = env.PLIVO_VOICE;
  const language = env.TELEPHONY_LANGUAGE;
  // "multi" is Twilio's word; Plivo has to be told one language.
  const listen = (action, lang = language) =>
    `<GetInput inputType="speech" action="${action}" method="POST" language="${lang === 'multi' ? language : lang}" executionTimeout="15" speechEndTimeout="auto">`;

  const recorded = new URL('/api/v1/webhooks/plivo/recording', requestUrl).toString();

  const xml = (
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
  if (!multilingualCalls()) return xml;
  const listening = listenByRecording(xml);
  // keepSpeak: the caller voices the lines itself (see koyal.js).
  return keepSpeak ? listening : speakAnyLanguage(listening, requestUrl);
}
