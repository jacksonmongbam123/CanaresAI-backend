import { Worker } from 'bullmq';
import { env } from '../../config/env.js';
import { getRedisConnection, isRedisReady } from '../../config/redis.js';
import { QUEUES } from '../constants/events.js';
import { personalCallsService } from '../modules/personal-calls/services/personalCalls.service.js';
import { remindersService } from '../modules/reminders/services/reminders.service.js';
import { registerInProcessHandler } from '../queues/producers/job.producer.js';
import { recoverStaleAgentRuns } from '../services/agent/recovery.js';
import { logger } from '../utils/logger.js';
import { broadcastsService } from '../modules/broadcasts/broadcasts.service.js';
import { processBroadcastJob } from './broadcast.worker.js';
import { processAgentJob } from './agent.worker.js';
import { processCallAnalysisJob } from './call-analysis.worker.js';
import { processCalendarSyncJob } from './calendar-sync.worker.js';
import { processDocumentJob } from './document.worker.js';
import { processEmbeddingJob } from './embedding.worker.js';
import { processNotificationJob } from './notification.worker.js';
import { processOcrJob } from './ocr.worker.js';
import { checkUpcomingEventReminders } from './event-reminder.worker.js';
import { checkMorningBriefings, MORNING_BRIEFING_POLL_MS } from './morning-briefing.worker.js';
import { processReminderJob } from './reminder.worker.js';
import { processScheduledCallJob } from './scheduled-call.worker.js';
import { processReminderEscalationJob } from './reminder-escalation.worker.js';
import { processPersonalCallbackJob } from './personal-callback.worker.js';
import { processWhatsappOutboundJob } from './whatsapp-outbound.worker.js';

const activeWorkers = [];
const EVENT_REMINDER_POLL_MS = 60_000;

// Upstash bills per Redis command, and BullMQ's defaults keep every worker
// asking for work even when there is none: each of these queues re-checked
// every 5 seconds and scanned for stalled jobs every 30. A new job still wakes
// its worker at once, so waiting longer on an empty queue delays nothing.
// (While a queue holds a delayed job BullMQ caps the wait at 10 seconds.)
export const IDLE_WORKER_OPTIONS = {
  drainDelay: 300, // seconds
  stalledInterval: 5 * 60_000, // milliseconds; only matters after a crash mid-job
};
let eventReminderInterval = null;
let morningBriefingInterval = null;

const WORKER_REGISTRY = [
  { queue: QUEUES.AI_CALL, concurrency: 4, handler: processCallAnalysisJob },
  { queue: QUEUES.DOCUMENT, concurrency: 3, handler: processDocumentJob },
  { queue: QUEUES.EMBEDDING, concurrency: 3, handler: processEmbeddingJob },
  { queue: QUEUES.OCR, concurrency: 4, handler: processOcrJob },
  { queue: QUEUES.REMINDER, concurrency: 6, handler: processReminderJob },
  { queue: QUEUES.REMINDER_ESCALATION, concurrency: 4, handler: processReminderEscalationJob },
  { queue: QUEUES.PERSONAL_CALLBACK, concurrency: 4, handler: processPersonalCallbackJob },
  { queue: QUEUES.NOTIFICATION, concurrency: 8, handler: processNotificationJob },
  { queue: QUEUES.CALENDAR_SYNC, concurrency: 3, handler: processCalendarSyncJob },
  { queue: QUEUES.AGENT, concurrency: env.AGENT_MAX_CONCURRENT_RUNS, handler: processAgentJob },
  { queue: QUEUES.WHATSAPP_OUTBOUND, concurrency: 4, handler: processWhatsappOutboundJob },
  { queue: QUEUES.SCHEDULED_CALL, concurrency: 4, handler: processScheduledCallJob },
  { queue: QUEUES.BROADCAST, concurrency: 1, handler: processBroadcastJob },
];

