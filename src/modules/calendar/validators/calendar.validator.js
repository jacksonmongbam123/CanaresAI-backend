import { z } from 'zod';
import { timezoneSchema } from '../../../utils/timezone.js';

export const createEventSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional().default(''),
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
  timezone: timezoneSchema.optional().default('UTC'),
  recurrenceRule: z.string().max(200).nullable().optional().default(null),
  callEscalationEnabled: z.boolean().optional().default(true),
});

export const updateEventSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  startAt: z.string().datetime().optional(),
  endAt: z.string().datetime().optional(),
  timezone: timezoneSchema.optional(),
  recurrenceRule: z.string().max(200).nullable().optional(),
  status: z.enum(['confirmed', 'cancelled']).optional(),
  callEscalationEnabled: z.boolean().optional(),
});

export const connectGoogleNativeSchema = z.object({
  serverAuthCode: z.string().min(1),
});
