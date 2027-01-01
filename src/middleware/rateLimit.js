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

/**
 * Login codes cost money to send. The per-address limit above does not stop one
 * number being texted from many addresses, so codes are also counted per number
 * (its last ten digits, however it was typed).
 */
export function phoneCodeLimiter({ max = 5, windowMs = 60 * 60 * 1000, skip = () => isTestRun } = {}) {
  return rateLimit({
    windowMs,
    max,
    skip,
    keyGenerator: (req) => `phone:${String(req.body?.phoneNumber || '').replace(/\D/g, '').slice(-10)}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: {
        code: ERROR_CODES.RATE_LIMITED,
        message: 'Too many codes requested for this number. Please try again in an hour.',
      },
    },
  });
}
