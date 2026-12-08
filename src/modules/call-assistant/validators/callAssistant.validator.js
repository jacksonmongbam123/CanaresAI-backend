import { z } from 'zod';

export const updateCallSettingsSchema = z.object({
  assistantEnabled: z.boolean().optional(),
  assignedPhoneNumber: z.string().max(32).nullable().optional(),
  greetingMessage: z.string().min(5).max(500).optional(),
  recordingConsentRequired: z.boolean().optional(),
  conversationMode: z.boolean().optional(),
  availabilityMode: z.enum(['always_ai', 'when_busy', 'outside_hours', 'disabled']).optional(),
  fallbackNumber: z.string().max(32).nullable().optional(),
  allowedActions: z
    .array(z.enum(['check_calendar_availability', 'take_message', 'create_reminder', 'answer_faq']))
    .optional(),
});

export const createFaqSchema = z.object({
  question: z.string().min(3).max(300),
  answer: z.string().min(3).max(1500),
});

export const evaluateCallerUtteranceSchema = z.object({
  utterance: z.string().min(2).max(2000),
  callerTimezone: z.string().optional(),
});
