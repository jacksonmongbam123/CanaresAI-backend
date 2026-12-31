import { Type } from '@google/genai';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES } from '../../../constants/events.js';
import { cancelScheduledJob, enqueueJob } from '../../../queues/producers/job.producer.js';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
import { calendarAdapter } from '../../../services/calendar/calendar.adapter.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { logger } from '../../../utils/logger.js';
import { getGoogleAccessToken } from '../../calendar/services/calendar.service.js';
import { UserRepository } from '../../auth/auth.repository.js';
import { subscriptionsService } from '../../subscriptions/services/subscriptions.service.js';
import {
  ReminderOccurrenceRepository,
  ReminderRepository,
} from '../reminders.repository.js';

const parsedReminderSchema = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: 'Concise action title for the reminder.' },
    scheduledAtUtc: {
      type: Type.STRING,
      description: 'ISO 8601 UTC timestamp string (ending with Z) resolved from the user timezone.',
    },
    localDateTime: {
      type: Type.STRING,
      description: 'Human-readable local date and time in the resolved IANA timezone.',
    },
    recurrenceRule: {
      type: Type.STRING,
      description: 'One of: none, daily, weekly, monthly',
    },
    category: {
      type: Type.STRING,
      description:
        "One of: general, emi, insurance, utility. 'emi' for a loan/EMI/credit-card instalment " +
        "payment, 'insurance' for an insurance premium, 'utility' for an electricity/water/gas/" +
        "broadband/phone/DTH/other utility bill, otherwise 'general'.",
    },
    ambiguityNote: {
      type: Type.STRING,
      description: 'Empty string if unambiguous, or brief note explaining assumed time/date.',
    },
  },
  required: ['title', 'scheduledAtUtc', 'localDateTime', 'recurrenceRule', 'category', 'ambiguityNote'],
};

const REMINDER_CATEGORIES = ['general', 'emi', 'insurance', 'utility'];

export function computeNextOccurrenceDate(currentIso, recurrenceRule) {
  if (recurrenceRule === 'none') return null;
  const base = new Date(currentIso);
  if (recurrenceRule === 'daily') {
    base.setUTCDate(base.getUTCDate() + 1);
    return base;
  }
  if (recurrenceRule === 'weekly') {
    base.setUTCDate(base.getUTCDate() + 7);
    return base;
  }
  if (recurrenceRule === 'monthly') {
    // Clamp to the last day of the target month (Jan 31 -> Feb 28, not Mar 3)
    const day = base.getUTCDate();
    base.setUTCDate(1);
    base.setUTCMonth(base.getUTCMonth() + 1);
    const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
    base.setUTCDate(Math.min(day, lastDay));
    return base;
  }
  return null;
}

/**
 * Next occurrence that is still in the future. After downtime a recurring reminder
 * skips the occurrences it missed instead of firing once for each of them.
 */
export function computeNextFutureOccurrence(currentIso, recurrenceRule, now = new Date()) {
  let next = computeNextOccurrenceDate(currentIso, recurrenceRule);
  let guard = 0;
  while (next && next.getTime() <= now.getTime() && guard < 5000) {
    next = computeNextOccurrenceDate(next.toISOString(), recurrenceRule);
    guard++;
  }
  return next;
}

export function occurrenceKeyFor(reminderId, scheduledAt) {
  return `${String(reminderId)}:${new Date(scheduledAt).toISOString()}`;
}

async function cancelReminderJob(reminder) {
  const occurrenceKey = occurrenceKeyFor(reminder._id, reminder.scheduledAtUtc);
  await cancelScheduledJob(QUEUES.REMINDER, `rem-${occurrenceKey}`);
  // A pending escalation call for this occurrence (see reminder.worker.js) must
  // die with it too — otherwise completing/rescheduling/cancelling a reminder in
  // the escalation window would still ring the user a few seconds later.
  await cancelScheduledJob(QUEUES.REMINDER_ESCALATION, `rem-esc-${occurrenceKey}`);
  return occurrenceKey;
}

