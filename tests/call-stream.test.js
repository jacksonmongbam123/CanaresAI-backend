// Live audio on forwarded calls: finding the caller's words, answering them, ending.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
let vad;
let stream;
let plivo;

before(async () => {
  h = await startHarness();
  vad = await import('../src/services/telephony/voiceActivity.js');
  stream = await import('../src/sockets/plivoStream.ws.js');
  plivo = await import('../src/services/telephony/plivo.adapter.js');
});
after(async () => {
  await h.stop();
});

const tone = (ms, loudness) => {
  const pcm = Buffer.alloc(ms * 16);
  for (let i = 0; i < pcm.length / 2; i += 1) pcm.writeInt16LE(Math.round(Math.sin(i / 3) * loudness), i * 2);
  return vad.pcmToMulaw(pcm);
};

describe('call audio', () => {
  it('survives mu-law and back', () => {
    for (const value of [-30000, -900, 0, 900, 30000]) {
      const pcm = Buffer.alloc(2);
      pcm.writeInt16LE(value);
      const back = vad.mulawToPcm(vad.pcmToMulaw(pcm)).readInt16LE();
      assert.ok(Math.abs(back - value) <= Math.abs(value) * 0.05 + 16, `${value} came back as ${back}`);
    }
  });

  it('hands over one utterance after the set silence, and ignores a click', () => {
    const heard = [];
    const detector = vad.createSpeechDetector({ silenceMs: 700, onUtterance: (a) => heard.push(a) });
    detector.push(tone(500, 0));
    detector.push(tone(60, 8000));
    detector.push(tone(1000, 0));
    assert.equal(heard.length, 0);
    detector.push(tone(800, 8000));
    detector.push(tone(600, 0));
    assert.equal(heard.length, 0);
    detector.push(tone(200, 0));
    assert.equal(heard.length, 1);
  });

  it('keeps the recording step as the fallback after <Stream>', () => {
    const twiml = '<Response><Gather action="https://x.test/api/v1/webhooks/telephony/gather"><Say>Hi</Say></Gather><Redirect>https://x.test/api/v1/webhooks/telephony/gather?noinput=1</Redirect></Response>';
    const xml = plivo.toPlivoXml(twiml, { requestUrl: 'https://x.test/api/v1/webhooks/plivo/incoming', keepSpeak: true });
    const out = stream.withStream(xml, 'https://x.test/api/v1/webhooks/plivo/incoming', 'abc');
    assert.match(out, /<Stream bidirectional="true" keepCallAlive="true"[^>]*>wss:\/\/x\.test\/ws\/telephony\/plivo\?call=abc&amp;t=[0-9a-f]{64}<\/Stream>/);
    assert.match(out, /plivo\/stream-ended<\/Redirect>/);
    assert.doesNotMatch(out, /<Record action/);
  });

  it('closes a socket for a call it does not know', async () => {
    const ws = new EventEmitter();
    let closed = false;
    Object.assign(ws, { readyState: 1, send() {}, close: () => (closed = true) });
    stream.handleStream(ws, 'no-such-call');
    ws.emit('message', JSON.stringify({ event: 'start', start: { streamId: 's1' } }));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(closed, true);
    ws.emit('close');
  });

  it('answers what the caller says and hangs up after goodbye', async (t) => {
    Object.assign(process.env, { GROQ_API_KEY: process.env.GROQ_API_KEY || 'test-groq' });
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const { env } = await import('../config/env.js');
    const { CallRepository } = await import('../src/modules/calls/calls.repository.js');
    env.PLIVO_AUTH_ID ||= 'MA_TEST';
    env.PLIVO_AUTH_TOKEN ||= 'token';
    t.mock.method(groqAdapter, 'transcribeAudio', async () => ({ output: 'that is all, goodbye', language: 'english' }));
    const real = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const to = String(url);
      if (to.endsWith('/TTS/Voices/')) return Response.json([{ voice_id: 'v1', name: 'prerna', languages: ['en'] }]);
      if (to.endsWith('/TTS/')) return new Response(Buffer.concat([Buffer.from('RIFF....WAVEdata....'), Buffer.alloc(320)]));
      return real(url, opts);
    });
    await CallRepository.create({
      userId: 'u-stream', provider: 'twilio', providerCallId: 'stream-1', direction: 'inbound', status: 'in_progress',
      callerNumber: '+919000000001', receiverNumber: '+912200000000', metadata: { ownerName: 'Asha' },
      startedAt: new Date().toISOString(),
    });
    const ws = new EventEmitter();
    const sent = [];
    const ended = new Promise((resolve) => {
      Object.assign(ws, { readyState: 1, send: (m) => sent.push(JSON.parse(m)), close: resolve });
      stream.handleStream(ws, 'stream-1', { end: async () => {} });
    });
    const media = (audio) => ws.emit('message', JSON.stringify({ event: 'media', media: { payload: audio.toString('base64') } }));
    ws.emit('message', JSON.stringify({ event: 'start', start: { streamId: 's1' } }));
    await new Promise((r) => setTimeout(r, 100));
    media(tone(800, 8000));
    media(tone(900, 0));
    await ended;
    assert.ok(sent.some((m) => m.event === 'playAudio' && m.media.contentType === 'audio/x-mulaw'));
    assert.deepEqual(stream.takeEnding('stream-1'), { hangUp: true });
    ws.emit('close');
  });

  it('keeps a misheard turn in an allowed language', async (t) => {
    process.env.CALL_REPLY_LANGUAGE = 'auto';
    t.after(() => delete process.env.CALL_REPLY_LANGUAGE);
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const { transcribeTurn } = await import('../src/services/telephony/callSpeech.js');
    const forced = [];
    let guess = 'hindi';
    t.mock.method(groqAdapter, 'transcribeAudio', async (_a, _m, options) => {
      forced.push(options.language);
      return { output: 'please call me back', language: options.language ?? guess };
    });
    const hear = () => transcribeTurn(Buffer.from('a'), 'audio/wav', { callId: 'lang-1' });
    assert.equal((await hear()).language, 'hindi');
    guess = 'welsh';
    assert.equal((await hear()).language, 'hindi');
    guess = 'urdu';
    assert.equal((await hear()).language, 'hindi');
    // One English sentence does not move a Hindi call; a second in a row does.
    guess = 'english';
    assert.equal((await hear()).language, 'hindi');
    assert.equal((await hear()).language, 'english');
    guess = 'tamil';
    assert.equal((await hear()).language, 'english');
    assert.deepEqual(forced, [undefined, undefined, 'hi', undefined, 'hi', undefined, undefined, undefined, 'en']);
  });

  it('stays in Hindi through a short English word and in its own fixed lines', async (t) => {
    process.env.CALL_REPLY_LANGUAGE = 'auto';
    t.after(() => delete process.env.CALL_REPLY_LANGUAGE);
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const { fixedLine, transcribeTurn } = await import('../src/services/telephony/callSpeech.js');
    let heard = { output: 'मुझे बात करनी है', language: 'hindi' };
    t.mock.method(groqAdapter, 'transcribeAudio', async () => heard);
    const hear = () => transcribeTurn(Buffer.from('a'), 'audio/wav', { callId: 'lang-2' });
    await hear();
    assert.match(fixedLine('stillThere', 'lang-2'), /क्या/);
    heard = { output: 'okay thank you', language: 'english' };
    assert.equal((await hear()).language, 'hindi');
    heard = { output: 'please ask him to call me back', language: 'english' };
    assert.equal((await hear()).language, 'hindi');
    heard = { output: 'can you speak English', language: 'english' };
    assert.equal((await hear()).language, 'english');
    assert.equal(fixedLine('stillThere', 'lang-2'), 'Hello, are you still there?');
  });

  it('answers in the language the caller starts in', async (t) => {
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const { transcribeTurn } = await import('../src/services/telephony/callSpeech.js');
    let heard = { output: 'hello I want to talk to him', language: 'english' };
    t.mock.method(groqAdapter, 'transcribeAudio', async () => heard);
    const hear = () => transcribeTurn(Buffer.from('a'), 'audio/wav', { callId: 'lang-4' });
    assert.equal((await hear()).language, 'english');
    heard = { output: 'मुझे बात करनी है', language: 'hindi' };
    assert.equal((await hear()).language, 'hindi');
  });

  it('can be pinned to Hindi from the first reply unless English is asked for', async (t) => {
    process.env.CALL_REPLY_LANGUAGE = 'hi';
    t.after(() => delete process.env.CALL_REPLY_LANGUAGE);
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const { fixedLine, transcribeTurn } = await import('../src/services/telephony/callSpeech.js');
    let output = 'hello I want to talk to him';
    t.mock.method(groqAdapter, 'transcribeAudio', async () => ({ output, language: 'english' }));
    const hear = () => transcribeTurn(Buffer.from('a'), 'audio/wav', { callId: 'lang-3' });
    assert.equal((await hear()).language, 'hindi');
    assert.equal((await hear()).language, 'hindi');
    assert.match(fixedLine('stillThere', 'lang-3'), /क्या/);
    output = 'please speak in English';
    assert.equal((await hear()).language, 'english');
    output = 'yes';
    assert.equal((await hear()).language, 'english');
  });

  it('speaks the greeting on the stream and stops when the caller says hi', async (t) => {
    const { env } = await import('../config/env.js');
    const { CallRepository } = await import('../src/modules/calls/calls.repository.js');
    env.PLIVO_AUTH_ID ||= 'MA_TEST';
    env.PLIVO_AUTH_TOKEN ||= 'token';
    const real = globalThis.fetch;
    let release;
    const second = new Promise((resolve) => (release = resolve));
    const wav = () => new Response(Buffer.concat([Buffer.from('RIFF....WAVEdata....'), Buffer.alloc(32_000)]));
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const to = String(url);
      if (to.endsWith('/TTS/Voices/')) return Response.json([{ voice_id: 'v1', name: 'prerna', languages: ['en'] }]);
      if (!to.endsWith('/TTS/')) return real(url, opts);
      if (String(opts.body).includes('second part')) await second;
      return wav();
    });
    await CallRepository.create({
      userId: 'u-hi', provider: 'twilio', providerCallId: 'stream-hi', direction: 'inbound', status: 'in_progress',
      callerNumber: '+919000000002', receiverNumber: '+912200000000', metadata: { ownerName: 'Asha' },
      startedAt: new Date().toISOString(),
    });
    const twiml = '<Response><Gather action="https://x.test/api/v1/webhooks/telephony/gather"><Say>The first part. The second part.</Say></Gather><Redirect>https://x.test/api/v1/webhooks/telephony/gather?noinput=1</Redirect></Response>';
    const xml = stream.withStream(
      plivo.toPlivoXml(twiml, { requestUrl: 'https://x.test/a', keepSpeak: true }), 'https://x.test/a', 'stream-hi'
    );
    assert.doesNotMatch(xml, /first part/);
    const ws = new EventEmitter();
    const sent = [];
    Object.assign(ws, { readyState: 1, send: (m) => sent.push(JSON.parse(m)), close() {} });
    stream.handleStream(ws, 'stream-hi', { end: async () => {} });
    ws.emit('message', JSON.stringify({ event: 'start', start: { streamId: 's1' } }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sent.filter((m) => m.event === 'playAudio').length, 1);
    ws.emit('message', JSON.stringify({ event: 'media', media: { payload: tone(300, 8000).toString('base64') } }));
    release();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(sent.filter((m) => m.event === 'clearAudio').length, 1);
    assert.equal(sent.filter((m) => m.event === 'playAudio').length, 1);
    ws.emit('close');
  });
});

it('a Twilio call listens for Hindi and English, and speaks Hindi only in Hindi', async () => {
  const { telephonyAdapter } = await import('../src/services/telephony/telephony.adapter.js');
  const { noteSpoken } = await import('../src/services/telephony/callSpeech.js');
  const xml = telephonyAdapter.buildGatherTwiml({ prompt: 'नमस्ते', actionUrl: 'https://a.test/g', noInputUrl: 'https://a.test/n' });
  assert.match(xml, /speechModel="deepgram_nova-3"/);
  assert.match(xml, /<Gather[^>]*language="multi"/);
  assert.match(xml, /<Say[^>]*language="hi-IN"/);
  const english = telephonyAdapter.buildGatherTwiml({ prompt: 'Hello', actionUrl: 'https://a.test/g' });
  assert.doesNotMatch(english, /hi-IN/);
  delete process.env.CALL_REPLY_LANGUAGE;
  assert.equal(noteSpoken('CA-en', 'Yes, tomorrow at five works.'), 'english');
  assert.equal(noteSpoken('CA-hi', 'हाँ, कल पाँच बजे ठीक है'), 'hindi');
});
