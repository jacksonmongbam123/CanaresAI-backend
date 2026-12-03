import { Type } from '@google/genai';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES } from '../../../constants/events.js';
import { cancelScheduledInProcessJob, enqueueJob } from '../../../queues/producers/job.producer.js';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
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
    ambiguityNote: {
      type: Type.STRING,
      description: 'Empty string if unambiguous, or brief note explaining assumed time/date.',
    },
  },
  required: ['title', 'scheduledAtUtc', 'localDateTime', 'recurrenceRule', 'ambiguityNote'],
};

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
    base.setUTCMonth(base.getUTCMonth() + 1);
    return base;
  }
  return null;
}

async function scheduleReminderJob(reminder) {
  const dueAt = new Date(reminder.scheduledAtUtc);
  const occurrenceKey = `${String(reminder._id)}:${dueAt.toISOString()}`;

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

export const remindersService = {
  async parseNaturalLanguage(userId, text, timezoneOverride, requestId) {
    const user = await UserRepository.findById(userId);
    const timezone = timezoneOverride || user?.timezone || 'UTC';
    const nowUtc = new Date().toISOString();

    const prompt = [
      `Current reference UTC instant: ${nowUtc}`,
      `User IANA timezone: ${timezone}`,
      `Natural language reminder request: "${text}"`,
      'Extract the reminder title, resolve the exact target instant into an ISO 8601 UTC timestamp (scheduledAtUtc ending in Z) accounting for the user timezone, detect recurrence (none, daily, weekly, monthly), and note any ambiguity.',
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

    return {
      title: res.output.title,
      rawNaturalText: text,
      scheduledAtUtc: parsedDate.toISOString(),
      localDateTime: res.output.localDateTime,
      timezone,
      recurrenceRule: validRecurrence,
      ambiguityNote: res.output.ambiguityNote || null,
    };
  },

  async list(userId) {
    return ReminderRepository.findMany({ userId }, { sort: { scheduledAtUtc: 1 }, limit: 200 });
  },

  async create(userId, input) {
    await subscriptionsService.assertQuota(userId, 'reminder');
    const due = new Date(input.scheduledAtUtc);
    if (Number.isNaN(due.getTime())) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid scheduledAtUtc date');
    }

    const reminder = await ReminderRepository.create({
      userId,
      title: input.title.trim(),
      rawNaturalText: input.rawNaturalText ?? null,
      scheduledAtUtc: due.toISOString(),
      nextRunAt: due.toISOString(),
      timezone: input.timezone,
      recurrenceRule: input.recurrenceRule,
      status: 'scheduled',
      completedAt: null,
    });

    await scheduleReminderJob(reminder);
    return reminder;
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
      nextUpdates.nextRunAt = new Date(String(updates.scheduledAtUtc)).toISOString();
    }

    const updated = await ReminderRepository.updateOne({ _id: reminderId, userId }, nextUpdates);
    if (updated && updated.status === 'scheduled') {
      await scheduleReminderJob(updated);
    }
    return updated;
  },

  async complete(userId, reminderId) {
    const existing = await ReminderRepository.findOne({ _id: reminderId, userId });
    if (!existing) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');

    const occKey = `${reminderId}:${new Date(existing.scheduledAtUtc).toISOString()}`;
    cancelScheduledInProcessJob(`rem-${occKey}`);

    return ReminderRepository.updateOne(
      { _id: reminderId, userId },
      { status: 'completed', completedAt: new Date().toISOString(), nextRunAt: null }
    );
  },

  async remove(userId, reminderId) {
    const existing = await ReminderRepository.findOne({ _id: reminderId, userId });
    if (!existing) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Reminder not found');

    const occKey = `${reminderId}:${new Date(existing.scheduledAtUtc).toISOString()}`;
    cancelScheduledInProcessJob(`rem-${occKey}`);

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
