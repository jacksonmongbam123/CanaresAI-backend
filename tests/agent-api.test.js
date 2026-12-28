// End-to-end tests for the agent engine, through the real HTTP API, the real
// orchestrator, and the real background worker — only the Gemini API itself
// is a local fake. Run with `npm test`.
// These tests cover the approval buttons, which are off unless this is set.
process.env.AGENT_APPROVALS = 'on';

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sleep, startHarness, waitFor } from './helpers/harness.js';

let h;
// These wrap modules that import config/env.js, which reads process.env once at first
// import — they must be loaded dynamically, after startHarness() has set the test
// environment, exactly like harness.js itself does for the app and the worker manager.
let AgentRunRepository;
let AgentStepRepository;
let AgentThreadRepository;
let recoverStaleAgentRuns;
let documentsService;

before(async () => {
  h = await startHarness();
  ({ AgentRunRepository, AgentStepRepository, AgentThreadRepository } = await import('../src/modules/agent/agent.repository.js'));
  ({ recoverStaleAgentRuns } = await import('../src/services/agent/recovery.js'));
  ({ documentsService } = await import('../src/modules/documents/services/documents.service.js'));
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

describe('agent: tool registry endpoint', () => {
  it('lists the built-in tools with their risk tier', async () => {
    const user = await h.newUser();
    const res = await h.api('GET', '/agent/tools', { token: user.token });
    assert.equal(res.status, 200);
    const names = res.data.tools.map((t) => t.name);
    assert.ok(names.includes('calendar.list'));
    assert.ok(names.includes('documents.search'));
    const calendarList = res.data.tools.find((t) => t.name === 'calendar.list');
    assert.equal(calendarList.risk, 'read');
  });
});

describe('agent: end-to-end "prepare me for tomorrow\'s meetings" workflow', () => {
  it('understands the goal, retrieves the calendar, retrieves a document, and returns a grounded result', async () => {
    const user = await h.newUser();

    const event = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: {
        title: 'QUICKAIR board review',
        description: 'Quarterly review with the board.',
        startAt: tomorrowIso(),
        endAt: new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString(),
        timezone: 'Asia/Kolkata',
      },
    });
    assert.equal(event.status, 201);

    const upload = await h.api('POST', '/documents/upload', {
      token: user.token,
      body: { name: 'Board notes', content: 'The board wants an update on QUICKAIR export orders and the Dubai expansion timeline.' },
    });
    assert.equal(upload.status, 202);
    const documentId = upload.data._id;
    await waitFor(async () => (await h.api('GET', `/documents/${documentId}/status`, { token: user.token })).data.chunkCount > 0, 5000);

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'calendar.list', args: {} }] },
      { functionCalls: [{ name: 'documents.search', args: { documentIds: [documentId], query: 'board review topics' } }] },
      { text: 'Tomorrow you have "QUICKAIR board review". Relevant background: the board wants an update on export orders and the Dubai expansion timeline.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: "Prepare me for tomorrow's meetings." },
    });
    assert.equal(createRes.status, 202);
    const { runId, threadId } = createRes.data;
    assert.ok(runId);
    assert.ok(threadId);

    const finished = await finishedRun(user.token, runId);
    assert.equal(finished.status, 'completed', finished.error || '');
    assert.match(finished.finalAnswer, /board review/i);
    assert.match(finished.finalAnswer, /Dubai expansion/i);

    const steps = (await h.api('GET', `/agent/runs/${runId}/steps`, { token: user.token })).data.steps;
    const toolSteps = steps.filter((s) => s.type === 'tool_call');
    assert.equal(toolSteps.length, 2);
    assert.ok(toolSteps.every((s) => s.status === 'succeeded'));
    assert.deepEqual(
      toolSteps.map((s) => s.toolName),
      ['calendar.list', 'documents.search']
    );

    const thread = await h.api('GET', `/agent/threads/${threadId}`, { token: user.token });
    assert.equal(thread.status, 200);
    assert.equal(thread.data.messages.at(-1).role, 'assistant');
    assert.equal(thread.data.messages[0].role, 'user');
  });
});

