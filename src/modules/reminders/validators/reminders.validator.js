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
  category: z.enum(['general', 'emi', 'insurance', 'utility']).optional().default('general'),
  callEscalationEnabled: z.boolean().optional().default(false),
  escalationDelaySeconds: z.number().int().min(10).max(3600).optional().default(60),
  // 'whatsapp' sends the reminder as a WhatsApp message to recipientPhoneNumber
  // instead of notifying the user — see reminders.model.js's deliveryChannel comment.
  deliveryChannel: z.enum(['self', 'whatsapp']).optional().default('self'),
  recipientName: z.string().max(120).optional(),
  recipientPhoneNumber: z.string().min(6).max(20).optional(),
});

export const updateReminderSchema = z.object({
  title: z.string().min(1).max(240).optional(),
  scheduledAtUtc: z.string().datetime().optional(),
  timezone: timezoneSchema.optional(),
  recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
  category: z.enum(['general', 'emi', 'insurance', 'utility']).optional(),
  status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
  callEscalationEnabled: z.boolean().optional(),
  escalationDelaySeconds: z.number().int().min(10).max(3600).optional(),
  deliveryChannel: z.enum(['self', 'whatsapp']).optional(),
  recipientName: z.string().max(120).optional(),
  recipientPhoneNumber: z.string().min(6).max(20).optional(),
});
