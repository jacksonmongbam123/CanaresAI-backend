// Friend requests, groups, and sending one thing to a whole group.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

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

describe('circle through the assistant', () => {
  async function ask(user, message, name, args) {
    h.gemini.scriptTools([{ functionCalls: [{ name, args }] }, { text: 'Done.' }]);
    const created = await h.api('POST', '/agent/runs', { token: user.token, body: { message } });
    assert.equal(created.status, 202, JSON.stringify(created.data));
    const run = await waitFor(async () => {
      const res = await h.api('GET', `/agent/runs/${created.data.runId}`, { token: user.token });
      return ['completed', 'failed', 'awaiting_approval', 'failed_verification'].includes(res.data?.status) ? res.data : null;
    }, 8000);
    const { steps } = (await h.api('GET', `/agent/runs/${created.data.runId}/steps`, { token: user.token })).data;
    const step = steps.find((s) => s.toolName === name);
    return { status: run.status, step: step?.status, summary: `${step?.resultSummary ?? ''} ${step?.error ?? ''}` };
  }

  it('adds, accepts, groups and sends by name, without an approval step', async () => {
    const boss = await member('+919800000201', 'Gajanan');
    const asha = await member('+919800000202', 'Asha Rao');
    const ravi = await member('+919800000203', 'Ravi');

    let out = await ask(boss, 'add 9800000202 as friend', 'circle.add_friend', { phoneNumber: '9800000202' });
    assert.equal(out.step, 'succeeded', out.summary);
    out = await ask(asha, 'accept Gajanan', 'circle.respond_request', { from: 'gajanan', accept: true });
    assert.equal(out.step, 'succeeded', out.summary);
    await ask(boss, 'add ravi', 'circle.add_friend', { phoneNumber: '+919800000203' });
    await ask(ravi, 'accept', 'circle.respond_request', { from: '9800000201', accept: true });

    out = await ask(boss, 'make a sales team with Asha', 'circle.create_group', { name: 'Sales team', members: ['asha'] });
    assert.equal(out.step, 'succeeded', out.summary);
    out = await ask(boss, 'add Ravi to sales', 'circle.update_group', { group: 'sales', add: ['Ravi'] });
    assert.match(out.summary, /Asha Rao, Ravi|Ravi, Asha Rao/);

    const at = new Date(Date.now() + 3_600_000).toISOString();
    out = await ask(boss, 'remind and call the sales team, and make it a task and event', 'circle.send', {
      group: 'the sales group',
      title: 'Review meeting',
      types: ['reminder', 'call', 'event', 'task'],
      at,
    });
    assert.equal(out.status, 'completed', out.summary);
    assert.match(out.summary, /to Asha Rao, Ravi|to Ravi, Asha Rao/);
    for (const user of [asha, ravi]) {
      const get = async (path) => (await h.api('GET', path, { token: user.token })).data;
      assert.equal((await get('/reminders')).reminders.length, 1);
      assert.equal((await get('/tasks')).tasks.length, 1);
      assert.equal((await get('/calendar/events')).events.length, 1);
    }
    assert.equal((await h.api('GET', '/reminders', { token: boss.token })).data.reminders.length, 0);

    out = await ask(boss, 'call Ravi now', 'circle.send', { friends: ['Ravi'], title: 'Please call me', types: ['call'], includeMe: false });
    assert.equal(out.step, 'succeeded', out.summary);

    out = await ask(boss, 'remind Meena', 'circle.send', { friends: ['Meena'], title: 'x', types: ['reminder'] });
    assert.equal(out.step, 'failed');
    assert.match(out.summary, /No friend called "Meena"/);

    out = await ask(boss, 'delete sales team', 'circle.delete_group', { group: 'sales team' });
    assert.equal(out.status, 'completed', out.summary);
    assert.equal(out.step, 'succeeded', out.summary);
  });
});
