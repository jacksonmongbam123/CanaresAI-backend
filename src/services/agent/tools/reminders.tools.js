import { z } from 'zod';
import { registerTool } from '../registry.js';
import { remindersService } from '../../../modules/reminders/services/reminders.service.js';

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
      'Create a reminder for the user at a specific UTC time. Optionally recurring — pass ' +
      'recurrenceRule for a reminder that repeats; omit it (or pass "none") for a one-off. Pass ' +
      'category "emi" for a loan/EMI/credit-card instalment, "insurance" for an insurance premium, ' +
      'or "utility" for an electricity/water/gas/broadband/phone/DTH bill, so it shows up grouped ' +
      'with the user\'s other bill reminders; omit it (or pass "general") for anything else. Set ' +
      'callEscalationEnabled true when the user wants to be called if they miss it (e.g. "remind me ... ' +
      'and call me if I don\'t see it") — escalationDelaySeconds controls how long it waits for the ' +
      'reminder notification to be read before placing that call (default 60s).',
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
    }),
    async handler(ctx, args) {
      const reminder = await remindersService.create(ctx.userId, args);
      return {
        id: String(reminder._id),
        title: reminder.title,
        scheduledAtUtc: reminder.scheduledAtUtc,
        recurrenceRule: reminder.recurrenceRule,
        category: reminder.category,
      };
    },
    async verify(ctx, args, result) {
      const found = await remindersService.getOne(ctx.userId, result.id).catch(() => null);
      if (!found) return { ok: false, note: 'Reminder not found on re-read after creation.' };
      if (args.recurrenceRule && found.reminder.recurrenceRule !== args.recurrenceRule) {
        return { ok: false, note: 'Recurrence rule does not reflect what was requested.' };
      }
      return { ok: true };
    },
    summarize(result) {
      const repeat = result.recurrenceRule && result.recurrenceRule !== 'none' ? ` (repeats ${result.recurrenceRule})` : '';
      return `Created reminder "${result.title}" for ${result.scheduledAtUtc}${repeat}.`;
    },
  });

  registerTool({
    name: 'reminders.update',
    specialist: 'reminders',
    description:
      'Update one of the user\'s reminders by id — title, scheduled time, timezone, recurrence, ' +
      'category (general/emi/insurance/utility), or status. Only the fields provided are changed.',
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
