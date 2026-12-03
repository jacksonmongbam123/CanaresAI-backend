import { QUEUES, SOCKET_EVENTS } from '../constants/events.js';
import { ReminderOccurrenceRepository, ReminderRepository } from '../modules/reminders/reminders.repository.js';
import { computeNextOccurrenceDate } from '../modules/reminders/services/reminders.service.js';
import { enqueueJob } from '../queues/producers/job.producer.js';
import { notificationService } from '../services/email/notification.service.js';
import { emitToUser } from '../sockets/events.js';
import { logger } from '../utils/logger.js';

export async function processReminderJob(data) {
  const reminderId = String(data.reminderId || '');
  const userId = String(data.userId || '');
  const occurrenceKey = String(data.occurrenceKey || '');
  if (!reminderId || !userId || !occurrenceKey) return;

  const reminder = await ReminderRepository.findOne({ _id: reminderId, userId });
  if (!reminder || reminder.status === 'cancelled' || reminder.status === 'completed') {
    return;
  }

  const occurrence = await ReminderOccurrenceRepository.findOne({ occurrenceKey });
  if (occurrence?.status === 'dispatched') {
    return;
  }

  const nowIso = new Date().toISOString();
  if (occurrence) {
    await ReminderOccurrenceRepository.updateOne(
      { _id: occurrence._id },
      { status: 'dispatched', dispatchedAt: nowIso }
    );
  }

  await notificationService.dispatch({
    userId,
    type: 'reminder',
    title: `Reminder: ${reminder.title}`,
    body: `Scheduled for ${new Date(reminder.scheduledAtUtc).toLocaleString('en-US', {
      timeZone: reminder.timezone || 'UTC',
    })} (${reminder.timezone || 'UTC'})`,
    idempotencyKey: `rem-occ:${occurrenceKey}`,
    metadata: { reminderId, occurrenceKey },
  });

  emitToUser(userId, SOCKET_EVENTS.REMINDER_TRIGGERED, {
    reminderId,
    title: reminder.title,
    triggeredAt: nowIso,
  });

  // Handle recurrence
  const nextDate = computeNextOccurrenceDate(reminder.scheduledAtUtc, reminder.recurrenceRule);
  if (nextDate) {
    const nextOccKey = `${reminderId}:${nextDate.toISOString()}`;
    await ReminderRepository.updateOne(
      { _id: reminderId, userId },
      { scheduledAtUtc: nextDate.toISOString(), nextRunAt: nextDate.toISOString(), status: 'scheduled' }
    );
    await ReminderOccurrenceRepository.create({
      userId,
      reminderId,
      occurrenceKey: nextOccKey,
      dueAtUtc: nextDate.toISOString(),
      status: 'pending',
      dispatchedAt: null,
    });
    await enqueueJob(
      QUEUES.REMINDER,
      'fire-reminder',
      { reminderId, userId, occurrenceKey: nextOccKey },
      { jobId: `rem-${nextOccKey}`, delayMs: Math.max(0, nextDate.getTime() - Date.now()) }
    );
  } else {
    await ReminderRepository.updateOne(
      { _id: reminderId, userId },
      { status: 'triggered', nextRunAt: null }
    );
  }

  logger.info('Reminder worker triggered occurrence', { reminderId, occurrenceKey });
}
