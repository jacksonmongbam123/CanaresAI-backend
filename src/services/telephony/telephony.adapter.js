import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { timingSafeEqualHex } from '../../utils/crypto.js';
import { PLIVO_VERIFIED } from './plivo.adapter.js';

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const VOICE = env.TELEPHONY_VOICE || 'Polly.Aditi';
const LANGUAGE = env.TELEPHONY_LANGUAGE || 'en-IN';

const DEVANAGARI = /[\u0900-\u097F]/;

/**
 * How Twilio listens. Told one language, it cannot hear the other, so by default it uses the
 * model that follows English and Hindi as spoken. CALL_MULTILINGUAL=false, or another
 * TWILIO_SPEECH_MODEL, goes back to listening in TELEPHONY_LANGUAGE only.
 */
function speechSettings(language) {
  const model = process.env.TWILIO_SPEECH_MODEL || 'deepgram_nova-3';
  if (process.env.CALL_MULTILINGUAL === 'false') return { model: 'phone_call', language };
  return { model, language: model === 'deepgram_nova-3' ? 'multi' : language };
}

/** Every spoken line goes through here so the whole call keeps one voice. */
function sayTag(text, { voice = VOICE, language = LANGUAGE } = {}) {
  // A Hindi line needs the Hindi setting of the voice.
  const spoken = DEVANAGARI.test(text) ? 'hi-IN' : language;
  return `<Say voice="${escapeXml(voice)}" language="${escapeXml(spoken)}">${escapeXml(text)}</Say>`;
}

function twiml(...lines) {
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>', ...lines.map((l) => `  ${l}`), '</Response>'].join(
    '\n'
  );
}

