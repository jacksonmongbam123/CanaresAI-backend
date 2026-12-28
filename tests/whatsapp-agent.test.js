// Task 7, Phase 2: WhatsApp as a channel for the real Agent Orchestrator —
// text, voice notes, and approvals, all routed through agentService exactly
// as the in-app API does, over a local stand-in for Meta's Cloud API and the
// same scripted fake Gemini every other agent test uses.
// These tests cover the approval buttons, which are off unless this is set.
process.env.AGENT_APPROVALS = 'on';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

const APP_SECRET = 'unit-test-whatsapp-agent-secret';
const VERIFY_TOKEN = 'unit-test-verify-token-2';

let h;
let fake;
let sentMessages;

const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');

/** Fake Graph API: records outbound sends and serves a fake voice-note download. */
function startFakeGraph() {
  sentMessages = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'GET' && req.url.includes('/media-bytes/')) {
        res.writeHead(200, { 'Content-Type': 'audio/ogg' });
        res.end(Buffer.from('fake-ogg-voice-note-bytes'));
        return;
      }
      if (req.method === 'GET') {
        // Media metadata lookup: GET /{version}/{mediaId} -> { url, mime_type }
        const mediaId = req.url.split('/').pop();
        json(200, { url: `${fake.url}/media-bytes/${mediaId}`, mime_type: 'audio/ogg' });
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      sentMessages.push({
        to: body.to,
        type: body.type,
        text: body.text?.body,
        interactive: body.interactive,
      });
      json(200, { messages: [{ id: `wamid.fake_${sentMessages.length}` }] });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

function inboundWebhook(message) {
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { messages: [message] } }] }],
  });
  return h.api('POST', '/webhooks/whatsapp', { raw, headers: { 'x-hub-signature-256': sign(raw) } });
}

