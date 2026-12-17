import { NotificationPreferenceRepository } from '../modules/notifications/notifications.repository.js';
import { UserRepository } from '../modules/auth/auth.repository.js';
import { ReminderRepository } from '../modules/reminders/reminders.repository.js';
import { CalendarEventRepository } from '../modules/calendar/calendar.repository.js';
import { tasksService } from '../modules/tasks/services/tasks.service.js';
import { notificationService } from '../services/email/notification.service.js';
import { localClockHHmm, localDateYMD, localDayBoundsUtc } from '../utils/timezone.js';
import { logger } from '../utils/logger.js';

// How often the poll checks every opted-in user's local clock against their
// chosen briefing time. One minute keeps the briefing within a minute of the
// time the user picked, same granularity as the quiet-hours check already
// used elsewhere, without a per-user scheduled job to maintain.
export const MORNING_BRIEFING_POLL_MS = 60_000;

function summarizeList(items, render, emptyLine) {
  if (!items.length) return emptyLine;
  return items.map(render).join('\n');
}

/**
 * Composes and sends each opted-in user's morning briefing once their local
 * clock reaches their configured time, at most once per local calendar day.
 *
 * Polled (like event-reminder.worker.js) rather than a per-user scheduled
 * job: the set of eligible users and their chosen time both change on their
 * own schedule (a preferences update), so there is no single "next fire"
 * instant to schedule against up front — a cheap poll across opted-in users
 * is simpler than rebuilding a job whenever a preference changes.
 */
export async function checkMorningBriefings(now = new Date()) {
  const candidates = await NotificationPreferenceRepository.findMany(
    { morningBriefingEnabled: true },
    { limit: 1000 }
  );

  let sent = 0;
  for (const prefs of candidates) {
    try {
      const user = await UserRepository.findById(prefs.userId);
      if (!user) continue;
      const timezone = user.timezone || 'UTC';

      const today = localDateYMD(timezone, now);
      if (prefs.morningBriefingLastSentDate === today) continue;

      const configuredTime = prefs.morningBriefingTime || '07:00';
      const currentTime = localClockHHmm(timezone, now);
      if (currentTime < configuredTime) continue;

      // Mark first (same race-guard pattern as event-reminder.worker.js):
      // a slow dispatch, or a second poll tick, must not send this user's
      // briefing twice for the same local day.
      await NotificationPreferenceRepository.updateOne(
        { _id: prefs._id },
        { morningBriefingLastSentDate: today }
      );

      const { start, end } = localDayBoundsUtc(timezone, now);

      const [reminders, events, tasks] = await Promise.all([
        ReminderRepository.findMany(
          { userId: prefs.userId, status: 'scheduled', scheduledAtUtc: { $gte: start.toISOString(), $lte: end.toISOString() } },
          { sort: { scheduledAtUtc: 1 }, limit: 20 }
        ),
        CalendarEventRepository.findMany(
          { userId: prefs.userId, status: 'confirmed', startAt: { $gte: start.toISOString(), $lte: end.toISOString() } },
          { sort: { startAt: 1 }, limit: 20 }
        ),
        tasksService.dueTodayOrOverdue(prefs.userId, end.toISOString()),
      ]);

      if (!reminders.length && !events.length && !tasks.length) {
        // Nothing to report — still counts as "sent" for the day so the
        // user isn't pinged repeatedly on a clear day; skip the notification itself.
        continue;
      }

      const body = [
        summarizeList(
          events,
          (e) => `• ${e.title}`,
          null
        ),
        summarizeList(
          reminders,
          (r) => `• ${r.title}`,
          null
        ),
        summarizeList(
          tasks,
          (t) => `• ${t.title}${t.priority === 'high' ? ' (high priority)' : ''}`,
          null
        ),
      ]
        .filter(Boolean)
        .join('\n');

      const parts = [];
      if (events.length) parts.push(`${events.length} event${events.length === 1 ? '' : 's'}`);
      if (reminders.length) parts.push(`${reminders.length} reminder${reminders.length === 1 ? '' : 's'}`);
      if (tasks.length) parts.push(`${tasks.length} task${tasks.length === 1 ? '' : 's'} due`);

      await notificationService.dispatch({
        userId: prefs.userId,
        type: 'morning_briefing',
        title: 'Your morning briefing',
        body: `${parts.join(', ')}:\n${body}`,
        idempotencyKey: `morning-briefing:${prefs.userId}:${today}`,
        metadata: {
          eventCount: events.length,
          reminderCount: reminders.length,
          taskCount: tasks.length,
        },
      });
      sent += 1;
    } catch (err) {
      logger.warn('Failed to send morning briefing', {
        userId: String(prefs.userId),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return sent;
}
