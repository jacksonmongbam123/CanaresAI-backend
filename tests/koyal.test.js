// Forwarded calls are voiced by Koyal, and keep the standard voice if it fails.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

process.env.PLIVO_AUTH_ID = 'MAtest';
process.env.PLIVO_AUTH_TOKEN = 'token';
const { withHumanVoice, languageOf } = await import('../src/services/telephony/koyal.js');

const real = globalThis.fetch;
after(() => {
  globalThis.fetch = real;
});

const requestUrl = 'https://api.example.com/api/v1/webhooks/plivo/incoming';
const xml = '<Response><Speak voice="Polly.Aditi">Hello &amp; welcome</Speak><Speak>ನಮಸ್ಕಾರ</Speak></Response>';

describe('Koyal voice', () => {
  it('plays generated audio, picking a voice for the language', async () => {
    const sent = [];
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).endsWith('/Voices/')) {
        return Response.json({
          voices: [
            { voice_id: 'en1', name: 'Prerna', languages: ['en-IN'] },
            { voice_id: 'kn1', name: 'Spoorthi', languages: ['kn'] },
          ],
        });
      }
      sent.push(JSON.parse(options.body));
      return new Response(Buffer.from('RIFF'));
    };
    const out = await withHumanVoice(xml, requestUrl);
    assert.doesNotMatch(out, /Speak/);
    assert.equal(out.match(/<Play>/g).length, 2);
    assert.deepEqual(sent.map((b) => [b.voice_id, b.text]), [['en1', 'Hello & welcome'], ['kn1', 'ನಮಸ್ಕಾರ']]);
  });

  it('keeps the standard voice when generation fails', async () => {
    globalThis.fetch = async () => new Response('no', { status: 403 });
    const line = '<Response><Speak voice="Polly.Aditi">A new line</Speak></Response>';
    assert.equal(await withHumanVoice(line, requestUrl), line);
  });

  it('reads the language from the script', () => {
    assert.deepEqual(['Hi', 'आप', 'ನೀವು', 'நீங்கள்'].map(languageOf), ['en', 'hi', 'kn', 'ta']);
  });
});