export const telephonyAdapter = {
  /**
   * `params.authToken`, when given, is the owning tenant's own Twilio
   * (sub)account auth token — resolved by the caller before this is invoked,
   * since each subaccount's webhooks are signed with its own token, not the
   * main account's. Falls back to the single global token for numbers still
   * on the shared main account (today's default, pre-reseller).
   */
  verifyTwilioSignature(params) {
    if (params.signatureHeader === PLIVO_VERIFIED) return true;

    const secret = params.authToken || env.TWILIO_AUTH_TOKEN || env.TWILIO_WEBHOOK_SECRET;
    if (!secret) {
      return env.NODE_ENV !== 'production';
    }
    if (!params.signatureHeader) return false;

    const sortedKeys = Object.keys(params.payload).sort();
    let data = params.url;
    for (const key of sortedKeys) {
      data += `${key}${String(params.payload[key] ?? '')}`;
    }

    const expected = crypto.createHmac('sha1', secret).update(data).digest('base64');
    return timingSafeEqualHex(expected, params.signatureHeader);
  },

  /**
   * Greets the caller and, when recording is enabled, records a message.
   * `recordingCallbackUrl` tells Twilio where to report the finished recording so it can be
   * transcribed and summarised; without it no transcript is ever produced for a real call.
   */
  buildVoiceGreetingTwiml(greetingText, recordingEnabled, recordingCallbackUrl) {
    const say = sayTag(greetingText);
    if (!recordingEnabled) {
      return twiml(say, '<Pause length="1" />');
    }
    const callback = recordingCallbackUrl
      ? ` recordingStatusCallback="${escapeXml(recordingCallbackUrl)}" recordingStatusCallbackEvent="completed"`
      : '';
    return twiml(say, `<Record maxLength="180" playBeep="true" transcribe="false"${callback} />`);
  },

  /**
   * A conversational turn: speak `prompt`, then listen for speech and POST the
   * result to `actionUrl`.
   *
   * The trailing <Redirect> matters. When <Gather> times out with nothing heard,
   * Twilio falls through to the next verb instead of calling `action`, so without
   * it the call would simply go silent and hang up. The redirect re-enters our own
   * handler with noinput incremented, which is how re-prompting works.
   */
  buildGatherTwiml({ preamble, prompt, actionUrl, noInputUrl, language = LANGUAGE, voice = VOICE, timeoutSeconds = 5 }) {
    const say = prompt ? sayTag(prompt, { voice, language }) : '';
    const hearing = speechSettings(language);
    const gather = [
      `<Gather input="speech" action="${escapeXml(actionUrl)}" method="POST"`,
      ` speechTimeout="1" speechModel="${escapeXml(hearing.model)}" timeout="${Number(timeoutSeconds)}"`,
      ` language="${escapeXml(hearing.language)}">`,
    ].join('');
    // A preamble sits outside <Gather>, so the callee's "hello?" cannot cut it off.
    const lines = preamble ? [sayTag(preamble, { voice, language }), gather] : [gather];
    if (say) lines.push(`  ${say}`);
    lines.push('</Gather>');
    if (noInputUrl) {
      lines.push(`<Redirect method="POST">${escapeXml(noInputUrl)}</Redirect>`);
    } else {
      lines.push('<Hangup />');
    }
    return twiml(...lines);
  },

  /**
   * Used when the model is unreachable mid-conversation (quota, outage). Rather
   * than dropping the caller, fall back to taking a recorded message, which the
   * existing recording -> transcription -> summary pipeline already handles.
   */
  buildVoicemailFallbackTwiml(text, recordingCallbackUrl, language = LANGUAGE, voice = VOICE) {
    const callback = recordingCallbackUrl
      ? ` recordingStatusCallback="${escapeXml(recordingCallbackUrl)}" recordingStatusCallbackEvent="completed"`
      : '';
    return twiml(
      sayTag(text, { voice, language }),
      `<Record maxLength="120" playBeep="true" transcribe="false"${callback} />`,
      '<Hangup />'
    );
  },

  buildSayAndHangupTwiml(text) {
    return twiml(sayTag(text), '<Hangup />');
  },

  buildForwardTwiml(number) {
    return twiml(`<Dial>${escapeXml(number)}</Dial>`);
  },

  buildRejectTwiml() {
    return twiml('<Reject reason="rejected" />');
  },

  /**
   * Hands the call to Twilio's Conversation Relay: Twilio does the speech-to-text
   * and text-to-speech itself and streams plain text turns over the WebSocket at
   * `wsUrl` (see src/sockets/relay.ws.js), so the bridge never touches raw audio.
   */
  buildConversationRelayTwiml({ wsUrl, token, welcomeGreeting, voice = VOICE, language = LANGUAGE }) {
    return twiml(
      '<Connect>',
      `  <ConversationRelay url="${escapeXml(wsUrl)}" welcomeGreeting="${escapeXml(
        welcomeGreeting
      )}" voice="${escapeXml(voice)}" language="${escapeXml(language)}">`,
      `    <Parameter name="token" value="${escapeXml(token)}" />`,
      '  </ConversationRelay>',
      '</Connect>'
    );
  },

  /** Recording downloads are only fetched from Twilio (or localhost outside production). */
  isAllowedRecordingUrl(recordingUrl) {
    let url;
    try {
      url = new URL(recordingUrl);
    } catch {
      return false;
    }
    const from = (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`);
    if (url.protocol === 'https:' && (from('twilio.com') || from('plivo.com'))) {
      return true;
    }
    return env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
  },

  /**
   * Downloads a finished call recording as MP3. Twilio needs HTTP basic auth
   * unless disabled on the account. `accountSid`/`authToken`, when given,
   * are the owning tenant's own subaccount credentials — a subaccount's
   * recordings aren't reachable with the main account's credentials alone
   * once the number lives under a subaccount. Falls back to the main
   * account's credentials for numbers still on the shared default.
   */
  async downloadRecording(recordingUrl, { accountSid, authToken, maxBytes = 25 * 1024 * 1024 } = {}) {
    if (!this.isAllowedRecordingUrl(recordingUrl)) {
      throw new Error('Recording URL is not a Twilio address');
    }
    const sid = accountSid || env.TWILIO_ACCOUNT_SID;
    const token = authToken || env.TWILIO_AUTH_TOKEN;
    const headers = {};
    // Twilio's credentials go to Twilio only; Plivo recording addresses open without them
    if (sid && token && !new URL(recordingUrl).hostname.endsWith('plivo.com')) {
      headers.Authorization = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
    }
    const res = await fetch(recordingUrl.endsWith('.mp3') ? recordingUrl : `${recordingUrl}.mp3`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      throw new Error(`Recording download failed with HTTP ${res.status}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new Error('Recording download was empty');
    if (buffer.length > maxBytes) throw new Error('Recording is larger than the allowed size');
    return buffer;
  },
};
