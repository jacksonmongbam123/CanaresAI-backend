import { z } from 'zod';

const e164ish = z
  .string()
  .trim()
  .min(7)
  .max(20)
  .regex(/^[+0-9 ()-]+$/, 'Must look like a phone number');

export const requestBookingSchema = z.object({
  serviceType: z.string().trim().min(2).max(160),
  notes: z.string().trim().max(500).nullable().optional().default(null),
  preferredWindow: z.string().trim().max(160).nullable().optional().default(null),
  questions: z.array(z.string().trim().min(2).max(160)).max(6).nullable().optional().default([]),
  clinicName: z.string().trim().min(1).max(200),
  clinicAddress: z.string().trim().max(300).nullable().optional().default(null),
  clinicPhoneNumber: e164ish,
});
