import rateLimit from 'express-rate-limit';
import { ERROR_CODES } from '../constants/errors.js';

// The automated test suite sends hundreds of requests from one address
const isTestRun = process.env.NODE_ENV === 'test';

export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  // Provider webhooks arrive from shared IPs and are limited separately by webhookRateLimiter.
  skip: (req) => isTestRun || req.path.startsWith('/webhooks/'),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: ERROR_CODES.RATE_LIMITED,
      message: 'Too many requests, please try again shortly.',
    },
  },
});

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  skip: () => isTestRun,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: ERROR_CODES.RATE_LIMITED,
      message: 'Too many authentication attempts, please try again later.',
    },
  },
});

export const webhookRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  skip: () => isTestRun,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: ERROR_CODES.RATE_LIMITED,
      message: 'Webhook rate limit exceeded.',
    },
  },
});
