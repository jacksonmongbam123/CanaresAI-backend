// Plivo calls listen by recording each reply, and speak other scripts from generated audio.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { toPlivoXml } = await import('../src/services/telephony/plivo.adapter.js');
const { pcmToWav } = await import('../src/services/telephony/callSpeech.js');
const { telephonyAdapter } = await import('../src/services/telephony/telephony.adapter.js');

const requestUrl = 'https://api.example.com/api/v1/webhooks/plivo/incoming';
const turn = (prompt) =>
  telephonyAdapter.buildGatherTwiml({
    prompt,
    actionUrl: 'https://api.example.com/api/v1/webhooks/telephony/gather',
    noInputUrl: 'https://api.example.com/api/v1/webhooks/telephony/gather?noinput=1',
  });

describe('multilingual Plivo turns', () => {
  it('records the reply and counts silence', () => {
    const xml = toPlivoXml(turn('How can I help?'), { requestUrl });
    assert.doesNotMatch(xml, /GetInput/);
    assert.match(xml, /<Speak[^>]*>How can I help\?<\/Speak>\s*<Record action="[^"]*\/plivo\/gather\?noinput=1"/);
  });

  it('speaks Hindi with the Hindi voice setting', () => {
    assert.match(toPlivoXml(turn('आप कैसे हैं?'), { requestUrl }), /<Speak[^>]*language="hi-IN"/);
  });

  it('plays generated audio for Kannada', () => {
    const xml = toPlivoXml(turn('ನಮಸ್ಕಾರ'), { requestUrl });
    assert.match(xml, /<Play>https:\/\/api\.example\.com\/api\/v1\/webhooks\/plivo\/tts\/[0-9a-f]{48}\.wav<\/Play>/);
  });

  it('wraps PCM in a WAV header', () => {
    const wav = pcmToWav(Buffer.alloc(10));
    assert.equal(wav.length, 54);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  });
});

describe('switched off', () => {
  it('falls back to Plivo speech recognition', () => {
    process.env.CALL_MULTILINGUAL = 'false';
    try {
      assert.match(toPlivoXml(turn('Hello'), { requestUrl }), /<GetInput inputType="speech"/);
    } finally {
      delete process.env.CALL_MULTILINGUAL;
    }
  });
});
