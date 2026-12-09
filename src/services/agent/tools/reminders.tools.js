import { z } from 'zod';
import { registerTool } from '../registry.js';
import { remindersService } from '../../../modules/reminders/services/reminders.service.js';

export function registerRemindersTools() {
  registerTool({
    name: 'reminders.list',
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
      }));
    },
    summarize(result) {
      return `Found ${result.length} reminder(s).`;
    },
  });

  registerTool({
    name: 'reminders.create',
    description: 'Create a reminder for the user at a specific UTC time.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      title: z.string().min(1).max(200),
      scheduledAtUtc: z.string().datetime({ offset: true }),
      timezone: z.string().min(1),
    }),
    async handler(ctx, args) {
      const reminder = await remindersService.create(ctx.userId, args);
      return { id: String(reminder._id), title: reminder.title, scheduledAtUtc: reminder.scheduledAtUtc };
    },
    async verify(ctx, _args, result) {
      const found = await remindersService.getOne(ctx.userId, result.id).catch(() => null);
      return found ? { ok: true } : { ok: false, note: 'Reminder not found on re-read after creation.' };
    },
    summarize(result) {
      return `Created reminder "${result.title}" for ${result.scheduledAtUtc}.`;
    },
  });

  registerTool({
    name: 'reminders.delete',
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
