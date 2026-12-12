// Task 7, Phase 1: linking a personal WhatsApp number to a Canares account as
// an agent channel. Tested against a local stand-in for Meta's Cloud API —
// no real WhatsApp Business account or network access involved — and real
// signed webhook deliveries through the actual HTTP endpoint.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

const APP_SECRET = 'unit-test-whatsapp-app-secret';
const VERIFY_TOKEN = 'unit-test-verify-token';

let h;
let fake;
let sentMessages;
let WhatsappLinkRepository;

const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');

/** Records every outbound Graph API send so a test can read back the OTP code. */
function startFakeGraph() {
  sentMessages = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      sentMessages.push({ to: body.to, type: body.type, text: body.text?.body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messages: [{ id: `wamid.fake_${sentMessages.length}` }] }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

function inboundTextWebhook({ from, body, waMessageId }) {
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messages: [
                {
                  id: waMessageId ?? `wamid.in_${crypto.randomUUID()}`,
                  from,
                  type: 'text',
                  text: { body },
                  timestamp: String(Math.floor(Date.now() / 1000)),
                },
              ],
            },
          },
        ],
      },
    ],
  });
  return h.api('POST', '/webhooks/whatsapp', { raw, headers: { 'x-hub-signature-256': sign(raw) } });
}

function extractCode(text) {
  return /\b(\d{6})\b/.exec(text ?? '')?.[1];
}

before(async () => {
  fake = await startFakeGraph();
  Object.assign(process.env, {
    WHATSAPP_ACCESS_TOKEN: 'test-access-token',
    WHATSAPP_PHONE_NUMBER_ID: '1000000000',
    WHATSAPP_APP_SECRET: APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WHATSAPP_GRAPH_BASE_URL: fake.url,
    WHATSAPP_AUTO_REPLY: 'false', // keep the shared-inbox auto-reply out of these tests
  });
  h = await startHarness();
  ({ WhatsappLinkRepository } = await import('../src/modules/whatsapp/whatsapp-link.repository.js'));
});

after(async () => {
  await h.stop();
  fake.server.close();
});