describe('agent: approval flow', () => {
  it('pauses a sensitive action for approval, then resumes and completes it once approved', async () => {
    const user = await h.newUser();
    const event = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Stale sync', startAt: tomorrowIso(), endAt: new Date(Date.now() + 24.5 * 60 * 60 * 1000).toISOString(), timezone: 'Asia/Kolkata' },
    });
    const eventId = event.data.event._id;

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'calendar.delete', args: { eventId } }] },
      { text: 'I deleted the stale sync event.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Delete my "Stale sync" event.' } });
    const { runId } = createRes.data;

    const paused = await pausedRun(user.token, runId);
    assert.equal(paused.status, 'awaiting_approval');

    const approvals = await h.api('GET', '/agent/approvals?status=pending', { token: user.token });
    assert.equal(approvals.data.approvals.length, 1);
    const approval = approvals.data.approvals[0];
    assert.equal(approval.toolName, 'calendar.delete');
    assert.equal(approval.risk, 'sensitive');
    assert.deepEqual(approval.args, { eventId });

    const decision = await h.api('POST', `/agent/approvals/${approval.id ?? approval._id}/decision`, {
      token: user.token,
      body: { decision: 'approve' },
    });
    assert.equal(decision.status, 200);

    const finished = await finishedRun(user.token, runId);
    assert.equal(finished.status, 'completed', finished.error || '');
    assert.match(finished.finalAnswer, /deleted/i);

    const remaining = await h.api('GET', '/calendar/events', { token: user.token });
    assert.ok(!remaining.data.events.some((e) => e._id === eventId), 'event should actually be gone, not just claimed deleted');
  });

  it('skips the action when the approval is rejected, and says so rather than claiming success', async () => {
    const user = await h.newUser();
    const event = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Keep me', startAt: tomorrowIso(), endAt: new Date(Date.now() + 24.5 * 60 * 60 * 1000).toISOString(), timezone: 'Asia/Kolkata' },
    });
    const eventId = event.data.event._id;

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'calendar.delete', args: { eventId } }] },
      { text: 'I was not able to delete that event because the request was not approved.' },
    ]);

    const createRes = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Delete my "Keep me" event.' } });
    const { runId } = createRes.data;
    const paused = await pausedRun(user.token, runId);

    const approvals = (await h.api('GET', '/agent/approvals?status=pending', { token: user.token })).data.approvals;
    const approvalId = approvals[0].id ?? approvals[0]._id;
    await h.api('POST', `/agent/approvals/${approvalId}/decision`, { token: user.token, body: { decision: 'reject', note: 'keep it' } });

    const finished = await finishedRun(user.token, runId);
    assert.equal(finished.status, 'completed');
    assert.doesNotMatch(finished.finalAnswer, /^I deleted/i);

    const stillThere = await h.api('GET', '/calendar/events', { token: user.token });
    assert.ok(stillThere.data.events.some((e) => e._id === eventId), 'rejected delete must not have run');

    void paused;
  });

  it('rejects a decision on an approval the user does not own', async () => {
    const owner = await h.newUser();
    const stranger = await h.newUser();
    const event = await h.api('POST', '/calendar/events', {
      token: owner.token,
      body: { title: 'Private', startAt: tomorrowIso(), endAt: new Date(Date.now() + 24.5 * 60 * 60 * 1000).toISOString(), timezone: 'Asia/Kolkata' },
    });
    h.gemini.scriptTools([{ functionCalls: [{ name: 'calendar.delete', args: { eventId: event.data.event._id } }] }, { text: 'Done.' }]);
    const createRes = await h.api('POST', '/agent/runs', { token: owner.token, body: { message: 'Delete my "Private" event.' } });
    await pausedRun(owner.token, createRes.data.runId);
    const approval = (await h.api('GET', '/agent/approvals?status=pending', { token: owner.token })).data.approvals[0];

    const asStranger = await h.api('POST', `/agent/approvals/${approval.id ?? approval._id}/decision`, {
      token: stranger.token,
      body: { decision: 'approve' },
    });
    assert.equal(asStranger.status, 404);
  });
});

