import { z } from 'zod';

export const updateProfileSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  timezone: z.string().min(1).max(64).optional(),
  locale: z.string().min(2).max(16).optional(),
});

export const updateSettingsSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  aiVoicePersona: z.enum(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']).optional(),
  recordingConsentDisclosure: z.boolean().optional(),
  dataRetentionDays: z.number().int().min(7).max(3650).optional(),
  defaultCalendarTimezone: z.string().min(1).max(64).optional(),
});
