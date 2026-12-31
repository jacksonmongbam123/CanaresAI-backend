import { z } from 'zod';
import { registerTool } from '../registry.js';
import { create90DayPlan, WEEKDAYS } from '../../../modules/planner/plan90.service.js';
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
    name: 'planner.plan90',
    specialist: 'reminders',
    description:
      'Make a whole 90-day plan for a goal the user names ("plan 90 days to make me a better developer"): fills each day of the ' +
      'Planner tab with a task and sets one daily phone call, ending after 90 days, that reads that day\'s task. Use it instead of ' +
      'planner.add or reminders.create for this; it sets the call itself. It replaces an earlier 90-day plan. Before calling it, ' +
      'ask once for anything not already said: the time of the daily call and hours a day. callTime is 24-hour HH:mm in the ' +
      'user\'s own time. restDay has no tasks or call ("sunday" unless they say, "none" for every day). Put their current level ' +
      'or what they want to focus on in background.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      goal: z.string().trim().min(3).max(150),
      callTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      startDate: dateKeySchema.optional(),
      hoursPerDay: z.number().min(0.25).max(12).optional(),
      restDay: z.enum(['none', ...WEEKDAYS]).optional(),
      background: z.string().max(600).optional(),
    }),
    async handler(ctx, args) {
      return create90DayPlan(ctx.userId, args, ctx.requestId);
    },
    summarize(result) {
      return `Planned ${result.taskDays} days from ${result.startDate} to ${result.endDate}. Daily call: ${result.dailyCall}`;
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
