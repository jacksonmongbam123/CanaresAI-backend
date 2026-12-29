import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';

/**
 * GEMINI_API_KEY may hold more than one key, comma-separated — e.g. several
 * free-tier keys from different Google accounts/projects. Each key's quota is
 * tracked by Google per-key, so one exhausted key doesn't need to take the
 * whole feature down if another configured key still has headroom. A single
 * key keeps working exactly as before (parses to a one-element list).
 */
function parseApiKeys() {
  const raw = process.env.GEMINI_API_KEY || env.GEMINI_API_KEY;
  if (!raw || raw === 'MY_GEMINI_API_KEY') return [];
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

const apiKeys = parseApiKeys();
const clientCache = new Map();
let activeKeyIndex = 0;

function clientForKey(index) {
  if (!clientCache.has(index)) {
    clientCache.set(
      index,
      new GoogleGenAI({
        apiKey: apiKeys[index],
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      })
    );
  }
  return clientCache.get(index);
}

function getGeminiClient() {
  if (apiKeys.length === 0) {
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.'
    );
  }
  return clientForKey(activeKeyIndex);
}

/** Round-robins to the next configured key; a no-op with only one key. */
function rotateKey() {
  if (apiKeys.length < 2) return false;
  activeKeyIndex = (activeKeyIndex + 1) % apiKeys.length;
  return true;
}

/**
 * Quota/billing exhaustion (HTTP 429, "RESOURCE_EXHAUSTED") is per-key and,
 * unlike an overloaded-model 503, does not clear within a second or two — the
 * same key keeps failing until its quota resets (daily, for the free tier).
 * Retrying it with backoff just burns the retry budget for nothing, so this
 * is treated separately from isRetryableAiError below and triggers a key
 * switch instead of a same-key retry.
 */
export function isQuotaExhaustedError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  if (status === 429) return true;
  const msg = String(err?.message ?? err ?? '').toLowerCase();
  return /resource.?exhausted|quota/.test(msg);
}


/**
 * Gemini answers 503 "model overloaded" and 429 under load, both of which
 * usually clear within a second or two. With no retry, a single blip marked
 * a document failed for good — which is what happened to uploads that landed
 * while the model was busy.
 *
 * Only transient failures are retried: a bad key or a malformed request fails
 * identically however many times it is sent, so retrying would just be slow.
 */
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 600;

export function isAuthAiError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  if (status === 401 || status === 403) return true;
  return /api key not valid|api_key_invalid|unauthenticated|access_token_type_unsupported/i.test(String(err?.message ?? err ?? ''));
}

export function isRetryableAiError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  if (status === 503 || status === 429 || status === 500) return true;

  const msg = String(err?.message ?? err ?? '').toLowerCase();
  if (!msg) return false;
  // Permanent failures first: these must never be retried.
  if (/\b(400|401|403|404)\b|api key|permission denied|invalid argument|not found/.test(msg)) {
    return false;
  }
  return /overload|unavailable|try again|temporar|rate.?limit|resource.?exhausted|timeout|timed out|socket hang up|econnreset|etimedout|fetch failed|\b(503|429|500)\b/.test(
    msg
  );
}

/** Exponential backoff with jitter, so parallel jobs do not retry in lockstep. */
export function retryDelayMs(attempt, random = Math.random) {
  const base = RETRY_BASE_MS * 2 ** (attempt - 1);
  return Math.round(base * (0.5 + random()));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(operation, fn) {
  let lastErr;
  let backoffAttempt = 0;
  const keysTried = new Set([activeKeyIndex]);
  // Each key-switch gets its own pass through the backoff budget below, so
  // one exhausted key can't eat the retries meant for the next key.
  const maxLoops = RETRY_ATTEMPTS * Math.max(apiKeys.length, 1);

  for (let loop = 1; loop <= maxLoops; loop += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;

      if ((isQuotaExhaustedError(err) || isAuthAiError(err)) && keysTried.size < apiKeys.length) {
        rotateKey();
        keysTried.add(activeKeyIndex);
        logger.warn('Gemini key exhausted, switching to the next configured key', {
          operation,
          keyIndex: activeKeyIndex,
          totalKeys: apiKeys.length,
        });
        continue; // new key, no reason to wait before trying it
      }

      backoffAttempt += 1;
      // A used-up quota does not come back in a second: hand over to the other provider now.
      if (backoffAttempt >= RETRY_ATTEMPTS || !isRetryableAiError(err) || isQuotaExhaustedError(err)) throw err;
      const wait = retryDelayMs(backoffAttempt);
      logger.warn('Gemini call failed, retrying', {
        operation,
        attempt: backoffAttempt,
        nextAttemptInMs: wait,
        error: err instanceof Error ? err.message : String(err),
      });
      await sleep(wait);
    }
  }
  throw lastErr;
}

