import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';

const ELEVENLABS_BASE_URL = 'https://api.elevenlabs.io/v1';

function getApiKey() {
  const apiKey = process.env.ELEVENLABS_API_KEY || env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      'ElevenLabs API key is not configured on the server. Set ELEVENLABS_API_KEY in Settings > Secrets.'
    );
  }
  return apiKey;
}

/**
 * Thin wrapper around ElevenLabs' text-to-speech REST endpoint. Scope is
 * deliberately narrow — just enough to turn one line of spoken text into an
 * MP3 buffer for the phone-call agent (see ttsAudio.service.js and
 * telephony.adapter.js). Not a general multi-provider TTS abstraction.
 */
export const elevenLabsAdapter = {
  async synthesizeSpeechBuffer(text, { voiceId, modelId } = {}) {
    const apiKey = getApiKey();
    const resolvedVoiceId = voiceId || env.ELEVENLABS_VOICE_ID;
    const resolvedModelId = modelId || env.ELEVENLABS_MODEL_ID;

    let res;
    try {
      res = await fetch(`${ELEVENLABS_BASE_URL}/text-to-speech/${encodeURIComponent(resolvedVoiceId)}`, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text,
          model_id: resolvedModelId,
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new AppError(
        502,
        ERROR_CODES.AI_PROVIDER_ERROR,
        `ElevenLabs TTS request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      logger.error('ElevenLabs TTS request failed', {
        status: res.status,
        voiceId: resolvedVoiceId,
        body: errBody.slice(0, 500),
      });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `ElevenLabs TTS failed with HTTP ${res.status}`);
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) {
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, 'ElevenLabs returned an empty audio response');
    }
    return buffer;
  },
};