function textMessage({ from, body, waMessageId }) {
  return {
    id: waMessageId ?? `wamid.in_${crypto.randomUUID()}`,
    from,
    type: 'text',
    text: { body },
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
}

function audioMessage({ from, waMessageId }) {
  return {
    id: waMessageId ?? `wamid.in_${crypto.randomUUID()}`,
    from,
    type: 'audio',
    audio: { id: 'media-voice-1', mime_type: 'audio/ogg' },
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
}

function documentMessage({ from, filename = 'note.txt', caption, waMessageId }) {
  return {
    id: waMessageId ?? `wamid.in_${crypto.randomUUID()}`,
    from,
    type: 'document',
    document: { id: 'media-doc-1', mime_type: 'text/plain', filename, ...(caption ? { caption } : {}) },
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
}

function interactiveReply({ from, replyId, title, waMessageId }) {
  return {
    id: waMessageId ?? `wamid.in_${crypto.randomUUID()}`,
    from,
    type: 'interactive',
    interactive: { button_reply: { id: replyId, title } },
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
}

/** Links and verifies `phone` to a fresh user, returning that user. */
async function linkedUser(phone) {
  const user = await h.newUser();
  await h.api('POST', '/whatsapp/link', { token: user.token, body: { phone } });
  const sent = sentMessages.find((m) => m.to === phone && /\d{6}/.test(m.text ?? ''));
  const code = /\b(\d{6})\b/.exec(sent?.text ?? '')[1];
  await inboundWebhook(textMessage({ from: phone, body: code }));
  await waitFor(async () => {
    const status = await h.api('GET', '/whatsapp/link', { token: user.token });
    return status.data.link?.status === 'verified' ? status : null;
  }, 4000);
  sentMessages.length = 0; // the linking exchange itself shouldn't count toward test assertions below
  return user;
}

async function finishedRun(token, runId) {
  return waitFor(async () => {
    const res = await h.api('GET', `/agent/runs/${runId}`, { token });
    return ['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(res.data?.status) ? res.data : null;
  }, 8000);
}

before(async () => {
  fake = await startFakeGraph();
  Object.assign(process.env, {
    WHATSAPP_ACCESS_TOKEN: 'test-access-token',
    WHATSAPP_PHONE_NUMBER_ID: '2000000000',
    WHATSAPP_APP_SECRET: APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WHATSAPP_GRAPH_BASE_URL: fake.url,
    WHATSAPP_AUTO_REPLY: 'false',
    AGENT_ENABLED: 'true',
  });
  h = await startHarness();
});

after(async () => {
  await h.stop();
  fake.server.close();
});

describe('whatsapp agent bridge: text', () => {
  it('routes a text message to the real Agent Orchestrator and delivers the final answer over WhatsApp', async () => {
    const phone = '15551110001';
    const user = await linkedUser(phone);

    h.gemini.scriptTools([{ text: 'Your next meeting is at 3pm with the vendor.' }]);

    const delivered = await inboundWebhook(textMessage({ from: phone, body: "What's on my calendar?" }));
    assert.equal(delivered.status, 200);

    const runs = await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs.length > 0 ? res.data.runs : null;
    });
    assert.equal(runs[0].channel, 'whatsapp');
    await finishedRun(user.token, runs[0]._id ?? runs[0].id);

    // Two text sends to this number: the instant "on it" ack, then the real
    // final answer once the run completes — look for the one with the answer.
    const reply = await waitFor(() => sentMessages.find((m) => m.to === phone && /3pm/.test(m.text ?? '')) ?? null);
    assert.match(reply.text, /3pm/);
    assert.ok(sentMessages.some((m) => m.to === phone && /on it/i.test(m.text ?? '')), 'expected a progress ack too');
  });

  it('never creates a second run for a redelivered webhook (same message id)', async () => {
    const phone = '15551110002';
    const user = await linkedUser(phone);
    h.gemini.scriptTools([{ text: 'Done.' }]);

    const waMessageId = `wamid.dup_${crypto.randomUUID()}`;
    await inboundWebhook(textMessage({ from: phone, body: 'Remind me to call the vendor.', waMessageId }));
    await inboundWebhook(textMessage({ from: phone, body: 'Remind me to call the vendor.', waMessageId }));

    await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs.length > 0 ? res.data.runs : null;
    });
    const res = await h.api('GET', '/agent/runs', { token: user.token });
    assert.equal(res.data.runs.length, 1, 'a redelivered webhook must not create a duplicate run');
  });

  it('leaves an unlinked number on the ordinary shared-inbox path, untouched', async () => {
    const phone = '15551110003'; // never linked to anyone
    await inboundWebhook(textMessage({ from: phone, body: 'Hi, do you sell pipe fittings?' }));

    // No agent run exists for anyone from this message (nothing to look up by
    // user, since it's unlinked) — instead it must land in the shared inbox.
    const admin = await h.newUser();
    // Nobody has written to this number yet, so it belongs to the number's owner.
    const { env } = await import('../config/env.js');
    env.WHATSAPP_OWNER_EMAIL = admin.email;
    const conversations = await h.api('GET', '/whatsapp/conversations', { token: admin.token });
    assert.ok(conversations.data.conversations.some((c) => c.customerPhone === phone));
  });
});

describe('whatsapp agent bridge: voice notes', () => {
  it('transcribes a voice note and uses it as the agent goal', async () => {
    const phone = '15551110004';
    const user = await linkedUser(phone);
    h.gemini.scriptTools([{ text: 'Noted — I heard your voice message about the piping quotation.' }]);

    await inboundWebhook(audioMessage({ from: phone }));

    const runs = await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs.length > 0 ? res.data.runs : null;
    });
    assert.match(runs[0].goal, /piping quotation/i, 'the transcribed text (from the fake audio reply) should be the goal');
  });
});

describe('whatsapp agent bridge: file uploads', () => {
  it('ingests a sent document the same way the in-app upload endpoint does, and references it in the agent goal', async () => {
    const phone = '15551110006';
    const user = await linkedUser(phone);
    h.gemini.scriptTools([{ text: 'Summarized the note you sent.' }]);

    await inboundWebhook(
      documentMessage({ from: phone, filename: 'piping-spec.txt', caption: 'What does this say?' })
    );

    const runs = await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs.length > 0 ? res.data.runs : null;
    });
    assert.match(runs[0].goal, /piping-spec\.txt/);
    assert.match(runs[0].goal, /What does this say\?/);

    const docs = await h.api('GET', '/documents', { token: user.token });
    assert.ok(docs.data.documents.some((d) => d.originalName === 'piping-spec.txt'));
  });
});

