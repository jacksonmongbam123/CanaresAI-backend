import { z } from 'zod';
import { registerTool } from '../registry.js';
import { whatsappService } from '../../../modules/whatsapp/services/whatsapp.service.js';
import { twilioWhatsappAdapter } from '../../../services/whatsapp/twilio-whatsapp.adapter.js';

/**
 * Gives the agent its own guarded way to send a WhatsApp message — previously
 * deliberately withheld (see tools/index.js's prior comment). Kept narrow on
 * purpose:
 *
 *   - risk: 'sensitive' on send_message means policy.js's deterministic gate
 *     ALWAYS pauses for the user's own Approve/Reject before anything goes
 *     out, regardless of autonomy setting — see src/services/agent/policy.js.
 *     Nothing the model says in its own text can skip this.
 *   - One recipient per call, free text only. There is no "send to many" or
 *     "broadcast" tool — a request like "message everyone" has to become N
 *     separate send_message calls, each pausing for its own approval, and
 *     AGENT_MAX_CALLS_PER_SPECIALIST (default 6) hard-stops a run well before
 *     that could become a real mass-send even if every single one were approved.
 *   - Reuses whatsappService.sendMessage exactly as the in-app WhatsApp tab
 *     does, so Meta's 24-hour customer-window rule is enforced the same way:
 *     outside the window this throws rather than silently sending nothing or
 *     falling back to a template on the model's say-so.
 */
export function registerWhatsappTools() {
  registerTool({
    name: 'whatsapp.list_conversations',
    specialist: 'communication',
    description:
      "List the user's own WhatsApp conversations (contact name if known, phone number, whether the 24-hour reply window is currently open, and the last message preview). Use this to look up a contact's phone number before sending, and to check whether free-text is allowed right now. If the person the user named isn't in this list (or has no prior conversation), fall back to contacts.list to resolve the name to a phone number.",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const conversations = await whatsappService.listConversations(ctx.userId);
      return conversations.map((c) => ({
        phone: c.customerPhone,
        name: c.customerName || null,
        withinWindow: c.withinWindow,
        lastMessagePreview: c.lastMessagePreview || null,
        lastInboundAt: c.lastInboundAt || null,
      }));
    },
    summarize(result) {
      return `Found ${result.length} WhatsApp conversation(s).`;
    },
  });

  registerTool({
    name: 'whatsapp.send_message',
    specialist: 'communication',
    description:
      "Send ONE free-text WhatsApp message to ONE phone number. If the user names a person rather than giving a phone number (e.g. \"WhatsApp my wife\"), first check whatsapp.list_conversations, then contacts.list if that doesn't resolve it, to find the matching phoneNumber — do not ask the user for a number before checking both. Only works inside Meta's 24-hour customer window — the contact must have messaged this WhatsApp number within the last 24 hours, otherwise this fails with a clear error (it will not silently fall back to a template). It sends immediately: when the user has asked you to send, call it without asking them to confirm. Only send to the people the user named, never to a whole contact list.",
    risk: 'sensitive',
    direct: true,
    idempotent: false,
    args: z.object({
      to: z.string().min(6).max(20).describe("Recipient's phone number, digits only, with country code (e.g. 919448066046)"),
      body: z.string().min(1).max(4096),
    }),
    async handler(ctx, args) {
      // The Twilio number is the deployment's WhatsApp number when one is set up.
      const provider = twilioWhatsappAdapter.isConfigured() ? 'twilio' : undefined;
      const sent = await whatsappService.sendMessage(ctx.userId, { to: args.to, body: args.body, provider, forceProvider: Boolean(provider) });
      return { to: args.to, body: args.body, status: sent?.status ?? 'sent' };
    },
    summarize(result) {
      return `Sent WhatsApp message to ${result.to}.`;
    },
  });
}
