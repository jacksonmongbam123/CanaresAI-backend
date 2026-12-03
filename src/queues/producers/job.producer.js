import { logger } from '../../utils/logger.js';
import { getQueue } from '../definitions/queues.js';

const inProcessHandlers = new Map();
const scheduledTimers = new Map();

export function registerInProcessHandler(queueName, handler) {
  inProcessHandlers.set(queueName, handler);
}

export async function enqueueJob(queueName, jobName, data, options = {}) {
  const bullQueue = getQueue(queueName);
  if (bullQueue) {
    await bullQueue.add(jobName, data, {
      ...(options.jobId ? { jobId: options.jobId } : {}),
      ...(options.delayMs && options.delayMs > 0 ? { delay: options.delayMs } : {}),
    });
    logger.debug('Enqueued BullMQ job', { queueName, jobName, jobId: options.jobId, delayMs: options.delayMs });
    return;
  }

  const handler = inProcessHandlers.get(queueName);
  if (!handler) {
    logger.warn('No worker handler registered for queue', { queueName, jobName });
    return;
  }

  const delay = Math.max(0, options.delayMs ?? 0);
  if (options.jobId && scheduledTimers.has(options.jobId)) {
    clearTimeout(scheduledTimers.get(options.jobId));
  }

  const timer = setTimeout(() => {
    if (options.jobId) scheduledTimers.delete(options.jobId);
    void handler(data).catch((err) => {
      logger.error('In-process worker job failed', {
        queueName,
        jobName,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, Math.min(delay, 2_147_483_647));

  if (options.jobId) {
    scheduledTimers.set(options.jobId, timer);
  }
}

export function cancelScheduledInProcessJob(jobId) {
  const timer = scheduledTimers.get(jobId);
  if (timer) {
    clearTimeout(timer);
    scheduledTimers.delete(jobId);
  }
}
