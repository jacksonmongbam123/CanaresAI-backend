import { env } from '../../../config/env.js';
import { UsageLogRepository } from '../../modules/subscriptions/subscriptions.repository.js';
import { subscriptionsService } from '../../modules/subscriptions/services/subscriptions.service.js';
import { geminiAdapter } from './gemini.adapter.js';
import { groqAdapter } from './groq.adapter.js';

/**
 * Text/tool-calling provider, switched with AI_PROVIDER ('gemini' | 'groq') — change
 * the env var and restart, no redeploy or code change needed. Embeddings, audio
 * transcription and TTS below always use geminiAdapter directly regardless of this
 * switch: Groq's free tier has no drop-in equivalent for those.
 */
function textAdapter() {
  return env.AI_PROVIDER === 'groq' ? groqAdapter : geminiAdapter;
}

function redactPii(text) {
  return text
    .replace(/\b\d{3}[-.]?\d{2}[-.]?\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/\b(?:\d[ -]*?){13,16}\b/g, '[REDACTED_CARD]');
}

async function recordUsage(res, operation, options) {
  if (!options.userId) return;
  try {
    await UsageLogRepository.create({
      userId: options.userId,
      category: 'ai_tokens',
      operation,
      provider: res.provider,
      model: res.model,
      units: res.estimatedTokens,
      latencyMs: res.latencyMs,
      requestId: options.requestId ?? null,
    });
  } catch {
    // Usage logging should not abort primary flow
  }
}

export const aiGateway = {
  async generateText(input, options = {}) {
    const cleanInput = options.redactPii ? redactPii(input) : input;
    const res = await textAdapter().generateText(cleanInput, options);
    await recordUsage(res, options.operation || 'generateText', options);
    return res;
  },

  async generateStructuredOutput(schema, input, options = {}) {
    const res = await textAdapter().generateStructuredOutput(schema, input, options);
    await recordUsage(res, options.operation || 'generateStructuredOutput', options);
    return res;
  },

  async createEmbedding(texts, options = {}) {
    const res = await geminiAdapter.createEmbedding(texts, options);
    await recordUsage(res, options.operation || 'createEmbedding', options);
    return res;
  },

  async transcribeAudio(audioRef, options = {}) {
    const res = await geminiAdapter.transcribeAudio(audioRef.base64, audioRef.mimeType, options);
    await recordUsage(res, options.operation || 'transcribeAudio', options);
    return res;
  },

  async synthesizeSpeech(text, voiceOptions = {}, options = {}) {
    const res = await geminiAdapter.synthesizeSpeech(text, voiceOptions.voiceName || 'Kore', options);
    await recordUsage(res, options.operation || 'synthesizeSpeech', options);
    return res;
  },

  async classifyIntent(text, schema, options = {}) {
    const res = await textAdapter().generateStructuredOutput(schema, text, {
      ...options,
      thinkingLevel: 'LOW',
    });
    await recordUsage(res, options.operation || 'classifyIntent', options);
    return res;
  },

  /**
   * The only call site the agent engine uses. Quota is enforced here, not
   * just logged after the fact: an agent run can make many model calls in a
   * loop, so each turn must be checked before it is made.
   */
  async generateWithTools(input, options = {}) {
    if (options.userId) {
      await subscriptionsService.assertQuota(options.userId, 'ai_tokens');
    }
    const res = await textAdapter().generateWithTools(input, options);
    await recordUsage(res, options.operation || 'agent.turn', options);
    return res;
  },
};
