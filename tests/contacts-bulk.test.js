// Bulk upload of contacts from a spreadsheet.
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

describe('bulk contacts', () => {
  it('adds good rows, skips repeats and reports bad ones', async () => {
    const user = await h.newUser();
    const contacts = [
      { name: 'Asha', phoneNumber: '9800000041' },
      { name: 'Asha again', phoneNumber: '+91 98000 00041' },
      { name: '', phoneNumber: '9800000042' },
      { name: 'Ravi', phoneNumber: '12' },
    ];
    const res = await h.api('POST', '/calls/contacts/bulk', { token: user.token, body: { contacts } });
    assert.equal(res.status, 201);
    const result = res.data;
    assert.equal(result.added, 1);
    assert.equal(result.duplicates, 1);
    assert.deepEqual(result.invalid.map((r) => r.row), [4, 5]);

    const again = await h.api('POST', '/calls/contacts/bulk', { token: user.token, body: { contacts } });
    assert.equal(again.data.added, 0);
  });
});
