import { getRedisConnection, isRedisReady } from '../../../config/redis.js';
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { PaymentRepository, UsageLogRepository } from '../subscriptions/subscriptions.repository.js';
import { ManualBillRepository } from './superadmin.repository.js';
import { hasPlivo, hasTwilio, plivoBilling, twilioBilling, upstashBilling } from './providers.js';

export function monthRange(month) {
  const value = month || new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Month must look like 2026-12');
  }
  const [year, m] = value.split('-').map(Number);
  return { month: value, start: new Date(Date.UTC(year, m - 1, 1)), end: new Date(Date.UTC(year, m, 1)) };
}

/** One provider failing must not hide the others. */
async function section(configured, load, missing) {
  if (!configured) return { configured: false, note: missing };
  try {
    return { configured: true, ...(await load()) };
  } catch (err) {
    return { configured: true, error: err.message };
  }
}

async function redisInfo() {
  if (!env.HAS_REDIS || !isRedisReady()) return null;
  const text = await getRedisConnection().info();
  const read = (key) => text.match(new RegExp(`^${key}:(.*)$`, 'm'))?.[1]?.trim() ?? null;
  return {
    memoryUsed: read('used_memory_human'),
    commands: Number(read('total_commands_processed') || 0),
    clients: Number(read('connected_clients') || 0),
  };
}

export async function aiUsage(filter) {
  const logs = await UsageLogRepository.findMany({ ...filter, category: 'ai_tokens' }, { limit: 50_000 });
  const rows = new Map();
  for (const log of logs) {
    const key = `${log.provider}|${log.model ?? ''}`;
    const row = rows.get(key) ?? { provider: log.provider, model: log.model ?? '', requests: 0, tokens: 0 };
    row.requests += 1;
    row.tokens += Number(log.units) || 0;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.tokens - a.tokens);
}

export async function billing(monthParam) {
  const { month, start, end } = monthRange(monthParam);
  const now = new Date();
  const thisMonth = now.toISOString().slice(0, 7);
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const period = { $gte: start, $lt: end };

  const [twilio, plivo, upstash, redis, ai, manual, payments] = await Promise.all([
    month === thisMonth || month === lastMonth
      ? section(hasTwilio(), () => twilioBilling(month === lastMonth), 'Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN')
      : { configured: hasTwilio(), note: 'Twilio is shown for this month and last month only' },
    section(hasPlivo(), () => plivoBilling(start, end), 'Set PLIVO_AUTH_ID and PLIVO_AUTH_TOKEN'),
    section(
      Boolean(process.env.UPSTASH_EMAIL && process.env.UPSTASH_API_KEY),
      upstashBilling,
      'Set UPSTASH_EMAIL and UPSTASH_API_KEY to see charges (Upstash only)'
    ),
    redisInfo().catch(() => null),
    aiUsage({ createdAt: period }),
    ManualBillRepository.findMany({ month }, { sort: { service: 1 } }),
    PaymentRepository.findMany({ status: 'succeeded', createdAt: period }, { limit: 5000 }),
  ]);

  const received = {};
  for (const p of payments) {
    const amount = p.amountMinor != null ? p.amountMinor / 100 : Number(p.amountUsd) || 0;
    received[p.currency] = (received[p.currency] ?? 0) + amount;
  }
  return { month, twilio, plivo, redis: { ...upstash, live: redis }, ai, manual, received };
}
