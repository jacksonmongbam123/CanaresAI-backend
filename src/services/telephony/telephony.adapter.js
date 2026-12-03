import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { timingSafeEqualHex } from '../../utils/crypto.js';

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

  buildVoiceGreetingTwiml(greetingText, recordingEnabled) {
    const escaped = greetingText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Response>',
      `  <Say voice="alice">${escaped}</Say>`,
      recordingEnabled
        ? '  <Record maxLength="180" playBeep="true" transcribe="false" />'
        : '  <Pause length="1" />',
      '</Response>',
    ].join('\n');
  },
};