export async function startWorkers() {
  // Always register in-process handlers so standalone mode without Redis executes background jobs
  for (const entry of WORKER_REGISTRY) {
    registerInProcessHandler(entry.queue, entry.handler);
  }

  if (isRedisReady()) {
    const connection = getRedisConnection();
    if (connection) {
      for (const entry of WORKER_REGISTRY) {
        const worker = new Worker(
          entry.queue,
          async (job) => {
            await entry.handler(job.data);
          },
          {
            connection,
            concurrency: entry.concurrency,
            ...IDLE_WORKER_OPTIONS,
          }
        );

        worker.on('failed', (job, err) => {
          logger.error('BullMQ worker job failed', {
            queue: entry.queue,
            jobId: job?.id,
            error: err.message,
          });
        });

        activeWorkers.push(worker);
      }
      logger.info('Started BullMQ worker processes', { count: activeWorkers.length });
    }
  } else {
    logger.info('Started in-process background worker handlers', { count: WORKER_REGISTRY.length });
  }

  // Rebuild any scheduled reminder jobs from persistent DB on startup
  const rebuilt = await remindersService.rebuildScheduledJobsFromDb();
  if (rebuilt > 0) {
    logger.info('Rebuilt scheduled reminder jobs from database', { count: rebuilt });
  }

  // Same for callbacks still waiting out their delay after a missed call.
  const rearmed = await personalCallsService.rebuildScheduledCallbacks();
  if (rearmed > 0) {
    logger.info('Re-armed pending missed-call callbacks from database', { count: rearmed });
  }

  const broadcasts = await broadcastsService.rebuild();
  if (broadcasts > 0) {
    logger.info('Re-queued sends to contacts from database', { count: broadcasts });
  }

  if (env.AGENT_ENABLED) {
    await recoverStaleAgentRuns();
  }

  // Unlike the reminder queue (a precise job scheduled per occurrence), this
  // is a simple poll — see event-reminder.worker.js for why. .unref() keeps
  // it from holding a bare `node` process (a one-off script, a test run)
  // open just for this; a real server stays up on its own HTTP listener
  // regardless.
  if (!eventReminderInterval) {
    eventReminderInterval = setInterval(() => {
      checkUpcomingEventReminders().catch((err) => {
        logger.error('Event reminder poll failed', { error: err instanceof Error ? err.message : String(err) });
      });
    }, EVENT_REMINDER_POLL_MS);
    eventReminderInterval.unref?.();
    // Also run once immediately rather than waiting a full interval after startup.
    checkUpcomingEventReminders().catch((err) => {
      logger.error('Event reminder poll failed', { error: err instanceof Error ? err.message : String(err) });
    });
  }

  // Same polling rationale as the event-reminder check above: which users
  // are opted in, and at what local time, both change on their own schedule
  // via a preferences update, so there's no single "next fire" instant to
  // schedule a job against up front.
  if (!morningBriefingInterval) {
    morningBriefingInterval = setInterval(() => {
      checkMorningBriefings().catch((err) => {
        logger.error('Morning briefing poll failed', { error: err instanceof Error ? err.message : String(err) });
      });
    }, MORNING_BRIEFING_POLL_MS);
    morningBriefingInterval.unref?.();
    checkMorningBriefings().catch((err) => {
      logger.error('Morning briefing poll failed', { error: err instanceof Error ? err.message : String(err) });
    });
  }
}

export async function stopWorkers() {
  await Promise.all(activeWorkers.map((w) => w.close().catch(() => {})));
  activeWorkers.length = 0;
  if (eventReminderInterval) {
    clearInterval(eventReminderInterval);
    eventReminderInterval = null;
  }
  if (morningBriefingInterval) {
    clearInterval(morningBriefingInterval);
    morningBriefingInterval = null;
  }
}

// Allow running as standalone worker process: `npm run backend:worker`
const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  process.argv[1].endsWith('worker-manager.js');

if (isDirectRun) {
  (async () => {
    const { connectDatabase } = await import('../../config/database.js');
    const { connectRedis } = await import('../../config/redis.js');
    await connectDatabase();
    await connectRedis();
    await startWorkers();
  })().catch((err) => {
    logger.error('Standalone worker startup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
