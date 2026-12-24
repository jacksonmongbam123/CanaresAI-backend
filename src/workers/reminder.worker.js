import { env } from '../../config/env.js';
import { QUEUES, SOCKET_EVENTS } from '../constants/events.js';
import { ReminderOccurrenceRepository, ReminderRepository } from '../modules/reminders/reminders.repository.js';
import {
  computeNextFutureOccurrence,
  occurrenceKeyFor,
} from '../modules/reminders/services/reminders.service.js';
import { whatsappService } from '../modules/whatsapp/services/whatsapp.service.js';
import { enqueueJob } from '../queues/producers/job.producer.js';
import { notificationService } from '../services/email/notification.service.js';
import { emitToUser } from '../sockets/events.js';
import { logger } from '../utils/logger.js';

// Reminders-to-a-contact go out over Twilio's WhatsApp number specifically
// (not Meta's), by explicit choice: the business's main Meta-provider number
// stays the customer-support inbox, and the Twilio number is the one meant to
// carry this kind of one-off, user-triggered outbound message.
const REMINDER_WHATSAPP_PROVIDER = 'twilio';

/** A reminder saved with an unknown timezone name must still fire: fall back to UTC when formatting. */
function formatDueTime(scheduledAt, timezone) {
  const date = new Date(scheduledAt);
  try {
    return `${date.toLocaleString('en-US', { timeZone: timezone || 'UTC' })} (${timezone || 'UTC'})`;
  } catch {
    return `${date.toLocaleString('en-US', { timeZone: 'UTC' })} (UTC)`;
  }
}

/**
 * Delivers a 'whatsapp'-channel reminder to its recipient instead of notifying
 * the user who created it. Mirrors whatsapp-bridge.service.js's own 24-hour-
 * window handling: inside the window, free-form text; outside it, an approved
 * template if one is configured; otherwise this fails loudly (not silently) so
 * the caller can tell the owner it wasn't delivered — unlike the agent bridge,
 * which can afford to skip quietly because its message is a convenience
 * duplicate of something already visible in-app, this message has no other
 * form the recipient will ever see.
 */
async function sendWhatsappReminder(userId, reminder) {
  const body = `Reminder: ${reminder.title}`;
  try {
    await whatsappService.sendMessage(userId, {
      to: reminder.recipientPhoneNumber,
      body,
      provider: REMINDER_WHATSAPP_PROVIDER,
    });
    return { delivered: true };
  } catch (err) {
    // Twilio addresses templates by ContentSid, not Meta's name+language pair
    // (languageCode is accepted by sendMessage/the adapter for call-site
    // parity but ignored on this provider — see twilio-whatsapp.adapter.js).
    const templateName = env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID;
    if (!templateName) {
      return { delivered: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      await whatsappService.sendMessage(userId, {
        to: reminder.recipientPhoneNumber,
        templateName,
        provider: REMINDER_WHATSAPP_PROVIDER,
      });
      return { delivered: true };
    } catch (templateErr) {
      return { delivered: false, error: templateErr instanceof Error ? templateErr.message : String(templateErr) };
    }
  }
}

export async function processReminderJob(data) {
  const reminderId = String(data.reminderId || '');
  const userId = String(data.userId || '');
  const occurrenceKey = String(data.occurrenceKey || '');
  if (!reminderId || !userId || !occurrenceKey) return;

  const reminder = await ReminderRepository.findOne({ _id: reminderId, userId });
  if (!reminder || reminder.status === 'cancelled' || reminder.status === 'completed') {
    return;
  }

  // A job queued before the reminder was moved to another time is stale: ignore it
  if (occurrenceKey !== occurrenceKeyFor(reminderId, reminder.scheduledAtUtc)) {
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

  if (reminder.deliveryChannel === 'whatsapp' && reminder.recipientPhoneNumber) {
    // A reminder aimed at someone else: the recipient gets the WhatsApp message,
    // and the user who set it up gets a short confirmation or failure notice
    // (their own in-app notification, not WhatsApp) instead of the reminder text
    // itself — they already know what they asked to have sent.
    const result = await sendWhatsappReminder(userId, reminder);
    const who = reminder.recipientName || 'the recipient';
    await notificationService.dispatch({
      userId,
      type: 'reminder',
      title: result.delivered ? `Reminder sent to ${who}` : `Couldn't deliver reminder to ${who}`,
      body: result.delivered
        ? `"${reminder.title}" was sent over WhatsApp.`
        : `"${reminder.title}" could not be sent over WhatsApp${result.error ? `: ${result.error}` : '.'} You may want to follow up yourself.`,
      idempotencyKey: `rem-occ:${occurrenceKey}`,
      metadata: { reminderId, occurrenceKey, deliveryChannel: 'whatsapp', delivered: result.delivered },
    });
    logger.info('Reminder worker dispatched WhatsApp reminder to contact', {
      reminderId,
      occurrenceKey,
      delivered: result.delivered,
    });
  } else {
    await notificationService.dispatch({
      userId,
      type: 'reminder',
      title: `Reminder: ${reminder.title}`,
      body: `Scheduled for ${formatDueTime(reminder.scheduledAtUtc, reminder.timezone)}`,
      idempotencyKey: `rem-occ:${occurrenceKey}`,
      metadata: { reminderId, occurrenceKey },
    });
  }

  emitToUser(userId, SOCKET_EVENTS.REMINDER_TRIGGERED, {
    reminderId,
    title: reminder.title,
    triggeredAt: nowIso,
  });

  // Call-escalation: if the user has this reminder set to call them when missed,
  // queue a check for escalationDelaySeconds from now. That job (see
  // reminder-escalation.worker.js) only actually places a call if the
  // notification dispatched above is still unread when it fires — most
  // reminders get read well before then, so most never reach a call.
  if (reminder.callEscalationEnabled) {
    const delayMs = Math.max(10, Number(reminder.escalationDelaySeconds) || 60) * 1000;
    await ReminderRepository.updateOne({ _id: reminderId, userId }, { escalationStatus: 'scheduled' });
    await enqueueJob(
      QUEUES.REMINDER_ESCALATION,
      'escalate-reminder',
      { reminderId, userId, occurrenceKey, notificationIdempotencyKey: `rem-occ:${occurrenceKey}` },
      { jobId: `rem-esc-${occurrenceKey}`, delayMs }
    );
  }

  // Handle recurrence
  const nextDate = computeNextFutureOccurrence(reminder.scheduledAtUtc, reminder.recurrenceRule);
  if (nextDate) {
    const nextOccKey = occurrenceKeyFor(reminderId, nextDate);
    await ReminderRepository.updateOne(
      { _id: reminderId, userId },
      {
        scheduledAtUtc: nextDate.toISOString(),
        nextRunAt: nextDate.toISOString(),
        status: 'scheduled',
        // Reset for the new occurrence — the escalation job above is scoped to
        // the occurrence that just fired, not this next one.
        escalationStatus: 'none',
      }
    );
    const existingNext = await ReminderOccurrenceRepository.findOne({ occurrenceKey: nextOccKey });
    if (!existingNext) {
      await ReminderOccurrenceRepository.create({
        userId,
        reminderId,
        occurrenceKey: nextOccKey,
        dueAtUtc: nextDate.toISOString(),
        status: 'pending',
        dispatchedAt: null,
      });
    }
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
