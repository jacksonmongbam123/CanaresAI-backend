// Friend requests, groups, and sending one thing to a whole group.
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

async function member(phoneNumber, name) {
  const user = await h.newUser({ name });
  const { UserRepository } = await import('../src/modules/auth/auth.repository.js');
  await UserRepository.updateOne({ _id: user.id }, { phoneNumber, phoneVerified: true });
  return user;
}

const call = async (user, method, path, body, status = 200) => {
  const res = await h.api(method, `/circle${path}`, { token: user.token, body });
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(res.error)}`);
  return res.data;
};

describe('circle', () => {
  it('request, accept, reject, group and send to all at once', async () => {
    const boss = await member('+919800000101', 'Boss');
    const asha = await member('+919800000102', 'Asha');
    const ravi = await member('+919800000103', 'Ravi');

    const sent = await call(boss, 'POST', '/requests', { phoneNumber: '9800000102' });
    assert.deepEqual(sent.outgoing.map((o) => o.phoneNumber), ['+919800000102']);
    await call(boss, 'POST', '/requests', { phoneNumber: '+919800000103' });

    const inbox = await call(asha, 'GET', '');
    assert.equal(inbox.incoming[0].name, 'Boss');
    await call(asha, 'POST', `/requests/${inbox.incoming[0].linkId}/accept`);
    const raviInbox = await call(ravi, 'GET', '');
    await call(ravi, 'POST', `/requests/${raviInbox.incoming[0].linkId}/reject`);

    // Someone who has not accepted cannot be grouped.
    await call(boss, 'POST', '/groups', { name: 'Team', memberIds: [ravi.id] }, 400);
    const withGroup = await call(boss, 'POST', '/groups', { name: 'Team', memberIds: [asha.id] });
    assert.equal(withGroup.outgoing[0].declined, true);
    const groupId = withGroup.groups[0].id;

    const at = new Date(Date.now() + 3_600_000).toISOString();
    const out = await call(boss, 'POST', `/groups/${groupId}/send`, {
      title: 'Review meeting',
      types: ['reminder', 'call', 'event', 'task'],
      at,
    });
    assert.deepEqual(out.results.map((r) => [r.name, r.ok, r.errors]), [['Asha', true, []]]);

    const get = async (path) => (await h.api('GET', path, { token: asha.token })).data;
    const reminders = (await get('/reminders')).reminders;
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].title, 'Review meeting (from Boss)');
    assert.equal(reminders[0].callEscalationEnabled, true);
    assert.equal((await get('/tasks')).tasks.length, 1);
    assert.equal((await get('/calendar/events')).events.length, 1);

    // Another account cannot use the group, and unfriending empties it.
    await call(asha, 'POST', `/groups/${groupId}/send`, { title: 'x', types: ['task'] }, 404);
    const me = await call(asha, 'GET', '');
    await call(asha, 'DELETE', `/links/${me.friends[0].linkId}`);
    await call(boss, 'POST', `/groups/${groupId}/send`, { title: 'again', types: ['task'] }, 400);
  });
});
