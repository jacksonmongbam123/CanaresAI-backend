/**
 * Live audio for calls forwarded to the Plivo number. The recording path waits
 * for Plivo to close and serve a file after two seconds of silence; here the
 * audio arrives as it is spoken, so the reply starts much sooner.
 * On only with CALL_STREAMING=true. If the socket cannot be used, the XML after
 * <Stream> carries the call on with the recording path.
 */
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { env } from '../../config/env.js';
import { callConversationService } from '../modules/calls/services/callConversation.service.js';
import { CallRepository } from '../modules/calls/calls.repository.js';
import { fixedLine, pcmToWav, transcribeTurn } from '../services/telephony/callSpeech.js';
import { koyalEnabled, koyalWav } from '../services/telephony/koyal.js';
import { createSpeechDetector, mulawToPcm, pcmToMulaw } from '../services/telephony/voiceActivity.js';
import { logger } from '../utils/logger.js';

export const STREAM_PATH = '/ws/telephony/plivo';
export const streamingCalls = () => process.env.CALL_STREAMING === 'true' && koyalEnabled();

// How long the caller must talk over the assistant to stop it: a short "hi" is enough.
const BARGE_IN_MS = 200;
export const streamLimits = { noInputMs: 8_000 };

const token = (callUuid) => crypto.createHmac('sha256', env.PLIVO_AUTH_TOKEN || '').update(`stream:${callUuid}`).digest('hex');

/** What the XML after <Stream> should do once the socket closes, per call. */
const endings = new Map();
function setEnding(callUuid, ending) {
  endings.set(callUuid, ending);
  setTimeout(() => endings.delete(callUuid), 10 * 60_000).unref();
}
export const takeEnding = (callUuid) => {
  const ending = endings.get(callUuid);
  endings.delete(callUuid);
  return ending;
};

/** Greetings waiting to be spoken over the stream, where the caller can talk over them. */
const greetings = new Map();
export const takeGreeting = (callUuid) => {
  const greeting = greetings.get(callUuid);
  greetings.delete(callUuid);
  return greeting;
};
const unescapeXml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Puts <Stream> in front of the first "record a reply" step, which stays as the fallback. */
export function withStream(xml, requestUrl, callUuid) {
  const listening = /<Record action="[^"]*"[^>]*\/>\s*<Redirect method="POST">[^<]*<\/Redirect>/;
  if (!listening.test(xml)) return xml;
  const socket = new URL(STREAM_PATH, requestUrl);
  socket.protocol = 'wss:';
  socket.search = `?call=${encodeURIComponent(callUuid)}&amp;t=${token(callUuid)}`;
  const after = new URL('/api/v1/webhooks/plivo/stream-ended', requestUrl);
  const start = xml.search(listening);
  const spoken = /<Speak\b[^>]*>([\s\S]*?)<\/Speak>\s*/g;
  const greeting = [...xml.slice(0, start).matchAll(spoken)].map((m) => unescapeXml(m[1]).trim()).join(' ');
  if (greeting) {
    greetings.set(callUuid, greeting);
    setTimeout(() => greetings.delete(callUuid), 10 * 60_000).unref();
    // Made now, so it is ready when the stream opens.
    sentences(greeting).forEach((line) => koyalWav(line).catch(() => {}));
  }
  return (xml.slice(0, start).replace(spoken, '') + xml.slice(start)).replace(
    listening,
    `<Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000">${socket}</Stream>\n  <Redirect method="POST">${after}</Redirect>`
  );
}

