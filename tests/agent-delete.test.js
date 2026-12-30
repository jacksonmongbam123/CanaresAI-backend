// The assistant can delete notes (by name) and call records, only the user's own.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
let registry;
let notes;

before(async () => {
  h = await startHarness();
  registry = await import('../src/services/agent/registry.js');
  ({ notesService: notes } = await import('../src/modules/notes/services/notes.service.js'));
});
after(async () => {
  await h.stop();
});

describe('notes.delete', () => {
  it('deletes the named note, and nothing when a name is unknown', async () => {
    (await import('../src/services/agent/tools/notes.tools.js')).registerNotesTools();
      const tool = registry.getTool('notes.delete');
    await notes.create('u-del', { title: 'Grocery list', body: 'milk' });
    await notes.create('u-del', { title: 'Vendor notes', body: 'x' });

    await assert.rejects(tool.handler({ userId: 'u-del' }, { titles: ['grocery', 'no such note'] }), /No note called/);
    assert.equal((await notes.list('u-del', {})).length, 2);

    assert.deepEqual(await tool.handler({ userId: 'u-del' }, { titles: ['grocery'] }), { deleted: 1 });
    assert.deepEqual((await notes.list('u-del', {})).map((n) => n.title), ['Vendor notes']);
  });
});
