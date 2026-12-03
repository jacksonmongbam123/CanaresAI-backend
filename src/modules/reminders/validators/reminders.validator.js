import { z } from 'zod';

export const parseReminderSchema = z.object({
  text: z.string().min(2).max(500),
  timezone: z.string().min(1).max(64).optional(),
});

export const createReminderSchema = z.object({
  title: z.string().min(1).max(240),
  rawNaturalText: z.string().max(500).nullable().optional().default(null),
  scheduledAtUtc: z.string().datetime(),
  timezone: z.string().min(1).max(64).optional().default('UTC'),
  recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional().default('none'),
});

export const updateReminderSchema = z.object({
  title: z.string().min(1).max(240).optional(),
  scheduledAtUtc: z.string().datetime().optional(),
  timezone: z.string().min(1).max(64).optional(),
  recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
  status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
});
