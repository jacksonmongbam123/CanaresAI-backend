import { z } from 'zod';
import { timezoneSchema } from '../../../utils/timezone.js';

export const parseReminderSchema = z.object({
  text: z.string().min(2).max(500),
  timezone: timezoneSchema.optional(),
});

export const createReminderSchema = z.object({
  title: z.string().min(1).max(240),
  rawNaturalText: z.string().max(500).nullable().optional().default(null),
  scheduledAtUtc: z.string().datetime(),
  timezone: timezoneSchema.optional().default('UTC'),
  recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional().default('none'),
});

export const updateReminderSchema = z.object({
  title: z.string().min(1).max(240).optional(),
  scheduledAtUtc: z.string().datetime().optional(),
  timezone: timezoneSchema.optional(),
  recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
  status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
});
