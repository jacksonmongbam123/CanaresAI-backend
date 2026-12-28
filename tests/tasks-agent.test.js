// The assistant working the Tasks board: add with steps, move columns, report.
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

describe('tasks through the assistant', () => {
  it('adds a task with subtasks, moves it across the board and deletes it', async () => {
    const user = await h.newUser();
    const ask = async (name, args) => {
      h.gemini.scriptTools([{ functionCalls: [{ name, args }] }, { text: 'Done.' }]);
      const { data } = await h.api('POST', '/agent/runs', { token: user.token, body: { message: 'tasks' } });
      return waitFor(async () => {
        const run = (await h.api('GET', `/agent/runs/${data.runId}`, { token: user.token })).data;
        return ['completed', 'failed', 'awaiting_approval', 'failed_verification'].includes(run?.status) ? run : null;
      }, 8000);
    };
    const all = async () => (await h.api('GET', '/tasks', { token: user.token })).data.tasks;

    const added = await ask('tasks.create', { title: 'Design system', priority: 'high', description: 'For the app', status: 'in_progress', subtasks: ['Colours', 'Type'] });
    assert.equal(added.status, 'completed');
    let tasks = await all();
    const parent = tasks.find((t) => t.title === 'Design system');
    assert.equal(parent.status, 'in_progress');
    assert.equal(tasks.filter((t) => String(t.parentTaskId) === String(parent._id)).length, 2);

    for (const status of ['review', 'completed']) {
      assert.equal((await ask('tasks.update', { taskId: String(parent._id), status })).status, 'completed');
      assert.equal((await all()).find((t) => t._id === parent._id).status, status);
    }

    assert.equal((await ask('tasks.delete', { taskId: String(parent._id) })).status, 'completed');
    assert.equal((await all()).length, 0);
  });
});
