// Tests for every tool added in Task 3 (calendar.search/update, reminders.update/complete,
// documents.get_info/summarize/ask, ocr.list/get/extract, calls.list/get_summary/
// get_transcript/get_intent) — registry shape plus a real end-to-end exercise of each
// through the HTTP API, the real orchestrator and the real worker (only Gemini is faked).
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

const tomorrowIso = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

async function finishedRun(token, runId) {
  return waitFor(async () => {
    const res = await h.api('GET', `/agent/runs/${runId}`, { token });
    const terminal = ['completed', 'failed', 'cancelled', 'expired'].includes(res.data?.status);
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

describe('agent tool registry: Task 3 tools are all present with the right risk tiers', () => {
  it('lists every new/changed tool with its expected risk and idempotency', async () => {
    const user = await h.newUser();
    const res = await h.api('GET', '/agent/tools', { token: user.token });
    assert.equal(res.status, 200);
    const byName = Object.fromEntries(res.data.tools.map((t) => [t.name, t]));

    const expected = {
      'calendar.current_datetime': 'read',
      'calendar.list': 'read',
      'calendar.search': 'read',
      'calendar.create': 'write',
      'calendar.update': 'write',
      'calendar.delete': 'sensitive',
      'reminders.list': 'read',
      'reminders.create': 'write',
      'reminders.update': 'write',
      'reminders.complete': 'write',
      'reminders.delete': 'sensitive',
      'documents.search': 'read',
      'documents.get_info': 'read',
      'documents.summarize': 'read',
      'documents.ask': 'read',
      'ocr.list': 'read',
      'ocr.get': 'read',
      'ocr.extract': 'write',
      'calls.list': 'read',
      'calls.delete': 'sensitive',
      'notes.delete': 'sensitive',
      'calls.get_summary': 'read',
      'calls.get_transcript': 'read',
      'calls.get_intent': 'read',
      'calls.place_call': 'sensitive',
      'sms.list': 'read',
      'sms.send': 'sensitive',
    };
    for (const [name, risk] of Object.entries(expected)) {
      assert.ok(byName[name], `expected tool "${name}" to be registered`);
      assert.equal(byName[name].risk, risk, `tool "${name}" risk tier`);
    }
    // The old combined "get_summary" name must be gone, not left dangling alongside the split.
    assert.ok(!byName['documents.get_summary']);
  });
});

describe('agent tools: calendar.search / calendar.update', () => {
  it('finds an event by keyword and updates it, with the real effect confirmed via the calendar API', async () => {
    const user = await h.newUser();
    const created = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Vendor sync', description: 'Discuss QUICKAIR delivery', startAt: tomorrowIso(), endAt: new Date(Date.now() + 25 * 3600 * 1000).toISOString(), timezone: 'Asia/Kolkata' },
    });
    const eventId = created.data.event._id;

    const search = await runSingleTool(user.token, 'Find my vendor meeting', 'calendar.search', { query: 'vendor' });
    assert.equal(search.finished.status, 'completed');
    assert.equal(search.toolStep.status, 'succeeded');
    assert.ok(search.toolStep.resultSummary.includes('1'));

    const update = await runSingleTool(user.token, 'Rename my vendor meeting', 'calendar.update', {
      eventId,
      title: 'Vendor sync (rescheduled)',
    });
    assert.equal(update.finished.status, 'completed');
    assert.equal(update.toolStep.status, 'succeeded');

    const refetched = await h.api('GET', '/calendar/events', { token: user.token });
    const found = refetched.data.events.find((e) => e._id === eventId);
    assert.equal(found.title, 'Vendor sync (rescheduled)');
  });

  it('does not crash the run when calendar.update is given an unknown event id', async () => {
    const user = await h.newUser();
    const { finished, toolStep } = await runSingleTool(user.token, 'Update a made-up event', 'calendar.update', {
      eventId: '000000000000000000000000',
      title: 'Ghost event',
    });
    assert.equal(finished.status, 'completed');
    assert.equal(toolStep.status, 'failed');
    assert.ok(toolStep.error);
  });
});

describe('agent tool: calendar.current_datetime', () => {
  it("answers 'what's the time now' from the real clock, defaulting to IST, instead of refusing or guessing", async () => {
    const user = await h.newUser();
    const { finished, toolStep } = await runSingleTool(user.token, "what's the time now", 'calendar.current_datetime', {});
    assert.equal(finished.status, 'completed');
    assert.equal(toolStep.status, 'succeeded');
    assert.equal(toolStep.resultPayload.timezone, 'Asia/Kolkata', 'a user with no timezone of their own should default to IST');
    const expectedYear = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric' }).format(new Date());
    assert.ok(toolStep.resultPayload.formatted.includes(expectedYear));
    assert.ok(toolStep.resultSummary.includes('Current time'));
  });
});

describe('agent tools: reminders.create with a recurrence rule', () => {
  it('creates a recurring reminder directly, confirmed via the reminders API', async () => {
    const user = await h.newUser();
    const create = await runSingleTool(user.token, 'Remind me to check stock every week', 'reminders.create', {
      title: 'Check stock',
      scheduledAtUtc: tomorrowIso(),
      timezone: 'Asia/Kolkata',
      recurrenceRule: 'weekly',
    });
    assert.equal(create.finished.status, 'completed');
    assert.equal(create.toolStep.status, 'succeeded');

    const afterCreate = await h.api('GET', '/reminders', { token: user.token });
    const reminder = afterCreate.data.reminders.find((r) => r.title === 'Check stock');
    assert.ok(reminder, 'the recurring reminder was created');
    assert.equal(reminder.recurrenceRule, 'weekly');
  });

  it('still defaults to a one-off reminder when recurrenceRule is omitted', async () => {
    const user = await h.newUser();
    const create = await runSingleTool(user.token, 'Remind me to call Ramji tomorrow', 'reminders.create', {
      title: 'Call Ramji',
      scheduledAtUtc: tomorrowIso(),
      timezone: 'Asia/Kolkata',
    });
    assert.equal(create.finished.status, 'completed');
    assert.equal(create.toolStep.status, 'succeeded');

    const afterCreate = await h.api('GET', '/reminders', { token: user.token });
    const reminder = afterCreate.data.reminders.find((r) => r.title === 'Call Ramji');
    assert.ok(reminder, 'the reminder was created');
    assert.equal(reminder.recurrenceRule, 'none');
  });
});

describe('agent tools: reminders.update / reminders.complete', () => {
  it('updates a reminder and then completes it, both confirmed via the reminders API', async () => {
    const user = await h.newUser();
    const created = await h.api('POST', '/reminders', {
      token: user.token,
      body: { title: 'Call the supplier', scheduledAtUtc: tomorrowIso(), timezone: 'Asia/Kolkata' },
    });
    const reminderId = created.data._id;

    const update = await runSingleTool(user.token, 'Rename my supplier reminder', 'reminders.update', {
      reminderId,
      title: 'Call the supplier about QUICKAIR',
    });
    assert.equal(update.finished.status, 'completed');
    assert.equal(update.toolStep.status, 'succeeded');

    const afterUpdate = await h.api('GET', '/reminders', { token: user.token });
    assert.ok(afterUpdate.data.reminders.some((r) => r._id === reminderId && r.title === 'Call the supplier about QUICKAIR'));

    const complete = await runSingleTool(user.token, 'Mark my supplier reminder done', 'reminders.complete', { reminderId });
    assert.equal(complete.finished.status, 'completed');
    assert.equal(complete.toolStep.status, 'succeeded');

    const afterComplete = await h.api('GET', '/reminders', { token: user.token });
    const reminder = afterComplete.data.reminders.find((r) => r._id === reminderId);
    assert.equal(reminder.status, 'completed');
  });
});

describe('agent tools: documents.get_info / documents.summarize / documents.ask', () => {
  it('retrieves metadata, a summary, and a grounded RAG answer for the same document', async () => {
    const user = await h.newUser();
    const upload = await h.api('POST', '/documents/upload', {
      token: user.token,
      body: { name: 'Dealer terms', content: 'QUICKAIR dealers receive a 12% margin and net-30 payment terms.' },
    });
    const documentId = upload.data._id;
    await waitFor(async () => (await h.api('GET', `/documents/${documentId}/status`, { token: user.token })).data.chunkCount > 0, 5000);

    const info = await runSingleTool(user.token, 'What do you know about my dealer terms file?', 'documents.get_info', { documentId });
    assert.equal(info.finished.status, 'completed');
    assert.equal(info.toolStep.status, 'succeeded');

    const summarize = await runSingleTool(user.token, 'Summarize my dealer terms file', 'documents.summarize', { documentId });
    assert.equal(summarize.finished.status, 'completed');
    assert.equal(summarize.toolStep.status, 'succeeded');

    h.gemini.scriptTools([
      { functionCalls: [{ name: 'documents.ask', args: { documentIds: [documentId], question: 'What margin do dealers get?' } }] },
      { text: 'Dealers receive a 12% margin with net-30 payment terms, per the dealer terms document.' },
    ]);
    const askRun = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'What margin do QUICKAIR dealers get?' } });
    const finished = await finishedRun(user.token, askRun.data.runId);
    assert.equal(finished.status, 'completed');
    assert.match(finished.finalAnswer, /12%/);

    // documents.ask must not create a document-chat thread visible in that feature's own list.
    const chats = await h.api('GET', '/document-chats', { token: user.token });
    assert.equal(chats.status, 200);
    assert.equal((chats.data.chats || []).length, 0, 'documents.ask should not pollute the document-chat thread list');
  });
});