function generateContentWithRetry(args) {
  return withRetry('generateContent', () => getGeminiClient().models.generateContent(args));
}

function embedContentWithRetry(args) {
  return withRetry('embedContent', () => getGeminiClient().models.embedContent(args));
}

function mapThinkingLevel(level) {
  if (!level) return undefined;
  switch (level) {
    case 'LOW':
      return ThinkingLevel.LOW;
    case 'MEDIUM':
      return ThinkingLevel.MEDIUM;
    case 'HIGH':
      return ThinkingLevel.HIGH;
    default:
      return undefined;
  }
}

/**
 * Races a promise against a wall-clock timeout. The underlying HTTP call is not
 * aborted (the SDK's abort-signal support was not something Phase 0 could verify
 * against the live API), so on timeout the call may still complete in the
 * background; the caller simply stops waiting and treats it as failed. This is
 * the same trade-off the orchestrator already makes for a whole run.
 */
function withTimeout(promise, timeoutMs, onTimeoutMessage) {
  if (!timeoutMs) return promise;
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new AppError(504, ERROR_CODES.AI_PROVIDER_ERROR, onTimeoutMessage)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Gemini wants back the signature it put on each tool call. Remember them by call.
const signatures = new Map();
const callKey = (fc) => fc.name + JSON.stringify(fc.args ?? {});

export function rememberSignature(part) {
  if (!part.thoughtSignature) return;
  signatures.set(callKey(part.functionCall), part.thoughtSignature);
  if (signatures.size > 500) signatures.delete(signatures.keys().next().value);
}

/** Gemini accepts only 'user' and 'model' roles, and a signature on every replayed call. */
export function toGeminiContents(contents = []) {
  return contents.map((c) => ({
    ...c,
    role: c.role === 'function' ? 'user' : c.role,
    parts: (c.parts || []).map((p) =>
      p.functionCall
        ? { ...p, thoughtSignature: p.thoughtSignature || signatures.get(callKey(p.functionCall)) || 'skip_thought_signature_validator' }
        : p
    ),
  }));
}

export const geminiAdapter = {
  /**
   * Multi-turn, function-calling-capable call used only by the agent engine.
   * `contents` is the full running conversation (system rules live in
   * `systemInstruction`, not as a content entry); `tools` is an array of
   * Gemini function declarations built by the tool registry. Returns any
   * function calls the model proposed plus whatever plain text it produced,
   * and real token usage when the API reports it (falling back to the same
   * character-based estimate the rest of this adapter uses).
   *
   * Whether the model configured via AI_DEFAULT_TEXT_MODEL actually supports
   * function calling has not been verified against the live API from here
   * (see AGENT.md "Known open risks") — this method is written to the
   * documented Gemini function-calling contract and fails closed (no
   * function calls, verification catches the stall) if the model ignores it.
   */
  async generateWithTools({ contents, tools, systemInstruction, toolConfig } = {}, options = {}) {
    const start = Date.now();
    const model = options.model || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    try {
      const call = generateContentWithRetry({
        model,
        contents: toGeminiContents(contents),
        config: {
          ...(systemInstruction ? { systemInstruction } : {}),
          ...(tools?.length ? { tools: [{ functionDeclarations: tools }] } : {}),
          ...(toolConfig ? { toolConfig } : {}),
          ...(options.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: mapThinkingLevel(options.thinkingLevel) } }
            : {}),
        },
      });
      const response = await withTimeout(call, options.timeoutMs, 'Model turn timed out');

      const candidate = response.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      parts.filter((p) => p && p.functionCall).forEach(rememberSignature);
      const functionCalls = parts
        .filter((p) => p && p.functionCall)
        .map((p) => ({ name: p.functionCall.name, args: p.functionCall.args ?? {} }));
      const text = parts
        .filter((p) => p && typeof p.text === 'string')
        .map((p) => p.text)
        .join('') || (functionCalls.length ? '' : response.text ?? '');

      const latencyMs = Date.now() - start;
      const usage = response.usageMetadata;
      const estimatedTokens = Math.ceil((JSON.stringify(contents).length + text.length) / 4);
      const totalTokens = Number.isFinite(usage?.totalTokenCount) ? usage.totalTokenCount : estimatedTokens;

      logger.info('AI gateway generateWithTools completed', {
        provider: 'gemini',
        model,
        latencyMs,
        functionCallCount: functionCalls.length,
        totalTokens,
        requestId: options.requestId,
      });

      return {
        output: { functionCalls, text },
        functionCalls,
        text,
        finishReason: candidate?.finishReason ?? null,
        provider: 'gemini',
        model,
        latencyMs,
        estimatedTokens: totalTokens,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Gemini generateWithTools error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `AI tool-calling generation failed: ${msg}`);
    }
  },

  async generateText(input, options = {}) {
    const start = Date.now();
    const model = options.model || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    const parts = [];
    if (options.inlineParts?.length) {
      for (const p of options.inlineParts) {
        parts.push({ inlineData: { mimeType: p.mimeType, data: p.data } });
      }
    }
    parts.push({ text: input });

    try {
      const response = await generateContentWithRetry({
        model,
        contents: { parts },
        config: {
          ...(options.systemInstruction ? { systemInstruction: options.systemInstruction } : {}),
          ...(options.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: mapThinkingLevel(options.thinkingLevel) } }
            : {}),
        },
      });

      const text = response.text ?? '';
      const latencyMs = Date.now() - start;
      const estimatedTokens = Math.ceil((input.length + text.length) / 4);

      logger.info('AI gateway generateText completed', {
        provider: 'gemini',
        model,
        latencyMs,
        estimatedTokens,
        requestId: options.requestId,
      });

      return { output: text, provider: 'gemini', model, latencyMs, estimatedTokens };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Gemini generateText error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `AI generation failed: ${msg}`);
    }
  },

  async generateStructuredOutput(schema, input, options = {}) {
    const start = Date.now();
    const model = options.model || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    const parts = [];
    if (options.inlineParts?.length) {
      for (const p of options.inlineParts) {
        parts.push({ inlineData: { mimeType: p.mimeType, data: p.data } });
      }
    }
    parts.push({ text: input });

    try {
      const response = await generateContentWithRetry({
        model,
        contents: { parts },
        config: {
          ...(options.systemInstruction ? { systemInstruction: options.systemInstruction } : {}),
          responseMimeType: 'application/json',
          responseSchema: schema,
          ...(options.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: mapThinkingLevel(options.thinkingLevel) } }
            : {}),
        },
      });

      const rawJson = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawJson);
      const latencyMs = Date.now() - start;
      const estimatedTokens = Math.ceil((input.length + rawJson.length) / 4);

      logger.info('AI gateway generateStructuredOutput completed', {
        provider: 'gemini',
        model,
        latencyMs,
        estimatedTokens,
        requestId: options.requestId,
      });

      return { output: parsed, provider: 'gemini', model, latencyMs, estimatedTokens };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Gemini generateStructuredOutput error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Structured AI generation failed: ${msg}`);
    }
  },

  async createEmbedding(texts, options = {}) {
    const start = Date.now();
    const model = options.model || env.AI_EMBEDDING_MODEL || 'gemini-embedding-2';

    try {
      const result = await embedContentWithRetry({
        model,
        contents: texts,
      });

      const vectors = (result.embeddings ?? []).map((item) => item.values ?? []);
      const latencyMs = Date.now() - start;
      const estimatedTokens = Math.ceil(texts.join(' ').length / 4);

      return { output: vectors, provider: 'gemini', model, latencyMs, estimatedTokens };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Gemini createEmbedding error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Embedding generation failed: ${msg}`);
    }
  },

  async transcribeAudio(audioBase64, mimeType, options = {}) {
    const start = Date.now();
    const model = env.AI_TRANSCRIBE_MODEL || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    try {
      const response = await generateContentWithRetry({
        model,
        contents: {
          parts: [
            { inlineData: { mimeType, data: audioBase64 } },
            { text: options.prompt || 'Transcribe this audio accurately with speaker turns when discernible.' },
          ],
        },
      });
      const text = response.text ?? '';
      const latencyMs = Date.now() - start;
      return {
        output: text,
        provider: 'gemini',
        model,
        latencyMs,
        estimatedTokens: Math.ceil(text.length / 4),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Audio transcription failed: ${msg}`);
    }
  },

  async synthesizeSpeech(text, voiceName = 'Kore', options = {}) {
    const start = Date.now();
    const model = 'gemini-3.8-flash-lite-tts';

    try {
      const response = await generateContentWithRetry({
        model,
        contents: [
          {
            role: 'user',
            parts: [{ text }],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data ?? '';
      const latencyMs = Date.now() - start;
      return {
        output: base64Audio,
        provider: 'gemini',
        model,
        latencyMs,
        estimatedTokens: Math.ceil(text.length / 4),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Gemini TTS error', { error: msg, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Speech synthesis failed: ${msg}`);
    }
  },
};
