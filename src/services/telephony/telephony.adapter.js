import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { ttsAudioService } from './ttsAudio.service.js';
import { timingSafeEqualHex } from '../../utils/crypto.js';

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

/**
 * Every spoken line goes through here. When ElevenLabs is configured
 * (ELEVENLABS_API_KEY set), the line is synthesized with the configured
 * ElevenLabs voice and played back via <Play> — Twilio's <Say> only speaks
 * its own built-in Polly/Google voices, it has no way to use an arbitrary
 * ElevenLabs voice directly. If ElevenLabs isn't configured, or a synthesis
 * call fails, this falls back to Twilio's own <Say> with TELEPHONY_VOICE so
 * a call is never dropped over a TTS provider hiccup.
 *
 * `baseUrl` must be the public origin Twilio can reach (the same host that
 * received this webhook) — it's how the synthesized clip gets served back
 * to Twilio's <Play> fetch. See ttsAudio.service.js.
 */
async function speakTag(text, { voice = VOICE, language = LANGUAGE, baseUrl } = {}) {
  if (baseUrl) {
    const playUrl = await ttsAudioService.getPlayableUrl(text, baseUrl);
    if (playUrl) {
      return `<Play>${escapeXml(playUrl)}</Play>`;
    }
  }
  return `<Say voice="${escapeXml(voice)}" language="${escapeXml(language)}">${escapeXml(text)}</Say>`;
}

function twiml(...lines) {
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>', ...lines.map((l) => `  ${l}`), '</Response>'].join(
    '\n'
  );
}

export const telephonyAdapter = {
  verifyTwilioSignature(params) {
    const secret = env.TWILIO_AUTH_TOKEN || env.TWILIO_WEBHOOK_SECRET;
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
  async buildVoiceGreetingTwiml(greetingText, recordingEnabled, recordingCallbackUrl, baseUrl) {
    const say = await speakTag(greetingText, { baseUrl });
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
  async buildGatherTwiml({ prompt, actionUrl, noInputUrl, language = LANGUAGE, voice = VOICE, timeoutSeconds = 5, baseUrl }) {
    const say = prompt ? await speakTag(prompt, { voice, language, baseUrl }) : '';
    const gather = [
      `<Gather input="speech" action="${escapeXml(actionUrl)}" method="POST"`,
      ` speechTimeout="auto" speechModel="phone_call" timeout="${Number(timeoutSeconds)}"`,
      ` language="${escapeXml(language)}">`,
    ].join('');
    const lines = [gather];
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
  async buildVoicemailFallbackTwiml(text, recordingCallbackUrl, { language = LANGUAGE, voice = VOICE, baseUrl } = {}) {
    const callback = recordingCallbackUrl
      ? ` recordingStatusCallback="${escapeXml(recordingCallbackUrl)}" recordingStatusCallbackEvent="completed"`
      : '';
    return twiml(
      await speakTag(text, { voice, language, baseUrl }),
      `<Record maxLength="120" playBeep="true" transcribe="false"${callback} />`,
      '<Hangup />'
    );
  },

  async buildSayAndHangupTwiml(text, baseUrl) {
    return twiml(await speakTag(text, { baseUrl }), '<Hangup />');
  },

  buildForwardTwiml(number) {
    return twiml(`<Dial>${escapeXml(number)}</Dial>`);
  },

  buildRejectTwiml() {
    return twiml('<Reject reason="rejected" />');
  },

  /** Recording downloads are only fetched from Twilio (or localhost outside production). */
  isAllowedRecordingUrl(recordingUrl) {
    let url;
    try {
      url = new URL(recordingUrl);
    } catch {
      return false;
    }
    if (url.protocol === 'https:' && (url.hostname === 'twilio.com' || url.hostname.endsWith('.twilio.com'))) {
      return true;
    }
    return env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
  },

  /** Downloads a finished call recording as MP3. Twilio needs HTTP basic auth unless disabled on the account. */
  async downloadRecording(recordingUrl, maxBytes = 25 * 1024 * 1024) {
    if (!this.isAllowedRecordingUrl(recordingUrl)) {
      throw new Error('Recording URL is not a Twilio address');
    }
    const headers = {};
    if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
      headers.Authorization = `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`;
    }
    const res = await fetch(`${recordingUrl}.mp3`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      throw new Error(`Recording download failed with HTTP ${res.status}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new Error('Recording download was empty');
    if (buffer.length > maxBytes) throw new Error('Recording is larger than the allowed size');
    return buffer;
  },
};
