import { z } from 'zod';
import { registerTool } from '../registry.js';
import { smsService } from '../../../modules/sms/services/sms.service.js';

/**
 * Gives the agent its own guarded way to send a plain SMS, mirroring
 * whatsapp.tools.js's send_message exactly:
 *
 *   - risk: 'sensitive' on send means policy.js's deterministic gate ALWAYS
 *     pauses for the user's own Approve/Reject before anything goes out,
 *     regardless of autonomy setting — see src/services/agent/policy.js.
 *     Nothing the model says in its own text can skip this.
 *   - One recipient per call, free text only. There is no "send to many"
 *     tool — a request like "text everyone" has to become N separate send
 *     calls, each pausing for its own approval, and
 *     AGENT_MAX_CALLS_PER_SPECIALIST (default 6) hard-stops a run well
 *     before that could become a real mass-send even if every one were
 *     approved.
 *   - Reuses smsService.send/list exactly as the in-app Calls tab's "New
 *     text" does, so the same assigned-number lookup and failure modes
 *     (no sending number configured, Twilio not configured) apply here
 *     too — nothing is duplicated or re-implemented.
 */
export function registerSmsTools() {
  registerTool({
    name: 'sms.list',
    specialist: 'communication',
    description:
      "List the user's text messages (SMS), most recent first — both sent and received.",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const messages = await smsService.list(ctx.userId);
      return messages.map((m) => ({
        id: String(m._id),
        direction: m.direction,
        fromNumber: m.fromNumber,
        toNumber: m.toNumber,
        body: m.body,
        status: m.status,
        createdAt: m.createdAt,
      }));
    },
    summarize(result) {
      return `Found ${result.length} text message(s).`;
    },
  });

  registerTool({
    name: 'sms.send',
    specialist: 'communication',
    description:
      "Send ONE plain SMS to ONE phone number, from the user's assigned Twilio number. If the user names a person rather than giving a phone number (e.g. \"text Dolly\"), call contacts.list FIRST to resolve the name to a phoneNumber — do not ask the user for a number before checking contacts.list. Always pauses for the user's explicit approval before sending, no matter what. Never call this in a loop to text a whole contact list or 'everyone' in one go — if asked to text several people, send one at a time so the user can approve (or decline) each one individually.",
    risk: 'sensitive',
    direct: true,
    idempotent: false,
    args: z.object({
      to: z.string().min(5).max(32).describe("Recipient's phone number, with country code (e.g. +919876543210)"),
      body: z.string().min(1).max(1600),
    }),
    async handler(ctx, args) {
      const sent = await smsService.send(ctx.userId, { to: args.to, body: args.body });
      return { to: args.to, body: args.body, status: sent?.status ?? 'sent' };
    },
    summarize(result) {
      return `Sent a text message to ${result.to}.`;
    },
  });
}
