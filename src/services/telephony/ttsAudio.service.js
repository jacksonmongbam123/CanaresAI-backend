import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { logger } from '../../utils/logger.js';
import { elevenLabsAdapter } from '../ai/elevenlabs.adapter.js';

/**
 * In-memory, one-shot cache for synthesized call-voice clips.
 *
 * Twilio's <Play> verb needs a URL it can fetch over HTTP(S); ElevenLabs only
 * returns raw audio bytes from an authenticated API call Twilio itself can't
 * make. So each line gets synthesized here, held just long enough for Twilio
 * to fetch it once (see the route in telephonyWebhook.routes.js), then
 * dropped — there is no reason to keep it any longer, nothing else ever
 * fetches an old clip.
 *
 * Deliberately NOT persisted to Redis/S3: this backend runs as a single
 * Render instance. If it is ever scaled to more than one instance, a
 * request could land on a different instance than the one that synthesized
 * the clip and 404 — at that point this cache needs to move to Redis or S3.
 */
const CACHE_TTL_MS = 10 * 60 * 1000;
const clips = new Map(); // token -> { buffer, createdAt }

function pruneExpired() {
  const cutoff = Date.now() - CACHE_TTL_MS;
  for (const [token, clip] of clips) {
    if (clip.createdAt < cutoff) clips.delete(token);
  }
}

export const ttsAudioService = {
  /**
   * Synthesizes `text` with ElevenLabs and returns a short-lived, publicly
   * fetchable URL rooted at `baseUrl` (the same origin Twilio already
   * reaches to deliver this webhook, so no separate public-URL config is
   * needed). Returns null — never throws — when ElevenLabs isn't configured
   * or synthesis fails, so callers can fall back to Twilio's built-in <Say>
   * rather than drop the call.
   */
  async getPlayableUrl(text, baseUrl) {
    if (!env.HAS_ELEVENLABS) return null;
    try {
      pruneExpired();
      const buffer = await elevenLabsAdapter.synthesizeSpeechBuffer(text);
      const token = crypto.randomUUID();
      clips.set(token, { buffer, createdAt: Date.now() });
      return `${String(baseUrl).replace(/\/+$/, '')}/api/v1/webhooks/telephony/audio/${token}.mp3`;
    } catch (err) {
      logger.warn('ElevenLabs TTS failed; falling back to the built-in call voice', {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  },

  /** One-time fetch: the clip is removed as soon as it's read, Twilio never re-requests it. */
  takeClip(token) {
    const clip = clips.get(token);
    if (!clip) return null;
    clips.delete(token);
    return clip.buffer;
  },
};
