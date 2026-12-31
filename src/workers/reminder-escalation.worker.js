import { ReminderRepository } from '../modules/reminders/reminders.repository.js';
import { notificationService } from '../services/email/notification.service.js';
import { UserRepository } from '../modules/auth/auth.repository.js';
import { planTasks } from '../modules/planner/plan90.service.js';
import { todayFor } from '../modules/planner/planner.service.js';
import { callsService } from '../modules/calls/services/calls.service.js';
import { logger } from '../utils/logger.js';
import { toDialablePhoneNumber } from '../utils/phone.js';

/**
 * Rings the user for a reminder that has just come due (queued by reminder.worker.js)
 * and reads it out. Never throws back onto the queue: retrying blindly would
 * ring the user again for something they may already have dealt with.
 */
export async function processReminderEscalationJob(data) {
  const reminderId = String(data.reminderId || '');
  const userId = String(data.userId || '');
  const occurrenceKey = String(data.occurrenceKey || '');
  if (!reminderId || !userId || !occurrenceKey) return;

  try {
    const reminder = await ReminderRepository.findOne({ _id: reminderId, userId });
    // Reminder gone, completed, or escalation turned off since this was queued —
    // nothing to escalate.
    if (!reminder || ['cancelled', 'completed'].includes(reminder.status) || !reminder.callEscalationEnabled) {
      if (reminder) {
        await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' });
      }
      return;
    }

    const user = await UserRepository.findById(userId);
    if (!user?.phoneNumber) {
      await notificationService.dispatch({
        userId,
        type: 'reminder',
        title: 'Could not call you: no mobile number',
        body: `Add your mobile number in the app to get a call for "${reminder.title}".`,
        idempotencyKey: `rem-nophone:${occurrenceKey}`,
        metadata: { reminderId },
      });
      logger.info('Reminder escalation skipped: no phone number on file', { userId, reminderId });
      await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' });
      return;
    }

    // A 90-day plan call reads today's tasks; with none left (a rest day) it does not ring.
    let plan;
    if (reminder.planner) {
      const date = await todayFor(userId);
      const tasks = await planTasks(userId, date);
      if (tasks.length === 0) {
        await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'skipped' });
        return;
      }
      plan = { date, tasks };
    }

    await callsService.placeReminderEscalationCall(userId, {
      plan,
      reminderId,
      phoneNumber: toDialablePhoneNumber(user.phoneNumber),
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