async function scheduleReminderJob(reminder) {
  const dueAt = new Date(reminder.scheduledAtUtc);
  const occurrenceKey = occurrenceKeyFor(reminder._id, dueAt);

  const existingOcc = await ReminderOccurrenceRepository.findOne({ occurrenceKey });
  if (!existingOcc) {
    await ReminderOccurrenceRepository.create({
      userId: reminder.userId,
      reminderId: String(reminder._id),
      occurrenceKey,
      dueAtUtc: dueAt.toISOString(),
      status: 'pending',
      dispatchedAt: null,
    });
  }

  const delayMs = Math.max(0, dueAt.getTime() - Date.now());
  await enqueueJob(
    QUEUES.REMINDER,
    'fire-reminder',
    {
      reminderId: String(reminder._id),
      userId: reminder.userId,
      occurrenceKey,
    },
    {
      jobId: `rem-${occurrenceKey}`,
      delayMs,
    }
  );
}

/**
 * A reminder is a point in time, but Google Calendar only stores spans, so a
 * mirrored reminder becomes a short event.
 */
const MIRROR_MINUTES = 30;

const RRULE_BY_RECURRENCE = {
  daily: 'RRULE:FREQ=DAILY',
  weekly: 'RRULE:FREQ=WEEKLY',
  monthly: 'RRULE:FREQ=MONTHLY',
};

export function mirrorPayload(reminder) {
  const start = new Date(reminder.scheduledAtUtc);
  const end = new Date(start.getTime() + MIRROR_MINUTES * 60 * 1000);
  const until = reminder.endDate ? `;UNTIL=${reminder.endDate.replace(/-/g, '')}T235959Z` : '';
  const recurrence = RRULE_BY_RECURRENCE[reminder.recurrenceRule] && RRULE_BY_RECURRENCE[reminder.recurrenceRule] + until;
  return {
    summary: reminder.title,
    description: 'Reminder from CanaresAI',
    ...calendarAdapter.toGoogleEventTimes(start.toISOString(), end.toISOString(), reminder.timezone),
    ...(recurrence ? { recurrence: [recurrence] } : {}),
  };
}

/**
 * Mirrors a reminder into Google Calendar so it shows on the user's other
 * devices. Best-effort throughout: a user with no connection, or a Google
 * outage, must never cost them the reminder itself.
 */
async function mirrorReminderToGoogle(userId, reminder) {
  try {
    const accessToken = await getGoogleAccessToken(userId);
    if (!accessToken) return { mirrored: false, error: null };

    const remote = await calendarAdapter.insertGoogleEvent({
      accessToken,
      event: mirrorPayload(reminder),
    });
    const updated = await ReminderRepository.updateOne(
      { _id: reminder._id, userId },
      { googleEventId: remote.id }
    );
    return { mirrored: true, error: null, reminder: updated ?? reminder };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('Failed to mirror reminder to Google Calendar', { userId, error: message });
    return { mirrored: false, error: message };
  }
}

/**
 * Tells the user's device(s) to set a real system alarm for this reminder in
 * their own Clock app — the frontend's push listener reads `metadata` and
 * sends Android's ACTION_SET_ALARM intent (see
 * NotificationAlerts.tsx / nativeAlarm.ts in the frontend repo). Fires once,
 * right when the reminder is scheduled (from the app's own "New reminder"
 * screen or from the agent's reminders.create/update tool) — not at the
 * reminder's due time, which is the pre-existing 'reminder' notification
 * fired by fire-reminder's worker and is left completely unchanged by this.
 *
 * Best-effort, same reasoning as mirrorReminderToGoogle above: a user with no
 * registered device, or any dispatch failure, must never cost them the
 * reminder itself — this only ever adds a nice-to-have, native-feeling
 * confirmation step on top of the reminder that already exists regardless.
 */
