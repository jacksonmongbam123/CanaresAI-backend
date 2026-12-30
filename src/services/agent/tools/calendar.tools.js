import { z } from 'zod';
import { registerTool } from '../registry.js';
import { calendarService } from '../../../modules/calendar/services/calendar.service.js';
import { resolveTimezone } from '../prompts.js';

function withinRange(evt, fromIso, toIso) {
  const s = new Date(evt.startAt).getTime();
  const e = new Date(evt.endAt).getTime();
  const from = fromIso ? new Date(fromIso).getTime() : -Infinity;
  const to = toIso ? new Date(toIso).getTime() : Infinity;
  return s < to && e > from;
}

export function registerCalendarTools() {
  registerTool({
    name: 'calendar.current_datetime',
    specialist: 'calendar',
    description:
      "Get the real current date and time, in the user's own timezone (IST by default). Call this whenever the user asks what the date or time is, " +
      'or before reasoning about a relative date/time ("tomorrow", "next Tuesday", "in an hour", "this weekend") for a calendar event or reminder — ' +
      'never guess or state a date/time without calling this first.',
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const timezone = resolveTimezone(ctx.userTimezone);
      const now = new Date();
      return {
        iso: now.toISOString(),
        timezone,
        formatted: new Intl.DateTimeFormat('en-US', {
          timeZone: timezone,
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZoneName: 'short',
        }).format(now),
      };
    },
    summarize(result) {
      return `Current time: ${result.formatted}.`;
    },
  });

  registerTool({
    name: 'calendar.list',
    specialist: 'calendar',
    description:
      'List the user\'s calendar events, optionally restricted to a date range (ISO 8601 timestamps). Omit both dates to list all upcoming/known events.',
    risk: 'read',
    idempotent: true,
    args: z.object({
      fromIso: z.string().datetime({ offset: true }).optional().describe('Start of the range, inclusive, ISO 8601 with timezone offset.'),
      toIso: z.string().datetime({ offset: true }).optional().describe('End of the range, exclusive, ISO 8601 with timezone offset.'),
    }),
    async handler(ctx, args) {
      const events = await calendarService.listEvents(ctx.userId);
      const filtered = args.fromIso || args.toIso ? events.filter((e) => withinRange(e, args.fromIso, args.toIso)) : events;
      return filtered.map((e) => ({
        id: String(e._id),
        title: e.title,
        description: e.description,
        startAt: e.startAt,
        endAt: e.endAt,
        timezone: e.timezone,
        status: e.status,
        conflicts: e.conflicts?.map((c) => c.title) ?? [],
      }));
    },
    summarize(result) {
      return `Found ${result.length} calendar event(s).`;
    },
  });

  registerTool({
    name: 'calendar.check_availability',
    specialist: 'calendar',
    description: "Check the user's free/busy status for a given date (ISO date or date-time; defaults to today if unparseable).",
    risk: 'read',
    idempotent: true,
    args: z.object({ date: z.string().describe('A date or date-time to check, e.g. 2026-12-10') }),
    async handler(ctx, args) {
      return calendarService.checkAvailability(ctx.userId, args.date);
    },
    summarize(result) {
      return `${result.date}: ${result.busyCount} busy slot(s).`;
    },
  });

  registerTool({
    name: 'calendar.search',
    specialist: 'calendar',
    description:
      'Search the user\'s calendar events by a keyword matched against title/description, optionally restricted to a date range.',
    risk: 'read',
    idempotent: true,
    args: z.object({
      query: z.string().min(1).max(200),
      fromIso: z.string().datetime({ offset: true }).optional(),
      toIso: z.string().datetime({ offset: true }).optional(),
    }),
    async handler(ctx, args) {
      const events = await calendarService.listEvents(ctx.userId);
      const needle = args.query.trim().toLowerCase();
      const matches = events
        .filter((e) => (e.title || '').toLowerCase().includes(needle) || (e.description || '').toLowerCase().includes(needle))
        .filter((e) => (args.fromIso || args.toIso ? withinRange(e, args.fromIso, args.toIso) : true));
      return matches.map((e) => ({
        id: String(e._id),
        title: e.title,
        description: e.description,
        startAt: e.startAt,
        endAt: e.endAt,
        timezone: e.timezone,
        status: e.status,
      }));
    },
    summarize(result) {
      return result.length ? `Found ${result.length} matching event(s).` : 'No matching events found.';
    },
  });

  registerTool({
    name: 'calendar.create',
    specialist: 'calendar',
    description: 'Create a new calendar event for the user. Flags conflicts with existing events but does not block on them. ' +
      'The user gets a phone call 10 minutes before a timed event, so use the clock time they gave; a whole-day event ' +
      '(midnight UTC to midnight UTC) does not ring. For anything repeating (weekly, daily, monthly) use one ' +
      'reminders.create with recurrenceRule instead of several events.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      title: z.string().min(1).max(200),
      description: z.string().max(2000).optional(),
      startAt: z.string().datetime({ offset: true }),
      endAt: z.string().datetime({ offset: true }),
      timezone: z.string().min(1),
      callEscalationEnabled: z.boolean().optional().describe('Set false only if the user says not to call them.'),
    }),
    async handler(ctx, args) {
      const result = await calendarService.createEvent(ctx.userId, args);
      return {
        id: String(result.event._id),
        title: result.event.title,
        startAt: result.event.startAt,
        endAt: result.event.endAt,
        conflicts: result.conflicts.map((c) => c.title),
        pushedToGoogle: result.pushedToGoogle,
      };
    },
    async verify(ctx, _args, result) {
      const events = await calendarService.listEvents(ctx.userId);
      const found = events.find((e) => String(e._id) === result.id);
      return found ? { ok: true } : { ok: false, note: 'Event not found on re-read after creation.' };
    },
    summarize(result) {
      return `Created event "${result.title}"${result.conflicts.length ? ` (conflicts with: ${result.conflicts.join(', ')})` : ''}.`;
    },
  });

  registerTool({
    name: 'calendar.update',
    specialist: 'calendar',
    description:
      'Update one of the user\'s calendar events by id. Only the fields provided are changed. Setting status to "cancelled" soft-cancels the event without deleting it (it can be set back to "confirmed" later); this does not use calendar.delete\'s permanent removal.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      eventId: z.string().min(1),
      title: z.string().min(1).max(200).optional(),
      description: z.string().max(2000).optional(),
      startAt: z.string().datetime({ offset: true }).optional(),
      endAt: z.string().datetime({ offset: true }).optional(),
      timezone: z.string().min(1).optional(),
      callEscalationEnabled: z.boolean().optional().describe('Whether to ring the user before the event.'),
      status: z.enum(['confirmed', 'cancelled']).optional(),
    }),
    async handler(ctx, args) {
      const { eventId, ...updates } = args;
      const updated = await calendarService.updateEvent(ctx.userId, eventId, updates);
      return {
        id: String(updated._id),
        title: updated.title,
        startAt: updated.startAt,
        endAt: updated.endAt,
        status: updated.status,
      };
    },
    async verify(ctx, args, result) {
      const events = await calendarService.listEvents(ctx.userId);
      const found = events.find((e) => String(e._id) === result.id);
      if (!found) return { ok: false, note: 'Event not found on re-read after update.' };
      if (args.title && found.title !== args.title) return { ok: false, note: 'Title does not reflect the update.' };
      if (args.status && found.status !== args.status) return { ok: false, note: 'Status does not reflect the update.' };
      return { ok: true };
    },
    summarize(result) {
      return `Updated event "${result.title}".`;
    },
  });

  registerTool({
    name: 'calendar.delete',
    specialist: 'calendar',
    description: 'Permanently delete one of the user\'s calendar events by id.',
    risk: 'sensitive',
    idempotent: true,
    args: z.object({ eventId: z.string().min(1) }),
    async handler(ctx, args) {
      return calendarService.deleteEvent(ctx.userId, args.eventId);
    },
    async verify(ctx, args) {
      const events = await calendarService.listEvents(ctx.userId);
      const stillThere = events.some((e) => String(e._id) === args.eventId);
      return stillThere ? { ok: false, note: 'Event still present after deletion.' } : { ok: true };
    },
    summarize() {
      return 'Deleted the event.';
    },
  });
}