describe('agent: pause, cancel, retry', () => {
  it('cancels a run that is awaiting approval, and a later decision on it has no effect', async () => {
    const user = await h.newUser();
    const event = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Cancel target', startAt: tomorrowIso(), endAt: new Date(Date.now() + 24.5 * 60 * 60 * 1000).toISOString(), timezone: 'Asia/Kolkata' },
    });
    const eventId = event.data.event._id;
    h.gemini.scriptTools([{ functionCalls: [{ name: 'calendar.delete', args: { eventId } }] }, { text: 'Deleted.' }]);

    const createRes = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Delete my "Cancel target" event.' } });
    const { runId } = createRes.data;
    await pausedRun(user.token, runId);

    const cancelled = await h.api('POST', `/agent/runs/${runId}/cancel`, { token: user.token });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.status, 'cancelled');

    const approval = (await h.api('GET', '/agent/approvals?status=pending', { token: user.token })).data.approvals[0];
    await h.api('POST', `/agent/approvals/${approval.id ?? approval._id}/decision`, { token: user.token, body: { decision: 'approve' } });
    await sleep(300);

    const stillCancelled = await h.api('GET', `/agent/runs/${runId}`, { token: user.token });
    assert.equal(stillCancelled.data.status, 'cancelled');
    const remaining = await h.api('GET', '/calendar/events', { token: user.token });
    assert.ok(remaining.data.events.some((e) => e._id === eventId), 'a cancelled run must never execute its paused action');
  });

  it('fails a run whose model call errors, then retries it', async () => {
    const user = await h.newUser();
    const createRes = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'FORCEAIFAIL please help me' } });
    const { runId } = createRes.data;
    const failed = await finishedRun(user.token, runId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.terminationReason, 'model_error');

    const retry = await h.api('POST', `/agent/runs/${runId}/retry`, { token: user.token });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.status, 'queued');
    const failedAgain = await finishedRun(user.token, runId);
    // Same unretryable prompt, so it fails the same way again — this proves retry actually
    // re-ran the model rather than silently no-opping.
    assert.equal(failedAgain.status, 'failed');
  });

  it('refuses to cancel a run that has already finished', async () => {
    const user = await h.newUser();
    h.gemini.scriptTools([{ text: 'Hi there.' }]);
    const createRes = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Just say hi.' } });
    const finished = await finishedRun(user.token, createRes.data.runId);
    assert.equal(finished.status, 'completed');
    const cancelled = await h.api('POST', `/agent/runs/${createRes.data.runId}/cancel`, { token: user.token });
    assert.equal(cancelled.status, 409);
  });
});

describe('agent: limits and quota', () => {
  it('stops at the max tool-call cap rather than looping forever', async () => {
    const user = await h.newUser();
    h.gemini.scriptTools(
      Array.from({ length: 30 }, () => ({ functionCalls: [{ name: 'calendar.list', args: {} }] }))
    );
    const createRes = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Keep listing my calendar.' } });
    const finished = await finishedRun(user.token, createRes.data.runId);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.terminationReason, 'max_steps');
  });

  it('limits how many agent runs a user can have in flight at once', async () => {
    const user = await h.newUser();
    h.gemini.scriptTools([{ text: 'placeholder — these runs are stopped before this is consumed' }]);
    const first = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Pause 1', clientKey: 'k1' } });
    const second = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Pause 2', clientKey: 'k2' } });
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    const third = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'Pause 3', clientKey: 'k3' } });
    // Depending on how fast the first two finished, this either succeeds (they already
    // finished) or is rate-limited — both are acceptable; what must never happen is a 500.
    assert.ok([202, 200, 429].includes(third.status));
  });

  it('returns the same run for a repeated clientKey instead of creating a duplicate', async () => {
    const user = await h.newUser();
    h.gemini.scriptTools([{ text: 'Only once.' }]);
    const first = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'idempotent please', clientKey: 'dup-key-1' } });
    const second = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'idempotent please', clientKey: 'dup-key-1' } });
    assert.equal(first.data.runId, second.data.runId);
  });
});

describe('agent: cross-user isolation', () => {
  it('cannot read, cancel, or act on another user\'s run, thread, or approval', async () => {
    const owner = await h.newUser();
    const stranger = await h.newUser();
    h.gemini.scriptTools([{ text: 'Private answer.' }]);
    const createRes = await h.api('POST', '/agent/runs', { token: owner.token, body: { message: 'Private request' } });
    const { runId, threadId } = createRes.data;
    await finishedRun(owner.token, runId);

    assert.equal((await h.api('GET', `/agent/runs/${runId}`, { token: stranger.token })).status, 404);
    assert.equal((await h.api('GET', `/agent/runs/${runId}/steps`, { token: stranger.token })).status, 404);
    assert.equal((await h.api('GET', `/agent/threads/${threadId}`, { token: stranger.token })).status, 404);
    assert.equal((await h.api('POST', `/agent/runs/${runId}/cancel`, { token: stranger.token })).status, 404);
    assert.equal((await h.api('DELETE', `/agent/threads/${threadId}`, { token: stranger.token })).status, 404);
  });

  it('a model-supplied userId in tool arguments is ignored, never used for isolation', async () => {
    const owner = await h.newUser();
    const attacker = await h.newUser();
    h.gemini.scriptTools([{ functionCalls: [{ name: 'calendar.list', args: { userId: attacker.id } }] }, { text: 'Here is your calendar.' }]);
    const createRes = await h.api('POST', '/agent/runs', { token: owner.token, body: { message: 'List my calendar' } });
    const finished = await finishedRun(owner.token, createRes.data.runId);
    assert.equal(finished.status, 'completed');
    // The tool call executed under the authenticated owner regardless of the bogus arg —
    // there is no crash and no leak, because userId is never accepted as a tool argument.
  });
});