describe('whatsapp agent bridge: compliance', () => {
  it('honors STOP/START on a linked number without touching the link itself', async () => {
    const phone = '15551110007';
    const user = await linkedUser(phone);

    await inboundWebhook(textMessage({ from: phone, body: 'STOP' }));
    let status = await h.api('GET', '/whatsapp/link', { token: user.token });
    assert.equal(status.data.link.status, 'verified', 'opting out must not unlink the number');
    assert.ok(sentMessages.some((m) => m.to === phone && /turn them back on/i.test(m.text ?? '')));

    // A run that completes while notifications are off is not delivered...
    sentMessages.length = 0;
    h.gemini.scriptTools([{ text: 'Quiet reply.' }]);
    await inboundWebhook(textMessage({ from: phone, body: 'Anything new?' }));
    await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs[0]?.status === 'completed' ? res.data.runs : null;
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!sentMessages.some((m) => m.to === phone && /Quiet reply/.test(m.text ?? '')));

    // ...until the number opts back in.
    await inboundWebhook(textMessage({ from: phone, body: 'START' }));
    status = await h.api('GET', '/whatsapp/link', { token: user.token });
    assert.equal(status.data.link.status, 'verified');
  });

  it('skips free-form delivery outside the 24-hour window when no agent template is configured', async () => {
    const phone = '15551110008';
    const user = await linkedUser(phone);
    h.gemini.scriptTools([{ text: 'Late reply.' }]);

    await inboundWebhook(textMessage({ from: phone, body: 'Summarize today.' }));
    const runs = await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs[0]?.status === 'completed' ? res.data.runs : null;
    });

    // Force the link's lastInboundAt far enough into the past to fall outside
    // Meta's 24-hour window, then redeliver the same completed run's outcome.
    const { WhatsappLinkRepository } = await import('../src/modules/whatsapp/whatsapp-link.repository.js');
    const link = await WhatsappLinkRepository.findOne({ userId: user.id ?? user.userId });
    await WhatsappLinkRepository.updateOne(
      { _id: link._id },
      { lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }
    );

    sentMessages.length = 0;
    const { whatsappAgentBridge } = await import('../src/services/agent/whatsapp-bridge.service.js');
    const run = runs[0];
    await whatsappAgentBridge.deliverRunOutcome({ ...run, _id: run._id ?? run.id });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sentMessages.length, 0, 'no WHATSAPP_AGENT_TEMPLATE_NAME is configured, so delivery must be skipped, not sent free-form');
  });
});

describe('whatsapp agent bridge: approvals', () => {
  it('sends an interactive approval prompt and resolves it from the button reply', async () => {
    const phone = '15551110005';
    const user = await linkedUser(phone);

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'notify.send_to_self', args: { title: 'Heads up', body: 'Shipment update' } }] },
      { text: 'Sent.' },
    ]);

    await inboundWebhook(textMessage({ from: phone, body: 'Notify me about the shipment.' }));

    const prompt = await waitFor(() => {
      const m = sentMessages.find((x) => x.to === phone && x.type === 'interactive');
      return m ?? null;
    }, 6000);
    assert.ok(prompt.interactive.action.buttons.some((b) => b.reply.id.startsWith('approve:')));

    const approveId = prompt.interactive.action.buttons.find((b) => b.reply.id.startsWith('approve:')).reply.id;
    await inboundWebhook(interactiveReply({ from: phone, replyId: approveId, title: 'Approve' }));

    const runs = await waitFor(async () => {
      const res = await h.api('GET', '/agent/runs', { token: user.token });
      return res.data.runs[0]?.status === 'completed' ? res.data.runs : null;
    }, 6000);
    assert.equal(runs[0].status, 'completed');

    const approvals = await h.api('GET', '/agent/approvals', { token: user.token });
    assert.equal(approvals.data.approvals[0].status, 'approved');
  });
});

