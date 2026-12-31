import { z } from 'zod';

export const dateKeySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), {
    message: 'Not a real date.',
  });

const line = z.string().max(300).default('');
const text = z.string().max(4000).default('');
const flag = z.boolean().default(false);
const lines = (most) => z.array(z.string().max(1000)).max(most).default([]);
const item = z.object({ text: z.string().max(300), done: flag });
const items = (most = 30) => z.array(item).max(most).default([]);

export const AREAS = ['Home and family', 'Health and fitness', 'Mental well-being', 'Career and finances', 'Personal development', 'Travel'];

/** The journal's front pages: statement, mind map, three goals, life areas, four-weekly reflections. */
export const cycleSchema = z.object({
  startDate: dateKeySchema,
  statement: text,
  ideas: lines(60),
  goals: z.array(z.object({ why: text, achieveBy: line, week: text, month: text, nextLabel: line, next: text })).max(3).default([]),
  areas: z.array(z.object({ area: z.string().max(60), short: text, mid: text, long: text })).max(8).default([]),
  checkins: lines(3),
});

/** A day's two facing pages: the plan on one, notes and review on the other. */
export const daySchema = z.object({
  morning: text,
  // One line for each hour from 6 am to 9 pm.
  schedule: lines(16),
  todos: z.array(z.object({ text: z.string().max(300), done: flag, list: z.enum(['work', 'personal']).default('work'), plan: z.boolean().optional() })).max(60).default([]),
  calls: items(),
  emails: items(),
  appointments: items(),
  breakfast: line,
  lunch: line,
  dinner: line,
  water: z.number().int().min(0).max(30).default(0),
  notes: text,
  rating: z.enum(['', 'ok', 'good', 'awesome']).default(''),
  tomorrow: text,
  exercise: flag,
  relaxation: flag,
  meditation: flag,
});

export const weekSchema = z.object({
  days: lines(7),
  top: lines(3),
  todos: items(),
  habits: z.array(z.object({ name: z.string().max(80), days: z.array(z.boolean()).length(7) })).max(10).default([]),
  menu: z.array(z.object({ breakfast: line, lunch: line, dinner: line })).max(7).default([]),
  market: items(60),
  lookingForward: text,
  expenses: z.array(z.object({ item: z.string().max(100), amounts: z.array(z.number().min(0).max(1e9)).length(7) })).max(20).default([]),
});

export const monthSchema = z.object({
  // Keyed by day of the month, "1" to "31".
  dates: z.record(z.string().regex(/^([1-9]|[12]\d|3[01])$/), z.string().max(300)).default({}),
  side: text,
  todo: text,
  important: text,
});
