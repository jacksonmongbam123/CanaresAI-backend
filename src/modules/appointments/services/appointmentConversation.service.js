import { Type } from '@google/genai';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
import { telephonyAdapter } from '../../../services/telephony/telephony.adapter.js';
import { logger } from '../../../utils/logger.js';
import { alreadyHeld, HOLD_LINE, SlowReplyError, withinPhoneDeadline } from '../../../utils/phoneDeadline.js';
import { CallEventRepository, CallRepository, CallTranscriptRepository } from '../../calls/calls.repository.js';
import { appointmentsService } from './appointments.service.js';

/**
 * The outbound counterpart of callConversation.service.js. That engine answers
 * a call (greet, then react to whatever the caller wants). This one placed the
 * call and has a goal of its own: get a concrete appointment slot, or find out
 * plainly that none is available, then hang up.
 *
 * Always runs on Twilio <Gather>, whatever the user's voiceEngine setting is:
 * the Conversation Relay bridge (sockets/relay.ws.js) only knows the general
 * assistant's script.
 */
export const MAX_CLINIC_TURNS = 10;
export const MAX_NO_INPUT = 2;

const NO_INPUT_PROMPTS = [
  'Sorry, I did not catch that. Could you say that again?',
  'I still cannot hear you. Do you have any appointment available?',
];

const turnSchema = {
  type: Type.OBJECT,
  properties: {
    reply: { type: Type.STRING, description: 'What to say out loud next. At most two short sentences.' },
    endCall: { type: Type.BOOLEAN, description: 'True only when the call is finished and reply is a closing line.' },
    outcome: {
      type: Type.STRING,
      description:
        '"continuing" while still talking, "booked" once the clinic has confirmed one specific slot, "declined" if they cannot offer anything suitable.',
    },
    confirmedAtUtc: {
      type: Type.STRING,
      description:
        'ISO 8601 UTC datetime of the confirmed slot, only when outcome is "booked", worked out from what the clinic said and the current date/time in the prompt. Otherwise an empty string.',
    },
    outcomeNotes: {
      type: Type.STRING,
      description:
        'One plain line for the person who asked for this call, e.g. "Booked for Thursday 2 pm with Dr. Mehta" or "No slots this week; they suggested calling back on Monday".',
    },
    stillToAsk: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Items from the "find out" list that have NOT yet been asked aloud on this call, counting your reply. Empty when all have been asked.',
    },
    clinicEnding: { type: Type.BOOLEAN, description: 'True if the clinic is saying goodbye, refusing to talk further, or has hung up.' },
  },
  required: ['reply', 'endCall', 'outcome', 'confirmedAtUtc', 'outcomeNotes', 'stillToAsk', 'clinicEnding'],
};

function systemInstruction(appointment) {
  const who = appointment.requesterName || 'a client';
  return [
    `You are an AI assistant on an outbound phone call you placed to ${appointment.clinicName}, on behalf of ${who}, to book an appointment.`,
    '',
    'How to speak:',
    '- Your words are read aloud over a phone line. Reply in one to three short sentences.',
    '- Plain spoken words: English, unless the person you are talking to speaks Hindi. No lists, no markdown, no emoji, no URLs.',
    '- Have a two-way conversation, not a questionnaire. First respond to what they just said: answer their question, or acknowledge their answer in a few words. Only then ask your next thing.',
    '- Ask one thing at a time, then wait for the answer.',
    '- If they ask something about the booking, such as the name, the reason or another day, answer from what you know here before going on.',
    '- If an answer is vague or partial (for example "around five hundred" or "depends"), ask one short follow-up for the exact figure or what it depends on.',
    '- If asked, say plainly that you are an AI assistant calling for ' + who + '.',
    '',
    `What you are booking: ${appointment.serviceType}.`,
    appointment.preferredWindow ? `Preferred time: ${appointment.preferredWindow}.` : 'No preferred time was given: take the earliest reasonable slot.',
    appointment.notes ? `Extra detail from ${who}: ${appointment.notes}.` : '',
    `The booking is in the name of ${who}.`,
    ...(appointment.questions?.length
      ? ['', 'Find out list (every item must be asked before the call ends):', ...appointment.questions.map((q, i) => `${i + 1}. ${q}`)]
      : []),
    '',
    'Your goal:',
    '- Agree a slot that fits the preferred time, and repeat the day and time back once to confirm it.',
    appointment.questions?.length || appointment.notes
      ? `- Get every detail ${who} wants to know. A confirmed slot does not finish the call: keep going until each one has been asked. For fees, ask for each charge separately (consultation, the procedure, anything extra such as X-ray or tax) and the total.`
      : '',
    '- Put the slot and every answer, with exact figures as said, in outcomeNotes. Say which items they did not answer. Never fill a gap with your own estimate.',
    '- End with outcome "booked" once a slot is confirmed and nothing is left to ask, or "declined" if nothing suitable is available.',
    '',
    'Rules:',
    '- Never say a slot is booked unless the clinic said so on this call. Never invent a time.',
    '- You do not know anything about ' + who + ' beyond what is written here. If the clinic needs',
    '  a detail you do not have (date of birth, insurance, payment), say they will call back with it',
    '  and end the call with outcome "declined" and that detail in outcomeNotes.',
    '- Set endCall true only when the goal above is finished, on a clear no, or when the clinic says goodbye.',
  ]
    .filter(Boolean)
    .join('\n');
}

