// A forwarded call with no ForwardedFrom goes to the only account covering its number.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

const SHARED = '+15559990000';
let h;
before(async () => {
  process.env.TWILIO_PHONE_NUMBER = SHARED;
  h = await startHarness();
});
after(async () => {
  await h.stop();
});

describe('forwarded call without ForwardedFrom', () => {
  it('is answered when exactly one account has cover on', async () => {
    const user = await h.newUser();
    const me = (await h.api('GET', '/auth/me', { token: user.token })).data;
    const { CallSettingsRepository } = await import('../src/modules/call-assistant/callAssistant.repository.js');
    await CallSettingsRepository.create({ userId: String((me.user ?? me)._id ?? (me.user ?? me).id), personalCallBackupEnabled: true });
    const res = await h.twilio('incoming', { CallSid: 'CAsole1', To: SHARED, From: '+919700000001' });
    assert.ok(!res.text.includes('not currently configured'), res.text);
    const calls = (await h.api('GET', '/calls', { token: user.token })).data.calls;
    assert.equal(calls[0].callerNumber, '+919700000001');
  });

  it('ignores covered accounts with no confirmed mobile when choosing', async () => {
    const { CallSettingsRepository } = await import('../src/modules/call-assistant/callAssistant.repository.js');
    const { UserRepository } = await import('../src/modules/auth/auth.repository.js');
    const owner = await h.newUser();
    const me = (await h.api('GET', '/auth/me', { token: owner.token })).data;
    const ownerId = String((me.user ?? me)._id ?? (me.user ?? me).id);
    await UserRepository.updateOne({ _id: ownerId }, { phoneNumber: '+919700000055', phoneVerified: true });
    await CallSettingsRepository.create({ userId: ownerId, personalCallBackupEnabled: true });

    const res = await h.twilio('incoming', { CallSid: 'CAsole2', To: SHARED, From: '+919700000002' });
    assert.ok(!res.text.includes('not currently configured'), res.text);
    const calls = (await h.api('GET', '/calls', { token: owner.token })).data.calls;
    assert.equal(calls[0].callerNumber, '+919700000002');
  });
});
