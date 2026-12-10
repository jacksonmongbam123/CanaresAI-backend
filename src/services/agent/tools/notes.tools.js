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
}
