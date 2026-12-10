import { CalendarEventRepository } from '../modules/calendar/calendar.repository.js';
import { notificationService } from '../services/email/notification.service.js';
import { logger } from '../utils/logger.js';

// How far ahead of an event's start to warn the user.
export const EVENT_REMINDER_LEAD_MINUTES = 10;

function formatStart(startAt, timezone) {
  const date = new Date(startAt);
  try {
    return date.toLocaleString('en-US', { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' });
  } catch {
    return date.toLocaleString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
  }
}

/**
 * Polled rather than scheduled like reminders/fire-reminder: events can be
 * written by three different paths (createEvent, updateEvent, and the Google
 * pull in calendar-sync.worker.js), and a poll that just asks "what's due in
 * the next N minutes that I haven't warned about yet" needs no per-event job
 * bookkeeping across any of them — any writer only has to reset
 * reminderSentAt when startAt moves, which they already do.
 *
 * Recurrence is NOT expanded here: a recurring event's stored startAt is only
 * its first/next occurrence (see the calendar event model's own note), so a
 * series only gets this reminder once, the same way the rest of the calendar
 * module hands recurrence off to Google rather than tracking it locally.
 */
export async function checkUpcomingEventReminders(now = new Date()) {
  const windowEnd = new Date(now.getTime() + EVENT_REMINDER_LEAD_MINUTES * 60_000);

  const candidates = await CalendarEventRepository.findMany({
    status: 'confirmed',
    startAt: { $gte: now.toISOString(), $lte: windowEnd.toISOString() },
  });

  for (const event of candidates) {
    // Truthy check, not a `reminderSentAt: null` filter below — an event
    // written before this field existed has no reminderSentAt key at all
    // (undefined, not null), and this still has to treat that as "not sent
    // yet" rather than skip it forever.
    if (event.reminderSentAt) continue;

    // Mark first so a slow notification dispatch (or a second poll tick
    // firing before this one finishes) can't double-send.
    await CalendarEventRepository.updateOne(
      { _id: event._id, userId: event.userId },
      { reminderSentAt: new Date().toISOString() }
    );

    try {
      await notificationService.dispatch({
        userId: event.userId,
        type: 'calendar',
        title: `Upcoming: ${event.title}`,
        body: `Starts at ${formatStart(event.startAt, event.timezone)}`,
        idempotencyKey: `evt-upcoming:${event._id}:${event.startAt}`,
        metadata: { eventId: String(event._id) },
      });
    } catch (err) {
      logger.warn('Failed to dispatch event reminder notification', {
        eventId: String(event._id),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return candidates.length;
}