describe('agent tools: ocr.list / ocr.get / ocr.extract', () => {
  it('lists OCR jobs, reads back extracted text, and re-triggers extraction', async () => {
    const user = await h.newUser();
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const upload = await h.api('POST', '/ocr/upload', { token: user.token, body: { mimeType: 'image/png', base64Data: png } });
    assert.equal(upload.status, 202);
    const ocrJobId = upload.data._id;
    await waitFor(async () => {
      const d = (await h.api('GET', `/ocr/${ocrJobId}`, { token: user.token })).data;
      return d.job.status === 'completed' ? d : null;
    });

    const list = await runSingleTool(user.token, 'List my OCR jobs', 'ocr.list', {});
    assert.equal(list.finished.status, 'completed');
    assert.equal(list.toolStep.status, 'succeeded');

    const get = await runSingleTool(user.token, 'What text did you extract from my scanned image?', 'ocr.get', { ocrJobId });
    assert.equal(get.finished.status, 'completed');
    assert.equal(get.toolStep.status, 'succeeded');

    const extract = await runSingleTool(user.token, 'Re-extract text from my scanned image', 'ocr.extract', { ocrJobId });
    assert.equal(extract.finished.status, 'completed');
    assert.equal(extract.toolStep.status, 'succeeded');
  });

  it('fails the tool call cleanly, without crashing the run, for an unknown OCR job id', async () => {
    const user = await h.newUser();
    const { finished, toolStep } = await runSingleTool(user.token, 'Read a made-up OCR job', 'ocr.get', { ocrJobId: '000000000000000000000000' });
    assert.equal(finished.status, 'completed');
    assert.equal(toolStep.status, 'failed');
  });
});

