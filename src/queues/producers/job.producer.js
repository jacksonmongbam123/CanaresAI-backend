import { logger } from '../../utils/logger.js';
import { getQueue } from '../definitions/queues.js';

const inProcessHandlers = new Map();
const scheduledTimers = new Map();

// setTimeout silently fires early for delays above this (about 24.8 days)
const MAX_TIMER_MS = 2_147_483_647;

// BullMQ rejects custom job ids that contain ':'
function toBullJobId(jobId) {
  return String(jobId).replace(/:/g, '_');
}

export function registerInProcessHandler(queueName, handler) {
  inProcessHandlers.set(queueName, handler);
}

export async function enqueueJob(queueName, jobName, data, options = {}) {
  const bullQueue = getQueue(queueName);
  if (bullQueue) {
    try {
      await bullQueue.add(jobName, data, {
        ...(options.jobId ? { jobId: toBullJobId(options.jobId) } : {}),
        ...(options.delayMs && options.delayMs > 0 ? { delay: options.delayMs } : {}),
        // Per-call override of the queue default (4 attempts). The agent queue passes
        // attempts: 1 because the engine owns its own retries and a BullMQ-level replay
        // of a step would duplicate whatever side effect it already performed.
        ...(options.attempts ? { attempts: options.attempts } : {}),
      });
      logger.debug('Enqueued BullMQ job', { queueName, jobName, jobId: options.jobId, delayMs: options.delayMs });
      return;
    } catch (err) {
      // Redis can be *reachable* (isRedisReady() true, getQueue() returns a queue)
      // but still reject the command itself — e.g. a provider request-quota limit
      // (seen in production: Upstash's "max requests limit exceeded"), an auth
      // rotation, or a transient cluster error. Previously this threw straight out
      // of enqueueJob with nothing catching it — for a request-path caller like
      // document upload, that meant a single Redis hiccup surfaced as a raw 500 to
      // the user instead of the in-process fallback below, which already exists
      // for exactly this purpose (see "no queue" branch). Fall through to it here
      // too, rather than only when getQueue() itself returns null.
      logger.warn('BullMQ enqueue failed; falling back to in-process dispatch', {
        queueName,
        jobName,
        jobId: options.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const handler = inProcessHandlers.get(queueName);
  if (!handler) {
    logger.warn('No worker handler registered for queue', { queueName, jobName });
    return;
  }

  const fireAt = Date.now() + Math.max(0, options.delayMs ?? 0);
  if (options.jobId && scheduledTimers.has(options.jobId)) {
    clearTimeout(scheduledTimers.get(options.jobId));
  }

  const run = () => {
    if (options.jobId) scheduledTimers.delete(options.jobId);
    void Promise.resolve()
      .then(() => handler(data))
      .catch((err) => {
        logger.error('In-process worker job failed', {
          queueName,
          jobName,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };

  // Long delays are waited out in slices so a job due in two months does not fire after 24.8 days
  const arm = () => {
    const remaining = fireAt - Date.now();
    const timer = remaining > MAX_TIMER_MS ? setTimeout(arm, MAX_TIMER_MS) : setTimeout(run, Math.max(0, remaining));
    if (options.jobId) scheduledTimers.set(options.jobId, timer);
  };
  arm();
}

export function cancelScheduledInProcessJob(jobId) {
  const timer = scheduledTimers.get(jobId);
  if (timer) {
    clearTimeout(timer);
    scheduledTimers.delete(jobId);
  }
}

/** Cancels a delayed job in whichever backend holds it (in-process timer or BullMQ). */
export async function cancelScheduledJob(queueName, jobId) {
  cancelScheduledInProcessJob(jobId);
  const bullQueue = getQueue(queueName);
  if (!bullQueue) return;
  try {
    await bullQueue.remove(toBullJobId(jobId));
  } catch (err) {
    logger.debug('Could not remove queued job', {
      queueName,
      jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
