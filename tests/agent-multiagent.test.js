// Integration tests for Task 5 (multi-agent coordination): the four specialist
// agents, delegation with structured inputs, avoiding duplicate execution,
// per-specialist execution limits, scope enforcement, and that human approval
// still gates every sensitive action no matter which specialist proposed it.
// Through the real HTTP API, the real orchestrator and the real background
// worker — only the Gemini API itself is a local fake. Run with `npm test`.
// These tests cover the approval buttons, which are off unless this is set.
process.env.AGENT_APPROVALS = 'on';

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

// Deliberately small so the execution-limit test doesn't need a dozen scripted
// turns. Set before startHarness() imports config/env.js (each test file runs
// in its own process under `node --test`, so this never affects other files).
process.env.AGENT_MAX_CALLS_PER_SPECIALIST = '2';

let h;

before(async () => {
  h = await startHarness();
});

after(async () => {
  await h.stop();
});

const tomorrowIso = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

async function finishedRun(token, runId) {
  return waitFor(async () => {
    const res = await h.api('GET', `/agent/runs/${runId}`, { token });
    const terminal = ['completed', 'failed', 'cancelled', 'expired'].includes(res.data?.status);
    return terminal ? res.data : null;
  }, 8000);
}

async function pausedRun(token, runId) {
  return waitFor(async () => {
    const res = await h.api('GET', `/agent/runs/${runId}`, { token });
    return res.data?.status === 'awaiting_approval' ? res.data : null;
  }, 8000);
}

async function stepsOf(token, runId) {
  const res = await h.api('GET', `/agent/runs/${runId}/steps`, { token });
  return res.data.steps;
}

describe('agent: specialist registry', () => {
  it('assigns every tool to exactly one of the five specialists', async () => {
    const user = await h.newUser();
    const res = await h.api('GET', '/agent/tools', { token: user.token });
    assert.equal(res.status, 200);

    const bySpecialist = {};
    for (const tool of res.data.tools) {
      assert.ok(
        ['calendar', 'documents', 'reminders', 'communication', 'web'].includes(tool.specialist),
        `tool "${tool.name}" has no valid specialist (got ${tool.specialist})`
      );
      bySpecialist[tool.specialist] = (bySpecialist[tool.specialist] || 0) + 1;
    }
    for (const id of ['calendar', 'documents', 'reminders', 'communication']) {
      assert.ok(bySpecialist[id] >= 2, `specialist "${id}" owns too few tools`);
    }
    // web only owns one tool (web.search) so far — not held to the >=2 bar above.
    assert.ok(bySpecialist.web >= 1, 'specialist "web" owns too few tools');
    const names = res.data.tools.map((t) => t.name);
    assert.ok(names.includes('delegate.calendar'));
    assert.ok(names.includes('delegate.documents'));
    assert.ok(names.includes('delegate.reminders'));
    assert.ok(names.includes('delegate.communication'));
    assert.ok(names.includes('delegate.web'));
  });
});

