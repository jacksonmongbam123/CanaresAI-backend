import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { CollectionRepository } from '../../utils/store.js';
import { localDateYMD } from '../../utils/timezone.js';
import { UserRepository } from '../auth/auth.repository.js';
import { PlannerModel } from './planner.model.js';
import { AREAS, cycleSchema, daySchema, monthSchema, weekSchema } from './planner.schema.js';

const PlannerRepository = new CollectionRepository('plannerPages', PlannerModel);

export function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The Monday of the week a date falls in. */
export function mondayOf(date) {
  return addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
}

export async function todayFor(userId) {
  const user = await UserRepository.findById(userId);
  return localDateYMD(user?.timezone || 'Asia/Kolkata');
}

const find = (userId, kind, key) => PlannerRepository.findOne({ userId, kind, key });

async function write(userId, kind, key, data) {
  const existing = await find(userId, kind, key);
  if (existing) await PlannerRepository.updateOne({ _id: existing._id, userId }, { data });
  else await PlannerRepository.create({ userId, kind, key, data });
  return data;
}

async function day(userId, date) {
  return daySchema.parse((await find(userId, 'day', date))?.data ?? {});
}

async function cycle(userId) {
  const found = await find(userId, 'cycle', 'current');
  return found ? cycleSchema.parse(found.data) : null;
}

export const plannerService = {
  day,
  cycle,

  /** Everything the Planner screen shows for one date. */
  async page(userId, date) {
    const weekStart = mondayOf(date);
    const month = date.slice(0, 7);
    const [current, today, yesterday, week, monthPage] = await Promise.all([
      cycle(userId),
      day(userId, date),
      day(userId, addDays(date, -1)),
      find(userId, 'week', weekStart),
      find(userId, 'month', month),
    ]);
    let filled = [];
    if (current) {
      const end = addDays(current.startDate, 89);
      const days = await PlannerRepository.findMany({ userId, kind: 'day' });
      filled = days.map((d) => d.key).filter((k) => k >= current.startDate && k <= end).sort();
    }
    return {
      date,
      weekStart,
      cycle: current,
      areas: AREAS,
      day: today,
      // Yesterday's unfinished to-dos, offered for carrying over.
      carry: yesterday.todos.filter((t) => !t.done && t.text && !today.todos.some((x) => x.text === t.text)),
      week: weekSchema.parse(week?.data ?? {}),
      month,
      monthPage: monthSchema.parse(monthPage?.data ?? {}),
      filled,
    };
  },

  saveCycle: (userId, input) => write(userId, 'cycle', 'current', cycleSchema.parse(input)),
  saveDay: (userId, date, input) => write(userId, 'day', date, daySchema.parse(input)),
  saveWeek: (userId, date, input) => write(userId, 'week', mondayOf(date), weekSchema.parse(input)),
  saveMonth: (userId, date, input) => write(userId, 'month', date.slice(0, 7), monthSchema.parse(input)),

  /** One line added to a day without touching the rest of it. */
  async add(userId, date, { kind, text, hour, list = 'work' }) {
    const page = await day(userId, date);
    if (kind === 'todo') page.todos.push({ text, done: false, list });
    else if (kind === 'call') page.calls.push({ text, done: false });
    else if (kind === 'email') page.emails.push({ text, done: false });
    else if (kind === 'appointment') page.appointments.push({ text, done: false });
    else if (kind === 'note') page.notes = page.notes ? `${page.notes}\n${text}` : text;
    else {
      if (hour === undefined) throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'A schedule entry needs an hour from 6 to 21.');
      const at = hour - 6;
      while (page.schedule.length <= at) page.schedule.push('');
      page.schedule[at] = page.schedule[at] ? `${page.schedule[at]}; ${text}` : text;
    }
    return this.saveDay(userId, date, page);
  },

  /** Ticks off the first unfinished to-do, call, email or appointment whose words match. */
  async complete(userId, date, words) {
    const page = await day(userId, date);
    const want = words.trim().toLowerCase();
    const match = [...page.todos, ...page.calls, ...page.emails, ...page.appointments].find(
      (t) => !t.done && t.text.toLowerCase().includes(want)
    );
    if (!match) throw new AppError(404, ERROR_CODES.NOT_FOUND, `Nothing unfinished on ${date} matches "${words}".`);
    match.done = true;
    await this.saveDay(userId, date, page);
    return match.text;
  },
};
