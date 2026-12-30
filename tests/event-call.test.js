// An event about to start rings the user's own mobile, once.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
let check;
let users;
const placed = [];

before(async () => {
  h = await startHarness();
  const { twilioRestAdapter } = await import('../src/services/telephony/twilioRest.adapter.js');
  twilioRestAdapter.isConfigured = () => true;
  twilioRestAdapter.createCall = async (args) => {
    placed.push(args);
    return { sid: `CAevt${Date.now()}${placed.length}`, status: 'queued' };
  };
  const { env } = await import('../config/env.js');
  env.TWILIO_PHONE_NUMBER = '+19852512481';
  ({ checkUpcomingEventReminders: check } = await import('../src/workers/event-reminder.worker.js'));
  ({ UserRepository: users } = await import('../src/modules/auth/auth.repository.js'));
});
after(async () => {
  await h.stop();
});

const soon = () => new Date(Date.now() + 5 * 60_000).toISOString();
const later = () => new Date(Date.now() + 35 * 60_000).toISOString();

async function userWithPhone(phoneNumber) {
  const user = await h.newUser();
  const me = await h.api('GET', '/auth/me', { token: user.token });
  await users.updateOne({ _id: me.data.user.id ?? me.data.user._id }, { phoneNumber });
  return user;
}

describe('calls for events', () => {
  it('rings once for an event about to start', async () => {
    const user = await userWithPhone('+919000000001');
    await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Dental check-up', startAt: soon(), endAt: later(), timezone: 'Asia/Kolkata' },
    });
    await check();
    await check();
    assert.equal(placed.filter((c) => c.to === '+919000000001').length, 1);
  });

  it('leaves the call to a reminder for the same thing', async () => {
    const user = await userWithPhone('+919000000002');
    const startAt = soon();
    await h.api('POST', '/reminders', { token: user.token, body: { title: 'Pay GST', scheduledAtUtc: startAt, timezone: 'Asia/Kolkata' } });
    await h.api('POST', '/calendar/events', { token: user.token, body: { title: 'Pay GST', startAt, endAt: later(), timezone: 'Asia/Kolkata' } });
    await check();
    assert.equal(placed.filter((c) => c.to === '+919000000002').length, 0);
  });

  it('does not ring when "Get a call back" is off', async () => {
    const user = await userWithPhone('+919000000003');
    await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Quiet one', startAt: soon(), endAt: later(), timezone: 'Asia/Kolkata', callEscalationEnabled: false },
    });
    await check();
    assert.equal(placed.filter((c) => c.to === '+919000000003').length, 0);
  });
});
