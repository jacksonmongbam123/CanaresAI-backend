import IORedis from 'ioredis';
import { env } from './env.js';
import { logger } from '../src/utils/logger.js';

let redisClient = null;
let redisReady = false;

export function getRedisConnection() {
  if (!env.HAS_REDIS) {
    return null;
  }
  if (!redisClient) {
    redisClient = new IORedis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: true,
    });

    redisClient.on('ready', () => {
      redisReady = true;
      logger.info('Redis connection ready');
    });

    redisClient.on('error', (err) => {
      redisReady = false;
      logger.warn('Redis connection error', { error: err.message });
    });
  }
  return redisClient;
}

export async function connectRedis() {
  if (!env.HAS_REDIS) {
    logger.info('REDIS_URL not configured; using in-process BullMQ-compatible job dispatcher');
    return false;
  }
  try {
    const client = getRedisConnection();
    if (!client) return false;
    await client.connect();
    await client.ping();
    redisReady = true;
    return true;
  } catch (err) {
    logger.warn('Failed to connect to Redis, falling back to in-process dispatcher', {
      error: err instanceof Error ? err.message : String(err),
    });
    redisReady = false;
    return false;
  }
}

export function isRedisReady() {
  return redisReady;
}

export async function disconnectRedis() {
  if (redisClient) {
    await redisClient.quit().catch(() => {});
    redisClient = null;
    redisReady = false;
  }
}
