import { Type } from '@google/genai';
import { env } from '../../../../config/env.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { sendOwnerWhatsapp } from '../../../services/whatsapp/self-notify.js';
import { QUEUES } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
import { callLanguageOf, callLanguages, fixedLine, isDevanagari, languageName } from '../../../services/telephony/callSpeech.js';
import { telephonyAdapter } from '../../../services/telephony/telephony.adapter.js';
import { logger } from '../../../utils/logger.js';
import { alreadyHeld, SlowReplyError, withinPhoneDeadline } from '../../../utils/phoneDeadline.js';
import {
  CallKnowledgeBaseRepository,
  CallSettingsRepository,
} from '../../call-assistant/callAssistant.repository.js';
import { CallEventRepository, CallRepository, CallTranscriptRepository } from '../calls.repository.js';
import { relayToken } from '../../../services/telephony/relayToken.js';

/**
 * Hard stops for a single call. Each caller turn costs one model call, so an
 * unbounded loop is both a cost problem and a way for a stuck caller to hold
 * the line open forever.
 */
export const MAX_CALLER_TURNS = 12;
export const MAX_NO_INPUT = 2;

const NO_INPUT_PROMPTS = [
  'Sorry, I did not catch that. Could you say it again?',
  'I still cannot hear you. Please say how I can help.',
];
const FALLBACK_LINE =
  'Sorry, I am unable to continue right now. Please leave your name, number and message after the tone.';

const turnSchema = {
  type: Type.OBJECT,
  properties: {
    reply: { type: Type.STRING, description: 'What to say out loud next. At most two short sentences.' },
    endCall: { type: Type.BOOLEAN, description: 'True only when the call is finished and reply is a closing line.' },
    intent: { type: Type.STRING, description: 'Short snake_case intent for the call so far.' },
    callerName: { type: Type.STRING, description: "Caller's name if given, else empty string." },
    callbackNumber: { type: Type.STRING, description: 'Callback number if given, else empty string.' },
    topic: { type: Type.STRING, description: 'One line summary of what the caller wants.' },
    urgent: { type: Type.BOOLEAN, description: 'True only if this cannot wait.' },
  },
  required: ['reply', 'endCall', 'intent', 'callerName', 'callbackNumber', 'topic', 'urgent'],
};

const SYSTEM_INSTRUCTION = [
  'You are a voice assistant answering an inbound phone call on behalf of a business.',
  '',
  'How to speak:',
  '- Your words are read aloud over a phone line. Reply in at most two short sentences.',
  '- Plain spoken language, in the language the request names; English only if it names none. No lists, no markdown, no emoji, no URLs, no email addresses.',
  '- Read numbers out in a way that sounds natural when spoken.',
  '',
  'What you may say:',
  '- Answer only from the knowledge base below and from what the caller tells you.',
  '- If you do not know something, say so plainly and offer to take a message. Never guess.',
  '- Never invent prices, lead times, stock levels, discounts or commitments of any kind.',
  '- Never claim to have booked, cancelled, ordered or confirmed anything.',
  '',
  'Your goals, in order:',
  "1. Answer the caller's question.",
  '2. Capture their name and a callback number.',
  '',
  'End the call (set endCall true) when you have answered and captured a name and number, or when the',
  'caller says goodbye, or when they ask for something you cannot do and you have taken a message.',
  'When you end, reply with one short closing sentence.',
].join('\n');

/** Calls to a person's own number that the assistant takes for them (metadata.ownerName). */
const personalInstruction = (owner) =>
  [
    `You are ${owner}'s AI assistant, answering a phone call ${owner} could not take. You have already said you are an AI assistant.`,
    '',
    'How to speak:',
    '- Your words are read aloud over a phone line. Warm, natural and at most two short sentences.',
    '- Plain spoken language, in the language the request names; English only if it names none. No lists, no markdown, no emoji, no URLs.',
    "- The example lines below are in English: say them in the caller's language.",
    '',
    'What to collect, only as much as needed, one question at a time:',
    "- the caller's name if you do not have it, why they are calling, whether it is urgent, and when to call back.",
    '',
    'Before ending, confirm in one line what you will pass on, for example:',
    `"Got it, I'll let ${owner} know Rahul called about the invoice and needs a call back after 4 PM."`,
    '',
    'Special cases:',
    `- Sales, marketing or spam: say "${owner} is not taking sales calls right now. Thanks for calling, goodbye.", set endCall true and intent spam_sales.`,
    `- Asked to put ${owner} on, or frustrated: stay calm, say you cannot connect the call but can mark it urgent and send a message now, and ask what to tell ${owner}.`,
    `- Never give out ${owner}'s location, schedule, meetings, other numbers or any personal detail. Say ${owner} is unavailable and you can ask for a call back.`,
    '- Never promise when the call will be returned, and never invent anything.',
    '',
    'Set urgent true only if the caller says it is urgent or it plainly cannot wait, never for sales or spam.',
    'Answer questions only from the knowledge base and what the caller says.',
  ].join('\n');

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** The greeting for a call taken for a person; a greeting they wrote themselves is kept. */
export function personalGreeting(settings, ownerName, callerName) {
  const custom = String(settings.greetingMessage || '');
  if (custom && !custom.startsWith('Hello, the user is currently unavailable.')) return custom;
  return callerName
    ? `Hi ${firstName(callerName)}, ${ownerName} isn't available right now. This is ${ownerName}'s AI assistant. Would you like to leave a quick message, or is this urgent so I can notify ${ownerName}?`
    : `Hi, you've reached ${ownerName}'s AI assistant. May I ask who's calling and what this is about, so I can let ${ownerName} know?`;
}

