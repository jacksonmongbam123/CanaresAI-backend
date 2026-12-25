// Test harness: starts the real backend in-process with local stand-ins for the
// external services (Gemini API, Twilio recording download, SMTP). No network, MongoDB
// or Redis is needed, and nothing in the project's own .env is used.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/** Builds a value that satisfies a Gemini response schema, with sensible content for known fields. */
function sampleFromSchema(schema, name, prompt) {
  const type = String(schema.type || '').toUpperCase();
  if (type === 'OBJECT') {
    return Object.fromEntries(
      Object.entries(schema.properties || {}).map(([key, value]) => [key, sampleFromSchema(value, key, prompt)])
    );
  }
  if (name === 'stillToAsk') return /UNASKED/.test(prompt) && !/Do not end the call yet/.test(prompt) ? ['the fees'] : [];
  if (name === 'clinicEnding') return /BYENOW/.test(prompt);
  if (type === 'ARRAY') return [sampleFromSchema(schema.items || { type: 'STRING' }, name, prompt)];
  if (type === 'NUMBER' || type === 'INTEGER') return 0.91;
  // endCall is steered by the dialogue so a test can run several turns and then close the call.
  if (type === 'BOOLEAN') return name === 'endCall' ? /goodbye|bye now|that is all/i.test(prompt) : true;
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  switch (name) {
    case 'scheduledAtUtc':
      return tomorrow.toISOString();
    case 'recurrenceRule':
      return 'none';
    case 'proposedAction':
      return /book|meeting/i.test(prompt) ? 'check_calendar_availability' : 'take_message';
    case 'requestedDate':
      return /BADDATE/.test(prompt) ? 'next tuesday-ish' : tomorrow.toISOString().slice(0, 10);
    case 'ambiguityNote':
      return '';
    // Appointment-booking calls (modules/appointments): the clinic's side of the
    // dialogue steers the outcome with a sentinel, the same way BADDATE does above.
    case 'outcome':
      return /BOOKIT/.test(prompt) ? 'booked' : /NOSLOT/.test(prompt) ? 'declined' : 'continuing';
    case 'confirmedAtUtc':
      return /BOOKIT/.test(prompt) ? tomorrow.toISOString() : '';
    // Task 5 (multi-agent coordination): a specialist's inner loop closes with a
    // structured { result, proposedTool, proposedArgs } call (delegate.tools.js). The
    // orchestrator's own planner also samples a `specialist` enum field the same
    // generic way as `riskHint` already does — neither needs special-casing here
    // (it's advisory text, not something tests assert on), but a test driving the
    // "specialist proposes an action, orchestrator carries it out" path needs to
    // control these two deterministically, so they read a sentinel out of the whole
    // prompt (the same convention requestedDate/BADDATE already uses above).
    case 'proposedTool':
      return /PROPOSE:([a-zA-Z_.]+)/.exec(prompt)?.[1] || '';
    case 'proposedArgs':
      // Lazy match: stops at the first closing brace, so the scripted args object
      // must be flat (string/number/boolean values only, no nested {} or []).
      return /PROPOSEARGS:(\{.*?\})/.exec(prompt)?.[1] || '';
    default:
      return `test ${name}`;
  }
}

async function startFakeGemini() {
  const calls = [];
  // Scripted plan for agent (tool-calling) requests only: an array of turns, each either
  // { functionCalls: [{ name, args }] } or { text }. Tests call gemini.scriptTools([...])
  // before driving a run; each tool-enabled request to this fake server consumes the next
  // turn (the last turn repeats if the run asks for more turns than were scripted).
  let toolScript = [];
  let toolScriptIndex = 0;
  function scriptTools(turns) {
    toolScript = turns;
    toolScriptIndex = 0;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/recordings/')) {
        calls.push({ kind: 'recording', url: req.url, authorized: Boolean(req.headers.authorization) });
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3-fake-mp3-audio-bytes'));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      } catch {
        /* ignore */
      }
      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url.includes('mbedContent')) {
        const requests = body.requests || [body];
        const embed = (text) => {
          const v = new Array(8).fill(0);
          for (let i = 0; i < text.length; i++) v[text.charCodeAt(i) % 8] += 1;
          return { values: v };
        };
        const embeddings = requests.map((r) => embed((r.content?.parts || []).map((p) => p.text || '').join(' ')));
        calls.push({ kind: 'embed', count: requests.length });
        json(200, req.url.includes('batch') ? { embeddings } : { embedding: embeddings[0] });
        return;
      }
      const parts = (Array.isArray(body.contents) ? body.contents : [body.contents]).flatMap((c) => c?.parts || []);
      const prompt = parts.map((p) => p.text || '').join('\n');
      const inlineTypes = parts.filter((p) => p.inlineData).map((p) => p.inlineData.mimeType);
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      calls.push({ kind: hasTools ? 'agent-turn' : 'generate', inlineTypes });
      // The real API rejects Word files sent as inline data
      if (inlineTypes.some((m) => m.includes('wordprocessingml'))) {
        json(400, { error: { code: 400, message: 'Unsupported MIME type', status: 'INVALID_ARGUMENT' } });
        return;
      }
      // Lets a test exercise the path where the model is down mid-call.
      if (/FORCEAIFAIL/.test(prompt)) {
        json(503, { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } });
        return;
      }
      if (hasTools) {
        const turn = toolScript.length
          ? toolScript[Math.min(toolScriptIndex, toolScript.length - 1)]
          : { text: 'Done.' };
        toolScriptIndex++;
        const respParts = turn.functionCalls?.length
          ? turn.functionCalls.map((fc) => ({ functionCall: { name: fc.name, args: fc.args ?? {} } }))
          : [{ text: turn.text ?? '' }];
        const totalTokenCount = Math.max(1, Math.ceil(prompt.length / 4));
        json(200, {
          candidates: [{ content: { role: 'model', parts: respParts }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: totalTokenCount, candidatesTokenCount: 4, totalTokenCount },
        });
        return;
      }
      const schema = body.generationConfig?.responseSchema;
      let text;
      if (inlineTypes.some((m) => m.startsWith('audio/'))) text = 'Please call me back about the piping quotation.';
      else if (schema) text = JSON.stringify(sampleFromSchema(schema, 'root', prompt));
      else text = inlineTypes.length ? 'Text extracted from the uploaded file.' : 'Answer grounded in the excerpts [Source 1].';
      json(200, { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] });
    });
  });
  const port = await listen(server);
  return { server, calls, url: `http://127.0.0.1:${port}`, scriptTools };
}

