/**
 * Multilingual turns for calls on the Plivo number. Plivo's own recogniser needs
 * the language fixed in advance, so each reply is recorded and transcribed with
 * language detection instead; and since its voices cover few Indian languages,
 * anything but English and Hindi is spoken from generated audio.
 */
import crypto from 'node:crypto';
import { aiGateway } from '../ai/ai.gateway.js';
import { groqAdapter } from '../ai/groq.adapter.js';
import { geminiAdapter } from '../ai/gemini.adapter.js';
import { logger } from '../../utils/logger.js';
import { telephonyAdapter } from './telephony.adapter.js';

export const multilingualCalls = () => process.env.CALL_MULTILINGUAL !== 'false';

const HEAR_PROMPT =
  'Write down exactly what is said in this phone audio, in the language spoken and in its own script. ' +
  'Output only those words, with no labels or translation. If nobody speaks, output nothing.';

/** What the caller said and, where the recogniser reports it, in which language. */
export async function hearCaller(recordingUrl, { userId, requestId } = {}) {
  let audio;
  // Plivo can announce a recording a moment before the file is readable.
  for (let attempt = 1; !audio; attempt += 1) {
    try {
      audio = await telephonyAdapter.downloadRecording(recordingUrl);
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  return transcribeTurn(audio, 'audio/mpeg', { userId, requestId });
}

export async function transcribeTurn(audio, mimeType, { userId, requestId } = {}) {
  const base64 = audio.toString('base64');
  try {
    const res = await groqAdapter.transcribeAudio(base64, mimeType, { detectLanguage: true });
    return { text: String(res.output || '').trim(), language: res.language || '' };
  } catch (err) {
    logger.warn('Whisper could not transcribe a call turn; trying the next provider', { error: err.message });
    const res = await aiGateway.transcribeAudio(
      { base64, mimeType },
      { userId, requestId, operation: 'callConversation.hear', prompt: HEAR_PROMPT }
    );
    return { text: String(res.output || '').trim(), language: '' };
  }
}

/** Plivo's Polly voice reads Latin and Devanagari; other scripts need generated audio. */
const OTHER_SCRIPT = /[\u0600-\u06FF\u0980-\u0DFF\u0E00-\u0E7F\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;
export const needsGeneratedVoice = (text) => OTHER_SCRIPT.test(text);
export const isDevanagari = (text) => /[\u0900-\u097F]/.test(text);

const clips = new Map();
const CLIP_LIFETIME_MS = 5 * 60_000;

/** 16-bit mono PCM, as Gemini returns it, with a WAV header so a phone network can play it. */
export function pcmToWav(pcm, sampleRate = 24_000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Starts generating straight away and returns the id Plivo will fetch it by. */
function keep(audio) {
  const id = crypto.randomBytes(24).toString('hex');
  clips.set(id, audio);
  setTimeout(() => clips.delete(id), CLIP_LIFETIME_MS).unref();
  return id;
}

export const storeClip = (wav) => keep(Promise.resolve(wav));

export function prepareClip(text) {
  const audio = geminiAdapter.synthesizeSpeech(text, process.env.CALL_TTS_VOICE || 'Kore').then((res) => {
    if (!res.output) throw new Error('No audio was generated');
    return pcmToWav(Buffer.from(res.output, 'base64'));
  });
  audio.catch((err) => logger.warn('Could not generate call audio', { error: err.message }));
  return keep(audio);
}

export const getClip = (id) => clips.get(id) ?? null;
