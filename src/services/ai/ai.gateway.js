import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { UsageLogRepository } from '../../modules/subscriptions/subscriptions.repository.js';
import { subscriptionsService } from '../../modules/subscriptions/services/subscriptions.service.js';
import { logger } from '../../utils/logger.js';
import { geminiAdapter, isAuthAiError, isQuotaExhaustedError, isRetryableAiError } from './gemini.adapter.js';
import { groqAdapter } from './groq.adapter.js';

/**
 * Text/tool-calling provider, switched with AI_PROVIDER ('gemini' | 'groq') — change
 * the env var and restart, no redeploy or code change needed. Embeddings, audio
 * transcription and TTS below always use geminiAdapter directly regardless of this
 * switch: Groq's free tier has no drop-in equivalent for those. Requests that carry
 * a file are routed separately, by which provider can actually read it — see
 * fileReaders below. Every other text/tool-calling call goes through
 * withProviderFallback below, which tries the configured provider first and falls
 * back to the other one (when configured) on a retryable failure, rather than a bare
 * textAdapter() pick with no fallback.
 */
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

/**
 * The adapters to try for a plain (no-file) call, in order — the configured
 * provider first, the other one as a fallback if it's also configured. Same shape
 * and purpose as fileReaders() above, just without the file-capability filter.
 */
function textProviders() {
  const gemini = hasGeminiKey() ? { name: 'gemini', adapter: geminiAdapter } : null;
  const groq = hasGroqKey() ? { name: 'groq', adapter: groqAdapter } : null;
  const ordered = env.AI_PROVIDER === 'groq' ? [groq, gemini] : [gemini, groq];
  return ordered.filter(Boolean);
}

/**
 * Runs `call` against each configured provider in order, falling back to the next
 * one only when the failure looks retryable/transient (quota, rate limit, 5xx,
 * timeout — see isRetryableAiError) rather than a real bug in the request itself,
 * which would just fail identically on the other provider too.
 *
 * generateWithTools is the agent engine's only call site (ai.gateway.js's own
 * doc comment above), so a single exhausted Groq rate limit used to take the
 * whole run down even though Gemini — configured for every account anyway, for
 * embeddings/audio/TTS — could very often have served the same call. One real
 * account hit exactly this: Groq's on-demand tier TPM limit (8000) left a 3-step
 * run just over budget ("Used: 2438, Requested: 5598"), Groq's own retries
 * couldn't clear it fast enough, and the run died with no answer at all.
 */
async function withProviderFallback(operation, call) {
  const providers = textProviders();
  if (providers.length === 0) {
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      'No AI provider is configured. Set GEMINI_API_KEY or GROQ_API_KEY.'
    );
  }
  let lastErr;
  for (let i = 0; i < providers.length; i += 1) {
    const provider = providers[i];
    try {
      return await call(provider.adapter);
    } catch (err) {
      lastErr = err;
      const next = providers[i + 1];
      if (!next || !(isRetryableAiError(err) || isAuthAiError(err))) throw err;
      logger.warn('AI provider call failed, falling back to the other provider', {
        operation,
        provider: provider.name,
        fallback: next.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  throw lastErr;
}

/**
 * Tool-calling turns are the slow ones, and a provider that hangs used to use up the
 * whole run before the other was ever asked. While there is another to fall back to,
 * each one gets this long; a provider that hung goes to the back of the queue for a
 * few minutes, so the following turns do not wait on it again.
 */
/**
 * A live phone call cannot wait: Groq answers in about a second, so it is asked
 * first whatever AI_PROVIDER says, and the other is tried if it fails or hangs.
 */
export const liveLimits = { firstTryMs: 3_500 };

async function withLiveFallback(operation, call) {
  const providers = textProviders().sort((a, b) => Number(b.name === 'groq') - Number(a.name === 'groq'));
  if (providers.length < 2) return withProviderFallback(operation, call);
  const [first, second] = providers;
  let timer;
  try {
    return await Promise.race([
      call(first.adapter),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), liveLimits.firstTryMs);
      }),
    ]);
  } catch (err) {
    logger.warn('Fast AI provider did not answer a live call turn; using the other', {
      operation,
      provider: first.name,
      error: err instanceof Error ? err.message : String(err),
    });
    return call(second.adapter);
  } finally {
    clearTimeout(timer);
  }
}

