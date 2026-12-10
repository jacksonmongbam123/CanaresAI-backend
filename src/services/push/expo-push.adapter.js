import { env } from '../../../config/env.js';
import { logger } from '../../utils/logger.js';

// Expo caps a single request at 100 messages; this codebase has one user
// today, but batching keeps it correct if that ever changes.
const BATCH_SIZE = 100;

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Sends a batch of Expo push messages (https://docs.expo.dev/push-notifications/sending-notifications/).
 * No Expo access token is required for ordinary sends. Returns Expo's per-message
 * receipts in the same order the messages were sent, so a caller can match a
 * receipt back to the device token it was for.
 */
export const expoPushAdapter = {
  async send(messages) {
    if (!messages.length) return [];

    const receipts = [];
    for (const batch of chunk(messages, BATCH_SIZE)) {
      let res;
      try {
        res = await fetch(env.EXPO_PUSH_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Accept-Encoding': 'gzip, deflate',
          },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        logger.warn('Expo push request failed', { error: err instanceof Error ? err.message : String(err) });
        receipts.push(...batch.map(() => ({ status: 'error', message: 'request failed' })));
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        logger.warn('Expo push API responded with an error', { status: res.status, body: text.slice(0, 300) });
        receipts.push(...batch.map(() => ({ status: 'error', message: `HTTP ${res.status}` })));
        continue;
      }

      const body = await res.json().catch(() => null);
      const data = Array.isArray(body?.data) ? body.data : [];
      // Expo always returns one receipt per message, in order, even on partial failure
      receipts.push(...batch.map((_, i) => data[i] ?? { status: 'error', message: 'no receipt returned' }));
    }
    return receipts;
  },
};
