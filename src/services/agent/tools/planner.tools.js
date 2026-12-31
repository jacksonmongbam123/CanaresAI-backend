import { z } from 'zod';
import { registerTool } from '../registry.js';
import { dateKeySchema } from '../../../modules/planner/planner.schema.js';
import { plannerService, todayFor } from '../../../modules/planner/planner.service.js';

const on = async (ctx, date) => date ?? (await todayFor(ctx.userId));
const WHEN = 'date is YYYY-MM-DD in the user\'s own calendar; leave it out for today.';

export function registerPlannerTools() {
  registerTool({
    name: 'planner.day',
    specialist: 'reminders',
    description: `Read the user's 90-day Planner: one day's hourly schedule, to-dos, calls, emails, appointments, meals, water and notes, plus their three main goals. ${WHEN}`,
    risk: 'read',
    idempotent: true,
    args: z.object({ date: dateKeySchema.optional() }),
    async handler(ctx, args) {
      const date = await on(ctx, args.date);
      const [day, cycle] = await Promise.all([plannerService.day(ctx.userId, date), plannerService.cycle(ctx.userId)]);
      return { date, ...day, goals: cycle?.goals.map((g) => g.why).filter(Boolean) ?? [] };
    },
    summarize(result) {
      return `${result.date}: ${result.todos.length} to-do(s), ${result.schedule.filter(Boolean).length} schedule entr(ies).`;
    },
  });

  registerTool({
    name: 'planner.add',
    specialist: 'reminders',
    description:
      'Add one line to a day in the Planner: kind "todo" (list work or personal), "schedule" for the hourly timetable (hour 6 to 21), ' +
      `"call", "email", "appointment" or "note". Use it when the user mentions their planner or plan for the day. ${WHEN}`,
    risk: 'write',
    idempotent: false,
    args: z.object({
      kind: z.enum(['todo', 'schedule', 'call', 'email', 'appointment', 'note']),
      text: z.string().trim().min(1).max(300),
      date: dateKeySchema.optional(),
      hour: z.number().int().min(6).max(21).optional(),
      list: z.enum(['work', 'personal']).optional(),
    }),
    async handler(ctx, args) {
      const date = await on(ctx, args.date);
      await plannerService.add(ctx.userId, date, args);
      return { date, kind: args.kind, text: args.text };
    },
    summarize(result) {
      return `Added "${result.text}" to the planner for ${result.date}.`;
    },
  });

  registerTool({
    name: 'planner.complete',
    specialist: 'reminders',
    description: `Tick off a to-do, call, email or appointment in the Planner, found by some of its words. ${WHEN}`,
    risk: 'write',
    idempotent: true,
    args: z.object({ text: z.string().trim().min(1).max(300), date: dateKeySchema.optional() }),
    async handler(ctx, args) {
      const date = await on(ctx, args.date);
      return { date, text: await plannerService.complete(ctx.userId, date, args.text) };
    },
    summarize(result) {
      return `Ticked off "${result.text}" for ${result.date}.`;
    },
  });
}