describe('agent: delegation with a structured proposal the orchestrator carries out', () => {
  it('delegates to the Reminders specialist, which proposes a reminder the orchestrator then creates', async () => {
    const user = await h.newUser();
    const when = tomorrowIso();

    h.gemini.scriptTools([
      // 1. Main orchestrator decides which specialist is needed and delegates with a
      //    structured instruction (this is the "structured input" handoff).
      {
        functionCalls: [
          {
            name: 'delegate.reminders',
            args: {
              instruction:
                `Work out whether to remind the user to call the vendor tomorrow, and set it up if so. ` +
                `PROPOSE:reminders.create PROPOSEARGS:{"title":"Call the vendor","scheduledAtUtc":"${when}","timezone":"Asia/Kolkata"}`,
            },
          },
        ],
      },
      // 2. The Reminders specialist's own inner loop: it decides it already has enough
      //    to work with and ends its read phase without needing a tool call.
      { text: 'No existing reminders clash with tomorrow.' },
      // 3. Back on the main orchestrator: having collected the specialist's result
      //    (including its proposed action), it is the one that actually calls the
      //    write tool — through the exact same top-level execution/approval path any
      //    direct tool call uses.
      {
        functionCalls: [
          { name: 'reminders.create', args: { title: 'Call the vendor', scheduledAtUtc: when, timezone: 'Asia/Kolkata' } },
        ],
      },
      { text: 'I set a reminder to call the vendor tomorrow.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Remind me to call the vendor tomorrow.' },
    });
    assert.equal(createRes.status, 202);

    const run = await finishedRun(user.token, createRes.data.runId);
    assert.equal(run.status, 'completed');
    assert.match(run.finalAnswer, /vendor/i);

    const reminders = await h.api('GET', '/reminders', { token: user.token });
    assert.equal(reminders.data.reminders.length, 1);
    assert.equal(reminders.data.reminders[0].title, 'Call the vendor');

    const steps = await stepsOf(user.token, createRes.data.runId);
    const delegateStep = steps.find((s) => s.toolName === 'delegate.reminders');
    assert.equal(delegateStep.specialistId, 'reminders');
    assert.equal(delegateStep.status, 'succeeded');
    assert.equal(delegateStep.resultPayload.proposedAction.tool, 'reminders.create');

    const createStep = steps.find((s) => s.toolName === 'reminders.create');
    assert.equal(createStep.specialistId, 'reminders');
    assert.equal(createStep.status, 'succeeded');
  });

  it('still requires human approval for a sensitive action the Communication specialist proposes', async () => {
    const user = await h.newUser();

    h.gemini.scriptTools([
      {
        functionCalls: [
          {
            name: 'delegate.communication',
            args: {
              instruction:
                'Notify the user that their QUICKAIR shipment cleared customs. ' +
                'PROPOSE:notify.send_to_self PROPOSEARGS:{"title":"Shipment update","body":"Your QUICKAIR shipment cleared customs."}',
            },
          },
        ],
      },
      { text: 'Nothing further needed before notifying.' },
      // The orchestrator now tries to act on the specialist's proposal — notify.send_to_self
      // is 'sensitive', so this must pause for approval, never execute outright.
      {
        functionCalls: [
          { name: 'notify.send_to_self', args: { title: 'Shipment update', body: 'Your QUICKAIR shipment cleared customs.' } },
        ],
      },
      { text: 'I notified you about the shipment.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Let me know as soon as the shipment clears customs.' },
    });

    const paused = await pausedRun(user.token, createRes.data.runId);
    assert.equal(paused.status, 'awaiting_approval');

    const approvals = (await h.api('GET', '/agent/approvals?status=pending', { token: user.token })).data.approvals;
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].toolName, 'notify.send_to_self');
    // The approval card is attributed to the specialist that proposed it, not just the tool.
    assert.equal(approvals[0].specialistId, 'communication');

    const approvalId = approvals[0].id ?? approvals[0]._id;
    const decision = await h.api('POST', `/agent/approvals/${approvalId}/decision`, {
      token: user.token,
      body: { decision: 'approve' },
    });
    assert.equal(decision.status, 200);

    const run = await finishedRun(user.token, createRes.data.runId);
    assert.equal(run.status, 'completed');

    const steps = await stepsOf(user.token, createRes.data.runId);
    const notifyStep = steps.find((s) => s.toolName === 'notify.send_to_self');
    assert.equal(notifyStep.status, 'succeeded');
    assert.equal(notifyStep.specialistId, 'communication');
  });
});

describe('agent: avoids duplicate task execution', () => {
  it('reuses the result of an identical earlier call instead of creating a second reminder', async () => {
    const user = await h.newUser();
    const when = tomorrowIso();
    const args = { title: 'Order gaskets', scheduledAtUtc: when, timezone: 'Asia/Kolkata' };

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'reminders.create', args }] },
      // The model calls the identical tool with the identical arguments again — a
      // plausible re-ask within one run, not necessarily a mistake it is aware of.
      { functionCalls: [{ name: 'reminders.create', args }] },
      { text: 'Reminder set to order gaskets tomorrow.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Remind me to order gaskets tomorrow.' },
    });
    const run = await finishedRun(user.token, createRes.data.runId);
    assert.equal(run.status, 'completed');

    const reminders = await h.api('GET', '/reminders', { token: user.token });
    assert.equal(reminders.data.reminders.length, 1, 'the duplicate call must not create a second reminder');

    const steps = await stepsOf(user.token, createRes.data.runId);
    const createCalls = steps.filter((s) => s.toolName === 'reminders.create');
    assert.equal(createCalls.length, 2, 'both attempts are still logged as steps');
    assert.equal(createCalls[0].status, 'succeeded');
    assert.equal(createCalls[0].dedupedFrom ?? null, null);
    assert.equal(createCalls[1].status, 'succeeded');
    assert.ok(createCalls[1].dedupedFrom, 'the second step records which step it reused');
    assert.match(createCalls[1].resultSummary, /duplicate call/i);
  });
});

