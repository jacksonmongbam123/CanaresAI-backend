// Deleting calls from the log, by their owner only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.stop();
});

describe('deleting a call', () => {
  it('removes it for its owner and refuses anyone else', async () => {
    const owner = await h.newUser();
    const other = await h.newUser();
    const { CallRepository } = await import('../src/modules/calls/calls.repository.js');
    const call = await CallRepository.create({
      userId: owner.id,
      callSid: 'CAdelete1',
      callerNumber: '+919800000031',
      receiverNumber: '+919800000032',
      direction: 'inbound',
      status: 'completed',
      startedAt: new Date().toISOString(),
    });
    const id = String(call._id);

    assert.equal((await h.api('DELETE', `/calls/${id}`, { token: other.token })).status, 404);
    assert.equal((await h.api('DELETE', `/calls/${id}`, { token: owner.token })).status, 200);
    assert.equal((await h.api('GET', `/calls/${id}`, { token: owner.token })).status, 404);
  });
});
