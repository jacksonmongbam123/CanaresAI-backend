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
/**
 * Posts one request to Expo's push endpoint and returns a uniform result:
 * either the array of per-message receipts Expo returned, or a request-level
 * failure (network error, non-2xx HTTP status) with enough detail to decide
 * whether it's worth splitting the batch and retrying.
 */
async function postBatch(batch) {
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
    return { ok: false, status: null, errorCode: null, text: err instanceof Error ? err.message : String(err) };
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // Expo's request-level (not per-message) error shape:
    // { errors: [{ code, type, message, details }] } — present on a 400
    // when the *request itself* is malformed, as opposed to an individual
    // message failing (which instead shows up per-entry in `data`).
    let errorCode = null;
    try {
      errorCode = JSON.parse(text)?.errors?.[0]?.code ?? null;
    } catch {
      /* not JSON — leave errorCode null */
    }
    return { ok: false, status: res.status, errorCode, text: text.slice(0, 300) };
  }

  const body = await res.json().catch(() => null);
  const data = Array.isArray(body?.data) ? body.data : [];
  return { ok: true, receipts: batch.map((_, i) => data[i] ?? { status: 'error', message: 'no receipt returned' }) };
}

export const expoPushAdapter = {
  async send(messages) {
    if (!messages.length) return [];

    const receipts = [];
    for (const batch of chunk(messages, BATCH_SIZE)) {
      const result = await postBatch(batch);

      if (result.ok) {
        receipts.push(...result.receipts);
        continue;
      }

      if (result.status === null) {
        logger.warn('Expo push request failed', { error: result.text });
        receipts.push(...batch.map(() => ({ status: 'error', message: 'request failed' })));
        continue;
      }

      // PUSH_TOO_MANY_EXPERIENCE_IDS: this batch mixes tokens minted under
      // different Expo/EAS projects (e.g. an old token left over from
      // before this app switched EAS project ids), which Expo refuses as a
      // whole request rather than failing just the mismatched entries. One
      // stale token would otherwise silently block every other message in
      // the same batch, including devices that are perfectly live — so
      // fall back to one request per message, which Expo always accepts
      // regardless of which project each individual token belongs to.
      if (result.errorCode === 'PUSH_TOO_MANY_EXPERIENCE_IDS' && batch.length > 1) {
        logger.warn('Expo push batch mixed projects — retrying one request per message', {
          batchSize: batch.length,
        });
        for (const message of batch) {
          const single = await postBatch([message]);
          receipts.push(
            single.ok
              ? single.receipts[0]
              : { status: 'error', message: single.status ? `HTTP ${single.status}` : 'request failed' }
          );
        }
        continue;
      }

      logger.warn('Expo push API responded with an error', { status: result.status, body: result.text });
      receipts.push(...batch.map(() => ({ status: 'error', message: `HTTP ${result.status}` })));
    }
    return receipts;
  },
};