export const turnLimits = { firstTryMs: 25_000, cooldownMs: 5 * 60_000 };
const slowUntil = new Map();

async function withTurnFallback(operation, options, call) {
  const now = Date.now();
  const isSlow = (p) => (slowUntil.get(p.name) ?? 0) > now;
  const providers = textProviders().sort((a, b) => Number(isSlow(a)) - Number(isSlow(b)));
  if (providers.length < 2) return withProviderFallback(operation, (adapter) => call(adapter, options));

  const [first, second] = providers;
  const limit = Math.min(options.timeoutMs || turnLimits.firstTryMs, turnLimits.firstTryMs);
  const startedAt = Date.now();
  try {
    return await call(first.adapter, { ...options, timeoutMs: limit });
  } catch (err) {
    if (!(isRetryableAiError(err) || isAuthAiError(err))) throw err;
    const message = err instanceof Error ? err.message : String(err);
    // Out of quota or hung: the following turns ask the other provider first.
    if (/timed out/i.test(message) || isQuotaExhaustedError(err)) slowUntil.set(first.name, Date.now() + turnLimits.cooldownMs);
    logger.warn('AI provider call failed, falling back to the other provider', {
      operation,
      provider: first.name,
      fallback: second.name,
      error: message,
    });
    const timeoutMs = options.timeoutMs && Math.max(1000, options.timeoutMs - (Date.now() - startedAt));
    return call(second.adapter, { ...options, timeoutMs });
  }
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
      : await withProviderFallback(operation, (adapter) => adapter.generateText(cleanInput, options));
    await recordUsage(res, operation, options);
    return res;
  },

  async generateStructuredOutput(schema, input, options = {}) {
    const operation = options.operation || 'generateStructuredOutput';
    const res = options.inlineParts?.length
      ? await withFileReader(options.inlineParts, operation, (adapter) =>
          adapter.generateStructuredOutput(schema, input, options)
        )
      : await (options.live ? withLiveFallback : withProviderFallback)(operation, (adapter) =>
          adapter.generateStructuredOutput(schema, input, options)
        );
    await recordUsage(res, operation, options);
    return res;
  },

  async createEmbedding(texts, options = {}) {
    const res = await geminiAdapter.createEmbedding(texts, options);
    await recordUsage(res, options.operation || 'createEmbedding', options);
    return res;
  },

  async transcribeAudio(audioRef, options = {}) {
    // Voice notes and call recordings must not depend on one provider's credits,
    // so any failure from the first moves on to the other.
    const providers = textProviders();
    if (providers.length === 0) providers.push({ name: 'gemini', adapter: geminiAdapter });
    let res;
    for (const [index, { name, adapter }] of providers.entries()) {
      try {
        res = await adapter.transcribeAudio(audioRef.base64, audioRef.mimeType, options);
        break;
      } catch (err) {
        if (index === providers.length - 1) throw err;
        logger.warn(`Transcription failed on ${name}, trying the next provider`, { error: err.message });
      }
    }
    await recordUsage(res, options.operation || 'transcribeAudio', options);
    return res;
  },

  async synthesizeSpeech(text, voiceOptions = {}, options = {}) {
    const res = await geminiAdapter.synthesizeSpeech(text, voiceOptions.voiceName || 'Kore', options);
    await recordUsage(res, options.operation || 'synthesizeSpeech', options);
    return res;
  },

  async classifyIntent(text, schema, options = {}) {
    const operation = options.operation || 'classifyIntent';
    const res = await withProviderFallback(operation, (adapter) =>
      adapter.generateStructuredOutput(schema, text, { ...options, thinkingLevel: 'LOW' })
    );
    await recordUsage(res, operation, options);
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
    const operation = options.operation || 'agent.turn';
    let res;
    try {
      res = await withTurnFallback(operation, options, (adapter, attempt) => adapter.generateWithTools(input, attempt));
    } catch (err) {
      if (!isQuotaExhaustedError(err)) throw err;
      logger.warn('AI quota exhausted', { operation, error: err.message });
      throw new AppError(429, ERROR_CODES.AI_PROVIDER_ERROR, 'The AI usage limit has been reached. Please try again later.');
    }
    await recordUsage(res, operation, options);
    return res;
  },
};
