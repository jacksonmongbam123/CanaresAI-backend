import { z } from 'zod';

export const sendMessageSchema = z
  .object({
    to: z.string().trim().min(8).max(20),
    body: z.string().trim().min(1).max(4096).optional(),
    templateName: z.string().trim().min(1).max(128).optional(),
    languageCode: z.string().trim().min(2).max(10).optional(),
    components: z.array(z.record(z.any())).optional(),
  })
  .refine((v) => Boolean(v.body) || Boolean(v.templateName), {
    message: 'Either body or templateName is required',
  });

export const conversationParamsSchema = z.object({
  phone: z.string().trim().min(8).max(20),
});
