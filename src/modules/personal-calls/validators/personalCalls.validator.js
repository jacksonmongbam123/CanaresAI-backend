import { z } from 'zod';

export const updatePersonalCallSettingsSchema = z.object({
  personalCallBackupEnabled: z.boolean().optional(),
  missedCallbackEnabled: z.boolean().optional(),
  missedCallbackDelaySeconds: z.number().int().min(30).max(900).optional(),
  declinedCallbackEnabled: z.boolean().optional(),
  callbackAudience: z.enum(['everyone', 'contacts_only']).optional(),
});

export const registerDeviceSchema = z.object({
  label: z.string().trim().max(80).nullable().optional(),
  platform: z.enum(['android']).optional().default('android'),
});

export const reportDeviceEventSchema = z.object({
  eventId: z.string().min(8).max(80),
  type: z.enum(['missed', 'declined', 'answered', 'outgoing']),
  // Empty for a withheld/private caller id — reported anyway, never called back.
  phoneNumber: z.string().max(32).nullable().optional(),
  occurredAt: z.string().datetime().optional(),
});
