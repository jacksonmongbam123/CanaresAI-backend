// The 90-day planner: pages saved and read back, and the assistant's lines.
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

const call = async (user, method, path, body, status = 200) => {
  const res = await h.api(method, `/planner${path}`, { token: user.token, body });
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(res.error)}`);
  return res.data;
};

describe('planner', () => {
  it('saves the cycle, a day and a week, and offers unfinished to-dos next day', async () => {
    const me = await h.newUser({ name: 'Planner' });
    const other = await h.newUser({ name: 'Other' });
    assert.equal((await call(me, 'GET', '?date=2027-01-01')).cycle, null);

    await call(me, 'PUT', '/cycle', { startDate: '2027-01-01', goals: [{ why: 'Grow QuickAir' }] });
    await call(me, 'PUT', '/days/2027-01-01', { todos: [{ text: 'Call dealer', done: false }, { text: 'Sign', done: true }], water: 3 });
    // 2027-01-01 is a Friday; its week starts on 28 December.
    await call(me, 'PUT', '/weeks/2027-01-01', { expenses: [{ item: 'Fuel', amounts: [0, 0, 0, 0, 500, 0, 0] }] });

    const next = await call(me, 'GET', '?date=2027-01-02');
    assert.equal(next.weekStart, '2026-12-28');
    assert.deepEqual(next.carry, [{ text: 'Call dealer', done: false, list: 'work' }]);
    await call(me, 'PUT', '/months/2027-01-02', { dates: { 2: 'Audit' }, important: 'Ship' });
    assert.equal((await call(me, 'GET', '?date=2027-01-20')).monthPage.dates['2'], 'Audit');
    await call(me, 'PUT', '/months/2027-01-02', { dates: { 40: 'x' } }, 400);
    assert.equal(next.week.expenses[0].amounts[4], 500);
    assert.deepEqual(next.filled, ['2027-01-01']);

    assert.equal((await call(other, 'GET', '?date=2027-01-02')).cycle, null);
    await call(me, 'PUT', '/days/2027-02-30', {}, 400);
    await call(me, 'PUT', '/days/2027-01-01', { water: -1 }, 400);
  });

  it('adds and ticks off through the assistant', async () => {
    const me = await h.newUser({ name: 'Voice' });
    for (const [name, args] of [
      ['planner.add', { kind: 'todo', text: 'Review drawings', date: '2027-01-05' }],
      ['planner.add', { kind: 'schedule', text: 'Factory round', hour: 10, date: '2027-01-05' }],
      ['planner.add', { kind: 'call', text: 'Ramesh', date: '2027-01-05' }],
      ['planner.complete', { text: 'drawings', date: '2027-01-05' }],
    ]) {
      h.gemini.scriptTools([{ functionCalls: [{ name, args }] }, { text: 'Done.' }]);
      const created = await h.api('POST', '/agent/runs', { token: me.token, body: { message: 'update my planner' } });
      assert.equal(created.status, 202);
      await waitFor(async () => {
        const res = await h.api('GET', `/agent/runs/${created.data.runId}`, { token: me.token });
        return ['completed', 'failed', 'failed_verification', 'awaiting_approval'].includes(res.data?.status) ? res.data : null;
      }, 8000);
    }
    const page = await call(me, 'GET', '?date=2027-01-05');
    assert.deepEqual(page.day.todos, [{ text: 'Review drawings', done: true, list: 'work' }]);
    assert.equal(page.day.schedule[4], 'Factory round');
    assert.deepEqual(page.day.calls, [{ text: 'Ramesh', done: false }]);
  });
});
