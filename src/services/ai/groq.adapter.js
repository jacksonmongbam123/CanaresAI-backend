import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';
import { isRetryableAiError, retryDelayMs } from './gemini.adapter.js';

/**
 * Groq's API is OpenAI-compatible (chat.completions, tool calling, JSON mode),
 * so this adapter's job is almost entirely translation: Gemini-shaped
 * `contents`/`tools`/`systemInstruction` in, OpenAI-shaped `messages`/`tools`
 * out, and the reverse on the way back. This lets the agent engine (and
 * ai.gateway.js) stay provider-agnostic — it is written once against the
 * Gemini shape and never has to know which provider actually served a call.
 *
 * Scope: only the text/tool-calling paths used by the agent loop
 * (generateWithTools, generateText, generateStructuredOutput) are implemented
 * here. generateText and generateStructuredOutput also accept images
 * (`options.inlineParts`), which they send to GROQ_VISION_MODEL. Embeddings, audio transcription and TTS always stay on Gemini — see
 * ai.gateway.js — because Groq's free tier does not offer a drop-in
 * equivalent for those.
 */

const RETRY_ATTEMPTS = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getGroqApiKey() {
  const apiKey = process.env.GROQ_API_KEY || env.GROQ_API_KEY;
  if (!apiKey) {
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      'Groq API key is not configured on the server. Set GROQ_API_KEY (and AI_PROVIDER=groq) in Settings > Secrets.'
    );
  }
  return apiKey;
}

/**
 * Groq's free tier is token-per-minute limited, not request-rate limited, so
 * a 429 names exactly how long the caller must wait before the TPM window
 * clears -- e.g. "Please try again in 8.25s" or, for a near-miss, "Please try
 * again in 269.999999ms" -- and that can be well past gemini.adapter.js's
 * generic exponential backoff (max ~2.4s across 3 attempts), which just
 * re-hits the same still-full window every time and burns all retries
 * without ever succeeding. Honor Groq's own number when it gives one; fall
 * back to the generic backoff for errors that don't.
 *
 * Groq reports this in EITHER unit depending on how close the window is to
 * clearing — ms for a sub-second wait, s otherwise. The unit suffix must be
 * checked for "ms" before "s", since "ms" itself ends in "s" and would
 * otherwise be misread as seconds (269.999999ms parsed as 269999.999ms
 * instead of ~270ms), making every near-miss retry wait 1000x longer than
 * it needed to.
 */
export function groqRetryAfterMs(err) {
  const msg = String(err?.message ?? '');
  const msMatch = /try again in\s*([\d.]+)\s*ms/i.exec(msg);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    return Number.isFinite(ms) ? Math.ceil(ms) + 250 : null;
  }
  const sMatch = /try again in\s*([\d.]+)\s*s\b/i.exec(msg);
  if (sMatch) {
    const seconds = Number(sMatch[1]);
    return Number.isFinite(seconds) ? Math.ceil(seconds * 1000) + 250 : null;
  }
  return null;
}

