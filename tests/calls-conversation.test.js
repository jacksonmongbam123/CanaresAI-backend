// The spoken conversation loop: Twilio <Gather> -> model -> <Say> -> <Gather>.
// Every assertion below runs against the real backend with a local stand-in for
// Gemini; no Twilio account or phone number is involved.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
let numberSeq = 0;
// Imported only after the harness has set the test environment: pulling anything
// out of src/ at module load would read the real env and break signature checks.
let MAX_CALLER_TURNS;

before(async () => {
  h = await startHarness();
  ({ MAX_CALLER_TURNS } = await import('../src/modules/calls/services/callConversation.service.js'));
});
after(async () => {
  await h.stop();
});

/** A user owning a phone number, with the assistant configured. */
async function callee(settings = {}) {
  const user = await h.newUser();
  const number = `+1555100${String(numberSeq++).padStart(4, '0')}`;
  const res = await h.api('PUT', '/call-settings', {
    token: user.token,
    body: { assignedPhoneNumber: number, greetingMessage: 'Hello, how can I help you?', ...settings },
  });
  assert.equal(res.status, 200, 'call settings saved');
  return { user, number };
}

let sidSeq = 0;
const newSid = () => `CAconv${Date.now()}${sidSeq++}`;

const say = (sid, text, noInput = 0) =>
  h.twilio(noInput ? `gather?noinput=${noInput}` : 'gather', {
    CallSid: sid,
    SpeechResult: text,
    Confidence: '0.95',
  });

const silence = (sid, noInput) =>
  h.twilio(`gather?noinput=${noInput}`, { CallSid: sid, Confidence: '0.0' });

