// Booking an appointment by phone: the agent tool's approval gate, and the
// outbound call's own conversation (open by saying why we are calling, agree a
// slot, report the outcome). Runs against the real backend; Twilio's REST API
// is the one thing stubbed, since a test cannot place a real call.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
const placed = [];
let sidSeq = 0;
let numberSeq = 0;

before(async () => {
  h = await startHarness();
  const { twilioRestAdapter } = await import('../src/services/telephony/twilioRest.adapter.js');
  twilioRestAdapter.createCall = async (args) => {
    placed.push(args);
    return { sid: `CAappt${Date.now()}${sidSeq++}`, status: 'queued' };
  };
});
after(async () => {
  await h.stop();
});

const CLINIC = '+918012345678';

async function userWithNumber() {
  const user = await h.newUser();
  const number = `+1555200${String(numberSeq++).padStart(4, '0')}`;
  const res = await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: number } });
  assert.equal(res.status, 200);
  return { user, number };
}

async function book(user, overrides = {}) {
  const res = await h.api('POST', '/appointments', {
    token: user.token,
    body: {
      serviceType: 'a dental checkup',
      preferredWindow: 'tomorrow morning',
      clinicName: 'Smile Dental',
      clinicPhoneNumber: CLINIC,
      ...overrides,
    },
  });
  return res;
}

async function sidOf(user, appointment) {
  const calls = (await h.api('GET', '/calls', { token: user.token })).data.calls;
  return calls.find((c) => String(c._id) === String(appointment.callId)).providerCallId;
}

const notifications = async (user) =>
  (await h.api('GET', '/notifications', { token: user.token })).data.notifications;

