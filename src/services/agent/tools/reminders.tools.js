import { z } from 'zod';
import { registerTool } from '../registry.js';
import { remindersService } from '../../../modules/reminders/services/reminders.service.js';
import { env } from '../../../../config/env.js';
import { WhatsappConversationRepository } from '../../../modules/whatsapp/whatsapp.repository.js';
import { isWithinCustomerWindow } from '../../../services/whatsapp/whatsapp-provider.js';

/** Says up front when WhatsApp is going to refuse a reminder, rather than after it is due. */
async function whatsappDeliveryWarning(reminder) {
  if (reminder.deliveryChannel !== 'whatsapp' || env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID) return null;
  const phone = String(reminder.recipientPhoneNumber || '').replace(/\D/g, '');
  const conversation = await WhatsappConversationRepository.findOne({ customerPhone: phone });
  const open = conversation?.provider === 'twilio' && isWithinCustomerWindow(conversation.lastInboundAt);
  if (open && new Date(reminder.scheduledAtUtc) - new Date(conversation.lastInboundAt) < 24 * 60 * 60 * 1000) return null;
  return 'WARNING: WhatsApp will not deliver this unless they message your WhatsApp number first (within 24 hours before it is due). Tell the user this.';
}

/** The due time as the user would say it, not in UTC. */
export function localTime({ scheduledAtUtc, timezone }) {
  const format = (timeZone) =>
    new Date(scheduledAtUtc).toLocaleString('en-IN', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  try {
    return `${format(timezone || 'UTC')} (${timezone || 'UTC'})`;
  } catch {
    return `${format('UTC')} (UTC)`;
  }
}

export function registerRemindersTools() {
  registerTool({
    name: 'reminders.list',
    specialist: 'reminders',
    description: "List the user's scheduled reminders.",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const reminders = await remindersService.list(ctx.userId);
      return reminders.map((r) => ({
        id: String(r._id),
        title: r.title,
        scheduledAtUtc: r.scheduledAtUtc,
        status: r.status,
        category: r.category,
        recurrenceRule: r.recurrenceRule,
      }));
    },
    summarize(result) {
      return `Found ${result.length} reminder(s).`;
    },
  });

  registerTool({
    name: 'reminders.create',
    specialist: 'reminders',
    description:
      'Create a reminder at a specific UTC time. For something that repeats, create exactly ONE reminder with ' +
      'recurrenceRule, never one for each week or day. Optionally recurring — pass ' +
      'recurrenceRule for a reminder that repeats; omit it (or pass "none") for a one-off. Pass ' +
      'category "emi" for a loan/EMI/credit-card instalment, "insurance" for an insurance premium, ' +
      'or "utility" for an electricity/water/gas/broadband/phone/DTH bill, so it shows up grouped ' +
      'with the user\'s other bill reminders; omit it (or pass "general") for anything else. Set ' +
      'A reminder to the user rings their phone at the due time and reads it out; pass callEscalationEnabled ' +
      'false only when the user says they do not want a call.\n\n' +
      'By default a reminder notifies the USER THEMSELVES. But whoever is named right after "remind" gets it: ' +
      '"remind me to call Pradeep" is for the user, while "remind Pradeep to call me" or "remind this number to ' +
      'call me back" is for Pradeep or that number, so it MUST use deliveryChannel "whatsapp", and the title is ' +
      'written to them ("Please call me back"), not to the user. For "remind <someone else> to ..." (e.g. ' +
      '"remind Jackson to call me at 5am", "tell my wife to pick up the kids at 4") — where the person ' +
      'is meant to receive the reminder, not the user — set deliveryChannel to "whatsapp" and give ' +
      'recipientPhoneNumber: at the scheduled time this sends that person a WhatsApp message with the ' +
      'reminder text instead of notifying the user. ALWAYS call contacts.list first to resolve the ' +
      'named person to a phoneNumber (pass recipientName too, for display) — never guess a number. If ' +
      'no contact matches, or several match equally well, ask the user to confirm or give the number ' +
      'rather than guessing. callEscalationEnabled is ignored for this channel (there is nothing of the ' +
      'user\'s own to escalate on). This fires automatically at the scheduled time with no further ' +
      'approval step, so make sure the user actually wants that message sent before creating it.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      title: z.string().min(1).max(200),
      scheduledAtUtc: z.string().datetime({ offset: true }),
      timezone: z.string().min(1),
      recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
      category: z.enum(['general', 'emi', 'insurance', 'utility']).optional(),
      callEscalationEnabled: z.boolean().optional(),
      escalationDelaySeconds: z.number().int().min(10).max(3600).optional(),
      deliveryChannel: z
        .enum(['self', 'whatsapp'])
        .optional()
        .describe('"whatsapp" sends this reminder to someone else over WhatsApp instead of notifying the user. Omit for a normal reminder.'),
      recipientName: z
        .string()
        .max(120)
        .optional()
        .describe('Display name of the person being reminded, e.g. "Jackson" — from contacts.list. Only used with deliveryChannel "whatsapp".'),
      recipientPhoneNumber: z
        .string()
        .min(6)
        .max(20)
        .optional()
        .describe('Recipient\'s phone number, digits only with country code (e.g. 919448066046) — from contacts.list. Required when deliveryChannel is "whatsapp".'),
    }),
    async handler(ctx, args) {
      const reminder = await remindersService.create(ctx.userId, args);
      const warning = await whatsappDeliveryWarning(reminder);
      return {
        ...(warning && { warning }),
        id: String(reminder._id),
        title: reminder.title,
        scheduledAtUtc: reminder.scheduledAtUtc,
        recurrenceRule: reminder.recurrenceRule,
        category: reminder.category,
        deliveryChannel: reminder.deliveryChannel,
        recipientName: reminder.recipientName,
      };
    },
    async verify(ctx, args, result) {
      const found = await remindersService.getOne(ctx.userId, result.id).catch(() => null);
      if (!found) return { ok: false, note: 'Reminder not found on re-read after creation.' };
      if (args.recurrenceRule && found.reminder.recurrenceRule !== args.recurrenceRule) {
        return { ok: false, note: 'Recurrence rule does not reflect what was requested.' };
      }
      if (args.deliveryChannel === 'whatsapp' && found.reminder.deliveryChannel !== 'whatsapp') {
        return { ok: false, note: 'Delivery channel does not reflect what was requested.' };
      }
      return { ok: true };
    },
    summarize(result) {
      const repeat = result.recurrenceRule && result.recurrenceRule !== 'none' ? ` (repeats ${result.recurrenceRule})` : '';
      if (result.deliveryChannel === 'whatsapp') {
        const note = result.warning ? ` ${result.warning}` : '';
        return `Created reminder "${result.title}" for ${localTime(result)}${repeat} — will WhatsApp ${result.recipientName || 'the recipient'} at that time.${note}`;
      }
      return `Created reminder "${result.title}" for ${localTime(result)}${repeat}.`;
    },
  });

  registerTool({
    name: 'reminders.update',
    specialist: 'reminders',
    description:
      'Update one of the user\'s reminders by id — title, scheduled time, timezone, recurrence, ' +
      'category (general/emi/insurance/utility), status, or who it\'s delivered to. Only the fields ' +
      'provided are changed. To switch a reminder to WhatsApp a contact instead of notifying the user, ' +
      'set deliveryChannel "whatsapp" with recipientPhoneNumber (resolved via contacts.list, as in ' +
      'reminders.create); switching back to "self" clears any stored recipient.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      reminderId: z.string().min(1),
      title: z.string().min(1).max(240).optional(),
      scheduledAtUtc: z.string().datetime({ offset: true }).optional(),
      timezone: z.string().min(1).optional(),
      recurrenceRule: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
      category: z.enum(['general', 'emi', 'insurance', 'utility']).optional(),
      status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
      callEscalationEnabled: z.boolean().optional(),
      escalationDelaySeconds: z.number().int().min(10).max(3600).optional(),
      deliveryChannel: z.enum(['self', 'whatsapp']).optional(),
      recipientName: z.string().max(120).optional(),
      recipientPhoneNumber: z.string().min(6).max(20).optional(),
    }),
    async handler(ctx, args) {
      const { reminderId, ...updates } = args;
      const updated = await remindersService.update(ctx.userId, reminderId, updates);
      return { id: String(updated._id), title: updated.title, scheduledAtUtc: updated.scheduledAtUtc, status: updated.status };
    },
    async verify(ctx, args, result) {
      const found = await remindersService.getOne(ctx.userId, result.id).catch(() => null);
      if (!found) return { ok: false, note: 'Reminder not found on re-read after update.' };
      if (args.title && found.reminder.title !== args.title) return { ok: false, note: 'Title does not reflect the update.' };
      if (args.status && found.reminder.status !== args.status) return { ok: false, note: 'Status does not reflect the update.' };
      return { ok: true };
    },
    summarize(result) {
      return `Updated reminder "${result.title}" (status: ${result.status}).`;
    },
  });

  registerTool({
    name: 'reminders.complete',
    specialist: 'reminders',
    description: "Mark one of the user's reminders as completed, cancelling its pending schedule.",
    risk: 'write',
    idempotent: true,
    args: z.object({ reminderId: z.string().min(1) }),
    async handler(ctx, args) {
      const updated = await remindersService.complete(ctx.userId, args.reminderId);
      return { id: String(updated._id), title: updated.title, status: updated.status };
    },
    async verify(ctx, args) {
      const found = await remindersService.getOne(ctx.userId, args.reminderId).catch(() => null);
      return found?.reminder.status === 'completed' ? { ok: true } : { ok: false, note: 'Reminder is not marked completed on re-read.' };
    },
    summarize(result) {
      return `Marked reminder "${result.title}" as completed.`;
    },
  });

  registerTool({
    name: 'reminders.delete',
    specialist: 'reminders',
    description: "Permanently delete one of the user's reminders by id.",
    risk: 'sensitive',
    idempotent: true,
    args: z.object({ reminderId: z.string().min(1) }),
    async handler(ctx, args) {
      return remindersService.remove(ctx.userId, args.reminderId);
    },
    async verify(ctx, args) {
      const stillThere = await remindersService.getOne(ctx.userId, args.reminderId).then(() => true).catch(() => false);
      return stillThere ? { ok: false, note: 'Reminder still present after deletion.' } : { ok: true };
    },
    summarize() {
      return 'Deleted the reminder.';
    },
  });
}
