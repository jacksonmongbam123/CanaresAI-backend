import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { timingSafeEqualHex } from '../../utils/crypto.js';

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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
  buildVoiceGreetingTwiml(greetingText, recordingEnabled, recordingCallbackUrl) {
    const say = `<Say voice="alice">${escapeXml(greetingText)}</Say>`;
    if (!recordingEnabled) {
      return twiml(say, '<Pause length="1" />');
    }
    const callback = recordingCallbackUrl
      ? ` recordingStatusCallback="${escapeXml(recordingCallbackUrl)}" recordingStatusCallbackEvent="completed"`
      : '';
    return twiml(say, `<Record maxLength="180" playBeep="true" transcribe="false"${callback} />`);
  },

  buildSayAndHangupTwiml(text) {
    return twiml(`<Say voice="alice">${escapeXml(text)}</Say>`, '<Hangup />');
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