describe('booking a slot by phone', () => {
  it('rejects a request with no usable phone number', async () => {
    const { user } = await userWithNumber();
    const res = await book(user, { clinicPhoneNumber: 'ask reception' });
    assert.equal(res.status, 400);
  });

  it('dials the clinic from the account number and opens by saying why it is calling', async () => {
    const { user, number } = await userWithNumber();
    const res = await book(user);
    assert.equal(res.status, 201, JSON.stringify(res.error));
    const appointment = res.data.appointment;
    assert.equal(appointment.status, 'calling');
    assert.ok(appointment.callId, 'the call is linked to the appointment');

    const dial = placed.at(-1);
    assert.equal(dial.to, CLINIC);
    assert.equal(dial.from, number);
    assert.ok(dial.url.endsWith('/api/v1/webhooks/telephony/incoming'));

    const sid = await sidOf(user, appointment);
    const opening = await h.twilio('incoming', { CallSid: sid, To: CLINIC, From: number });
    assert.equal(opening.status, 200);
    assert.ok(opening.text.includes('calling on behalf of Test User'), opening.text);
    assert.ok(opening.text.includes('a dental checkup'));
    assert.ok(opening.text.includes('tomorrow morning'));
    assert.ok(opening.text.includes('<Gather input="speech"'), 'then listens');
  });

  it('does not hang up while something the user wants to know is unasked', async () => {
    const { user, number } = await userWithNumber();
    const appointment = (await book(user, { questions: ['the total fee breakup for teeth cleaning'] })).data.appointment;
    const sid = await sidOf(user, appointment);
    const opening = await h.twilio('incoming', { CallSid: sid, To: CLINIC, From: number });
    assert.ok(opening.text.includes('fee breakup for teeth cleaning'), opening.text);

    const turn = await h.twilio('gather', { CallSid: sid, SpeechResult: 'BOOKIT UNASKED Ten works, that is all.' });
    assert.ok(turn.text.includes('<Gather'), 'stays on the line to ask');
    const state = (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment;
    assert.equal(state.status, 'calling');
  });

  it('records a confirmed slot and tells the user', async () => {
    const { user, number } = await userWithNumber();
    const appointment = (await book(user)).data.appointment;
    const sid = await sidOf(user, appointment);
    await h.twilio('incoming', { CallSid: sid, To: CLINIC, From: number });

    const mid = await h.twilio('gather', { CallSid: sid, SpeechResult: 'Let me check the diary.' });
    assert.ok(mid.text.includes('<Gather'), 'keeps talking until there is an outcome');
    assert.equal(
      (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment.status,
      'calling'
    );

    const end = await h.twilio('gather', {
      CallSid: sid,
      SpeechResult: 'BOOKIT We can do tomorrow at ten. That is all, goodbye.',
    });
    assert.ok(end.text.includes('<Hangup'), 'hangs up once the slot is agreed');

    const after = (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment;
    assert.equal(after.status, 'booked');
    assert.ok(after.confirmedAtUtc, 'the agreed time is stored');

    const note = await waitFor(async () => (await notifications(user)).find((n) => n.title.startsWith('Booked:')));
    assert.ok(note, 'the user is told');

    // Twilio's own "completed" arriving afterwards must not undo the booking.
    await h.twilio('status', { CallSid: sid, CallStatus: 'completed', CallDuration: '41' });
    assert.equal(
      (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment.status,
      'booked'
    );
  });

  it('reports a clinic that has nothing available', async () => {
    const { user, number } = await userWithNumber();
    const appointment = (await book(user)).data.appointment;
    const sid = await sidOf(user, appointment);
    await h.twilio('incoming', { CallSid: sid, To: CLINIC, From: number });
    await h.twilio('gather', { CallSid: sid, SpeechResult: 'NOSLOT Sorry, we are full this week. Goodbye.' });

    const after = (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment;
    assert.equal(after.status, 'declined');
    assert.equal(after.confirmedAtUtc, null);
  });

  it('reports a clinic that never picks up, without calling it a missed call', async () => {
    const { user } = await userWithNumber();
    const appointment = (await book(user)).data.appointment;
    const sid = await sidOf(user, appointment);
    await h.twilio('status', { CallSid: sid, CallStatus: 'no-answer' });

    const after = (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment;
    assert.equal(after.status, 'no_answer');

    const all = await waitFor(async () => {
      const list = await notifications(user);
      return list.some((n) => n.title === 'Smile Dental did not answer') ? list : null;
    });
    assert.ok(all, 'the user is told the clinic did not answer');
    assert.equal(all.some((n) => n.title.startsWith('Missed call')), false);
  });

  it('a call that drops before any outcome is not reported as booked', async () => {
    const { user, number } = await userWithNumber();
    const appointment = (await book(user)).data.appointment;
    const sid = await sidOf(user, appointment);
    await h.twilio('incoming', { CallSid: sid, To: CLINIC, From: number });
    await h.twilio('status', { CallSid: sid, CallStatus: 'completed', CallDuration: '6' });

    const after = (await h.api('GET', `/appointments/${appointment._id}`, { token: user.token })).data.appointment;
    assert.equal(after.status, 'failed');
  });
});

describe('agent tool: appointments.request', () => {
  it('is registered as a sensitive tool', async () => {
    const user = await h.newUser();
    const tools = (await h.api('GET', '/agent/tools', { token: user.token })).data.tools;
    const tool = tools.find((t) => t.name === 'appointments.request');
    assert.ok(tool);
    assert.equal(tool.risk, 'sensitive');
  });

  it('never dials before the user approves', async () => {
    const { user } = await userWithNumber();
    const before = placed.length;
    h.gemini.scriptTools([
      {
        functionCalls: [
          {
            name: 'appointments.request',
            args: { serviceType: 'a dental checkup', clinicName: 'Smile Dental', clinicPhoneNumber: CLINIC },
          },
        ],
      },
      { text: 'Done.' },
    ]);
    const created = await h.api('POST', '/agent/runs', {
      token: user.token,
      body: { message: 'Book me a dental checkup at Smile Dental', autonomy: 'ask_all' },
    });
    assert.equal(created.status, 202, JSON.stringify(created.data));
    const run = await waitFor(async () => {
      const res = await h.api('GET', `/agent/runs/${created.data.runId}`, { token: user.token });
      return ['completed', 'failed', 'awaiting_approval'].includes(res.data?.status) ? res.data : null;
    }, 8000);
    assert.equal(run.status, 'awaiting_approval');
    assert.equal(placed.length, before, 'nothing was dialled');

    const approvals = (await h.api('GET', '/agent/approvals?status=pending', { token: user.token })).data.approvals;
    assert.equal(approvals[0].toolName, 'appointments.request');
  });
});
