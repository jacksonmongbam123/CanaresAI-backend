import { z } from 'zod';
import { registerTool } from '../registry.js';
import { notesService } from '../../../modules/notes/services/notes.service.js';

export function registerNotesTools() {
  registerTool({
    name: 'notes.search',
    specialist: 'documents',
    description: "Search the user's notes by title/body text. Omit the query to list recent notes.",
    risk: 'read',
    idempotent: true,
    taintSource: true, // notes can contain text the user pasted from anywhere
    args: z.object({ q: z.string().max(200).optional(), limit: z.number().int().positive().max(100).optional() }),
    async handler(ctx, args) {
      const notes = await notesService.list(ctx.userId, { q: args.q, limit: args.limit ?? 20 });
      return notes.map((n) => ({ id: String(n._id), title: n.title, body: n.body, updatedAt: n.updatedAt }));
    },
    summarize(result) {
      return `Found ${result.length} note(s).`;
    },
  });

  registerTool({
    name: 'notes.create',
    specialist: 'documents',
    description: 'Create a new note for the user with a title and/or body.',
    risk: 'write',
    idempotent: false,
    args: z.object({ title: z.string().max(200).optional(), body: z.string().max(10_000).optional() }),
    async handler(ctx, args) {
      const note = await notesService.create(ctx.userId, args);
      return { id: String(note._id), title: note.title, body: note.body };
    },
    async verify(ctx, _args, result) {
      const found = await notesService.getOne(ctx.userId, result.id).catch(() => null);
      return found ? { ok: true } : { ok: false, note: 'Note not found on re-read after creation.' };
    },
    summarize(result) {
      return `Created note "${result.title || '(untitled)'}".`;
    },
  });

  registerTool({
    name: 'notes.delete',
    specialist: 'documents',
    description: "Delete the user's notes, named by title (or the first words of the note). No need to search first.",
    risk: 'sensitive',
    idempotent: true,
    args: z.object({ titles: z.array(z.string().trim().min(1).max(200)).min(1).max(50) }),
    async handler(ctx, args) {
      const notes = await notesService.list(ctx.userId, { limit: 100 });
      const nameOf = (n) => String(n.title || n.body || '').trim().toLowerCase();
      // Every name is resolved before anything is deleted.
      const chosen = args.titles.map((wanted) => {
        const want = wanted.toLowerCase();
        let found = notes.filter((n) => nameOf(n) === want);
        if (!found.length) found = notes.filter((n) => nameOf(n).includes(want));
        if (found.length === 1) return found[0];
        if (!found.length) throw new Error(`No note called "${wanted}".`);
        throw new Error(`${found.length} notes match "${wanted}". Ask the user which one they mean.`);
      });
      const ids = [...new Set(chosen.map((n) => String(n._id)))];
      for (const id of ids) await notesService.deleteOne(ctx.userId, id);
      return { deleted: ids.length };
    },
    summarize(result) {
      return `Deleted ${result.deleted} note(s).`;
    },
  });
}
