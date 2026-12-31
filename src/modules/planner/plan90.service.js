import { Type } from '@google/genai';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { aiGateway } from '../../services/ai/ai.gateway.js';
import { logger } from '../../utils/logger.js';
import { localDateTimeToUtc } from '../../utils/timezone.js';
import { UserRepository } from '../auth/auth.repository.js';
import { ReminderRepository } from '../reminders/reminders.repository.js';
import { remindersService } from '../reminders/services/reminders.service.js';
import { addDays, mondayOf, plannerService, todayFor } from './planner.service.js';

/** A goal turned into 90 days of to-dos in the Planner, with a daily call that reads them out. */

export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAYS = 90;
const WEEKS = Math.ceil(DAYS / 7);

const planSchema = {
  type: Type.OBJECT,
  properties: {
    outcome: { type: Type.STRING, description: 'What the person will be able to do on day 90, in one sentence.' },
    weeks: {
      type: Type.ARRAY,
      description: `${WEEKS} weeks in order, building on each other.`,
      items: {
        type: Type.OBJECT,
        properties: {
          focus: { type: Type.STRING, description: 'The theme of the week, under 10 words.' },
          tasks: {
            type: Type.ARRAY,
            description: 'One concrete task for each working day of the week, each under 20 words.',
            items: { type: Type.STRING },
          },
        },
        required: ['focus', 'tasks'],
      },
    },
  },
  required: ['outcome', 'weeks'],
};

const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The plan's unfinished to-dos for one day. */
export async function planTasks(userId, date) {
  return (await plannerService.day(userId, date)).todos.filter((t) => t.plan && !t.done && t.text).map((t) => t.text);
}

async function clearEarlierPlan(userId, from) {
  const reminders = await ReminderRepository.findMany({ userId });
  for (const r of reminders.filter((x) => x.planner)) await remindersService.remove(userId, String(r._id));
  for (let i = 0; i < DAYS; i += 1) {
    const date = addDays(from, i);
    const page = await plannerService.day(userId, date);
    const todos = page.todos.filter((t) => !t.plan || t.done);
    if (todos.length !== page.todos.length) await plannerService.saveDay(userId, date, { ...page, todos });
  }
}

export async function create90DayPlan(userId, { goal, callTime, startDate, hoursPerDay, restDay = 'sunday', background }, requestId) {
  const user = await UserRepository.findById(userId);
  const timezone = user?.timezone || 'Asia/Kolkata';
  const today = await todayFor(userId);
  const start = startDate && startDate >= today ? startDate : today;
  const workingDays = restDay === 'none' ? 7 : 6;

  const { output } = await aiGateway.generateStructuredOutput(
    planSchema,
    [
      `Write a ${DAYS}-day plan for this goal: ${goal}`,
      background ? `About the person: ${background}` : '',
      `Time available: ${hoursPerDay || 1} hour(s) a day, ${workingDays} days a week.`,
      `Give exactly ${WEEKS} weeks with exactly ${workingDays} tasks each. Tasks must be specific actions that can be finished in that time.`,
    ]
      .filter(Boolean)
      .join('\n'),
    { userId, requestId, operation: 'planner.plan90', thinkingLevel: 'LOW' }
  );
  const weeks = (output?.weeks ?? []).filter((w) => w.tasks?.length).slice(0, WEEKS);
  if (weeks.length < WEEKS - 1) {
    throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, 'The plan came out incomplete. Please ask again.');
  }

  await clearEarlierPlan(userId, start);
  const end = addDays(start, DAYS - 1);
  const used = new Map();
  let taskDays = 0;
  for (let i = 0; i < DAYS; i += 1) {
    const date = addDays(start, i);
    if (restDay !== 'none' && weekdayOf(date) === WEEKDAYS.indexOf(restDay)) continue;
    const n = Math.min(Math.floor(i / 7), weeks.length - 1);
    const turn = used.get(n) ?? 0;
    used.set(n, turn + 1);
    const text = String(weeks[n].tasks[turn % weeks[n].tasks.length]).slice(0, 300);
    const page = await plannerService.day(userId, date);
    page.todos.push({ text, done: false, list: 'personal', plan: true });
    await plannerService.saveDay(userId, date, page);
    taskDays += 1;
  }

  // Each week's theme goes on top of its week page.
  for (let n = 0; n < weeks.length; n += 1) {
    const monday = mondayOf(addDays(start, n * 7));
    const page = (await plannerService.page(userId, monday)).week;
    page.top = [`Week ${n + 1}: ${weeks[n].focus}`.slice(0, 1000), ...page.top.slice(1)];
    await plannerService.saveWeek(userId, monday, page);
  }

  const cycle = await plannerService.cycle(userId);
  const main = {
    why: goal,
    achieveBy: end,
    week: weeks[0].focus,
    month: weeks.slice(0, 4).map((w) => w.focus).join('; ').slice(0, 4000),
    nextLabel: 'Day 90',
    next: String(output.outcome || ''),
  };
  await plannerService.saveCycle(userId, {
    ...(cycle ?? {}),
    startDate: start,
    statement: cycle?.statement || goal,
    goals: [main, ...(cycle?.goals ?? []).slice(1)],
  });

  let reminderError = null;
  try {
    let first = localDateTimeToUtc(start, callTime, timezone);
    if (first.getTime() <= Date.now()) first = localDateTimeToUtc(addDays(start, 1), callTime, timezone);
    await remindersService.create(userId, {
      title: `90-day plan: ${goal}`.slice(0, 200),
      scheduledAtUtc: first.toISOString(),
      timezone,
      recurrenceRule: 'daily',
      planner: true,
      endDate: end,
    });
  } catch (err) {
    reminderError = err instanceof Error ? err.message : String(err);
    logger.warn('Could not set the daily call for a 90-day plan', { userId, error: reminderError });
  }

  return {
    startDate: start,
    endDate: end,
    taskDays,
    restDay,
    outcome: main.next,
    weeks: weeks.map((w, i) => `${i + 1}. ${w.focus}`),
    firstTask: (await planTasks(userId, start))[0] ?? null,
    dailyCall: reminderError
      ? `NOT set: ${reminderError}`
      : user?.phoneNumber
        ? `Every day at ${callTime} (${timezone}) until ${end}; no call on rest days.`
        : 'Set, but no call can be made until the user adds their mobile number in the app.',
  };
}