async function withRetry(operation, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === RETRY_ATTEMPTS || !isRetryableAiError(err)) throw err;
      // A long "try again in" is a used-up limit: fail now so the other provider can answer.
      if ((groqRetryAfterMs(err) ?? 0) > 5000) throw err;
      const wait = groqRetryAfterMs(err) ?? retryDelayMs(attempt);
      logger.warn('Groq call failed, retrying', {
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

async function callGroq(body, { timeoutMs, requestId } = {}) {
  const apiKey = getGroqApiKey();
  const controller = timeoutMs ? new AbortController() : null;
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const res = await fetch(`${env.GROQ_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const err = new Error(`Groq API ${res.status}: ${errText || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new AppError(504, ERROR_CODES.AI_PROVIDER_ERROR, 'Model turn timed out', { requestId });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The user message for a request that carries files. Groq's vision models take
 * images the OpenAI way — an `image_url` part holding a base64 data URL next to
 * the text part — and take nothing else: a PDF or any other non-image part is
 * refused here, by name, rather than silently dropped. Dropping it is what made
 * a text-only model answer an image upload with "please share the file".
 */
function userContentWithFiles(input, inlineParts) {
  const unsupported = inlineParts.find((p) => !String(p.mimeType || '').startsWith('image/'));
  if (unsupported) {
    throw new AppError(
      422,
      ERROR_CODES.AI_PROVIDER_ERROR,
      `Groq can read images only, not ${unsupported.mimeType || 'this file type'}.`
    );
  }
  return [
    { type: 'text', text: input },
    ...inlineParts.map((p) => ({
      type: 'image_url',
      image_url: { url: `data:${p.mimeType};base64,${p.data}` },
    })),
  ];
}

/** Gemini `contents` (role: user/model/function, parts: text|functionCall|functionResponse)
 *  -> OpenAI `messages` (role: system/user/assistant/tool, with tool_calls/tool_call_id).
 *  Gemini pairs each model functionCall with the function response that follows it, by
 *  position rather than by id — so ids are synthesized here, one per functionCall, reused
 *  on the immediately following functionResponse for the matching tool name. */
function toOpenAiMessages({ contents, systemInstruction }) {
  const messages = [];
  const systemText = (systemInstruction?.parts ?? []).map((p) => p.text ?? '').join('\n').trim();
  if (systemText) messages.push({ role: 'system', content: systemText });

  let callIdSeq = 0;
  const pendingCallIdsByName = [];

  for (const entry of contents ?? []) {
    const parts = entry.parts ?? [];
    if (entry.role === 'function') {
      const fr = parts.find((p) => p.functionResponse)?.functionResponse;
      if (!fr) continue;
      const id = pendingCallIdsByName.shift()?.id ?? `call_${callIdSeq}`;
      messages.push({
        role: 'tool',
        tool_call_id: id,
        content: typeof fr.response?.content === 'string' ? fr.response.content : JSON.stringify(fr.response),
      });
      continue;
    }

    const functionCallParts = parts.filter((p) => p.functionCall);
    if (entry.role === 'model' && functionCallParts.length > 0) {
      const tool_calls = functionCallParts.map((p) => {
        callIdSeq += 1;
        const id = `call_${callIdSeq}`;
        pendingCallIdsByName.push({ id, name: p.functionCall.name });
        return {
          id,
          type: 'function',
          function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
        };
      });
      messages.push({ role: 'assistant', content: null, tool_calls });
      continue;
    }

    const text = parts
      .filter((p) => typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    messages.push({ role: entry.role === 'model' ? 'assistant' : 'user', content: text });
  }

  return messages;
}

/**
 * registry.js's zodToGeminiParameters() produces Gemini's own Schema shape —
 * `type` values are the @google/genai Type enum ("OBJECT", "STRING", ...),
 * which Gemini accepts natively but which is not valid JSON Schema (the spec
 * requires lowercase: "object", "string", ...). Groq validates tool
 * parameters strictly against the real JSON Schema 2020-12 metaschema, so
 * passing Gemini's shape through unconverted makes every tool call fail with
 * "invalid JSON schema for tool ...". This walks the same tree and lowercases
 * every `type`, recursively through properties/items.
 */
const GEMINI_TYPE_TO_JSON_SCHEMA = {
  OBJECT: 'object',
  STRING: 'string',
  NUMBER: 'number',
  INTEGER: 'integer',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  NULL: 'null',
};

/**
 * `requiredKeys` names the properties the PARENT object marks required (if
 * any) -- a property this node represents that is NOT in that list is
 * optional, and the model frequently sends `null` for an optional argument
 * it chooses not to use, rather than omitting the key entirely. Standard
 * JSON Schema's `type: "string"` rejects `null` outright, which is exactly
 * what made Groq reject every call that passed `null` for an unused
 * optional field (e.g. calendar.list's fromIso/toIso). For a required
 * property we keep the strict single type, since there `null` really is
 * invalid input; for an optional one we widen the type to also accept
 * `null` so a deliberate "I'm not using this" passes validation.
 */
function toStandardJsonSchema(node, { optional = false } = {}) {
  if (!node || typeof node !== 'object') return node;
  const out = {};
  if (node.type) {
    const mapped = GEMINI_TYPE_TO_JSON_SCHEMA[node.type] ?? String(node.type).toLowerCase();
    out.type = optional && mapped !== 'null' ? [mapped, 'null'] : mapped;
  }
  if (node.description) out.description = node.description;
  if (Array.isArray(node.enum)) out.enum = node.enum;
  if (node.properties) {
    const requiredKeys = Array.isArray(node.required) ? node.required : [];
    out.properties = {};
    for (const [key, value] of Object.entries(node.properties)) {
      out.properties[key] = toStandardJsonSchema(value, { optional: !requiredKeys.includes(key) });
    }
  }
  if (Array.isArray(node.required)) out.required = node.required;
  if (node.items) out.items = toStandardJsonSchema(node.items);
  return out;
}

function toOpenAiTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: toStandardJsonSchema(t.parameters) },
  }));
}

export const groqAdapter = {
  /** Speech to text with Whisper, through Groq's OpenAI-compatible endpoint. */
  async transcribeAudio(audioBase64, mimeType, options = {}) {
    const start = Date.now();
    const model = process.env.GROQ_TRANSCRIBE_MODEL || 'whisper-large-v3';
    const type = String(mimeType || 'audio/ogg').split(';')[0].trim();
    const extension = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-wav': 'wav', 'audio/wave': 'wav' }[type];

    const form = new FormData();
    form.append('model', model);
    // Groq tells the format from the file name.
    form.append('file', new Blob([Buffer.from(audioBase64, 'base64')], { type }), `audio.${extension || type.split('/')[1]}`);

    if (options.detectLanguage) form.append('response_format', 'verbose_json');
    // ISO 639-1 code; fixes the language instead of letting Whisper guess it.
    if (options.language) form.append('language', options.language);

    const res = await fetch(`${env.GROQ_BASE_URL}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getGroqApiKey()}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Audio transcription failed: Groq API ${res.status} ${detail}`);
    }
    const body = await res.json();
    // Whisper invents words for silence; it says so in no_speech_prob.
    const segments = options.detectLanguage ? body.segments : null;
    const text = segments
      ? segments.filter((s) => !(s.no_speech_prob > 0.6)).map((s) => s.text).join('').trim()
      : (body.text ?? '');
    return {
      output: text,
      language: body.language,
      provider: 'groq',
      model,
      latencyMs: Date.now() - start,
      estimatedTokens: Math.ceil(text.length / 4),
    };
  },

  async generateWithTools({ contents, tools, systemInstruction } = {}, options = {}) {
    const start = Date.now();
    const model = options.model || env.GROQ_MODEL;
    const messages = toOpenAiMessages({ contents, systemInstruction });
    const openAiTools = toOpenAiTools(tools);

    try {
      const call = withRetry('generateWithTools', () =>
        callGroq(
          {
            model,
            messages,
            ...(openAiTools ? { tools: openAiTools, tool_choice: 'auto' } : {}),
          },
          { timeoutMs: options.timeoutMs, requestId: options.requestId }
        )
      );
      const response = await call;
      const message = response.choices?.[0]?.message ?? {};
      const functionCalls = (message.tool_calls ?? []).map((tc) => {
        let args = {};
        try {
          args = JSON.parse(tc.function?.arguments ?? '{}');
        } catch {
          args = {};
        }
        return { name: tc.function?.name, args };
      });
      const text = message.content ?? '';
      const latencyMs = Date.now() - start;
      const totalTokens = response.usage?.total_tokens ?? Math.ceil((JSON.stringify(messages).length + text.length) / 4);

      logger.info('AI gateway generateWithTools completed', {
        provider: 'groq',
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
        finishReason: response.choices?.[0]?.finish_reason ?? null,
        provider: 'groq',
        model,
        latencyMs,
        estimatedTokens: totalTokens,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Groq generateWithTools error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `AI tool-calling generation failed: ${msg}`);
    }
  },

  async generateText(input, options = {}) {
    const start = Date.now();
    const hasFiles = Boolean(options.inlineParts?.length);
    // A request with an image goes to the vision model; the default model is text-only.
    const model = options.model || (hasFiles ? env.GROQ_VISION_MODEL : env.GROQ_MODEL);
    const messages = [];
    if (options.systemInstruction) {
      const sysText = (options.systemInstruction.parts ?? []).map((p) => p.text ?? '').join('\n');
      if (sysText.trim()) messages.push({ role: 'system', content: sysText });
    }
    messages.push({ role: 'user', content: hasFiles ? userContentWithFiles(input, options.inlineParts) : input });

    try {
      const response = await withRetry('generateText', () =>
        callGroq({ model, messages }, { timeoutMs: options.timeoutMs, requestId: options.requestId })
      );
      const text = response.choices?.[0]?.message?.content ?? '';
      const latencyMs = Date.now() - start;
      const estimatedTokens = response.usage?.total_tokens ?? Math.ceil((input.length + text.length) / 4);

      logger.info('AI gateway generateText completed', {
        provider: 'groq',
        model,
        latencyMs,
        estimatedTokens,
        requestId: options.requestId,
      });

      return { output: text, provider: 'groq', model, latencyMs, estimatedTokens };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Groq generateText error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `AI generation failed: ${msg}`);
    }
  },

  async generateStructuredOutput(schema, input, options = {}) {
    const start = Date.now();
    const hasFiles = Boolean(options.inlineParts?.length);
    const model = options.model || (hasFiles ? env.GROQ_VISION_MODEL : env.GROQ_MODEL);
    const schemaHint = `Respond with ONLY valid JSON matching this JSON Schema, no commentary, no markdown fences:\n${JSON.stringify(
      schema
    )}`;
    const messages = [];
    const sysParts = [schemaHint];
    if (options.systemInstruction) {
      sysParts.unshift((options.systemInstruction.parts ?? []).map((p) => p.text ?? '').join('\n'));
    }
    messages.push({ role: 'system', content: sysParts.filter(Boolean).join('\n\n') });
    messages.push({ role: 'user', content: hasFiles ? userContentWithFiles(input, options.inlineParts) : input });

    try {
      const response = await withRetry('generateStructuredOutput', () =>
        callGroq(
          { model, messages, response_format: { type: 'json_object' } },
          { timeoutMs: options.timeoutMs, requestId: options.requestId }
        )
      );
      const rawJson = (response.choices?.[0]?.message?.content ?? '{}').trim();
      const parsed = JSON.parse(rawJson);
      const latencyMs = Date.now() - start;
      const estimatedTokens = response.usage?.total_tokens ?? Math.ceil((input.length + rawJson.length) / 4);

      logger.info('AI gateway generateStructuredOutput completed', {
        provider: 'groq',
        model,
        latencyMs,
        estimatedTokens,
        requestId: options.requestId,
      });

      return { output: parsed, provider: 'groq', model, latencyMs, estimatedTokens };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Groq generateStructuredOutput error', { error: msg, model, requestId: options.requestId });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Structured AI generation failed: ${msg}`);
    }
  },
};