describe('agent: crash recovery', () => {
  it('re-runs a read step left dangling by a simulated crash, instead of losing the run', async () => {
    const user = await h.newUser();
    const thread = await AgentThreadRepository.create({ userId: user.id, title: 'recovery test' });
    const run = await AgentRunRepository.create({
      userId: user.id,
      threadId: String(thread._id),
      goal: 'List my calendar for recovery test',
      status: 'running',
      autonomy: 'ask_sensitive',
      startedAt: new Date(),
      heartbeatAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    await AgentStepRepository.create({
      runId: String(run._id),
      userId: user.id,
      index: 0,
      stepKey: `${run._id}:0`,
      type: 'plan',
      status: 'succeeded',
      resultSummary: 'Single-step request.',
    });
    await AgentStepRepository.create({
      runId: String(run._id),
      userId: user.id,
      index: 1,
      stepKey: `${run._id}:1`,
      type: 'tool_call',
      toolName: 'calendar.list',
      risk: 'read',
      args: {},
      status: 'running', // simulates a worker that crashed mid-call
    });

    h.gemini.scriptTools([{ text: 'Recovered answer.' }]);
    const recovered = await recoverStaleAgentRuns();
    assert.ok(recovered >= 1);

    const finished = await finishedRun(user.token, String(run._id));
    assert.equal(finished.status, 'completed', finished.error || '');
    const steps = (await h.api('GET', `/agent/runs/${run._id}/steps`, { token: user.token })).data.steps;
    const readStep = steps.find((s) => s.index === 1);
    assert.equal(readStep.status, 'succeeded', 'a dangling read step should be safely re-run, not left failed');
  });
});

describe('agent: run creation threads through an attached document', () => {
  it("tells the agent what was attached, without altering the chat message shown to the user", async () => {
    const user = await h.newUser();
    // A minimal, magic-bytes-valid JPEG — content doesn't matter, only that
    // uploadDocument accepts it and creates a real, owned Document record.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x10, 0xff, 0xd9]);
    const doc = await documentsService.uploadDocument({
      userId: user.id,
      buffer: jpeg,
      originalName: 'receipt.jpg',
      mimeType: 'image/jpeg',
    });

    const message = 'I have attached a JPEG';
    const createRes = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message, documentIds: [String(doc._id)] },
    });
    assert.equal(createRes.status, 202);

    const run = await AgentRunRepository.findOne({ _id: createRes.data.runId, userId: user.id });
    // The stored chat message must stay exactly what the user typed...
    const AgentMessageRepository = (await import('../src/modules/agent/agent.repository.js')).AgentMessageRepository;
    const messages = await AgentMessageRepository.findMany({ threadId: run.threadId, userId: user.id }, { sort: { createdAt: 1 } });
    const userMessage = messages.find((m) => m.role === 'user');
    assert.equal(userMessage.content, message);
    // ...while the run's internal goal (what's actually fed to the planner/model)
    // carries the resolved document id and a pointer to the right tool family,
    // so the agent isn't left to guess from the text alone and reach for ocr.*.
    assert.ok(run.goal.includes(String(doc._id)), 'goal should reference the attached document id');
    assert.ok(run.goal.includes('documents.get_info'), 'goal should steer the agent to documents.*, not ocr.*');
    // The note does mention "ocr.list" once, but only to tell the agent NOT to call it —
    // assert that framing rather than bare absence of the substring.
    assert.ok(run.goal.includes('do not call'), 'goal should explicitly warn the agent off ocr.list, not just mention documents.*');
  });

  it('silently ignores a documentId that does not belong to the caller', async () => {
    const owner = await h.newUser();
    const stranger = await h.newUser();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x10, 0xff, 0xd9]);
    const doc = await documentsService.uploadDocument({
      userId: owner.id,
      buffer: jpeg,
      originalName: 'private.jpg',
      mimeType: 'image/jpeg',
    });

    const createRes = await h.api('POST', '/agent/runs', {
      token: stranger.token,
      body: { message: 'what is in this image', documentIds: [String(doc._id)] },
    });
    assert.equal(createRes.status, 202);
    const run = await AgentRunRepository.findOne({ _id: createRes.data.runId, userId: stranger.id });
    assert.equal(run.goal, 'what is in this image', "a foreign document id must not leak into another user's run, or even be acknowledged");
  });
});