function openingLine(appointment) {
  const who = appointment.requesterName || 'a client';
  const when = appointment.preferredWindow ? `, ideally ${appointment.preferredWindow}` : '';
  const also = appointment.questions?.length ? ` I also need to check ${appointment.questions.join(', and ')}.` : '';
  return `Hello, I am an AI assistant calling on behalf of ${who}. I would like to book ${appointment.serviceType}${when}.${also} Could you help me with that?`;
}

function flatten(turns) {
  return turns.map((t) => `${t.speaker === 'caller' ? 'Clinic' : 'Assistant'}: ${t.text}`).join('\n');
}

async function loadTranscript(call) {
  const callId = String(call._id);
  const existing = await CallTranscriptRepository.findOne({ callId });
  if (existing) return existing;
  const created = await CallTranscriptRepository.create({
    userId: call.userId,
    callId,
    language: 'en',
    rawText: '',
    cleanedText: '',
    turns: [],
  });
  // Linked up front, so the transcript is reachable from the call record even
  // when the clinic hangs up before the conversation reaches an outcome.
  await CallRepository.updateOne({ _id: call._id }, { transcriptId: String(created._id) });
  return created;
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

function gatherUrl(requestUrl, noInput = 0) {
  const url = new URL('/api/v1/webhooks/telephony/gather', requestUrl);
  if (noInput > 0) url.searchParams.set('noinput', String(noInput));
  return url.toString();
}

export const appointmentConversationService = {
  /** The first thing the clinic hears once it picks up: why we are calling. */
  async buildOpeningTwiml(call, requestUrl) {
    const appointment = await appointmentsService.findForCall(call);
    if (!appointment) {
      return telephonyAdapter.buildSayAndHangupTwiml('Sorry, this call was placed in error. Goodbye.');
    }
    const opening = openingLine(appointment);
    await appendTurns(await loadTranscript(call), [{ speaker: 'assistant', text: opening, timestampSeconds: 0 }]);
    return telephonyAdapter.buildGatherTwiml({
      prompt: opening,
      actionUrl: gatherUrl(requestUrl, 0),
      noInputUrl: gatherUrl(requestUrl, 1),
    });
  },

  /** One turn. Always resolves to TwiML, like callConversationService.handleTurn. */
  async handleTurn({ call, url, payload, requestId }) {
    const speech = String(payload.SpeechResult || '').trim();
    const inHindi = payload.SpokenLanguage === 'hindi';
    // Set when the reply was recorded and its language detected (see twilioListen.js).
    const spokenLanguage = String(payload.SpokenLanguage || '');
    const noInput = Number(new URL(url).searchParams.get('noinput') || 0);

    const appointment = await appointmentsService.findForCall(call);
    if (!appointment) {
      return telephonyAdapter.buildSayAndHangupTwiml('Sorry, this call was placed in error. Goodbye.');
    }

    if (!speech) {
      if (noInput > MAX_NO_INPUT) {
        await appointmentsService.recordOutcome(appointment, {
          status: 'failed',
          outcomeNotes: `${appointment.clinicName} picked up but nobody could be heard. Nothing was booked.`,
        });
        return telephonyAdapter.buildSayAndHangupTwiml('Sorry, I cannot hear you. We will try again later. Goodbye.');
      }
      return telephonyAdapter.buildGatherTwiml({
        prompt: NO_INPUT_PROMPTS[Math.min(noInput, NO_INPUT_PROMPTS.length) - 1] ?? NO_INPUT_PROMPTS[0],
        actionUrl: gatherUrl(url, 0),
        noInputUrl: gatherUrl(url, noInput + 1),
      });
    }

    let transcript = await loadTranscript(call);
    transcript = await appendTurns(transcript, [{ speaker: 'caller', text: speech, timestampSeconds: 0 }]);

    const clinicTurns = (transcript.turns ?? []).filter((t) => t.speaker === 'caller').length;
    if (clinicTurns >= MAX_CLINIC_TURNS) {
      await appointmentsService.recordOutcome(appointment, {
        status: 'failed',
        outcomeNotes: `The call to ${appointment.clinicName} ran long without agreeing a slot. Nothing was booked.`,
      });
      return telephonyAdapter.buildSayAndHangupTwiml('Thank you for your time. We will follow up another way. Goodbye.');
    }

    const askModel = async () => {
      const res = await aiGateway.generateStructuredOutput(
        turnSchema,
        [
          `Conversation so far:\n${flatten(transcript.turns ?? [])}`,
          `Current date and time (UTC): ${new Date().toISOString()}`,
          'Give the next thing to say.',
          inHindi ? 'The person just spoke Hindi: write "reply" in Hindi, in Devanagari script.' : 'Write "reply" in English.',
        ].join('\n\n'),
        {
          userId: call.userId,
          requestId,
          systemInstruction: systemInstruction(appointment),
          thinkingLevel: 'LOW',
        live: true,
          operation: 'appointmentConversation.turn',
        }
      );
      return res.output;
    };

    let turn;
    try {
      turn = await withinPhoneDeadline(askModel());
      // The model tends to hang up the moment a slot is agreed. If the clinic is
      // still on the line and something is unasked, ask it (without a second model
      // call, which would not fit inside Twilio's time limit).
      const unasked = appointment.questions?.length ? (turn.stillToAsk ?? []) : [];
      if (turn.endCall && unasked.length && !turn.clinicEnding && turn.outcome !== 'declined') {
        turn = { ...turn, reply: `Thank you. Before I go, could you also tell me ${unasked.join(' and ')}?`, endCall: false };
      }
    } catch (err) {
      if (err instanceof SlowReplyError && !alreadyHeld(transcript.turns)) {
        await appendTurns(transcript, [{ speaker: 'assistant', text: HOLD_LINE, timestampSeconds: 0 }]);
        return telephonyAdapter.buildGatherTwiml({
          prompt: HOLD_LINE,
          actionUrl: gatherUrl(url, 0),
          noInputUrl: gatherUrl(url, 1),
        });
      }
      logger.error('Appointment conversation turn failed', {
        callId: String(call._id),
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      await appointmentsService.recordOutcome(appointment, {
        status: 'failed',
        outcomeNotes: `The call to ${appointment.clinicName} was cut short by a technical problem. Nothing was booked.`,
      });
      return telephonyAdapter.buildSayAndHangupTwiml(
        'Sorry, I am having trouble continuing this call. We will follow up later. Thank you, goodbye.'
      );
    }

    const reply = String(turn.reply || '').trim() || 'Thank you. Goodbye.';
    await appendTurns(transcript, [{ speaker: 'assistant', text: reply, timestampSeconds: 0 }]);
    await CallEventRepository.create({
      userId: call.userId,
      callId: String(call._id),
      eventType: 'conversation.turn',
      payload: { speech, reply, outcome: turn.outcome, endCall: turn.endCall },
      occurredAt: new Date().toISOString(),
    });

    if (turn.endCall) {
      // A slot only counts as booked with a time attached; "booked" with no
      // usable time is reported as it is, in words, rather than as a booking.
      const booked = turn.outcome === 'booked' && !Number.isNaN(new Date(turn.confirmedAtUtc).getTime());
      await appointmentsService.recordOutcome(appointment, {
        status: booked ? 'booked' : turn.outcome === 'declined' ? 'declined' : 'failed',
        confirmedAtUtc: booked ? turn.confirmedAtUtc : null,
        outcomeNotes: String(turn.outcomeNotes || '').trim() || null,
      });
      return telephonyAdapter.buildSayAndHangupTwiml(reply);
    }

    await CallRepository.updateOne({ _id: call._id }, { status: 'in_progress' });
    return telephonyAdapter.buildGatherTwiml({
      prompt: reply,
      actionUrl: gatherUrl(url, 0),
      noInputUrl: gatherUrl(url, 1),
    });
  },
};
