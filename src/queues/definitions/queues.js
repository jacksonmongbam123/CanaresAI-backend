import { Queue } from 'bullmq';
import { getRedisConnection, isRedisReady } from '../../../config/redis.js';
import { QUEUES } from '../../constants/events.js';

const queueCache = new Map();

export function getQueue(name) {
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