/** Minimal SMTP server that accepts every message and keeps it in memory. */
async function startFakeSmtp() {
  const messages = [];
  const server = net.createServer((socket) => {
    let inData = false;
    let data = '';
    let envelope = { to: [] };
    socket.write('220 test-smtp ready\r\n');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      if (inData) {
        data += text;
        if (data.endsWith('\r\n.\r\n')) {
          // `text` undoes quoted-printable soft line breaks so long tokens can be searched for
          messages.push({ ...envelope, raw: data, text: data.replace(/=\r\n/g, '').replace(/=3D/g, '=') });
          inData = false;
          data = '';
          envelope = { to: [] };
          socket.write('250 queued\r\n');
        }
        return;
      }
      for (const line of text.split('\r\n').filter(Boolean)) {
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) socket.write('250 test-smtp\r\n');
        else if (cmd.startsWith('MAIL FROM')) socket.write('250 ok\r\n');
        else if (cmd.startsWith('RCPT TO')) {
          envelope.to.push(line.slice(line.indexOf('<') + 1, line.indexOf('>')));
          socket.write('250 ok\r\n');
        } else if (cmd === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (cmd === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('250 ok\r\n');
      }
    });
  });
  const port = await listen(server);
  return { server, messages, port };
}

export const TWILIO_TOKEN = 'test-twilio-auth-token';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `check` returns a truthy value or the timeout passes. */
export async function waitFor(check, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

export async function startHarness() {
  // Run from an empty temp folder so the project's .env and data files are never touched
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-test-'));
  process.chdir(workdir);

  const gemini = await startFakeGemini();
  const smtp = await startFakeSmtp();

  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    MONGODB_URI: '',
    REDIS_URL: '',
    APP_URL: 'http://localhost:3000',
    CORS_ALLOWED_ORIGINS: '',
    JWT_ACCESS_SECRET: 'a'.repeat(48),
    JWT_REFRESH_SECRET: 'b'.repeat(48),
    CREDENTIALS_ENCRYPTION_KEY: 'c'.repeat(48),
    GEMINI_API_KEY: 'test-key',
    GOOGLE_GEMINI_BASE_URL: gemini.url,
    STORAGE_PROVIDER: 'local',
    TWILIO_ACCOUNT_SID: 'ACtest',
    TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
    TWILIO_WEBHOOK_SECRET: '',
    GOOGLE_OAUTH_CLIENT_ID: 'test-client-id',
    GOOGLE_OAUTH_CLIENT_SECRET: 'test-client-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3000/api/v1/calendar/google/callback',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_USER: '',
    SMTP_PASS: '',
    SMTP_FROM: 'Assistant <no-reply@example.com>',
    AGENT_ENABLED: 'true',
  });

  const { installSchemaAudit, schemaViolations } = await import('./schema-audit.js');
  installSchemaAudit();

  const { createBackendApp } = await import('../../src/app.js');
  const { startWorkers } = await import('../../src/workers/worker-manager.js');
  await startWorkers();

  const server = http.createServer(createBackendApp());
  const port = await listen(server);
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}/api/v1`;

  async function api(method, route, { token, body, raw, form, headers } = {}) {
    const h = { ...(headers || {}) };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload;
    if (raw !== undefined) {
      payload = raw;
      h['Content-Type'] = h['Content-Type'] || 'application/json';
    } else if (form) {
      payload = new URLSearchParams(form).toString();
      h['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const res = await fetch(base + route, { method, headers: h, body: payload });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON (TwiML) */
    }
    return { status: res.status, text, json, data: json?.data, error: json?.error };
  }

  /** Sends a webhook signed exactly the way Twilio signs its requests. */
  function twilio(name, params, { signed = true } = {}) {
    const url = `${base}/webhooks/telephony/${name}`;
    const data = Object.keys(params)
      .sort()
      .reduce((acc, key) => acc + key + params[key], url);
    const signature = crypto.createHmac('sha1', TWILIO_TOKEN).update(data).digest('base64');
    return api('POST', `/webhooks/telephony/${name}`, {
      form: params,
      headers: signed ? { 'X-Twilio-Signature': signature } : {},
    });
  }

  let counter = 0;
  async function newUser(overrides = {}) {
    const email = `user${Date.now()}${counter++}@example.com`;
    const res = await api('POST', '/auth/register', {
      body: { email, password: 'ChangeMe#12345', name: 'Test User', timezone: 'Asia/Kolkata', ...overrides },
    });
    return {
      email,
      status: res.status,
      token: res.data?.accessToken,
      refreshToken: res.data?.refreshToken,
      id: res.data?.user?.id,
      role: res.data?.user?.role,
      otp: res.data?.verificationHint?.otpCode,
    };
  }

  async function stop() {
    server.close();
    gemini.server.close();
    smtp.server.close();
  }

  return { api, twilio, newUser, stop, base, origin, gemini, smtp, workdir, schemaViolations };
}
