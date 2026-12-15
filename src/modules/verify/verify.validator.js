import { z } from 'zod';

export const startVerificationSchema = z.object({
  phoneNumber: z.string().min(5).max(32),
  channel: z.enum(['sms', 'call']).optional().default('sms'),
});

export const checkVerificationSchema = z.object({
  phoneNumber: z.string().min(5).max(32),
  code: z.string().min(3).max(10),
});
