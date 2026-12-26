// With a Plivo Indian number, a declined call is diverted to the assistant by
// the mobile network, so the caller is never rung back.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

process.env.PLIVO_AUTH_ID = 'MATEST';
process.env.PLIVO_AUTH_TOKEN = 'token';
process.env.PLIVO_PHONE_NUMBER = '918012345678';

let h;
let service;
let repositories;

before(async () => {
  h = await startHarness();
  ({ personalCallsService: service } = await import('../src/modules/personal-calls/services/personalCalls.service.js'));
  repositories = {
    ...(await import('../src/modules/personal-calls/personalCalls.repository.js')),
    ...(await import('../src/modules/call-assistant/callAssistant.repository.js')),
  };
});
after(async () => {
  await h.stop();
});

describe('declined calls with a Plivo Indian number', () => {
  it('are left to call forwarding, while missed calls are still rung back', async () => {
    const user = await h.newUser();
    const userId = user.id;
    await service.getStatus(userId);
    await repositories.CallSettingsRepository.updateOne({ userId }, { personalCallBackupEnabled: true });
    const event = (type) => ({ _id: 'x', type, phoneNumber: '+919700000001', occurredAt: new Date().toISOString() });

    assert.equal((await service.getStatus(userId)).declinedForwarded, true);
    assert.deepEqual(await service.decideCallback(userId, event('declined')), {
      schedule: false,
      reason: 'declined_forwarded',
    });
    assert.notEqual((await service.decideCallback(userId, event('missed'))).reason, 'declined_forwarded');
  });
});
