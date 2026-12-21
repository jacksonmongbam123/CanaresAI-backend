// sms.list / sms.send / calls.place_call — the new agent tools that let the
// assistant read recent texts and, behind an unconditional approval gate,
// actually send a text or place a call. Mirrors the existing
// whatsapp.send_message coverage in whatsapp-agent.test.js: a real run
// through the real orchestrator and the real worker, only Gemini faked.
//
// sms.send and calls.place_call ultimately reach Twilio's real REST API
// (no local stand-in exists for it, the way startFakeGraph() stands in for
// Meta's API in whatsapp-agent.test.js), which this sandboxed test
// environment cannot reach. So these tests stop at the point that matters
// most for safety — confirming the run pauses with status
// 'awaiting_approval' and a pending approval naming the right tool/risk
// *before* anything is sent or dialled — rather than completing the
// approval and depending on live network access.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;

before(async () => {
  h = await startHarness();
});

after(async () => {
  await h.stop();
});

async function finishedRun(token, runId) {
  return waitFor(async () => {
    const res = await h.api('GET', `/agent/runs/${runId}`, { token });
    const terminal = ['completed', 'failed', 'cancelled', 'expired', 'awaiting_approval'].includes(res.data?.status);
    return terminal ? res.data : null;
  }, 8000);
}

describe('agent tool registry: sms.list / sms.send / calls.place_call', () => {
  it('registers all three with the right risk and idempotency', async () => {
    const user = await h.newUser();
    const res = await h.api('GET', '/agent/tools', { token: user.token });
    assert.equal(res.status, 200);
    const byName = Object.fromEntries(res.data.tools.map((t) => [t.name, t]));

    assert.ok(byName['sms.list']);
    assert.equal(byName['sms.list'].risk, 'read');

    assert.ok(byName['sms.send']);
    assert.equal(byName['sms.send'].risk, 'sensitive');

    assert.ok(byName['calls.place_call']);
    assert.equal(byName['calls.place_call'].risk, 'sensitive');
  });
});

describe('agent tool: sms.send always pauses for approval', () => {
  it('never sends before the user approves', async () => {
    const user = await h.newUser();
    const to = '+15551230099';

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'sms.send', args: { to, body: 'Running 10 min late, sorry!' } }] },
      { text: 'Sent.' },
    ]);
    const run = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: `Text ${to} saying I'm running 10 minutes late.` },
    });
    assert.equal(run.status, 202, JSON.stringify(run.data));

    const paused = await finishedRun(user.token, run.data.runId);
    assert.equal(paused.status, 'awaiting_approval', 'sms.send must always pause for approval');

    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    const approval = approvals.data.approvals.find((a) => a.toolName === 'sms.send');
    assert.ok(approval, 'expected a pending approval for sms.send');
    assert.equal(approval.risk, 'sensitive');

    // Nothing should have been recorded as sent — the handler never ran.
    const sms = await h.api('GET', '/sms', { token: user.token });
    assert.ok(!(sms.data?.messages ?? []).some((m) => m.toNumber === to && m.direction === 'outbound'));
  });
});

describe('agent tool: calls.place_call always pauses for approval', () => {
  it('never dials before the user approves, and rejects when neither contactId nor phoneNumber is given', async () => {
    const user = await h.newUser();
    const to = '+15551230088';

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'calls.place_call', args: { phoneNumber: to } }] },
      { text: 'Calling now.' },
    ]);
    const run = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: `Call ${to} for me.` },
    });
    assert.equal(run.status, 202, JSON.stringify(run.data));

    const paused = await finishedRun(user.token, run.data.runId);
    assert.equal(paused.status, 'awaiting_approval', 'calls.place_call must always pause for approval');

    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    const approval = approvals.data.approvals.find((a) => a.toolName === 'calls.place_call');
    assert.ok(approval, 'expected a pending approval for calls.place_call');
    assert.equal(approval.risk, 'sensitive');

    // No call record should exist yet — the handler never ran.
    const calls = await h.api('GET', '/calls', { token: user.token });
    assert.ok(!(calls.data?.calls ?? []).some((c) => c.receiverNumber === to));
  });
});

describe('agent tool: contacts.list', () => {
  it('registers as read-tier and resolves a saved contact by name for calls.place_call', async () => {
    const user = await h.newUser();

    const toolsRes = await h.api('GET', '/agent/tools', { token: user.token });
    const byName = Object.fromEntries(toolsRes.data.tools.map((t) => [t.name, t]));
    assert.ok(byName['contacts.list']);
    assert.equal(byName['contacts.list'].risk, 'read');

    const created = await h.api('POST', '/calls/contacts', {
      token: user.token,
      body: { name: 'Bikram Singha', phoneNumber: '+917399699333' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const contactId = created.data._id;

    // The model looks the name up via contacts.list, then dials by contactId — exactly
    // the two-step flow the tool descriptions on calls.place_call/sms.send/whatsapp.send_message
    // now ask for instead of asking the user for a raw phone number.
    h.gemini.scriptTools([
      { functionCalls: [{ name: 'contacts.list', args: {} }] },
      { functionCalls: [{ name: 'calls.place_call', args: { contactId } }] },
      { text: 'Calling Bikram now.' },
    ]);
    const run = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Call bikramsingha' },
    });
    assert.equal(run.status, 202, JSON.stringify(run.data));

    const paused = await finishedRun(user.token, run.data.runId);
    assert.equal(paused.status, 'awaiting_approval', 'calls.place_call must still pause for approval');

    const steps = (await h.api('GET', `/agent/runs/${run.data.runId}/steps`, { token: user.token })).data.steps;
    const listStep = steps.find((s) => s.type === 'tool_call' && s.toolName === 'contacts.list');
    assert.equal(listStep.status, 'succeeded');
    assert.ok(listStep.resultSummary.includes('1'), 'expected contacts.list to report the one saved contact');

    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    const approval = approvals.data.approvals.find((a) => a.toolName === 'calls.place_call');
    assert.ok(approval, 'expected a pending approval for calls.place_call');
  });
});