describe('agent: per-specialist execution limit', () => {
  it('stops calling a specialist once it has reached its per-run cap, without failing the whole run', async () => {
    const user = await h.newUser();
    // AGENT_MAX_CALLS_PER_SPECIALIST=2 for this file — three calendar reads in a row
    // must trip the cap on the third without the run crashing.
    h.gemini.scriptTools([
      { functionCalls: [{ name: 'calendar.list', args: { fromIso: '2026-01-01T00:00:00.000Z' } }] },
      { functionCalls: [{ name: 'calendar.list', args: { fromIso: '2026-02-01T00:00:00.000Z' } }] },
      { functionCalls: [{ name: 'calendar.list', args: { fromIso: '2026-03-01T00:00:00.000Z' } }] },
      { text: 'Here is what I found.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Check my calendar a few different ways.' },
    });
    const run = await finishedRun(user.token, createRes.data.runId);
    assert.equal(run.status, 'completed');

    const steps = await stepsOf(user.token, createRes.data.runId);
    const calendarCalls = steps.filter((s) => s.toolName === 'calendar.list');
    assert.equal(calendarCalls.length, 3);
    assert.equal(calendarCalls[0].status, 'succeeded');
    assert.equal(calendarCalls[1].status, 'succeeded');
    assert.equal(calendarCalls[2].status, 'failed');
    assert.match(calendarCalls[2].error, /call limit/i);
  });
});

describe('agent: a specialist cannot reach outside its own tools', () => {
  it('refuses a tool call outside the delegated specialist\'s scope even if the model tries one', async () => {
    const user = await h.newUser();

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'delegate.documents', args: { instruction: 'Find anything about the QUICKAIR launch.' } }] },
      // Inside the Documents specialist's own inner loop, the model attempts a
      // calendar tool — which was never offered to it and must be refused.
      { functionCalls: [{ name: 'calendar.create', args: { title: 'Launch meeting', startAt: tomorrowIso(), timezone: 'Asia/Kolkata' } }] },
      { text: 'Nothing found in the documents.' },
      { text: 'I could not find anything about the QUICKAIR launch.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'What do my documents say about the QUICKAIR launch?' },
    });
    const run = await finishedRun(user.token, createRes.data.runId);
    assert.equal(run.status, 'completed');

    const steps = await stepsOf(user.token, createRes.data.runId);
    const delegateStep = steps.find((s) => s.toolName === 'delegate.documents');
    assert.deepEqual(delegateStep.resultPayload.refused, ['calendar.create']);

    const events = await h.api('GET', '/calendar/events', { token: user.token });
    assert.equal(events.data.events.filter((e) => e.title === 'Launch meeting').length, 0, 'the out-of-scope call must never actually run');
  });
});

describe('agent: a run spanning more than one specialist still returns one coherent, grounded answer', () => {
  it('delegates to both Calendar and Reminders in a single run', async () => {
    const user = await h.newUser();
    const when = tomorrowIso();

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'delegate.calendar', args: { instruction: "Check whether the user is free tomorrow afternoon." } }] },
      { functionCalls: [{ name: 'calendar.list', args: {} }] },
      { text: 'The afternoon is free.' },
      {
        functionCalls: [
          {
            name: 'delegate.reminders',
            args: {
              instruction:
                `Set a reminder for the board review tomorrow. PROPOSE:reminders.create PROPOSEARGS:{"title":"Board review","scheduledAtUtc":"${when}","timezone":"Asia/Kolkata"}`,
            },
          },
        ],
      },
      { text: 'Reminder proposed.' },
      { functionCalls: [{ name: 'reminders.create', args: { title: 'Board review', scheduledAtUtc: when, timezone: 'Asia/Kolkata' } }] },
      { text: "Tomorrow afternoon is free, and I've set a reminder for the board review." },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Am I free tomorrow afternoon, and can you remind me about the board review?' },
    });
    const run = await finishedRun(user.token, createRes.data.runId);
    assert.equal(run.status, 'completed');
    assert.match(run.finalAnswer, /free/i);
    assert.match(run.finalAnswer, /board review/i);

    const steps = await stepsOf(user.token, createRes.data.runId);
    const specialistsUsed = new Set(steps.filter((s) => s.type === 'tool_call' && s.specialistId).map((s) => s.specialistId));
    assert.ok(specialistsUsed.has('calendar'));
    assert.ok(specialistsUsed.has('reminders'));
  });
});
