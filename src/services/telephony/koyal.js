/**
 * Plivo's Koyal voice for calls on either provider: each spoken line is
 * generated first and played as audio. A line that cannot be generated keeps
 * its <Speak> or <Say>, so a call never goes quiet because of this.
 */
import { env } from '../../../config/env.js';
import { logger } from '../../utils/logger.js';
import { storeClip } from './callSpeech.js';

export const koyalEnabled = () =>
  Boolean(env.PLIVO_AUTH_ID && env.PLIVO_AUTH_TOKEN) && process.env.PLIVO_HUMAN_VOICE !== 'false';

const api = (path) => `https://api.plivo.com/v1/Account/${env.PLIVO_AUTH_ID}/TTS/${path}`;
const auth = () => `Basic ${Buffer.from(`${env.PLIVO_AUTH_ID}:${env.PLIVO_AUTH_TOKEN}`).toString('base64')}`;

const SCRIPTS = [
  ['kn', /[\u0C80-\u0CFF]/], ['ta', /[\u0B80-\u0BFF]/], ['te', /[\u0C00-\u0C7F]/], ['ml', /[\u0D00-\u0D7F]/],
  ['bn', /[\u0980-\u09FF]/], ['gu', /[\u0A80-\u0AFF]/], ['pa', /[\u0A00-\u0A7F]/], ['or', /[\u0B00-\u0B7F]/],
  ['hi', /[\u0900-\u097F]/],
];
export const languageOf = (text) => SCRIPTS.find(([, script]) => script.test(text))?.[0] ?? 'en';

const PREFERRED = { en: 'prerna', hi: 'meera', kn: 'spoorthi', ta: 'nandhini', te: 'abhiram', mr: 'sanika', bn: 'ishani', gu: 'hiren' };

let voices = null;
async function listVoices() {
  if (voices?.length) return voices;
  const res = await fetch(api('Voices/'), { headers: { Authorization: auth() }, signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`Koyal voice list failed with HTTP ${res.status}`);
  const body = await res.json();
  voices = Array.isArray(body) ? body : (body.voices ?? body.objects ?? body.data ?? []);
  return voices;
}

const speaks = (voice, language) =>
  [voice.languages ?? voice.language ?? []]
    .flat()
    .some((l) => String(l?.code ?? l?.language ?? l).toLowerCase().startsWith(language));

/** The voice asked for in PLIVO_KOYAL_VOICE (name or id) for English and any language it speaks. */
export async function voiceFor(language) {
  const usable = (await listVoices()).filter((v) => speaks(v, language));
  const named = (name) => usable.find((v) => [v.name, v.voice_id].some((x) => String(x || '').toLowerCase() === name));
  const chosen =
    named(String(process.env.PLIVO_KOYAL_VOICE || '').toLowerCase()) ?? named(PREFERRED[language]) ?? usable[0];
  if (!chosen) throw new Error(`Koyal has no voice for "${language}"`);
  return chosen.voice_id ?? chosen.id;
}

const cache = new Map();

export async function koyalWav(text) {
  const voiceId = await voiceFor(languageOf(text));
  const key = `${voiceId}:${text}`;
  if (cache.has(key)) return cache.get(key);
  // Kept as soon as it is asked for, so a line already being made is not made twice.
  if (cache.size >= 100) cache.delete(cache.keys().next().value);
  const audio = synthesize(voiceId, text);
  cache.set(key, audio);
  audio.catch(() => cache.delete(key));
  return audio;
}

async function synthesize(voiceId, text) {
  const res = await fetch(api(''), {
    method: 'POST',
    headers: { Authorization: auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model_id: 'koyal-v1',
      voice_id: voiceId,
      text,
      // 8 kHz is what a phone line carries.
      output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 8000 },
    }),
    signal: AbortSignal.timeout(6_000),
  });
  if (!res.ok) {
    throw new Error(`Koyal failed with HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (!audio.length) throw new Error('Koyal returned no audio');
  return audio;
}

/** One line in the Koyal voice for the app; returns the id its audio is served under for a few minutes. */
export async function speechClip(text) {
  return storeClip(await koyalWav(text));
}

const unescapeXml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Swaps every Plivo <Speak> and Twilio <Say> for generated audio; `otherwise` handles a line that could not be generated. */
export async function withHumanVoice(xml, requestUrl, otherwise = (line) => line) {
  const pattern = /<(Speak|Say)\b[^>]*>([\s\S]*?)<\/\1>/g;
  const lines = [...xml.matchAll(pattern)];
  const replaced = await Promise.all(
    lines.map(async ([line, , inner]) => {
      try {
        const id = storeClip(await koyalWav(unescapeXml(inner)));
        return `<Play>${new URL(`/api/v1/webhooks/plivo/tts/${id}.wav`, requestUrl)}</Play>`;
      } catch (err) {
        logger.warn('Koyal voice unavailable; using the standard voice', { error: err.message });
        return otherwise(line);
      }
    })
  );
  let next = 0;
  return xml.replace(pattern, () => replaced[next++]);
}
