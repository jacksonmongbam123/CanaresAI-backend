import { z } from 'zod';

export const createContactSchema = z.object({
  name: z.string().min(1).max(120),
  phoneNumber: z.string().min(5).max(32),
  notes: z.string().max(500).optional().default(''),
  vipRouting: z.enum(['ai_handle', 'forward', 'block']).optional().default('ai_handle'),
});

export const placeCallSchema = z
  .object({
    contactId: z.string().min(1).optional(),
    phoneNumber: z.string().min(5).max(32).optional(),
    // What the assistant should say when the call is answered.
    message: z.string().trim().max(500).optional(),
  })
  .refine((d) => Boolean(d.contactId || d.phoneNumber), {
    message: 'contactId or phoneNumber is required',
  });

export const simulateCallSchema = z.object({
  callerNumber: z.string().min(5).max(32),
  receiverNumber: z.string().min(5).max(32).default('+15550001000'),
  utterance: z.string().min(3).max(4000),
  durationSeconds: z.number().int().min(1).max(7200).optional().default(42),
});