describe('inbound voice conversation', () => {
  it('greets the caller and then listens for speech', async () => {
    const { number } = await callee();
    const sid = newSid();
    const res = await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000001' });

    assert.equal(res.status, 200);
    assert.equal(res.text.includes('<Record '), false, 'conversation mode does not open with a voicemail recording');
    assert.ok(res.text.includes('<Gather input="speech"'), 'caller is listened to');
    assert.ok(res.text.includes('Hello, how can I help you?'), 'the configured greeting is spoken');
    assert.ok(
      res.text.includes(`action="${h.base}/webhooks/telephony/gather"`),
      'speech is posted back to the gather webhook'
    );
    // Without the redirect, silence would end the call instead of re-prompting.
    assert.ok(res.text.includes('<Redirect'), 'a no-input path exists');
    assert.ok(res.text.includes('noinput=1'), 'the no-input counter starts at one');
  });

  it('answers a caller turn and keeps the line open', async () => {
    const { user, number } = await callee();
    const sid = newSid();
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000002' });

    const res = await say(sid, 'Do you supply aluminium piping for compressed air?');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('<Say'), 'the assistant speaks');
    assert.ok(res.text.includes('<Gather input="speech"'), 'and listens again');
    assert.equal(res.text.includes('<Hangup'), false, 'the call is not dropped mid-conversation');

    const callId = (await h.api('GET', '/calls', { token: user.token })).data.calls[0]._id;
    const transcript = (await h.api('GET', `/calls/${callId}/transcript`, { token: user.token })).data
      .transcript;
    assert.equal(transcript.turns.length, 2, 'the caller turn and the reply are both recorded');
    assert.equal(transcript.turns[0].speaker, 'caller');
    assert.ok(transcript.turns[0].text.includes('aluminium piping'));
    assert.equal(transcript.turns[1].speaker, 'assistant');
  });

  it('carries the conversation across several turns and ends on goodbye', async () => {
    const { user, number } = await callee();
    const sid = newSid();
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000003' });

    await say(sid, 'I need a quotation for twenty five millimetre pipe.');
    await say(sid, 'My name is Ramesh and my number is nine eight seven six five four three two one zero.');
    const closing = await say(sid, 'That is all, goodbye.');

    assert.ok(closing.text.includes('<Hangup'), 'the call is ended');
    assert.equal(closing.text.includes('<Gather'), false, 'and nothing further is asked');

    const callId = (await h.api('GET', '/calls', { token: user.token })).data.calls[0]._id;
    const transcript = (await h.api('GET', `/calls/${callId}/transcript`, { token: user.token })).data
      .transcript;
    assert.equal(transcript.turns.length, 6, 'three caller turns, three replies');
    assert.ok(transcript.rawText.includes('Caller:'), 'the transcript reads as a dialogue');
    assert.ok(transcript.rawText.includes('Assistant:'));
    assert.ok(transcript.rawText.includes('quotation'), 'earlier turns are kept, not overwritten');
    assert.ok(transcript.rawText.includes('Ramesh'));

    // What the caller left behind has to be retrievable afterwards, not just spoken.
    const detail = await waitFor(async () => {
      const d = (await h.api('GET', `/calls/${callId}`, { token: user.token })).data;
      return d.summary ? d : null;
    });
    assert.ok(detail, 'the finished conversation is summarised');
    const captured = detail.events.find((e) => e.eventType === 'conversation.captured');
    assert.ok(captured, 'name and callback number are filed as an event');
  });

  it('re-prompts on silence and gives up rather than hanging on', async () => {
    const { number } = await callee();
    const sid = newSid();
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000004' });

    const first = await silence(sid, 1);
    assert.ok(first.text.includes('<Gather'), 'the caller is asked again');
    assert.ok(/catch that|hear you/i.test(first.text), 'and told why');
    assert.ok(first.text.includes('noinput=2'), 'the counter advances');

    const second = await silence(sid, 2);
    assert.ok(second.text.includes('<Gather'), 'one more chance');
    assert.ok(second.text.includes('noinput=3'));

    const third = await silence(sid, 3);
    assert.ok(third.text.includes('<Hangup'), 'then the call is released');
    assert.equal(third.text.includes('<Gather'), false);
  });

  it('stops after a fixed number of turns so a call cannot run forever', async () => {
    const { number } = await callee();
    const sid = newSid();
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000005' });

    let last;
    for (let i = 0; i < MAX_CALLER_TURNS; i += 1) {
      last = await say(sid, `Tell me more about item number ${i}.`);
      assert.equal(last.status, 200);
    }
    assert.ok(last.text.includes('<Hangup'), `the call closes at ${MAX_CALLER_TURNS} caller turns`);
    assert.equal(last.text.includes('<Gather'), false);
  });

  it('falls back to taking a message when the model is unreachable', async () => {
    const { user, number } = await callee();
    const sid = newSid();
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000006' });

    const res = await say(sid, 'FORCEAIFAIL please quote me for fittings');
    // A 5xx here would make Twilio play its own error message and drop the caller.
    assert.equal(res.status, 200, 'the caller still gets valid TwiML');
    assert.ok(res.text.includes('<Record'), 'the caller can leave a message instead');
    assert.ok(
      res.text.includes(`recordingStatusCallback="${h.base}/webhooks/telephony/recording"`),
      'and that message still reaches the transcription pipeline'
    );

    const callId = (await h.api('GET', '/calls', { token: user.token })).data.calls[0]._id;
    const transcript = (await h.api('GET', `/calls/${callId}/transcript`, { token: user.token })).data
      .transcript;
    assert.ok(transcript.rawText.includes('quote me for fittings'), 'what the caller said is not lost');
  });

  it('rejects an unsigned turn and survives an unknown call', async () => {
    const unsigned = await h.twilio(
      'gather',
      { CallSid: 'CAnope', SpeechResult: 'hello' },
      { signed: false }
    );
    assert.equal(unsigned.status, 401, 'speech cannot be injected without the Twilio signature');

    const unknown = await h.twilio('gather', { CallSid: 'CAneverseen', SpeechResult: 'hello' });
    assert.equal(unknown.status, 200, 'an unmatched call is answered, not 500');
    assert.ok(unknown.text.includes('<Hangup'));
  });

  it('still records a voicemail when conversation mode is switched off', async () => {
    const { number } = await callee({ conversationMode: false });
    const sid = newSid();
    const res = await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000007' });
    assert.ok(res.text.includes('<Record'), 'the old answering-machine behaviour is intact');
    assert.equal(res.text.includes('<Gather'), false);
  });

  it('summarises a conversation once, not twice', async () => {
    const { user, number } = await callee();
    const sid = newSid();
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919999000008' });
    await say(sid, 'Quick question, then goodbye.');

    const callId = (await h.api('GET', '/calls', { token: user.token })).data.calls[0]._id;
    await waitFor(async () => (await h.api('GET', `/calls/${callId}/summary`, { token: user.token })).data.summary);

    // Twilio reports the hangup separately; that must not trigger a second analysis.
    await h.twilio('status', { CallSid: sid, CallStatus: 'completed', CallDuration: '42' });
    await new Promise((r) => setTimeout(r, 400));

    const summary = (await h.api('GET', `/calls/${callId}/summary`, { token: user.token })).data.summary;
    assert.equal(summary.analysisVersion, 1, 'the status webhook did not add a second summary');

    const detail = (await h.api('GET', `/calls/${callId}`, { token: user.token })).data;
    assert.equal(detail.call.status, 'completed');
    assert.equal(detail.call.durationSeconds, 42);
  });
});
