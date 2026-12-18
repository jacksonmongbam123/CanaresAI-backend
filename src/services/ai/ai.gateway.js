import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { UsageLogRepository } from '../../modules/subscriptions/subscriptions.repository.js';
import { subscriptionsService } from '../../modules/subscriptions/services/subscriptions.service.js';
import { logger } from '../../utils/logger.js';
import { geminiAdapter } from './gemini.adapter.js';
import { groqAdapter } from './groq.adapter.js';

/**
 * Text/tool-calling provider, switched with AI_PROVIDER ('gemini' | 'groq') — change
 * the env var and restart, no redeploy or code change needed. Embeddings, audio
 * transcription and TTS below always use geminiAdapter directly regardless of this
 * switch: Groq's free tier has no drop-in equivalent for those. Requests that carry
 * a file are routed separately, by which provider can actually read it — see
 * fileReaders below.
 */
function textAdapter() {
  return env.AI_PROVIDER === 'groq' ? groqAdapter : geminiAdapter;
}

function hasGeminiKey() {
  const key = process.env.GEMINI_API_KEY || env.GEMINI_API_KEY;
  return Boolean(key) && key !== 'MY_GEMINI_API_KEY';
}

function hasGroqKey() {
  return Boolean(process.env.GROQ_API_KEY || env.GROQ_API_KEY);
}

/**
 * The adapters able to read the files in a request, in the order to try them.
 *
 * A request that carries files (`options.inlineParts` — an uploaded image, a scanned
 * PDF) cannot simply go to whichever provider AI_PROVIDER names. Each can read
 * different things: Gemini reads images and PDFs; Groq reads images only, and only
 * through its vision model. Sending a file to a model that cannot read it does not
 * fail loudly — a text-only model just answers the text and says it sees no file,
 * and that non-answer used to be stored as the document's "extracted text".
 *
 * So: the configured provider goes first when it can read every file in the request,
 * and the other one stands behind it, so that one provider being over quota does not
 * stop image reading altogether.
 */
function fileReaders(inlineParts) {
  const allImages = inlineParts.every((p) => String(p.mimeType || '').startsWith('image/'));
  const gemini = hasGeminiKey() ? { name: 'gemini', adapter: geminiAdapter } : null;
  const groq = hasGroqKey() && allImages ? { name: 'groq', adapter: groqAdapter } : null;
  const ordered = env.AI_PROVIDER === 'groq' ? [groq, gemini] : [gemini, groq];
  return ordered.filter(Boolean);
}

/** Runs `call` against each adapter that can read the files until one succeeds. */
async function withFileReader(inlineParts, operation, call) {
  const readers = fileReaders(inlineParts);
  if (readers.length === 0) {
    const kinds = [...new Set(inlineParts.map((p) => p.mimeType || 'unknown'))].join(', ');
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      `No configured AI model can read this file (${kinds}). Set GEMINI_API_KEY, or for images GROQ_API_KEY.`
    );
  }
  let lastErr;
  for (let i = 0; i < readers.length; i += 1) {
    const reader = readers[i];
    try {
      return await call(reader.adapter);
    } catch (err) {
      lastErr = err;
      const next = readers[i + 1];
      logger.warn('AI provider could not read the file', {
        operation,
        provider: reader.name,
        fallback: next?.name ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  throw lastErr;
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
    const operation = options.operation || 'generateText';
    const res = options.inlineParts?.length
      ? await withFileReader(options.inlineParts, operation, (adapter) => adapter.generateText(cleanInput, options))
      : await textAdapter().generateText(cleanInput, options);
    await recordUsage(res, operation, options);
    return res;
  },

  async generateStructuredOutput(schema, input, options = {}) {
    const operation = options.operation || 'generateStructuredOutput';
    const res = options.inlineParts?.length
      ? await withFileReader(options.inlineParts, operation, (adapter) =>
          adapter.generateStructuredOutput(schema, input, options)
        )
      : await textAdapter().generateStructuredOutput(schema, input, options);
    await recordUsage(res, operation, options);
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