describe('whatsapp agent-channel linking', () => {
  it('sends a code and confirms the link from an inbound WhatsApp reply', async () => {
    const user = await h.newUser();
    const phone = '15550001111';

    const requested = await h.api('POST', '/whatsapp/link', { token: user.token, body: { phone } });
    assert.equal(requested.status, 202);
    assert.equal(requested.data.status, 'pending');

    const sent = sentMessages.find((m) => m.to === phone);
    const code = extractCode(sent?.text);
    assert.ok(code, 'a 6-digit code should have been sent to the claimed number');

    const delivered = await inboundTextWebhook({ from: phone, body: code });
    assert.equal(delivered.status, 200);

    await waitFor(async () => {
      const status = await h.api('GET', '/whatsapp/link', { token: user.token });
      return status.data.link?.status === 'verified' ? status : null;
    }, 4000);

    const status = await h.api('GET', '/whatsapp/link', { token: user.token });
    assert.equal(status.data.link.status, 'verified');
    assert.equal(status.data.link.phone, phone);
    assert.equal(status.data.link.codeHash, undefined, 'the code hash must never be returned to the client');
  });

  it('never confirms from a wrong code, and the link stays pending', async () => {
    const user = await h.newUser();
    const phone = '15550002222';

    await h.api('POST', '/whatsapp/link', { token: user.token, body: { phone } });
    await inboundTextWebhook({ from: phone, body: '000000' });

    const status = await h.api('GET', '/whatsapp/link', { token: user.token });
    assert.equal(status.data.link.status, 'pending');
    assert.equal(status.data.link.phone ?? null, null);

    // Regression: a never-verified link must never get a stored `phone` field at
    // all (not even an explicit null) — see the sparse-index note on this field
    // in whatsapp-link.model.js. A schema default of null used to put one there.
    const raw = await WhatsappLinkRepository.findOne({ userId: user.id });
    assert.equal('phone' in raw, false, 'a pending link must not have an explicit phone field');
  });

  it('refuses to link a number already verified to a different account', async () => {
    const owner = await h.newUser();
    const phone = '15550003333';
    await h.api('POST', '/whatsapp/link', { token: owner.token, body: { phone } });
    const sent = sentMessages.find((m) => m.to === phone);
    await inboundTextWebhook({ from: phone, body: extractCode(sent?.text) });
    await waitFor(async () => {
      const status = await h.api('GET', '/whatsapp/link', { token: owner.token });
      return status.data.link?.status === 'verified' ? status : null;
    }, 4000);

    const other = await h.newUser();
    const conflict = await h.api('POST', '/whatsapp/link', { token: other.token, body: { phone } });
    assert.equal(conflict.status, 409);
  });

  it('does not confirm an expired code', async () => {
    const user = await h.newUser();
    const phone = '15550004444';

    await h.api('POST', '/whatsapp/link', { token: user.token, body: { phone } });
    const sent = sentMessages.find((m) => m.to === phone);
    const code = extractCode(sent?.text);

    // Force the stored code into the past rather than waiting 15 real minutes.
    const link = await WhatsappLinkRepository.findOne({ userId: user.id });
    assert.ok(link, 'a pending link row must exist for this user');
    await WhatsappLinkRepository.updateOne(
      { _id: link._id },
      { codeExpiresAt: new Date(Date.now() - 1000).toISOString() }
    );

    await inboundTextWebhook({ from: phone, body: code });

    const status = await h.api('GET', '/whatsapp/link', { token: user.token });
    assert.equal(status.data.link.status, 'pending');
  });

  it('unlinks on request, and a stranger cannot see or act on another user\'s link', async () => {
    const user = await h.newUser();
    const phone = '15550005555';
    await h.api('POST', '/whatsapp/link', { token: user.token, body: { phone } });
    const sent = sentMessages.find((m) => m.to === phone);
    await inboundTextWebhook({ from: phone, body: extractCode(sent?.text) });
    await waitFor(async () => {
      const status = await h.api('GET', '/whatsapp/link', { token: user.token });
      return status.data.link?.status === 'verified' ? status : null;
    }, 4000);

    const stranger = await h.newUser();
    const strangerView = await h.api('GET', '/whatsapp/link', { token: stranger.token });
    assert.equal(strangerView.data.link, null, "a stranger's own link lookup must never return someone else's link");

    const strangerUnlink = await h.api('DELETE', '/whatsapp/link', { token: stranger.token });
    assert.equal(strangerUnlink.status, 404);

    const unlinked = await h.api('DELETE', '/whatsapp/link', { token: user.token });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.data.link.status, 'revoked');

    const after2 = await h.api('GET', '/whatsapp/link', { token: user.token });
    assert.equal(after2.data.link.phone ?? null, null);

    // Regression: `phone` has a sparse unique index, which only skips documents
    // where the field is genuinely MISSING — not ones holding an explicit null.
    // unlink() used to write `phone: null`, so the second user ever to unlink (or
    // ever to have a never-verified pending link) hit a MongoDB duplicate-key
    // error, surfaced to the app as "A record with the same unique value already
    // exists." Assert the field is actually absent after unlink, not merely null.
    const raw = await WhatsappLinkRepository.findOne({ userId: user.id });
    assert.equal('phone' in raw, false, 'unlink() must remove the phone field, not null it, for the sparse index');
  });

  it('requires authentication for link status, request, and unlink', async () => {
    assert.equal((await h.api('GET', '/whatsapp/link', {})).status, 401);
    assert.equal((await h.api('POST', '/whatsapp/link', { body: { phone: '15550006666' } })).status, 401);
    assert.equal((await h.api('DELETE', '/whatsapp/link', {})).status, 401);
    assert.equal(
      (await h.api('PATCH', '/whatsapp/link/notifications', { body: { notifyOnRunCompleted: false } })).status,
      401
    );
  });

  it('lets the user toggle agent notification preferences for their own link only', async () => {
    const user = await h.newUser();
    const phone = '15550007777';
    await h.api('POST', '/whatsapp/link', { token: user.token, body: { phone } });
    const sent = sentMessages.find((m) => m.to === phone);
    await inboundTextWebhook({ from: phone, body: extractCode(sent?.text) });
    await waitFor(async () => {
      const status = await h.api('GET', '/whatsapp/link', { token: user.token });
      return status.data.link?.status === 'verified' ? status : null;
    }, 4000);

    const updated = await h.api('PATCH', '/whatsapp/link/notifications', {
      token: user.token,
      body: { notifyOnRunCompleted: false },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.link.notifyOnRunCompleted, false);
    assert.equal(updated.data.link.notifyOnApprovalRequired, true, 'untouched fields must be left as-is');

    const stranger = await h.newUser();
    const strangerPatch = await h.api('PATCH', '/whatsapp/link/notifications', {
      token: stranger.token,
      body: { notifyOnRunCompleted: false },
    });
    assert.equal(strangerPatch.status, 404, 'a user with no link of their own cannot toggle anything');
  });
});