/** Transcript rows are the conversation memory; nothing else is kept between turns. */
async function loadTranscript(call) {
  const callId = String(call._id);
  const existing = await CallTranscriptRepository.findOne({ callId });
  if (existing) return existing;
  return CallTranscriptRepository.create({
    userId: call.userId,
    callId,
    language: 'en',
    rawText: '',
    cleanedText: '',
    turns: [],
  });
}

function flatten(turns) {
  return turns.map((t) => `${t.speaker === 'caller' ? 'Caller' : 'Assistant'}: ${t.text}`).join('\n');
}

async function appendTurns(transcript, newTurns) {
  const turns = [...(transcript.turns ?? []), ...newTurns];
  const text = flatten(turns);
  const updated = await CallTranscriptRepository.updateOne(
    { _id: transcript._id },
    { turns, rawText: text, cleanedText: text }
  );
  return updated ?? { ...transcript, turns, rawText: text, cleanedText: text };
}

function countCallerTurns(transcript) {
  return (transcript.turns ?? []).filter((t) => t.speaker === 'caller').length;
}

export const callConversationService = {
  /** URL Twilio posts the recognised speech to, carrying the no-input counter along. */
  gatherUrl(requestUrl, noInput = 0) {
    const url = new URL('/api/v1/webhooks/telephony/gather', requestUrl);
    if (noInput > 0) url.searchParams.set('noinput', String(noInput));
    return url.toString();
  },

  /** First turn: greet, then listen. */
  buildOpeningTwiml(settings, requestUrl) {
    return telephonyAdapter.buildGatherTwiml({
      prompt: settings.greetingMessage,
      actionUrl: this.gatherUrl(requestUrl, 0),
      noInputUrl: this.gatherUrl(requestUrl, 1),
    });
  },

  /** Conversation Relay equivalent of buildOpeningTwiml — hands the call to the WS bridge. */
  buildOpeningRelayTwiml(settings, callSid) {
    return telephonyAdapter.buildConversationRelayTwiml({
      wsUrl: env.TWILIO_RELAY_WS_URL,
      token: relayToken(callSid),
      welcomeGreeting: settings.greetingMessage,
    });
  },

  /**
   * One turn of the conversation. Always resolves to TwiML: a failure here must
   * never reach the caller as Twilio's own error recording.
   */
  async handleTurn({ url, payload, requestId }) {
    const callSid = String(payload.CallSid || '');
    const speech = String(payload.SpeechResult || '').trim();
    const noInput = Number(new URL(url).searchParams.get('noinput') || 0);

    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (!call) {
      logger.warn('Telephony gather for unknown call', { callSid, requestId });
      return telephonyAdapter.buildSayAndHangupTwiml('Sorry, this call could not be matched. Goodbye.');
    }

    // Nothing heard: re-prompt a couple of times, then stop wasting the caller's time.
    if (!speech) {
      // Dead air on a forwarded call is usually a robocall: ask once, then hang up.
      const personal = Boolean(call.metadata?.ownerName);
      if (noInput > (personal ? 1 : MAX_NO_INPUT)) {
        return telephonyAdapter.buildSayAndHangupTwiml(
          personal ? fixedLine('goodbye', callSid) : 'I could not hear you. Please call again from a quieter line. Goodbye.'
        );
      }
      return telephonyAdapter.buildGatherTwiml({
        prompt: personal || callLanguageOf(callSid) === 'hi' ? fixedLine('stillThere', callSid) : NO_INPUT_PROMPTS[Math.min(noInput, NO_INPUT_PROMPTS.length) - 1] ?? NO_INPUT_PROMPTS[0],
        actionUrl: this.gatherUrl(url, 0),
        noInputUrl: this.gatherUrl(url, noInput + 1),
      });
    }

    const outcome = await this.processSpeech(call, speech, requestId, {
      spokenLanguage: payload.SpokenLanguage,
      onAssistantUnavailable: () =>
        telephonyAdapter.buildVoicemailFallbackTwiml(
          FALLBACK_LINE,
          new URL('/api/v1/webhooks/telephony/recording', url).toString()
        ),
    });
    if (outcome.fallbackTwiml) return outcome.fallbackTwiml;

    if (outcome.endCall) {
      return telephonyAdapter.buildSayAndHangupTwiml(outcome.reply);
    }
    if (outcome.turnLimitReached) {
      return telephonyAdapter.buildSayAndHangupTwiml(outcome.reply);
    }

    return telephonyAdapter.buildGatherTwiml({
      prompt: outcome.reply,
      actionUrl: this.gatherUrl(url, 0),
      noInputUrl: this.gatherUrl(url, 1),
    });
  },

  /**
   * Conversation Relay entry point: same turn logic as handleTurn (the AI side
   * is identical), but Twilio has already done the speech-to-text for `speech`
   * and will do the text-to-speech on `reply` itself, so this returns plain
   * text instead of TwiML. Used by src/sockets/relay.ws.js.
   */
  async relayTurn(callSid, speech, requestId) {
    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (!call) {
      logger.warn('Conversation Relay prompt for unknown call', { callSid, requestId });
      return { reply: 'Sorry, this call could not be matched. Goodbye.', endCall: true };
    }
    if (!speech.trim()) {
      return { reply: 'Sorry, I did not catch that. Could you say it again?', endCall: false };
    }

    const outcome = await this.processSpeech(call, speech, requestId, {
      onAssistantUnavailable: () => ({ reply: FALLBACK_LINE, endCall: true }),
    });
    if (outcome.fallbackTwiml) {
      // onAssistantUnavailable above returns a plain object here, not TwiML.
      return outcome.fallbackTwiml;
    }
    return { reply: outcome.reply, endCall: Boolean(outcome.endCall || outcome.turnLimitReached) };
  },

  /**
   * Shared core for both transports: records the caller's turn, asks the
   * model, records the assistant's turn, and closes out the call record when
   * the conversation ends. Returns a transport-neutral outcome; `handleTurn`
   * turns it into TwiML, `relayTurn` returns it as plain text.
   */
  async processSpeech(call, speech, requestId, { onAssistantUnavailable, spokenLanguage, missedGreeting }) {
    let transcript = await loadTranscript(call);
    transcript = await appendTurns(transcript, [
      { speaker: 'caller', text: speech, timestampSeconds: 0 },
    ]);

    // One model call per turn, so the cap is enforced before spending another.
    if (countCallerTurns(transcript) >= MAX_CALLER_TURNS) {
      await this.finish(call, transcript, 'turn_limit_reached', requestId);
      return {
        turnLimitReached: true,
        reply: fixedLine('turnLimit', call.providerCallId),
      };
    }

    let turn;
    try {
      turn = await withinPhoneDeadline(this.askModel(call, transcript, requestId, spokenLanguage, missedGreeting));
    } catch (err) {
      if (err instanceof SlowReplyError && !alreadyHeld(transcript.turns)) {
        logger.warn('Call turn was too slow; asking the caller to repeat', { callId: String(call._id), requestId });
        const hold = fixedLine('hold', call.providerCallId);
        await appendTurns(transcript, [{ speaker: 'assistant', text: hold, timestampSeconds: 0 }]);
        return { endCall: false, reply: hold };
      }
      logger.error('Call conversation turn failed', {
        callId: String(call._id),
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      await this.finish(call, transcript, 'assistant_unavailable', requestId);
      return { fallbackTwiml: onAssistantUnavailable() };
    }

    const reply = String(turn.reply || '').trim() || fixedLine('closing', call.providerCallId);
    transcript = await appendTurns(transcript, [
      { speaker: 'assistant', text: reply, timestampSeconds: 0 },
    ]);

    await CallEventRepository.create({
      userId: call.userId,
      callId: String(call._id),
      eventType: 'conversation.turn',
      payload: { speech, reply, intent: turn.intent, endCall: turn.endCall },
      occurredAt: new Date().toISOString(),
    });

    if (turn.urgent && call.metadata?.ownerName) await this.alertUrgent(call, turn);

    if (turn.endCall) {
      await this.finish(call, transcript, turn.intent, requestId, turn);
      return { endCall: true, reply };
    }

    await CallRepository.updateOne(
      { _id: call._id },
      { status: 'in_progress', callerIntent: turn.intent || call.callerIntent },
    );

    return { endCall: false, reply };
  },

  /** Told at once, not after the call: a notification and a WhatsApp, one of each per call. */
  async alertUrgent(call, turn) {
    const who = turn.callerName || call.metadata?.callerName || call.callerNumber;
    const about = turn.topic || 'no reason given yet';
    try {
      const first = await CallEventRepository.findOne({ callId: String(call._id), eventType: 'call.urgent' });
      if (first) return;
      await CallEventRepository.create({
        userId: call.userId,
        callId: String(call._id),
        eventType: 'call.urgent',
        payload: { who, about },
        occurredAt: new Date().toISOString(),
      });
      await notificationService.dispatch({
        userId: call.userId,
        type: 'call',
        title: `Urgent call from ${who}`,
        body: `${about} (${call.callerNumber})`,
        idempotencyKey: `call-urgent:${call._id}`,
        metadata: { callId: String(call._id) },
      });
      // Not awaited: the caller is waiting for the reply.
      void sendOwnerWhatsapp(String(call.userId), { kind: 'urgent_call', title: `${who}, ${call.callerNumber}: ${about}` });
    } catch (err) {
      logger.warn('Could not send the urgent call alert', { callId: String(call._id), error: err.message });
    }
  },

  async askModel(call, transcript, requestId, spokenLanguage, missedGreeting) {
    const faqs = await CallKnowledgeBaseRepository.findMany({ userId: call.userId, active: true });
    const knowledge =
      faqs.length > 0
        ? faqs.map((f) => `Q: ${f.question}\nA: ${f.answer}`).join('\n\n')
        : 'No knowledge base entries have been configured. You can only take a message.';

    // On a callback the assistant dialled out, so the person on the line is
    // the receiver, and they are owed an explanation rather than a greeting.
    const isCallback = call.purpose === 'missed_call_callback';
    const prompt = [
      `Knowledge base:\n${knowledge}`,
      isCallback
        ? `Context: you placed this call to ${call.receiverNumber} to return a call from them that went unanswered a few minutes ago. Treat them as the caller: find out why they rang and take a message.`
        : call.metadata?.callerName
          ? `The caller is ${call.metadata.callerName}, saved in contacts, calling from ${call.callerNumber}.`
          : call.direction === 'outbound' && call.metadata?.message
          ? `Context: you placed this call to ${call.receiverNumber} to pass on this message from the user you work for, and have already said it: "${call.metadata.message}". Repeat it if asked, take any reply, and end the call once they acknowledge it.`
          : `Caller's number as dialled: ${call.callerNumber}`,
      `Conversation so far:\n${flatten(transcript.turns ?? [])}`,
      spokenLanguage
        ? `The caller's last words were recognised as: ${spokenLanguage}. Reply in ${/^unknown$/i.test(spokenLanguage) ? 'the language they used' : spokenLanguage}, using only ${callLanguages().map(languageName).join(' or ')} and never any other language. Write it in its own script (Hindi in Devanagari). Keep the intent and topic fields in English.`
        : '',
      missedGreeting
        ? 'The caller spoke over your greeting and may not have heard it: start by saying in a few words who you are.'
        : '',
      'Give the next thing to say.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const ask = (text) => aiGateway.generateStructuredOutput(turnSchema, text, {
      userId: call.userId,
      requestId,
      systemInstruction: call.metadata?.ownerName ? personalInstruction(call.metadata.ownerName) : SYSTEM_INSTRUCTION,
      thinkingLevel: 'LOW',
      // The fast model is weak in most Indian languages, so those stay with the usual one.
      live: !spokenLanguage || /^(unknown|en|english|hi|hindi)$/i.test(spokenLanguage),
      operation: 'callConversation.turn',
    });
    let res = await ask(prompt);
    // Checked before it is spoken: a Hindi call never gets an English reply.
    if (/^(hi|hindi)$/i.test(spokenLanguage || '') && !isDevanagari(res.output?.reply || '')) {
      res = await ask(`${prompt}\n\nThe reply must be in Hindi, written in Devanagari script, not in English.`);
    }
    return res.output;
  },

  /**
   * Closes the conversation record. The summary job is keyed on the call so the
   * status webhook firing later cannot produce a second one.
   */
  async finish(call, transcript, intent, requestId, turn = null) {
    await CallRepository.updateOne(
      { _id: call._id },
      {
        status: 'in_progress',
        callerIntent: intent || call.callerIntent,
        transcriptId: String(transcript._id),
      }
    );

    if (turn && (turn.callerName || turn.callbackNumber || turn.topic)) {
      await CallEventRepository.create({
        userId: call.userId,
        callId: String(call._id),
        eventType: 'conversation.captured',
        payload: {
          callerName: turn.callerName || '',
          callbackNumber: turn.callbackNumber || '',
          topic: turn.topic || '',
        },
        occurredAt: new Date().toISOString(),
      });
    }

    await enqueueJob(
      QUEUES.AI_CALL,
      'summarize-call',
      { callId: String(call._id), userId: call.userId, analysisVersion: 1, requestId },
      { jobId: `call-analysis-${String(call._id)}-v1` }
    );
  },
};
