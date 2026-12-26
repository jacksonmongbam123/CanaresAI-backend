// The same reminder asked for twice is one reminder.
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

describe('duplicate reminders', () => {
  it('returns the existing one, but keeps different recipients apart', async () => {
    const user = await h.newUser();
    const body = {
      title: 'Attend the meeting',
      scheduledAtUtc: new Date(Date.now() + 3_600_000).toISOString(),
      deliveryChannel: 'whatsapp',
      recipientName: 'Sunitha',
      recipientPhoneNumber: '+919800000021',
    };
    const add = async (extra = {}) => {
      const res = await h.api('POST', '/reminders', { token: user.token, body: { ...body, ...extra } });
      assert.equal(res.status, 201, JSON.stringify(res.error));
      return res.data.reminder ?? res.data;
    };
    const first = await add();
    const again = await add({ title: 'attend the  meeting' });
    assert.equal(String(again._id), String(first._id));
    const other = await add({ recipientPhoneNumber: '+919800000022' });
    assert.notEqual(String(other._id), String(first._id));

    const list = (await h.api('GET', '/reminders', { token: user.token })).data.reminders;
    assert.equal(list.length, 2);
  });
});
