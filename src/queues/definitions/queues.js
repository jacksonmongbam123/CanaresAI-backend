import { Queue } from 'bullmq';
import { getRedisConnection, isRedisReady } from '../../../config/redis.js';
import { QUEUES } from '../../constants/events.js';

const queueCache = new Map();

export function getQueue(name) {
  // An already-cached queue (real or, in a test, seeded via
  // __setQueueForTesting) is returned as-is — no need to re-check Redis
  // readiness for a queue object that already exists.
  const cached = queueCache.get(name);
  if (cached) return cached;

  if (!isRedisReady()) return null;
  const connection = getRedisConnection();
  if (!connection) return null;

  let queue = queueCache.get(name);
  if (!queue) {
    queue = new Queue(name, {
      connection,
      defaultJobOptions: {
        attempts: 4,
        backoff: {
          type: 'exponential',
          delay: 1500,
        },
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
    queueCache.set(name, queue);
  }
  return queue;
}

export const ALL_QUEUE_NAMES = Object.values(QUEUES);

// Test-only seam: lets a test put a fake BullMQ-like queue (e.g. one whose
// .add() rejects, to simulate a provider request-quota error) into the cache
// without a real Redis connection, so enqueueJob's own fallback behavior can
// be exercised directly. Never called from production code.
export function __setQueueForTesting(name, queue) {
  queueCache.set(name, queue);
}
