// Unit tests for logic that is awkward to reach through HTTP. Run with `npm test`.
import './helpers/isolate.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it, mock } from 'node:test';
import mongoose from 'mongoose';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { CallSummaryModel, CallTranscriptModel } from '../src/modules/calls/models/calls.model.js';
import { DocumentModel } from '../src/modules/documents/models/document.model.js';
import {
  computeNextFutureOccurrence,
  computeNextOccurrenceDate,
} from '../src/modules/reminders/services/reminders.service.js';
import { enqueueJob, registerInProcessHandler } from '../src/queues/producers/job.producer.js';
import { __setQueueForTesting } from '../src/queues/definitions/queues.js';
import { telephonyAdapter } from '../src/services/telephony/telephony.adapter.js';
import { trustOperators } from '../src/utils/store.js';

describe('reminder recurrence', () => {
  it('clamps monthly repeats to the last day of a shorter month', () => {
    assert.equal(computeNextOccurrenceDate('2027-01-31T10:00:00Z', 'monthly').toISOString(), '2027-02-28T10:00:00.000Z');
    assert.equal(computeNextOccurrenceDate('2027-03-15T10:00:00Z', 'monthly').toISOString(), '2027-04-15T10:00:00.000Z');
    assert.equal(computeNextOccurrenceDate('2027-12-31T10:00:00Z', 'monthly').toISOString(), '2028-01-31T10:00:00.000Z');
    assert.equal(computeNextOccurrenceDate('2027-01-31T10:00:00Z', 'none'), null);
  });

  it('skips occurrences that are already in the past', () => {
    const now = new Date('2027-06-10T12:00:00Z');
    const next = computeNextFutureOccurrence('2027-06-01T09:00:00Z', 'daily', now);
    assert.equal(next.toISOString(), '2027-06-11T09:00:00.000Z');
    assert.equal(computeNextFutureOccurrence('2027-06-01T09:00:00Z', 'weekly', now).toISOString(), '2027-06-15T09:00:00.000Z');
  });
});

describe('job scheduler', () => {
  it('does not fire a job early when the delay exceeds the 24.8-day timer limit', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      let fired = 0;
      registerInProcessHandler('unit-long-delay', async () => {
        fired++;
      });
      const fortyDays = 40 * 24 * 60 * 60 * 1000;
      await enqueueJob('unit-long-delay', 'far-future', {}, { jobId: 'far-future-1', delayMs: fortyDays });

      mock.timers.tick(2_147_483_647);
      await Promise.resolve();
      assert.equal(fired, 0, 'must not fire at the timer limit');

      mock.timers.tick(fortyDays - 2_147_483_647);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(fired, 1, 'fires once when actually due');
    } finally {
      mock.timers.reset();
    }
  });

  it('falls back to in-process dispatch when Redis is reachable but rejects the command (e.g. a provider request-quota limit)', async () => {
    let fired = 0;
    let receivedData = null;
    registerInProcessHandler('unit-redis-rejects', async (data) => {
      fired++;
      receivedData = data;
    });

    // Simulates exactly the production failure this guards against: Redis is up
    // (getQueue() returns a queue) but the command itself is rejected, e.g.
    // Upstash's "ERR max requests limit exceeded" — not a connection failure,
    // so the pre-existing "no queue" fallback alone never used to catch it.
    __setQueueForTesting('unit-redis-rejects', {
      add: async () => {
        throw new Error('ERR max requests limit exceeded. Limit: 500000, Usage: 500004');
      },
    });

    await enqueueJob('unit-redis-rejects', 'some-job', { hello: 'world' });
    // The in-process path arms a real setTimeout(..., 0) rather than running
    // synchronously, so give it a tick to actually fire before asserting.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fired, 1, 'the in-process handler must still run when BullMQ.add() throws');
    assert.deepEqual(receivedData, { hello: 'world' });
  });
});

describe('MongoDB compatibility (checked without a database)', () => {
  it('keeps query operators working when sanitizeFilter is on', () => {
    mongoose.set('sanitizeFilter', true);
    const id = new mongoose.Types.ObjectId().toString();

    const untrusted = DocumentModel.find({ _id: { $in: [id] } });
    untrusted._castConditions();
    assert.ok('$eq' in untrusted.getFilter()._id, 'baseline: Mongoose neutralises a raw operator');

    const trusted = DocumentModel.find(trustOperators({ userId: id, _id: { $in: [id] } }));
    trusted._castConditions();
    assert.equal(String(trusted.getFilter()._id.$in[0]), id);

    const dated = DocumentModel.find(trustOperators({ createdAt: { $gte: '2027-01-01T00:00:00.000Z' } }));
    dated._castConditions();
    assert.ok(dated.getFilter().createdAt.$gte instanceof Date);
  });

  it('produces call records the strict schemas accept', async () => {
    const ids = { userId: new mongoose.Types.ObjectId(), callId: new mongoose.Types.ObjectId() };
    const summary = new CallSummaryModel({
      ...ids,
      analysisVersion: 1,
      summary: 'No summary could be generated for this call.',
      callerIntent: 'unknown',
      confidence: 0,
      entities: {},
      proposedAction: 'none',
      actionExecutionStatus: 'none',
      actionItems: [],
    });
    await summary.validate();
    const transcript = new CallTranscriptModel({
      ...ids,
      language: 'en',
      rawText: 'hello',
      cleanedText: 'hello',
      turns: [{ speaker: 'caller', text: 'hello', timestampSeconds: 0 }],
    });
    await transcript.validate();
  });
});

