import { z } from 'zod';

/**
 * A note may have a title or a body or both, but not neither — an empty note
 * is a row nobody can find again.
 */
const hasContent = (v) => (v.title ?? '').trim().length > 0 || (v.body ?? '').trim().length > 0;

export const createNoteSchema = z
  .object({
    title: z.string().max(240).optional().default(''),
    body: z.string().max(20000).optional().default(''),
  })
  .refine(hasContent, { message: 'A note needs a title or a body.' });

export const updateNoteSchema = z
  .object({
    title: z.string().max(240).optional(),
    body: z.string().max(20000).optional(),
  })
  .refine((v) => v.title !== undefined || v.body !== undefined, {
    message: 'Nothing to update.',
  });

export const listNotesSchema = z.object({
  // Substring search over title and body.
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});
