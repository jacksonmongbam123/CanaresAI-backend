import { UsageLogRepository } from '../../modules/subscriptions/subscriptions.repository.js';
import { geminiAdapter } from './gemini.adapter.js';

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
    const res = await geminiAdapter.generateText(cleanInput, options);
    await recordUsage(res, options.operation || 'generateText', options);
    return res;
  },

  async generateStructuredOutput(schema, input, options = {}) {
    const res = await geminiAdapter.generateStructuredOutput(schema, input, options);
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
    const res = await geminiAdapter.generateStructuredOutput(schema, text, {
      ...options,
      thinkingLevel: 'LOW',
    });
    await recordUsage(res, options.operation || 'classifyIntent', options);
    return res;
  },
};
