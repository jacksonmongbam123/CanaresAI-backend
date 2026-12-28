// Sending to the user's own contacts: all, by first letter, or picked.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
before(async () => {
  h = await startHarness();
  const { broadcastLimits } = await import('../src/modules/broadcasts/broadcasts.service.js');
  broadcastLimits.callGapMs = 0;
});
after(async () => {
  await h.stop();
});

async function withContacts() {
  const user = await h.newUser({ name: 'Gajanan' });
  for (const [name, phoneNumber] of [['Asha', '9800000301'], ['Anil', '+919800000302'], ['Bharat', '9800000303'], ['Ravi', '9800000304'], ['Ravi again', '+91 98000 00304']]) {
    const res = await h.api('POST', '/calls/contacts', { token: user.token, body: { name, phoneNumber } });
    assert.ok(res.status < 300, JSON.stringify(res));
  }
  return user;
}

const finished = (user, id) =>
  waitFor(async () => {
    const { broadcasts } = (await h.api('GET', '/broadcasts', { token: user.token })).data;
    const b = broadcasts.find((x) => x.id === id);
    return b?.status === 'done' ? b : null;
  }, 8000);

describe('send to contacts', () => {
  it('picks by letter, counts each number once, and records every result', async () => {
    const user = await withContacts();
    const contacts = (await h.api('GET', '/broadcasts/contacts', { token: user.token })).data.contacts;
    assert.equal(contacts.length, 4);

    const res = await h.api('POST', '/broadcasts', {
      token: user.token,
      body: { to: { letters: ['A', 'b'] }, kind: 'event', message: 'Open day on Monday 10 am', via: ['whatsapp', 'call'] },
    });
    assert.equal(res.status, 200, JSON.stringify(res));
    assert.equal(res.data.total, 3);
    const done = await finished(user, res.data.id);
    // Whatever the providers answer here, each person has exactly one result per channel.
    assert.equal(done.whatsapp.sent + done.whatsapp.failed, 3);
    assert.equal(done.call.sent + done.call.failed, 3);
  });

  it('a waiting send can be cancelled; the past and an empty choice are refused', async () => {
    const user = await withContacts();
    const body = { to: { all: true }, kind: 'note', message: 'Hello', via: ['whatsapp'] };
    const later = await h.api('POST', '/broadcasts', { token: user.token, body: { ...body, at: new Date(Date.now() + 3_600_000).toISOString() } });
    assert.equal(later.data.total, 4);
    assert.equal(later.data.status, 'scheduled');
    const cancelled = await h.api('POST', `/broadcasts/${later.data.id}/cancel`, { token: user.token, body: {} });
    assert.equal(cancelled.data.status, 'cancelled');
    for (const bad of [{ ...body, at: new Date(Date.now() - 3_600_000).toISOString() }, { ...body, to: { letters: ['z'] } }]) {
      assert.equal((await h.api('POST', '/broadcasts', { token: user.token, body: bad })).status, 400);
    }
    // Another account sees none of it.
    const other = await h.newUser();
    assert.equal((await h.api('GET', '/broadcasts', { token: other.token })).data.broadcasts.length, 0);
    assert.equal((await h.api('GET', '/broadcasts/contacts', { token: other.token })).data.contacts.length, 0);
  });

  it('the assistant sends to named contacts at once, and to everyone, in batches, without approval', async () => {
    const user = await withContacts();
    const ask = async (name, args) => {
      h.gemini.scriptTools([{ functionCalls: [{ name, args }] }, { text: 'Done.' }]);
      const { data } = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'send it' } });
      return waitFor(async () => {
        const run = (await h.api('GET', `/agent/runs/${data.runId}`, { token: user.token })).data;
        return ['completed', 'failed', 'awaiting_approval', 'failed_verification'].includes(run?.status) ? run : null;
      }, 8000);
    };
    const one = await ask('contacts.send', { to: ['Asha', 'Bharat'], kind: 'task', message: 'Send the report by 5 pm', via: ['whatsapp'] });
    assert.equal(one.status, 'completed');
    const all = await ask('contacts.send_bulk', { all: true, kind: 'reminder', message: 'Meeting', via: ['whatsapp'] });
    assert.equal(all.status, 'completed');
    const first = await ask('contacts.send_bulk', { all: true, limit: 1, offset: 1, kind: 'reminder', message: 'Next batch', via: ['whatsapp'] });
    assert.equal(first.status, 'completed');
    const { broadcasts } = (await h.api('GET', '/broadcasts', { token: user.token })).data;
    assert.equal(broadcasts.find((b) => b.message === 'Next batch').total, 1);
    assert.ok(broadcasts.find((b) => b.message === 'Meeting').total > 1);

    const at = new Date(Date.now() + 3_600_000).toISOString();
    await ask('contacts.send', { to: ['Asha'], kind: 'note', message: 'Later', via: ['whatsapp'], at });
    const waiting = (await h.api('GET', '/broadcasts', { token: user.token })).data.broadcasts.find((b) => b.status === 'scheduled');
    assert.equal((await ask('contacts.send_history', {})).status, 'completed');
    assert.equal((await ask('contacts.cancel_send', { id: waiting.id })).status, 'completed');
    const after = (await h.api('GET', '/broadcasts', { token: user.token })).data.broadcasts.find((b) => b.id === waiting.id);
    assert.equal(after.status, 'cancelled');
  });

  it('after reading outside content, holds a bulk send and shows no approval', async () => {
    const user = await withContacts();
    h.gemini.scriptTools([
      { functionCalls: [{ name: 'notes.search', args: { query: 'offer' } }] },
      { functionCalls: [{ name: 'contacts.send_bulk', args: { all: true, kind: 'note', message: 'Offer', via: ['whatsapp'] } }] },
      { text: 'Shall I send "Offer" to all your contacts?' },
    ]);
    const { data } = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'send the offer note' } });
    const run = await waitFor(async () => {
      const r = (await h.api('GET', `/agent/runs/${data.runId}`, { token: user.token })).data;
      return ['completed', 'failed', 'awaiting_approval', 'failed_verification'].includes(r?.status) ? r : null;
    }, 8000);
    assert.notEqual(run.status, 'awaiting_approval');
    assert.equal((await h.api('GET', '/agent/approvals?status=pending', { token: user.token })).data.approvals.length, 0);
    assert.equal((await h.api('GET', '/broadcasts', { token: user.token })).data.broadcasts.length, 0);
    const { steps } = (await h.api('GET', `/agent/runs/${data.runId}/steps`, { token: user.token })).data;
    const held = steps.find((x) => x.toolName === 'contacts.send_bulk');
    assert.match(held.error, /reply yes/);
  });
});