const sentences = (text) => text.match(/[^.!?।]+(?:[.!?।]+(?=\s|$)|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [text];

/** A WAV from Koyal (8 kHz, 16-bit mono) as the bytes a phone line carries. */
function wavToMulaw(wav) {
  const data = wav.indexOf('data');
  return pcmToMulaw(wav.subarray(data < 0 ? 44 : data + 8));
}

async function hangUp(callUuid) {
  const res = await fetch(`https://api.plivo.com/v1/Account/${env.PLIVO_AUTH_ID}/Call/${encodeURIComponent(callUuid)}/`, {
    method: 'DELETE',
    headers: { Authorization: `Basic ${Buffer.from(`${env.PLIVO_AUTH_ID}:${env.PLIVO_AUTH_TOKEN}`).toString('base64')}` },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) logger.warn('Plivo did not end a streamed call', { status: res.status });
}

export function handleStream(ws, callUuid, { end = hangUp } = {}) {
  let streamId = null;
  let call = null;
  let playingUntil = 0;
  let quietTimer = null;
  let closing = false;
  let missed = 0;
  let turns = Promise.resolve();
  let interruptions = 0;
  let saying = false;
  let greeting = false; // the greeting is being made or heard
  let missedGreeting = false;

  const send = (message) => ws.readyState === 1 && ws.send(JSON.stringify(message));

  const waitForCaller = () => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      if (detector.talking || closing) return;
      missed += 1;
      const last = missed > 1;
      turns = turns.then(() => say(fixedLine(last ? 'goodbye' : 'stillThere', callUuid), last));
    }, Math.max(0, playingUntil - Date.now()) + streamLimits.noInputMs);
    quietTimer.unref?.();
  };

  /** Speaks a line a sentence at a time, so the first is heard while the rest are made. */
  async function say(line, thenHangUp = false) {
    const clips = sentences(line).map((s) => koyalWav(s).then(wavToMulaw));
    clips.forEach((clip) => clip.catch(() => {}));
    let firstSoundAt = 0;
    const heardBefore = interruptions;
    saying = true;
    try {
      for (const clip of clips) {
        const audio = await clip;
        // The caller has started talking: the rest of the line is dropped.
        if (interruptions !== heardBefore) break;
        firstSoundAt ||= Date.now();
        send({
          event: 'playAudio',
          media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload: audio.toString('base64') },
        });
        playingUntil = Math.max(playingUntil, Date.now()) + audio.length / 8;
      }
    } catch (err) {
      // No generated voice: let Plivo's own voice say it and go on by recording.
      logger.warn('Could not voice a streamed reply', { error: err.message });
      closing = true;
      setEnding(callUuid, { line, hangUp: thenHangUp });
      ws.close();
      return 0;
    } finally {
      saying = false;
    }
    if (thenHangUp) {
      closing = true;
      setEnding(callUuid, { hangUp: true });
      setTimeout(() => {
        end(callUuid)
          .catch((err) => logger.warn('Could not end a streamed call', { error: err.message }))
          .finally(() => ws.close());
      }, Math.max(0, playingUntil - Date.now()) + 400);
    } else waitForCaller();
    return firstSoundAt;
  }

  async function answer(mulaw) {
    if (closing || !call) return;
    const started = Date.now();
    const heard = await transcribeTurn(pcmToWav(mulawToPcm(mulaw), 8000), 'audio/wav', { userId: call.userId, callId: callUuid });
    if (!heard.text) return waitForCaller();
    missed = 0;
    const heardAt = Date.now();
    // Read again: the turns so far and the status are on the record.
    const current = (await CallRepository.findOne({ providerCallId: callUuid })) ?? call;
    const outcome = await callConversationService.processSpeech(current, heard.text, `stream-${callUuid}`, {
      spokenLanguage: heard.language || 'unknown',
      missedGreeting,
      onAssistantUnavailable: () => 'unavailable',
    });
    missedGreeting = false;
    const unavailable = Boolean(outcome.fallbackTwiml);
    const reply = unavailable ? fixedLine('cannotContinue', callUuid) : outcome.reply;
    const repliedAt = Date.now();
    const firstSoundAt = await say(reply, unavailable || Boolean(outcome.endCall || outcome.turnLimitReached));
    logger.info('Call turn timing', {
      step: 'stream',
      hearMs: heardAt - started,
      replyMs: repliedAt - heardAt,
      voiceMs: firstSoundAt ? firstSoundAt - repliedAt : null,
    });
  }

  const detector = createSpeechDetector({
    silenceMs: Number(process.env.CALL_STREAM_SILENCE_MS) || 700,
    onStart: () => clearTimeout(quietTimer),
    onSpeaking: (ms) => {
      if (!closing && ms >= BARGE_IN_MS && (saying || playingUntil > Date.now())) {
        missedGreeting ||= greeting;
        greeting = false;
        interruptions += 1;
        saying = false;
        send({ event: 'clearAudio', streamId });
        playingUntil = 0;
      }
    },
    onUtterance: (audio) => {
      turns = turns
        .then(() => answer(audio))
        .catch((err) => {
          logger.error('Streamed call turn failed', { error: err.message });
          return say(fixedLine('sayAgain', callUuid));
        });
    },
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.event === 'start') {
      streamId = msg.start?.streamId ?? msg.streamId ?? null;
      turns = turns.then(async () => {
        call = await CallRepository.findOne({ providerCallId: callUuid });
        if (!call) return ws.close();
        const hello = takeGreeting(callUuid);
        if (!hello) return waitForCaller();
        greeting = true;
        // Not awaited: what the caller says meanwhile is answered without waiting for the greeting.
        void say(hello).then(() => {
          setTimeout(() => (greeting = false), Math.max(0, playingUntil - Date.now())).unref();
        });
      });
    } else if (msg.event === 'media' && msg.media?.payload) {
      detector.push(Buffer.from(msg.media.payload, 'base64'));
    }
  });
  ws.on('close', () => clearTimeout(quietTimer));
  ws.on('error', (err) => logger.warn('Call audio socket error', { error: err.message }));
}

export function initPlivoStreamServer() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  return {
    upgrade(req, socket, head) {
      const url = new URL(req.url, 'http://localhost');
      const callUuid = url.searchParams.get('call') || '';
      const given = Buffer.from(url.searchParams.get('t') || '');
      const expected = Buffer.from(token(callUuid));
      if (!env.PLIVO_AUTH_TOKEN || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => handleStream(ws, callUuid));
    },
  };
}
