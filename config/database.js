import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from '../src/utils/logger.js';

let connected = false;

export async function connectDatabase() {
  if (!env.HAS_MONGODB) {
    logger.info('MONGODB_URI not configured; running with server-side persistent repository store');
    connected = false;
    return false;
  }

  try {
    mongoose.set('strictQuery', true);
    mongoose.set('sanitizeFilter', true);
    await mongoose.connect(env.MONGODB_URI, {
      maxPoolSize: 20,
      serverSelectionTimeoutMS: 5000,
    });
    connected = true;
    logger.info('Connected to MongoDB via Mongoose');
    return true;
  } catch (err) {
    logger.error('MongoDB connection failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    connected = false;
    return false;
  }
}

export async function disconnectDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    connected = false;
  }
}

export function isMongoConnected() {
  return connected && mongoose.connection.readyState === 1;
}
