import { UserRepository } from '../modules/auth/auth.repository.js';
import { CalendarEventRepository } from '../modules/calendar/calendar.repository.js';
import { callsService } from '../modules/calls/services/calls.service.js';
import { ReminderRepository } from '../modules/reminders/reminders.repository.js';
import { notificationService } from '../services/email/notification.service.js';
import { sendOwnerWhatsapp } from '../services/whatsapp/self-notify.js';
import { formatClockTime } from '../utils/timezone.js';
import { logger } from '../utils/logger.js';
import { toDialablePhoneNumber } from '../utils/phone.js';

// How far ahead of an event's start to warn the user.
export const EVENT_REMINDER_LEAD_MINUTES = 10;

const DAY_MS = 86_400_000;

/** A date with no time (Google stores it as midnight UTC): ringing for it would wake the user. */
function isAllDay(event) {
  const start = new Date(event.startAt);
  const length = new Date(event.endAt) - start;
  return start.getTime() % DAY_MS === 0 && length > 0 && length % DAY_MS === 0;
}

/**
 * A reminder with the same name and time is the same thing: its mirror in Google
 * Calendar, or a Circle send of both. The reminder decides whether to ring.
 */
async function hasMatchingReminder(event) {
  const reminders = await ReminderRepository.findMany({ userId: event.userId, title: event.title });
  return reminders.some((r) => Math.abs(new Date(r.scheduledAtUtc) - new Date(event.startAt)) < 60_000);
}

/** Rings the user's own mobile about an event that is about to start. */
async function callAboutEvent(event) {
  // Events saved before the switch existed have no value, and still ring.
  if (event.callEscalationEnabled === false) return;
  if (isAllDay(event) || (await hasMatchingReminder(event))) return;

  const user = await UserRepository.findById(event.userId);
  // Without a number there is nothing to ring; the push above has already gone.
  if (!user?.phoneNumber) return;

  await callsService.placeReminderEscalationCall(event.userId, {
    reminderId: '',
    phoneNumber: toDialablePhoneNumber(user.phoneNumber),
    title: `${event.title}, at ${formatClockTime(event.startAt, event.timezone)}`,
  });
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
        body: `Starts at ${formatClockTime(event.startAt, event.timezone)}`,
        idempotencyKey: `evt-upcoming:${event._id}:${event.startAt}`,
        metadata: { eventId: String(event._id) },
      });
      await sendOwnerWhatsapp(event.userId, {
        kind: 'event',
        title: event.title,
        at: event.startAt,
        timezone: event.timezone,
      });
    } catch (err) {
      logger.warn('Failed to dispatch event reminder notification', {
        eventId: String(event._id),
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Separate, so a failed push never costs the call.
    try {
      await callAboutEvent(event);
    } catch (err) {
      logger.warn('Could not call about an event', {
        eventId: String(event._id),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return candidates.length;
}
