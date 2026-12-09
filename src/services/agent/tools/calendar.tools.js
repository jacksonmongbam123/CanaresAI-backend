import { z } from 'zod';
import { registerTool } from '../registry.js';
import { calendarService } from '../../../modules/calendar/services/calendar.service.js';

function withinRange(evt, fromIso, toIso) {
  const s = new Date(evt.startAt).getTime();
  const e = new Date(evt.endAt).getTime();
  const from = fromIso ? new Date(fromIso).getTime() : -Infinity;
  const to = toIso ? new Date(toIso).getTime() : Infinity;
  return s < to && e > from;
}

export function registerCalendarTools() {
  registerTool({
    name: 'calendar.list',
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
    name: 'calendar.create',
    description: 'Create a new calendar event for the user. Flags conflicts with existing events but does not block on them.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      title: z.string().min(1).max(200),
      description: z.string().max(2000).optional(),
      startAt: z.string().datetime({ offset: true }),
      endAt: z.string().datetime({ offset: true }),
      timezone: z.string().min(1),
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
    name: 'calendar.delete',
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
