// Every reminder to yourself (general or bill) rings your phone when it comes due.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
const placed = [];

before(async () => {
  h = await startHarness();
  const { twilioRestAdapter } = await import('../src/services/telephony/twilioRest.adapter.js');
  twilioRestAdapter.isConfigured = () => true;
  twilioRestAdapter.createCall = async (args) => {
    placed.push(args);
    return { sid: `CArem${Date.now()}${placed.length}`, status: 'queued' };
  };
});
after(async () => {
  await h.stop();
});

describe('calls for reminders', () => {
  it('rings at the due time by default, including a repeating bill, and "done" keeps the series', async () => {
    const user = await h.newUser();
    const { UserRepository } = await import('../src/modules/auth/auth.repository.js');
    const me = (await h.api('GET', '/auth/me', { token: user.token })).data.user;
    await UserRepository.updateOne({ _id: me._id ?? me.id }, { phoneNumber: '+919800000001' });
    await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: '+15553000001' } });

    const res = await h.api('POST', '/reminders', {
      token: user.token,
      body: {
        title: 'Pay the loan EMI',
        category: 'emi',
        recurrenceRule: 'monthly',
        scheduledAtUtc: new Date(Date.now() + 300).toISOString(),
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.error));
    const reminder = res.data.reminder ?? res.data;
    assert.equal(reminder.callEscalationEnabled, true);

    const dial = await waitFor(async () => placed.find((c) => c.to === '+919800000001'));
    assert.ok(dial, 'the user is called');

    const calls = (await h.api('GET', '/calls', { token: user.token })).data.calls;
    const sid = calls[0].providerCallId;
    await h.twilio('incoming', { CallSid: sid, To: dial.to, From: dial.from });
    const reply = await h.twilio('gather', { CallSid: sid, SpeechResult: 'done' });
    assert.ok(reply.text.includes('next time'), reply.text);

    const list = (await h.api('GET', '/reminders', { token: user.token })).data.reminders;
    assert.equal(list.find((r) => r.title === 'Pay the loan EMI').status, 'scheduled');
  });
});