describe('agent tool: whatsapp.send_message / whatsapp.list_conversations', () => {
  it('lists a known contact, pauses send for approval, then actually sends once approved', async () => {
    const contactPhone = '15551110021';
    // Lands this number in the shared inbox with an open 24-hour window,
    // the same way the "leaves an unlinked number on the ordinary
    // shared-inbox path" test above does — no WhatsApp *link* (agent-over-
    // WhatsApp routing) is needed for this, only a WhatsappConversation to
    // send a reply into.
    await inboundWebhook(textMessage({ from: contactPhone, body: 'Hi, is the quotation ready?' }));

    const user = await h.newUser();
    // Nobody has written to this number yet, so it belongs to the number's owner.
    const { env } = await import('../config/env.js');
    env.WHATSAPP_OWNER_EMAIL = user.email;
    // The webhook controller acks Meta immediately and files the message in
    // the background (whatsapp.controller.js fires handleWebhook without
    // awaiting it), so the conversation may not exist the instant the HTTP
    // response comes back — wait for it rather than racing it.
    await waitFor(async () => {
      const res = await h.api('GET', '/whatsapp/conversations', { token: user.token });
      return res.data.conversations.some((c) => c.customerPhone === contactPhone) ? res.data : null;
    }, 4000);
    sentMessages.length = 0;

    h.gemini.scriptTools([{ functionCalls: [{ name: 'whatsapp.list_conversations', args: {} }] }, { text: 'Found it.' }]);
    const listRun = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Do I have a WhatsApp conversation with that number?' },
    });
    await finishedRun(user.token, listRun.data.runId);
    const listSteps = (await h.api('GET', `/agent/runs/${listRun.data.runId}/steps`, { token: user.token })).data.steps;
    const listStep = listSteps.find((s) => s.toolName === 'whatsapp.list_conversations');
    assert.equal(listStep.status, 'succeeded');
    assert.ok(listStep.resultPayload.some((c) => c.phone === contactPhone && c.withinWindow === true));

    h.gemini.scriptTools([
      {
        functionCalls: [
          { name: 'whatsapp.send_message', args: { to: contactPhone, body: 'Yes, sending it over now.' } },
        ],
      },
      { text: 'Sent.' },
    ]);
    const sendRun = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: `Tell ${contactPhone} on WhatsApp that the quotation is on its way.`, autonomy: 'ask_all' },
    });
    const { runId } = sendRun.data;

    const paused = await finishedRun(user.token, runId);
    assert.equal(paused.status, 'awaiting_approval', 'whatsapp.send_message must always pause for approval');

    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    const approval = approvals.data.approvals[0];
    assert.equal(approval.toolName, 'whatsapp.send_message');
    assert.equal(approval.risk, 'sensitive');

    assert.equal(sentMessages.length, 0, 'nothing should go out before the user approves');

    await h.api('POST', `/agent/approvals/${approval.id ?? approval._id}/decision`, {
      token: user.token,
      body: { decision: 'approve' },
    });

    await waitFor(async () => {
      const res = await h.api('GET', `/agent/runs/${runId}`, { token: user.token });
      return res.data.status === 'completed' ? res.data : null;
    }, 6000);

    const sent = await waitFor(() => sentMessages.find((m) => m.to === contactPhone) ?? null);
    assert.match(sent.text, /sending it over now/);
  });

  it('refuses to send outside the 24-hour customer window instead of silently falling back to a template', async () => {
    const contactPhone = '15551110009';
    // No inbound message ever recorded for this number, so there is no open window.
    const user = await h.newUser();

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'whatsapp.send_message', args: { to: contactPhone, body: 'Hello there' } }] },
      { text: 'Could not send it.' },
    ]);
    const run = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: `Message ${contactPhone} on WhatsApp saying Hello there.`, autonomy: 'ask_all' },
    });

    const paused = await finishedRun(user.token, run.data.runId);
    assert.equal(paused.status, 'awaiting_approval');
    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    const approval = approvals.data.approvals[0];

    await h.api('POST', `/agent/approvals/${approval.id ?? approval._id}/decision`, {
      token: user.token,
      body: { decision: 'approve' },
    });

    const finished = await waitFor(async () => {
      const res = await h.api('GET', `/agent/runs/${run.data.runId}`, { token: user.token });
      return ['completed', 'failed'].includes(res.data?.status) ? res.data : null;
    }, 6000);

    const steps = (await h.api('GET', `/agent/runs/${run.data.runId}/steps`, { token: user.token })).data.steps;
    const sendStep = steps.find((s) => s.toolName === 'whatsapp.send_message');
    assert.equal(sendStep.status, 'failed', 'outside the window, the tool call itself must fail, not silently no-op');
    assert.match(sendStep.error ?? '', /24-hour window/);
    assert.ok(!sentMessages.some((m) => m.to === contactPhone), 'nothing should have been sent');
  });
});
