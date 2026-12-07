import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';

let cachedAiClient = null;

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY || env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.'
    );
  }
  if (!cachedAiClient) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedAiClient;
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
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === RETRY_ATTEMPTS || !isRetryableAiError(err)) throw err;
      const wait = retryDelayMs(attempt);
      logger.warn('Gemini call failed, retrying', {
        operation,
        attempt,
        nextAttemptInMs: wait,
        error: err instanceof Error ? err.message : String(err),
      });
      await sleep(wait);
    }
  }
  throw lastErr;
}

function generateContentWithRetry(ai, args) {
  return withRetry('generateContent', () => ai.models.generateContent(args));
}

function embedContentWithRetry(ai, args) {
  return withRetry('embedContent', () => ai.models.embedContent(args));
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

export const geminiAdapter = {
  async generateText(input, options = {}) {
    const start = Date.now();
    const ai = getGeminiClient();
    const model = options.model || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    const parts = [];
    if (options.inlineParts?.length) {
      for (const p of options.inlineParts) {
        parts.push({ inlineData: { mimeType: p.mimeType, data: p.data } });
      }
    }
    parts.push({ text: input });

    try {
      const response = await generateContentWithRetry(ai, {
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
    const ai = getGeminiClient();
    const model = options.model || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    const parts = [];
    if (options.inlineParts?.length) {
      for (const p of options.inlineParts) {
        parts.push({ inlineData: { mimeType: p.mimeType, data: p.data } });
      }
    }
    parts.push({ text: input });

    try {
      const response = await generateContentWithRetry(ai, {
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
    const ai = getGeminiClient();
    const model = options.model || env.AI_EMBEDDING_MODEL || 'gemini-embedding-2';

    try {
      const result = await embedContentWithRetry(ai, {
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

  async transcribeAudio(audioBase64, mimeType, _options = {}) {
    const start = Date.now();
    const ai = getGeminiClient();
    const model = env.AI_TRANSCRIBE_MODEL || env.AI_DEFAULT_TEXT_MODEL || 'gemini-4-hydrogen';

    try {
      const response = await generateContentWithRetry(ai, {
        model,
        contents: {
          parts: [
            { inlineData: { mimeType, data: audioBase64 } },
            { text: 'Transcribe this audio accurately with speaker turns when discernible.' },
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
    const ai = getGeminiClient();
    const model = 'gemini-3.8-flash-lite-tts';

    try {
      const response = await generateContentWithRetry(ai, {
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