async function requestNativeAlarm(userId, reminder) {
  try {
    await notificationService.dispatch({
      userId,
      type: 'reminder_created',
      title: 'Reminder scheduled',
      // The app sets the phone alarm quietly now (no Clock app taking over the
      // screen), and only once the reminder is within a day of being due — so
      // this says only what is always true.
      body: `"${reminder.title}" is scheduled.`,
      idempotencyKey: `rem-native-alarm:${reminder._id}:${reminder.scheduledAtUtc}`,
      metadata: {
        reminderId: String(reminder._id),
        title: reminder.title,
        scheduledAtUtc: reminder.scheduledAtUtc,
        timezone: reminder.timezone,
        recurrenceRule: reminder.recurrenceRule,
      },
    });
  } catch (err) {
    logger.warn('Failed to dispatch native-alarm notification for reminder', {
      userId,
      reminderId: String(reminder._id),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function updateMirroredReminder(userId, reminder) {
  if (!reminder?.googleEventId) return;
  try {
    const accessToken = await getGoogleAccessToken(userId);
    if (!accessToken) return;
    await calendarAdapter.patchGoogleEvent({
      accessToken,
      externalEventId: reminder.googleEventId,
      event: mirrorPayload(reminder),
    });
  } catch (err) {
    logger.warn('Failed to update mirrored reminder on Google Calendar', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function removeMirroredReminder(userId, reminder) {
  if (!reminder?.googleEventId) return;
  try {
    const accessToken = await getGoogleAccessToken(userId);
    if (!accessToken) return;
    await calendarAdapter.deleteGoogleEvent({
      accessToken,
      externalEventId: reminder.googleEventId,
    });
  } catch (err) {
    logger.warn('Failed to remove mirrored reminder from Google Calendar', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function findIdentical(userId, input) {
  const due = new Date(input.scheduledAtUtc).getTime();
  const channel = input.deliveryChannel === 'whatsapp' ? 'whatsapp' : 'self';
  const title = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const phone = (value) => String(value || '').replace(/\D/g, '');
  const scheduled = await ReminderRepository.findMany({ userId, status: 'scheduled' });
  return scheduled.find(
    (r) =>
      new Date(r.scheduledAtUtc).getTime() === due &&
      (r.deliveryChannel || 'self') === channel &&
      (channel === 'self' || phone(r.recipientPhoneNumber) === phone(input.recipientPhoneNumber)) &&
      (r.recurrenceRule || 'none') === (input.recurrenceRule ?? 'none') &&
      title(r.title) === title(input.title)
  );
}

export const remindersService = {
  async parseNaturalLanguage(userId, text, timezoneOverride, requestId) {
    const user = await UserRepository.findById(userId);
    const timezone = timezoneOverride || user?.timezone || 'UTC';
    const nowUtc = new Date().toISOString();

    const prompt = [
      `Current reference UTC instant: ${nowUtc}`,
      `User IANA timezone: ${timezone}`,
      `Natural language reminder request: "${text}"`,
      'Extract the reminder title, resolve the exact target instant into an ISO 8601 UTC timestamp (scheduledAtUtc ending in Z) accounting for the user timezone, detect recurrence (none, daily, weekly, monthly), classify its category (general, emi, insurance, utility), and note any ambiguity.',
    ].join('\n');

    const res = await aiGateway.generateStructuredOutput(parsedReminderSchema, prompt, {
      userId,
      requestId,
      operation: 'reminders.parseNL',
      thinkingLevel: 'LOW',
    });

    const parsedDate = new Date(res.output.scheduledAtUtc);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Could not parse a valid reminder timestamp');
    }

    const validRecurrence = ['none', 'daily', 'weekly', 'monthly'].includes(res.output.recurrenceRule)
      ? res.output.recurrenceRule
      : 'none';
    const validCategory = REMINDER_CATEGORIES.includes(res.output.category) ? res.output.category : 'general';

    return {
      title: res.output.title,
      rawNaturalText: text,
      scheduledAtUtc: parsedDate.toISOString(),
      localDateTime: res.output.localDateTime,
      timezone,
      recurrenceRule: validRecurrence,
      category: validCategory,
      ambiguityNote: res.output.ambiguityNote || null,
    };
  },

  async list(userId) {
    return ReminderRepository.findMany({ userId }, { sort: { scheduledAtUtc: 1 }, limit: 200 });
  },

  async create(userId, input) {
    // The same reminder asked for twice (the assistant re-acting on an earlier
    // message, or a double tap) must not ring or message anyone twice.
    const existing = await findIdentical(userId, input);
    if (existing) return { ...existing, mirroredToGoogle: Boolean(existing.googleEventId), mirrorError: null };

    await subscriptionsService.assertQuota(userId, 'reminder');
    const due = new Date(input.scheduledAtUtc);
    if (Number.isNaN(due.getTime())) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid scheduledAtUtc date');
    }

    const deliveryChannel = input.deliveryChannel === 'whatsapp' ? 'whatsapp' : 'self';
    const recipientPhoneNumber = deliveryChannel === 'whatsapp' ? String(input.recipientPhoneNumber || '').trim() : null;
    if (deliveryChannel === 'whatsapp' && !recipientPhoneNumber) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'recipientPhoneNumber is required when deliveryChannel is "whatsapp"'
      );
    }

    const reminder = await ReminderRepository.create({
      userId,
      title: input.title.trim(),
      rawNaturalText: input.rawNaturalText ?? null,
      scheduledAtUtc: due.toISOString(),
      nextRunAt: due.toISOString(),
      timezone: input.timezone,
      // Default explicitly rather than relying on the Mongoose schema
      // default: the in-memory store (used when Mongo isn't connected)
      // writes payloads as given, with no schema to fall back on, so an
      // omitted recurrenceRule must already be 'none' by the time it gets
      // here to behave the same on both backends.
      recurrenceRule: input.recurrenceRule ?? 'none',
      category: REMINDER_CATEGORIES.includes(input.category) ? input.category : 'general',
      status: 'scheduled',
      completedAt: null,
      ...(input.planner ? { planner: true, endDate: input.endDate ?? null } : {}),
      deliveryChannel,
      recipientName: deliveryChannel === 'whatsapp' ? String(input.recipientName || '').trim() || null : null,
      recipientPhoneNumber,
      // Call-escalation rings the user who created the reminder if *they* miss
      // the notification for it — meaningless when the reminder's point is to
      // message someone else instead, so it's forced off for that channel
      // regardless of what was passed in.
      callEscalationEnabled: deliveryChannel === 'whatsapp' ? false : (input.callEscalationEnabled ?? true) !== false,
      escalationDelaySeconds: input.escalationDelaySeconds || 60,
      escalationStatus: 'none',
    });

    await scheduleReminderJob(reminder);

    // Mirror into Google Calendar so the reminder is visible on the user's
    // other devices, not only inside this app.
    const mirror = await mirrorReminderToGoogle(userId, reminder);

    // Ask the device to also set a real native alarm — whether this reminder
    // came from the app's own clock picker or the AI agent/voice assistant.
    await requestNativeAlarm(userId, mirror.reminder ?? reminder);

    return {
      ...(mirror.reminder ?? reminder),
      mirroredToGoogle: mirror.mirrored,
      mirrorError: mirror.error,
    };
  },

  async getOne(userId, reminderId) {
    const reminder = await ReminderRepository.findOne({ _id: reminderId, userId });
    if (!reminder) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');
    const occurrences = await ReminderOccurrenceRepository.findMany(
      { reminderId, userId },
      { sort: { dueAtUtc: -1 }, limit: 20 }
    );
    return { reminder, occurrences };
  },

  async update(userId, reminderId, updates) {
    const existing = await ReminderRepository.findOne({ _id: reminderId, userId });
    if (!existing) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');

    const nextUpdates = { ...updates };
    if (updates.scheduledAtUtc) {
      const nextDue = new Date(String(updates.scheduledAtUtc)).toISOString();
      nextUpdates.scheduledAtUtc = nextDue;
      nextUpdates.nextRunAt = nextDue;
    }

    const effectiveChannel = updates.deliveryChannel ?? existing.deliveryChannel ?? 'self';
    if (updates.deliveryChannel) {
      nextUpdates.deliveryChannel = effectiveChannel === 'whatsapp' ? 'whatsapp' : 'self';
    }
    if (effectiveChannel === 'whatsapp') {
      const effectivePhone = updates.recipientPhoneNumber ?? existing.recipientPhoneNumber;
      if (!String(effectivePhone || '').trim()) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'recipientPhoneNumber is required when deliveryChannel is "whatsapp"'
        );
      }
      // Same reasoning as in create(): a reminder aimed at someone else has no
      // "did the user read it" to escalate on.
      nextUpdates.callEscalationEnabled = false;
    } else if (updates.deliveryChannel) {
      // Switched back to 'self' — clear the now-irrelevant recipient fields
      // rather than leaving a stale name/number lying around.
      nextUpdates.recipientName = null;
      nextUpdates.recipientPhoneNumber = null;
    }

    const updated = await ReminderRepository.updateOne({ _id: reminderId, userId }, nextUpdates);
    if (!updated) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');

    const rescheduled =
      new Date(updated.scheduledAtUtc).getTime() !== new Date(existing.scheduledAtUtc).getTime();
    if (rescheduled || updated.status !== 'scheduled') {
      // Drop the job and pending occurrence for the old time so it cannot fire as well
      const oldKey = await cancelReminderJob(existing);
      await ReminderOccurrenceRepository.deleteMany({ occurrenceKey: oldKey, status: 'pending' });
    }
    if (updated.status === 'scheduled') {
      await scheduleReminderJob(updated);
    }

    if (updated.status === 'scheduled') {
      if (updated.googleEventId) {
        await updateMirroredReminder(userId, updated);
      } else {
        // No mirror yet (created before mirroring existed, or Google was
        // unreachable at the time) — this is the chance to make one.
        await mirrorReminderToGoogle(userId, updated);
      }
      // A reschedule needs a fresh native alarm too — there is no stored
      // handle back to whatever alarm the Clock app created last time (it
      // hands back no id), so this intentionally asks the device to add a
      // new one rather than trying to edit one that cannot be found again.
      if (rescheduled) {
        await requestNativeAlarm(userId, updated);
      }
    } else {
      // Cancelled or completed reminders should not linger on the calendar.
      await removeMirroredReminder(userId, updated);
    }

    return updated;
  },

  async complete(userId, reminderId) {
    const existing = await ReminderRepository.findOne({ _id: reminderId, userId });
    if (!existing) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');

    await cancelReminderJob(existing);
    await removeMirroredReminder(userId, existing);

    return ReminderRepository.updateOne(
      { _id: reminderId, userId },
      { status: 'completed', completedAt: new Date().toISOString(), nextRunAt: null, googleEventId: null }
    );
  },

  async remove(userId, reminderId) {
    const existing = await ReminderRepository.findOne({ _id: reminderId, userId });
    if (!existing) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');

    await cancelReminderJob(existing);
    await removeMirroredReminder(userId, existing);

    await ReminderOccurrenceRepository.deleteMany({ reminderId, userId });
    await ReminderRepository.deleteOne({ _id: reminderId, userId });
    return { deleted: true, reminderId };
  },

  async rebuildScheduledJobsFromDb() {
    const scheduled = await ReminderRepository.findMany({ status: 'scheduled' });
    for (const rem of scheduled) {
      await scheduleReminderJob(rem);
    }
    return scheduled.length;
  },
};