describe('error handler', () => {
  function run(err) {
    const out = {};
    const res = {
      status(code) {
        out.status = code;
        return this;
      },
      json(body) {
        out.body = body;
      },
    };
    errorHandler(err, { requestId: 'r1', path: '/x', method: 'GET' }, res, () => {});
    return out;
  }

  it('maps database errors to client errors instead of 500', () => {
    const cast = new mongoose.Error.CastError('ObjectId', 'not-an-id', '_id');
    assert.equal(run(cast).status, 404);
    assert.equal(run(Object.assign(new Error('dup'), { code: 11000 })).status, 409);
    const tooLarge = Object.assign(new Error('too large'), { type: 'entity.too.large' });
    assert.equal(run(tooLarge).status, 413);
    assert.equal(run(new Error('boom')).status, 500);
  });
});

describe('telephony adapter', () => {
  it('only downloads recordings from Twilio', () => {
    assert.equal(telephonyAdapter.isAllowedRecordingUrl('https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE1'), true);
    assert.equal(telephonyAdapter.isAllowedRecordingUrl('https://twilio.com.evil.example/x'), false);
    assert.equal(telephonyAdapter.isAllowedRecordingUrl('http://api.twilio.com/x'), false);
    assert.equal(telephonyAdapter.isAllowedRecordingUrl('not a url'), false);
  });

  it('escapes text placed into TwiML', () => {
    const xml = telephonyAdapter.buildVoiceGreetingTwiml('Tom & "Jerry" <b>', true, 'https://x.example/cb?a=1&b=2');
    assert.ok(xml.includes('Tom &amp; &quot;Jerry&quot; &lt;b&gt;'));
    assert.ok(xml.includes('recordingStatusCallback="https://x.example/cb?a=1&amp;b=2"'));
  });

  it('builds a speech Gather with a no-input escape hatch', () => {
    const xml = telephonyAdapter.buildGatherTwiml({
      prompt: 'Tom & "Jerry" <b>',
      actionUrl: 'https://x.example/gather?a=1&b=2',
      noInputUrl: 'https://x.example/gather?noinput=1',
    });
    assert.ok(xml.includes('<Gather input="speech"'));
    assert.ok(xml.includes('speechTimeout="auto"'));
    assert.ok(xml.includes('action="https://x.example/gather?a=1&amp;b=2"'));
    assert.ok(xml.includes('Tom &amp; &quot;Jerry&quot; &lt;b&gt;'));
    // Without this, silence falls off the end of the document and the call dies.
    assert.ok(xml.includes('<Redirect method="POST">https://x.example/gather?noinput=1</Redirect>'));
  });

  it('never emits the retired alice voice', () => {
    const all = [
      telephonyAdapter.buildGatherTwiml({ prompt: 'hi', actionUrl: 'https://x.example/g' }),
      telephonyAdapter.buildSayAndHangupTwiml('bye'),
      telephonyAdapter.buildVoiceGreetingTwiml('hello', false),
      telephonyAdapter.buildVoicemailFallbackTwiml('leave a message', 'https://x.example/rec'),
    ].join('\n');
    assert.equal(/voice="alice"/.test(all), false, 'alice was retired in 2023 and remaps silently');
    assert.ok(all.includes('voice="Polly.Aditi"'), 'the voice is named outright');
  });

  it('verifies a Twilio signature', () => {
    const url = 'https://example.com/api/v1/webhooks/telephony/status';
    const payload = { CallSid: 'CA1', CallStatus: 'completed' };
    const data = Object.keys(payload)
      .sort()
      .reduce((acc, key) => acc + key + payload[key], url);
    const good = crypto.createHmac('sha1', 'unit-test-token').update(data).digest('base64');
    assert.equal(telephonyAdapter.verifyTwilioSignature({ url, payload, signatureHeader: good }), true);
    assert.equal(telephonyAdapter.verifyTwilioSignature({ url, payload, signatureHeader: 'wrong' }), false);
    assert.equal(telephonyAdapter.verifyTwilioSignature({ url, payload, signatureHeader: undefined }), false);
  });
});
