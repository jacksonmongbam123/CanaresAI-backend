import { z } from 'zod';

export const sendMessageSchema = z
  .object({
    to: z.string().trim().min(8).max(20),
    body: z.string().trim().min(1).max(4096).optional(),
    templateName: z.string().trim().min(1).max(128).optional(),
    languageCode: z.string().trim().min(2).max(10).optional(),
    components: z.array(z.record(z.any())).optional(),
    /** The words of a reminder, sent on the approved Twilio reminder template. */
    reminder: z.string().trim().min(1).max(900).optional(),
  })
  .refine((v) => Boolean(v.body) || Boolean(v.templateName) || Boolean(v.reminder), {
    message: 'Either body, templateName or reminder is required',
  });

export const conversationParamsSchema = z.object({
  phone: z.string().trim().min(8).max(20),
});

/** Task 7: linking a WhatsApp number to the authenticated Canares user as an agent channel. */
export const requestLinkSchema = z.object({
  phone: z.string().trim().min(8).max(20),
});

/** Task 7: per-link agent notification toggles (independent of the STOP/START
 *  keyword path, which exists so the toggle also works from WhatsApp itself). */
export const linkNotificationsSchema = z.object({
  notifyOnRunCompleted: z.boolean().optional(),
  notifyOnApprovalRequired: z.boolean().optional(),
});

/**
 * What the Embedded Signup page sends once Meta's popup finishes: `code`
 * comes from FB.login's own callback, `wabaId`/`phoneNumberId` from the
 * separate 'WA_EMBEDDED_SIGNUP' postMessage event Meta's iframe sends the
 * page — see whatsapp-embedded-signup.service.js's doc comment for why both
 * are required.
 */
export const embeddedSignupCompleteSchema = z.object({
  code: z.string().trim().min(1),
  wabaId: z.string().trim().min(1),
  phoneNumberId: z.string().trim().min(1),
});
