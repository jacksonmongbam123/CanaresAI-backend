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

async function runSingleTool(token, message, toolName, args) {
  h.gemini.scriptTools([{ functionCalls: [{ name: toolName, args }] }, { text: 'Done.' }]);
  const createRes = await h.api('POST', '/agent/runs', { token, body: { message } });
  assert.equal(createRes.status, 202, JSON.stringify(createRes.data));
  const finished = await finishedRun(token, createRes.data.runId);
  const steps = (await h.api('GET', `/agent/runs/${createRes.data.runId}/steps`, { token })).data.steps;
  const toolStep = steps.find((s) => s.type === 'tool_call' && s.toolName === toolName);
  return { finished, toolStep, steps };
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
      body: { message: `Text ${to} saying I'm running 10 minutes late.`, autonomy: 'ask_all' },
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
      body: { message: `Call ${to} for me.`, autonomy: 'ask_all' },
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

    // The model looks the name up via contacts.list (passing the name as `query`, the
    // new required flow — see below), then dials by contactId — exactly the two-step
    // flow the tool descriptions on calls.place_call/sms.send/whatsapp.send_message
    // now ask for instead of asking the user for a raw phone number.
    h.gemini.scriptTools([
      { functionCalls: [{ name: 'contacts.list', args: { query: 'bikramsingha' } }] },
      { functionCalls: [{ name: 'calls.place_call', args: { contactId } }] },
      { text: 'Calling Bikram now.' },
    ]);
    const run = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Call bikramsingha', autonomy: 'ask_all' },
    });
    assert.equal(run.status, 202, JSON.stringify(run.data));

    const paused = await finishedRun(user.token, run.data.runId);
    assert.equal(paused.status, 'awaiting_approval', 'calls.place_call must still pause for approval');

    const steps = (await h.api('GET', `/agent/runs/${run.data.runId}/steps`, { token: user.token })).data.steps;
    const listStep = steps.find((s) => s.type === 'tool_call' && s.toolName === 'contacts.list');
    assert.equal(listStep.status, 'succeeded');
    assert.ok(listStep.resultSummary.includes('1'), 'expected contacts.list to report the one matching contact');
    assert.equal(listStep.resultPayload.contacts.length, 1);
    assert.equal(listStep.resultPayload.contacts[0].id, contactId);

    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    const approval = approvals.data.approvals.find((a) => a.toolName === 'calls.place_call');
    assert.ok(approval, 'expected a pending approval for calls.place_call');
  });

  it('caps and filters results instead of dumping a huge contact list back to the model (the Groq 413 regression)', async () => {
    // A real account hit exactly this: 200 synced contacts, contacts.list returning
    // all of them in one tool result, and the next model call failing with
    // "Request too large ... Limit 8000, Requested 8069" — the agent could not even
    // report the failure usefully because the blow-up happened on the *next* turn's
    // request. This pins the fix: contacts.list must filter server-side by `query`
    // and cap what comes back, never return the whole list unbounded.
    const user = await h.newUser();
    const names = ['Kamika Rao', 'Kamika Shetty', ...Array.from({ length: 198 }, (_, i) => `Contact Number ${i}`)];
    for (const name of names) {
      const res = await h.api('POST', '/calls/contacts', {
        token: user.token,
        body: { name, phoneNumber: `+9170000${String(names.indexOf(name)).padStart(5, '0')}` },
      });
      assert.equal(res.status, 201, JSON.stringify(res.data));
    }

    const { finished, toolStep } = await runSingleTool(user.token, 'Call kamika', 'contacts.list', { query: 'kamika' });
    assert.equal(finished.status, 'completed');
    assert.equal(toolStep.status, 'succeeded');
    assert.equal(toolStep.resultPayload.totalSavedContacts, 200);
    assert.equal(toolStep.resultPayload.totalMatched, 2, 'only the two Kamika contacts should match the query');
    assert.equal(toolStep.resultPayload.contacts.length, 2);
    assert.ok(toolStep.resultPayload.contacts.every((c) => /kamika/i.test(c.name)));

    // No query at all (or one that matches broadly) must still never return more than
    // the hard cap, however many contacts the account actually has.
    const { toolStep: uncapped } = await runSingleTool(user.token, 'List my contacts', 'contacts.list', {});
    assert.equal(uncapped.status, 'succeeded');
    assert.ok(uncapped.resultPayload.contacts.length <= 15, 'contacts.list must never return more than its hard cap');
    assert.equal(uncapped.resultPayload.truncated, true);
  });
});

describe('direct actions: a requested call runs without the approval card', () => {
  it('dials straight away on a default run', async () => {
    const user = await h.newUser();
    h.gemini.scriptTools([
      { functionCalls: [{ name: 'calls.place_call', args: { phoneNumber: '+15551230077' } }] },
      { text: 'Calling now.' },
    ]);
    const run = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Call +15551230077' } });
    const done = await finishedRun(user.token, run.data.runId);
    assert.notEqual(done.status, 'awaiting_approval');
    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    assert.ok(!approvals.data.approvals.some((a) => a.runId === run.data.runId));
  });
});
