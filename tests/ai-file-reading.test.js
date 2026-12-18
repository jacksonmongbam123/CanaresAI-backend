// Uploaded files that need a model to be read (images, scanned PDFs) must reach a
// model that can actually read them, whichever provider AI_PROVIDER names — and an
// answer that is plainly not about the file must never be stored as the file's text.
// Run with `npm test`.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
let env;
let groq;
let saved;

/** A stand-in for Groq's OpenAI-compatible API that records what it was sent. */
async function startFakeGroq() {
  const calls = [];
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const user = body.messages?.find((m) => m.role === 'user');
      const parts = Array.isArray(user?.content) ? user.content : [];
      const images = parts.filter((p) => p.type === 'image_url');
      calls.push({ model: body.model, imageCount: images.length, imageUrl: images[0]?.image_url?.url ?? null });
      res.setHeader('Content-Type', 'application/json');
      if (mode === 'down') {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: 'vision model unavailable' } }));
        return;
      }
      const content =
        mode === 'no-file'
          ? 'Please provide the file you would like me to extract text from.'
          : images.length
            ? 'WHAT IT SHOWS: A photo of a blue aluminium pipe fitting on a workbench.\nTEXT IN THE IMAGE: QUICKAIR 40'
            : 'A text-only answer.';
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { total_tokens: 42 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    calls,
    url: `http://127.0.0.1:${server.address().port}`,
    setMode: (m) => {
      mode = m;
    },
  };
}

// The smallest bytes the upload's magic-number check accepts as a JPEG / a PDF. The
// PDF holds no text layer, which is what makes it "a scan" to the worker.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x10, 0xff, 0xd9]);
const SCANNED_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

async function upload(token, name, type, bytes) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), name);
  const res = await fetch(`${h.base}/documents/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  return (await res.json()).data;
}

const finished = (token, id) =>
  waitFor(async () => {
    const d = (await h.api('GET', `/documents/${id}`, { token })).data;
    return d.document.status === 'completed' || d.document.status === 'failed' ? d : null;
  });

/** The server reads the Gemini key from either place, so both are switched together. */
function removeGemini() {
  env.GEMINI_API_KEY = '';
  process.env.GEMINI_API_KEY = '';
}

function restoreGemini() {
  env.GEMINI_API_KEY = saved.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = saved.GEMINI_API_KEY_PROCESS;
}

before(async () => {
  h = await startHarness();
  groq = await startFakeGroq();
  ({ env } = await import('../config/env.js'));
  saved = {
    AI_PROVIDER: env.AI_PROVIDER,
    GROQ_API_KEY: env.GROQ_API_KEY,
    GROQ_BASE_URL: env.GROQ_BASE_URL,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    GEMINI_API_KEY_PROCESS: process.env.GEMINI_API_KEY,
  };
});

beforeEach(() => {
  env.AI_PROVIDER = 'groq';
  env.GROQ_API_KEY = 'test-groq-key';
  env.GROQ_BASE_URL = groq.url;
  restoreGemini();
  groq.setMode('ok');
  groq.calls.length = 0;
  h.gemini.calls.length = 0;
});

after(async () => {
  env.AI_PROVIDER = saved.AI_PROVIDER;
  env.GROQ_API_KEY = saved.GROQ_API_KEY;
  env.GROQ_BASE_URL = saved.GROQ_BASE_URL;
  restoreGemini();
  groq.server.close();
  await h.stop();
});

describe('reading an uploaded image when the text provider is Groq', () => {
  it('sends the image itself to the vision model and stores what it saw', async () => {
    const user = await h.newUser();
    const doc = await upload(user.token, 'fitting.jpg', 'image/jpeg', JPEG);
    const done = await finished(user.token, doc._id);

    assert.equal(done.document.status, 'completed');
    const extraction = groq.calls.find((c) => c.imageCount > 0);
    assert.ok(extraction, 'the image must be sent to Groq as an image, not dropped from a text-only request');
    assert.equal(extraction.model, env.GROQ_VISION_MODEL, 'an image goes to the vision model, not the text model');
    assert.ok(extraction.imageUrl.startsWith('data:image/jpeg;base64,'));

    const text = done.pages.map((p) => p.text).join('\n');
    assert.match(text, /WHAT IT SHOWS: A photo of a blue aluminium pipe fitting/);
    assert.match(text, /QUICKAIR 40/);
    assert.equal(done.document.extractionMethod, 'groq_image_read');
  });

  it('falls back to Gemini when the Groq vision model is unavailable', async () => {
    groq.setMode('down');
    const user = await h.newUser();
    const doc = await upload(user.token, 'fitting.jpg', 'image/jpeg', JPEG);
    const done = await finished(user.token, doc._id);

    assert.equal(done.document.status, 'completed');
    assert.ok(
      h.gemini.calls.some((c) => c.inlineTypes?.includes('image/jpeg')),
      'Gemini should have been handed the image after Groq failed'
    );
    assert.equal(done.document.extractionMethod, 'gemini_image_read');
  });

  it('fails the document, with a reason, when the model answers as if no file was sent', async () => {
    groq.setMode('no-file');
    // No second provider to fall back on, so the non-answer is all there is.
    removeGemini();
    const user = await h.newUser();
    const doc = await upload(user.token, 'fitting.jpg', 'image/jpeg', JPEG);
    const done = await finished(user.token, doc._id);

    assert.equal(done.document.status, 'failed', 'a "please send the file" reply is not the file\'s contents');
    assert.match(done.document.errorMessage, /no file was attached/);
    assert.equal(done.pages.length, 0, 'nothing may be stored as the document text');
  });
});

describe('reading a scanned PDF when the text provider is Groq', () => {
  it('goes to Gemini, because Groq reads images only', async () => {
    const user = await h.newUser();
    const doc = await upload(user.token, 'scan.pdf', 'application/pdf', SCANNED_PDF);
    const done = await finished(user.token, doc._id);

    assert.equal(done.document.status, 'completed');
    assert.ok(h.gemini.calls.some((c) => c.inlineTypes?.includes('application/pdf')));
    assert.equal(
      groq.calls.filter((c) => c.imageCount > 0).length,
      0,
      'a PDF must never be sent to Groq as though it were an image'
    );
    assert.equal(done.document.extractionMethod, 'gemini_multimodal_extract');
  });

  it('says plainly that no configured model can read it when Gemini is not set up', async () => {
    removeGemini();
    const user = await h.newUser();
    const doc = await upload(user.token, 'scan.pdf', 'application/pdf', SCANNED_PDF);
    const done = await finished(user.token, doc._id);

    assert.equal(done.document.status, 'failed');
    assert.match(done.document.errorMessage, /No configured AI model can read this file/);
  });
});
