import { ReminderRepository } from '../modules/reminders/reminders.repository.js';
import { NotificationRepository } from '../modules/notifications/notifications.repository.js';
import { UserRepository } from '../modules/auth/auth.repository.js';
import { callsService } from '../modules/calls/services/calls.service.js';
import { logger } from '../utils/logger.js';

/**
 * Fires escalationDelaySeconds after a reminder's own notification was
 * dispatched (see reminder.worker.js). Checks exactly one thing — is that
 * notification still unread — and, if so and the feature is still on,
 * places a call reading the reminder back (see
 * calls.service.js#placeReminderEscalationCall). Best-effort throughout:
 * nothing here should ever throw back onto the queue, since a failed
 * escalation call is not worth retrying blindly (it would just call the
 * user again later, confusingly, for a reminder they may since have read).
 */
export async function processReminderEscalationJob(data) {
  const reminderId = String(data.reminderId || '');
  const userId = String(data.userId || '');
  const occurrenceKey = String(data.occurrenceKey || '');
  const notificationIdempotencyKey = String(data.notificationIdempotencyKey || '');
  if (!reminderId || !userId || !occurrenceKey) return;

  try {
    const reminder = await ReminderRepository.findOne({ _id: reminderId, userId });
    // Reminder gone, completed, or escalation turned off since this was queued —
    // nothing to escalate.
    if (!reminder || reminder.status === 'cancelled' || !reminder.callEscalationEnabled) {
      if (reminder) {
        await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' });
      }
      return;
    }

    // Stale job from a reminder that has since been rescheduled to a new
    // occurrence — the escalation for THIS occurrence no longer applies.
    const currentOccurrenceKey = `${reminderId}:${new Date(reminder.scheduledAtUtc).toISOString()}`;
    if (reminder.status === 'scheduled' && currentOccurrenceKey !== occurrenceKey) {
      return;
    }

    const notification = notificationIdempotencyKey
      ? await NotificationRepository.findOne({ userId, idempotencyKey: notificationIdempotencyKey })
      : null;
    if (notification?.readAt) {
      // Already read — exactly the common case, no call needed.
      await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' });
      return;
    }

    const user = await UserRepository.findById(userId);
    if (!user?.phoneNumber) {
      logger.info('Reminder escalation skipped: no phone number on file', { userId, reminderId });
      await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' });
      return;
    }

    await callsService.placeReminderEscalationCall(userId, {
      reminderId,
      phoneNumber: user.phoneNumber,
      title: reminder.title,
    });
    await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'called' });
    logger.info('Placed reminder escalation call', { userId, reminderId, occurrenceKey });
  } catch (err) {
    logger.error('Reminder escalation job failed', {
      userId,
      reminderId,
      occurrenceKey,
      error: err instanceof Error ? err.message : String(err),
    });
    await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' }).catch(() => {});
  }
}
