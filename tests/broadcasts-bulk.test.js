// An Excel sheet of personal reminders and call pitches.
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

describe('bulk reminders', () => {
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const row = (name, phoneNumber, message) => ({ name, phoneNumber, message, at: later, via: ['call'] });

  it('keeps each person their own words and saves new contacts', async () => {
    const user = await h.newUser();
    const rows = [row('Asha', '9800000051', 'Pay the invoice'), row('Ravi', '9800000052', 'Collect the parts')];
    const res = await h.api('POST', '/broadcasts/bulk', { token: user.token, body: { kind: 'reminder', rows } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { scheduled: 2, contactsAdded: 2 });
    const { BroadcastRepository } = await import('../src/modules/broadcasts/broadcasts.service.js');
    const [saved] = await BroadcastRepository.findMany({ userId: user.id });
    assert.deepEqual(saved.recipients.map((r) => r.message), ['Pay the invoice', 'Collect the parts']);
  });

  it('sends nothing from a sheet with a bad row', async () => {
    const user = await h.newUser();
    const rows = [row('Asha', '9800000051', 'Hello'), row('Bad', '123456', 'Hello')];
    const res = await h.api('POST', '/broadcasts/bulk', { token: user.token, body: { kind: 'pitch', rows } });
    assert.equal(res.status, 400);
    assert.equal((await h.api('GET', '/broadcasts', { token: user.token })).data.broadcasts.length, 0);
  });
});