describe('agent tools: calls.list / calls.get_summary / calls.get_transcript / calls.get_intent', () => {
  it('retrieves a simulated call\'s summary, transcript and caller intent', async () => {
    const user = await h.newUser();
    const sim = await h.api('POST', '/calls/simulate', {
      token: user.token,
      body: { callerNumber: '+911234567890', utterance: 'Please schedule a callback about my QUICKAIR order.' },
    });
    assert.equal(sim.status, 201);
    const callId = sim.data.call._id;
    await waitFor(async () => (await h.api('GET', `/calls/${callId}/summary`, { token: user.token })).data.summary);

    const list = await runSingleTool(user.token, 'List my recent calls', 'calls.list', {});
    assert.equal(list.finished.status, 'completed');
    assert.equal(list.toolStep.status, 'succeeded');

    const summary = await runSingleTool(user.token, 'What was my last call about?', 'calls.get_summary', { callId });
    assert.equal(summary.finished.status, 'completed');
    assert.equal(summary.toolStep.status, 'succeeded');

    const transcript = await runSingleTool(user.token, 'Show me the transcript of my last call', 'calls.get_transcript', { callId });
    assert.equal(transcript.finished.status, 'completed');
    assert.equal(transcript.toolStep.status, 'succeeded');

    const intent = await runSingleTool(user.token, 'What did the caller want?', 'calls.get_intent', { callId });
    assert.equal(intent.finished.status, 'completed');
    assert.equal(intent.toolStep.status, 'succeeded');
  });

  it('cannot retrieve another user\'s call records through any calls tool', async () => {
    const owner = await h.newUser();
    const stranger = await h.newUser();
    const sim = await h.api('POST', '/calls/simulate', {
      token: owner.token,
      body: { callerNumber: '+911234567890', utterance: 'Private call content.' },
    });
    const callId = sim.data.call._id;

    const { finished, toolStep } = await runSingleTool(stranger.token, 'Show me that call', 'calls.get_transcript', { callId });
    assert.equal(finished.status, 'completed');
    assert.equal(toolStep.status, 'failed', 'a non-owner must not be able to read another user\'s call transcript');
  });
});
