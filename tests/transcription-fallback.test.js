import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.GROQ_API_KEY ||= 'test-groq-key';

describe('audio transcription', () => {
  it('sends the audio to Groq Whisper and reads the text back', async (t) => {
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'hello' }));

    const res = await groqAdapter.transcribeAudio(Buffer.from('x').toString('base64'), 'audio/ogg; codecs=opus');

    assert.equal(res.output, 'hello');
    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.match(url, /\/audio\/transcriptions$/);
    assert.equal(init.body.get('file').name, 'audio.ogg');
  });
});
