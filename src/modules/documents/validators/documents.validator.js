import { z } from 'zod';

export const uploadTextDocumentSchema = z.object({
  name: z.string().min(1).max(200),
  content: z.string().min(1).max(500_000),
});
