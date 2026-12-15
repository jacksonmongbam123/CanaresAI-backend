import { z } from 'zod';

export const updatePreferencesSchema = z.object({
  inAppEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  reminderEnabled: z.boolean().optional(),
  calendarEnabled: z.boolean().optional(),
  callEnabled: z.boolean().optional(),
  soundEnabled: z.boolean().optional(),
  vibrationEnabled: z.boolean().optional(),
  quietHoursStart: z.string().nullable().optional(),
  quietHoursEnd: z.string().nullable().optional(),
});

export const registerPushTokenSchema = z.object({
  token: z.string().min(10).max(500),
  platform: z.enum(['ios', 'android', 'web']).optional(),
});

export const unregisterPushTokenSchema = z.object({
  token: z.string().min(10).max(500),
});
