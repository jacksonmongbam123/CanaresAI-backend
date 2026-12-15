import { z } from 'zod';

export const sendSmsSchema = z.object({
  to: z.string().min(5).max(32),
  body: z.string().min(1).max(1600),
});
