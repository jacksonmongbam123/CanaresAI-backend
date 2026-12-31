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
import { HOLD_LINE, HOLD_LINE_HI } from '../../utils/phoneDeadline.js';

export const multilingualCalls = () => process.env.CALL_MULTILINGUAL !== 'false';

const HEAR_PROMPT =
  'Write down exactly what is said in this phone audio, in the language spoken and in its own script. ' +
  'Output only those words, with no labels or translation. If nobody speaks, output nothing.';

/** What the caller said and, where the recogniser reports it, in which language. */
export async function hearCaller(recordingUrl, { userId, requestId, callId } = {}) {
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
  return transcribeTurn(audio, 'audio/mpeg', { userId, requestId, callId });
}

const NAMES = {
  en: 'english', hi: 'hindi', kn: 'kannada', ta: 'tamil', te: 'telugu', ml: 'malayalam',
  mr: 'marathi', bn: 'bengali', gu: 'gujarati', pa: 'punjabi', ur: 'urdu', ne: 'nepali',
};
// Whisper often hears spoken Hindi as one of these.
const SOUNDS_LIKE_HINDI = ['ur', 'mr', 'ne', 'pa', 'sd'];
const codeOf = (language) => {
  const said = String(language || '').toLowerCase();
  return Object.keys(NAMES).find((code) => code === said || NAMES[code] === said) ?? said;
};

/** The languages a call may be held in, from CALL_LANGUAGES ("en,hi" unless set). */
export function callLanguages() {
  const asked = String(process.env.CALL_LANGUAGES || '').split(',').map((s) => codeOf(s.trim())).filter((c) => NAMES[c]);
  return asked.length ? asked : ['en', 'hi'];
}
export const languageName = (code) => (NAMES[code] ? NAMES[code][0].toUpperCase() + NAMES[code].slice(1) : code);

/**
 * A call follows the caller's own language unless CALL_REPLY_LANGUAGE pins one
 * (e.g. "hi") for every call once the caller replies.
 */
function replyLanguage() {
  const code = codeOf(process.env.CALL_REPLY_LANGUAGE || 'auto');
  return callLanguages().includes(code) ? code : '';
}

/** The last language each call was held in: the best guess when a turn is misheard. */
const spoken = new Map();
/** Full English sentences heard in a row on a call held in another language. */
const englishRun = new Map();
const ASKS_FOR_ENGLISH = /\benglish\b|अंग्रेज़ी|अंग्रेजी|इंग्लिश/i;
const ASKS_FOR_HINDI = /\bhindi\b|हिंदी|हिन्दी/i;

/**
 * One English sentence in the middle of another language is usually a mixed or
 * misheard turn: the call changes over only when asked to, or on the second in a row.
 */
function settle(callId, language, text) {
  const before = spoken.get(callId);
  if (ASKS_FOR_ENGLISH.test(text) && !ASKS_FOR_HINDI.test(text)) return 'en';
  if (ASKS_FOR_HINDI.test(text) && callLanguages().includes('hi')) return 'hi';
  const set = replyLanguage();
  // Stays with English only for a caller who asked for it.
  if (set) return before === 'en' ? 'en' : set;
  if (language !== 'en' || !before || before === 'en') {
    englishRun.delete(callId);
    return language;
  }
  // "Okay", "yes", "thank you" do not count towards changing over.
  if (text.split(/\s+/).length < 4) return before;
  const run = (englishRun.get(callId) ?? 0) + 1;
  englishRun.set(callId, run);
  return run >= 2 ? 'en' : before;
}
export const callLanguageOf = (callId) => spoken.get(callId) ?? 'en';

// The lines the assistant says without asking the model, so they do not break into English.
const FIXED = {
  hold: { en: HOLD_LINE, hi: HOLD_LINE_HI },
  stillThere: { en: 'Hello, are you still there?', hi: 'हेलो, क्या आप लाइन पर हैं?' },
  goodbye: { en: 'Goodbye.', hi: 'धन्यवाद, नमस्ते।' },
  sayAgain: { en: 'Sorry, could you say that again?', hi: 'माफ़ कीजिए, क्या आप दोबारा बोलेंगे?' },
  cannotContinue: {
    en: 'Sorry, I cannot continue right now. Please call again a little later. Goodbye.',
    hi: 'माफ़ कीजिए, मैं अभी बात जारी नहीं रख सकती। कृपया थोड़ी देर बाद कॉल करें। नमस्ते।',
  },
  turnLimit: {
    en: 'I have taken down everything so far and someone will call you back. Goodbye.',
    hi: 'मैंने आपकी सारी बात नोट कर ली है, आपको वापस कॉल किया जाएगा। नमस्ते।',
  },
  closing: {
    en: 'Thanks for calling. Someone will follow up shortly. Goodbye.',
    hi: 'कॉल करने के लिए धन्यवाद। आपसे जल्द संपर्क किया जाएगा। नमस्ते।',
  },
};
export const fixedLine = (key, callId) => FIXED[key][callLanguageOf(callId)] ?? FIXED[key].en;
function remember(callId, language) {
  if (!callId) return;
  if (!spoken.has(callId)) {
    setTimeout(() => {
      spoken.delete(callId);
      englishRun.delete(callId);
    }, 60 * 60_000).unref();
  }
  spoken.set(callId, language);
}

/** The language of words Twilio wrote down itself, which arrive with no language named. */
export function noteSpoken(callId, text) {
  const language = settle(callId, isDevanagari(text) ? 'hi' : 'en', text);
  remember(callId, language);
  return NAMES[language] || '';
}

export async function transcribeTurn(audio, mimeType, { userId, requestId, callId } = {}) {
  const base64 = audio.toString('base64');
  const allowed = callLanguages();
  try {
    let res = await groqAdapter.transcribeAudio(base64, mimeType, { detectLanguage: true });
    let language = codeOf(res.language);
    if (res.output && !allowed.includes(language)) {
      // A short phone clip is easily mistaken for another language: hear it again in one we speak.
      const usual = spoken.get(callId) ?? allowed[0];
      language = allowed.includes('hi') && SOUNDS_LIKE_HINDI.includes(language) ? 'hi' : usual;
      res = await groqAdapter.transcribeAudio(base64, mimeType, { detectLanguage: true, language });
    }
    const text = String(res.output || '').trim();
    if (text) {
      language = settle(callId, language, text);
      remember(callId, language);
    }
    return { text, language: NAMES[language] || '' };
  } catch (err) {
    logger.warn('Whisper could not transcribe a call turn; trying the next provider', { error: err.message });
    const res = await aiGateway.transcribeAudio(
      { base64, mimeType },
      {
        userId,
        requestId,
        operation: 'callConversation.hear',
        prompt: `${HEAR_PROMPT} The speaker is using ${allowed.map(languageName).join(' or ')}.`,
      }
    );
    const text = String(res.output || '').trim();
    if (text && replyLanguage() && !spoken.has(callId)) remember(callId, replyLanguage());
    return { text, language: NAMES[spoken.get(callId)] || '' };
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
