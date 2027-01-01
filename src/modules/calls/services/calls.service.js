import { randomUUID } from 'node:crypto';
import crypto from 'node:crypto';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES, SOCKET_EVENTS } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { telephonyAdapter } from '../../../services/telephony/telephony.adapter.js';
import { twilioRestAdapter } from '../../../services/telephony/twilioRest.adapter.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { emitToUser } from '../../../sockets/events.js';
import { WebhookEventRepository } from '../../admin/admin.repository.js';
import { CallSettingsRepository } from '../../call-assistant/callAssistant.repository.js';
import { callAssistantService } from '../../call-assistant/services/callAssistant.service.js';
import { remindersService } from '../../reminders/services/reminders.service.js';
import { appointmentConversationService } from '../../appointments/services/appointmentConversation.service.js';
import { appointmentsService } from '../../appointments/services/appointments.service.js';
import { assignmentOf, numberFor } from '../../../services/telephony/numbers.js';
import { callConversationService, personalGreeting } from './callConversation.service.js';
import { recordingLink, withRecording } from './recordings.js';
import { decryptSensitiveText } from '../../../utils/crypto.js';
import { phoneLookupCandidates, toDialablePhoneNumber, normalizePhoneNumber, phoneMatchKey } from '../../../utils/phone.js';
import { UserRepository } from '../../auth/auth.repository.js';
import { logger } from '../../../utils/logger.js';
import { plannerService } from '../../planner/planner.service.js';
import { multilingualCalls, noteSpoken } from '../../../services/telephony/callSpeech.js';
import {
  CallContactRepository,
  CallEventRepository,
  CallRepository,
  CallSummaryRepository,
  CallTranscriptRepository,
} from '../calls.repository.js';

const LATEST_SUMMARY = { sort: { analysisVersion: -1 } };

/**
 * The auth token a webhook for this call/number was actually signed with. A
 * Twilio subaccount's webhooks are signed with its own auth token, never the
 * main account's (see subaccountProvisioning.service.js), so this must be
 * resolved before verifyTwilioSignature runs. Returns undefined — falling
 * back to the global TWILIO_AUTH_TOKEN — for a number still on the shared
 * main account (today's single-tenant default).
 */
function decryptTenantToken(settings) {
  return settings?.telephonyAuthTokenEncrypted
    ? decryptSensitiveText(settings.telephonyAuthTokenEncrypted)
    : undefined;
}

async function resolveAuthTokenByCallSid(callSid) {
  if (!callSid) return undefined;
  const call = await CallRepository.findOne({ providerCallId: callSid });
  if (!call) return undefined;
  const settings = await CallSettingsRepository.findOne({ userId: call.userId });
  return decryptTenantToken(settings);
}

function planPrompt(tasks) {
  const list = tasks.length === 1 ? tasks[0] : tasks.map((t, i) => `Task ${i + 1}: ${t}`).join('. ');
  return `This is your 90 day plan for today. ${list.replace(/\.+$/, '')}. Say done when it is finished, or okay to do it later.`;
}

const ORDINALS = [/\b(first|one|1)\b|पहला/, /\b(second|two|2)\b|दूसरा/, /\b(third|three|3)\b|तीसरा/];

/** Ticks off what the person says is done, and gives the closing line in their language. */
async function answerPlanCall(call, payload) {
  const speech = String(payload.SpeechResult || '').toLowerCase();
  const hindi = payload.SpokenLanguage === 'hindi';
  const { planDate, planTasks } = call.metadata;
  const refused = /\b(not|haven'?t|didn'?t|nothing)\b|नहीं/.test(speech);
  const finished = /\b(done|completed|complete|finished)\b|हो गया|कर लिया|कर दिया/.test(speech);
  if (!finished || refused) {
    return hindi ? 'ठीक है, यह आपके प्लानर में बाकी रहेगा। नमस्ते।' : 'Okay, it stays on your planner for today. Goodbye.';
  }
  const named = planTasks.filter((_, i) => ORDINALS[i]?.test(speech));
  for (const task of named.length && !/\b(all|both)\b|सब|दोनों/.test(speech) ? named : planTasks) {
    // Already ticked or edited since the call was placed: nothing to do.
    await plannerService.complete(call.userId, planDate, task).catch(() => {});
  }
  return hindi ? 'बहुत बढ़िया, प्लानर में टिक कर दिया है। नमस्ते।' : 'Well done. I have ticked it off in your planner. Goodbye.';
}

/** One transcript per call: later text (recording transcription, provider callback) replaces earlier text. */
export async function upsertCallTranscript(call, text, turns) {
  const callId = String(call._id);
  const fields = {
    language: 'en',
    rawText: text,
    cleanedText: text,
    turns: turns ?? [{ speaker: 'caller', text, timestampSeconds: 0 }],
  };
  const existing = await CallTranscriptRepository.findOne({ callId });
  const transcript = existing
    ? await CallTranscriptRepository.updateOne({ _id: existing._id }, fields)
    : await CallTranscriptRepository.create({ userId: call.userId, callId, ...fields });
  await CallRepository.updateOne({ _id: call._id }, { transcriptId: String(transcript._id) });
  return transcript;
}

/**
 * Whose call this is, when it reached us because a carrier diverted it rather
 * than because someone dialled the assistant's number: Twilio passes the SIM
 * it was diverted from as ForwardedFrom. Only an account that has confirmed
 * that mobile number AND switched "cover my own number" on is matched — the
 * header alone is not proof of anything. Lets several accounts share one
 * assistant number (env.TWILIO_PHONE_NUMBER) without each needing their own.
 */
async function findSettingsByForwardedFrom(forwardedFrom) {
  for (const candidate of phoneLookupCandidates(forwardedFrom)) {
    const user = await UserRepository.findOne({ phoneNumber: candidate });
    if (!user?.phoneVerified || user.status !== 'active') continue;
    const settings = await CallSettingsRepository.findOne({ userId: String(user._id) });
    if (settings?.personalCallBackupEnabled) return settings;
  }
  return null;
}

/**
 * Carriers often drop ForwardedFrom, above all on international forwarding. On the
 * shared assistant number, if just one account has "cover my own number" on, the
 * call can only be theirs. Accounts that could not have turned it on today (not
 * active, or no confirmed mobile number) do not make that choice ambiguous.
 */
async function findSoleCoveredSettings(calledNumber) {
  if (!calledNumber) return null;
  const assignment = await assignmentOf(calledNumber);
  if (!assignment && ![env.TWILIO_PHONE_NUMBER, env.PLIVO_PHONE_NUMBER].includes(calledNumber)) return null;
  let covered = await CallSettingsRepository.findMany({ personalCallBackupEnabled: true }, { limit: 50 });
  if (assignment) {
    const members = (await UserRepository.findMany({ tenantId: assignment.tenantId })).map((u) => String(u._id));
    covered = covered.filter((s) => members.includes(String(s.userId)));
  }
  if (covered.length <= 1) return covered[0] ?? null;

  const eligible = [];
  for (const settings of covered) {
    const user = await UserRepository.findById(String(settings.userId));
    if (user?.status === 'active' && user.phoneVerified) eligible.push(settings);
  }
  return eligible.length === 1 ? eligible[0] : null;
}

async function receivingSettings(userId) {
  if (!userId) return null;
  const user = await UserRepository.findById(String(userId));
  if (user?.status !== 'active') return null;
  return (await callAssistantService.getSettings(String(userId))).settings;
}

/** Why a call could not be tied to an account, for the log. No phone numbers in it. */
async function logUnmatchedCall(calledNumber, forwardedFrom) {
  const covered = await CallSettingsRepository.findMany({ personalCallBackupEnabled: true }, { limit: 50 });
  logger.warn('Incoming call did not match any account', {
    accountsWithCoverOn: covered.length,
    hasForwardedFrom: Boolean(forwardedFrom),
    calledNumberIsAssistantNumber: [env.TWILIO_PHONE_NUMBER, env.PLIVO_PHONE_NUMBER].includes(calledNumber),
  });
}

/** What someone hears when the assistant rings them back about a call the user did not take. */
function callbackGreeting(ownerName, kind) {
  const name = String(ownerName || '').trim();
  const whose = name ? `${name}'s` : 'the';
  const who = name || 'They';
  const why = kind === 'declined' ? 'could not take your call' : 'could not get to the phone';
  return `Hello, this is ${whose} AI assistant, returning your call. ${who} ${why} just now. How can I help, or would you like to leave a message?`;
}

/** Opening of a call the user asked the assistant to make with something to say. */
function messageOpening(ownerName, message) {
  const name = String(ownerName || '').trim();
  const whose = name ? `${name}'s` : 'an';
  const from = name ? ` from ${name}` : '';
  return `Hello, this is ${whose} AI assistant, with a message${from}. ${message}`;
}

const REPLY_PROMPT = 'Would you like to send a reply?';

function webhookUrl(requestUrl, name) {
  return new URL(`/api/v1/webhooks/telephony/${name}`, requestUrl).toString();
}

export const callsService = {
  async listCalls(userId) {
    return CallRepository.findMany({ userId }, { sort: { startedAt: -1 }, limit: 100 });
  },

  async getCallDetail(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');

    const [transcript, summary, events] = await Promise.all([
      CallTranscriptRepository.findOne({ callId, userId }),
      CallSummaryRepository.findOne({ callId, userId }, LATEST_SUMMARY),
      CallEventRepository.findMany({ callId, userId }, { sort: { occurredAt: 1 } }),
    ]);

    return { call, transcript, summary, events };
  },

  /** Removes a call from the log, with its transcript, summary and events. */
  async deleteCall(userId, callId) {
    const deleted = await CallRepository.deleteOne({ _id: callId, userId });
    if (!deleted) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');
    await Promise.all([
      CallTranscriptRepository.deleteMany({ callId, userId }),
      CallSummaryRepository.deleteMany({ callId, userId }),
      CallEventRepository.deleteMany({ callId, userId }),
    ]);
    return { deleted: true, callId };
  },

  async getTranscript(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');
    return CallTranscriptRepository.findOne({ callId, userId });
  },

  async getSummary(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');
    // Re-running the analysis adds a new version; always return the newest one
    return CallSummaryRepository.findOne({ callId, userId }, LATEST_SUMMARY);
  },

  async rerunSummary(userId, callId, requestId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');

    await enqueueJob(
      QUEUES.AI_CALL,
      'summarize-call',
      { callId, userId, analysisVersion: Date.now(), requestId },
      { jobId: `call-sum-${callId}-${Date.now()}` }
    );

    return { callId, status: 'queued' };
  },

  async listContacts(userId) {
    return CallContactRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 5000 });
  },

  /** Bulk upload: numbers already saved, or repeated in the file, are skipped. */
  async createContacts(userId, rows) {
    const existing = await CallContactRepository.findMany({ userId });
    const seen = new Set(existing.map((c) => phoneMatchKey(c.phoneNumber)));
    const toCreate = [];
    const invalid = [];
    let duplicates = 0;
    rows.forEach((row, index) => {
      const name = row.name.trim().slice(0, 120);
      const phoneNumber = normalizePhoneNumber(row.phoneNumber);
      if (!name || !phoneNumber) {
        // +2: rows are counted as the spreadsheet shows them, under a header.
        invalid.push({ row: index + 2, name, reason: name ? 'Invalid mobile number' : 'Name is missing' });
        return;
      }
      const key = phoneMatchKey(phoneNumber);
      if (seen.has(key)) {
        duplicates += 1;
        return;
      }
      seen.add(key);
      toCreate.push({ userId, name, phoneNumber, notes: row.notes.trim().slice(0, 500), vipRouting: 'ai_handle' });
    });
    for (let i = 0; i < toCreate.length; i += 50) {
      await Promise.all(toCreate.slice(i, i + 50).map((c) => CallContactRepository.create(c)));
    }
    return { added: toCreate.length, duplicates, invalid };
  },

  async createContact(userId, input) {
    return CallContactRepository.create({
      userId,
      name: input.name.trim(),
      phoneNumber: input.phoneNumber.trim(),
      notes: input.notes ?? '',
      vipRouting: input.vipRouting ?? 'ai_handle',
    });
  },

  async deleteContact(userId, contactId) {
    const deleted = await CallContactRepository.deleteOne({ _id: contactId, userId });
    if (!deleted) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Contact not found');
    return { deleted: true, contactId };
  },

  /**
   * Places a real outbound call via Twilio. The callee hears the same AI
   * assistant as an inbound caller would: once they answer, Twilio requests
   * the `incoming` webhook for TwiML, which this call record's direction
   * routes to the opening greeting instead of inbound contact-routing rules
   * (see handleIncomingWebhook).
   */
  /**
   * Queues a call for later. The contact is resolved now, so a wrong name fails in front
   * of the user instead of silently when the timer fires. Dialled once only (attempts: 1).
   */
  async scheduleOutboundCall(userId, { contactId, phoneNumber, message, delayMinutes }) {
    let to = phoneNumber;
    if (contactId) {
      const contact = await CallContactRepository.findOne({ _id: contactId, userId });
      if (!contact) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Contact not found');
      to = contact.phoneNumber;
    }
    if (!to) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'contactId or phoneNumber is required');
    }
    to = toDialablePhoneNumber(to);
    const delayMs = delayMinutes * 60_000;
    await enqueueJob(
      QUEUES.SCHEDULED_CALL,
      'place-call',
      { userId: String(userId), phoneNumber: to, message },
      { delayMs, attempts: 1, jobId: `call_${userId}_${randomUUID()}` }
    );
    return { receiverNumber: to, status: 'scheduled', scheduledFor: new Date(Date.now() + delayMs).toISOString() };
  },

  async placeOutboundCall(userId, { contactId, phoneNumber, message }) {
    if (!twilioRestAdapter.isConfigured()) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Twilio is not configured. Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.'
      );
    }

    let to = phoneNumber;
    if (contactId) {
      const contact = await CallContactRepository.findOne({ _id: contactId, userId });
      if (!contact) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Contact not found');
      to = contact.phoneNumber;
    }
    if (!to) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'contactId or phoneNumber is required');
    }

    to = toDialablePhoneNumber(to);

    const settings = await CallSettingsRepository.findOne({ userId });
    const from = (await numberFor(userId, 'voice')) || settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER;
    if (!from) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'No outbound number configured. Set an assigned phone number in Call Settings or TWILIO_PHONE_NUMBER.'
      );
    }

    const placed = await twilioRestAdapter.createCall({
      to,
      from,
      url: webhookUrl(env.APP_URL, 'incoming'),
      statusCallback: webhookUrl(env.APP_URL, 'status'),
    });

    const call = await CallRepository.create({
      userId,
      provider: 'twilio',
      providerCallId: placed.sid,
      callerNumber: from,
      receiverNumber: to,
      direction: 'outbound',
      status: 'ringing',
      durationSeconds: 0,
      recordingStorageKey: null,
      transcriptId: null,
      summary: null,
      callerIntent: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      metadata: message?.trim() ? { message: message.trim() } : {},
    });

    emitToUser(userId, SOCKET_EVENTS.CALL_INCOMING, call);
    return call;
  },

  /**
   * System-placed call reading back a missed reminder (see
   * reminder-escalation.worker.js) — not a user action, so unlike
   * placeOutboundCall this is never gated behind the agent's own
   * approval flow; the user pre-authorized it by turning the reminder's
   * own call-escalation toggle on. Reuses the same Twilio call/webhook
   * plumbing as a normal outbound call, but tags the Call record with
   * purpose 'reminder_escalation' so handleIncomingWebhook and
   * handleGatherWebhook run the short fixed script below (see those
   * functions) instead of the general AI call-assistant conversation.
   */
  async placeReminderEscalationCall(userId, { reminderId, phoneNumber, title, plan }) {
    if (!twilioRestAdapter.isConfigured()) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Twilio is not configured. Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.'
      );
    }
    if (!phoneNumber) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'phoneNumber is required');
    }

    const settings = await CallSettingsRepository.findOne({ userId });
    const from = (await numberFor(userId, 'voice')) || settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER;
    if (!from) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'No outbound number configured. Set an assigned phone number in Call Settings or TWILIO_PHONE_NUMBER.'
      );
    }

    const placed = await twilioRestAdapter.createCall({
      to: phoneNumber,
      from,
      url: webhookUrl(env.APP_URL, 'incoming'),
      statusCallback: webhookUrl(env.APP_URL, 'status'),
    });

    const call = await CallRepository.create({
      userId,
      provider: 'twilio',
      providerCallId: placed.sid,
      callerNumber: from,
      receiverNumber: phoneNumber,
      direction: 'outbound',
      status: 'ringing',
      durationSeconds: 0,
      recordingStorageKey: null,
      transcriptId: null,
      summary: null,
      callerIntent: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      purpose: 'reminder_escalation',
      metadata: { reminderId: String(reminderId), title, ...(plan ? { planDate: plan.date, planTasks: plan.tasks } : {}) },
    });

    emitToUser(userId, SOCKET_EVENTS.CALL_INCOMING, call);
    return call;
  },

  /**
   * System-placed call returning one the user declined or did not answer on
   * their own SIM (see modules/personal-calls). Like a reminder-escalation
   * call it is not gated behind the agent's approval flow: the user
   * pre-authorized it by switching "cover my own number" on, and
   * personalCalls.service.js#decideCallback has already applied every limit.
   * Tagged purpose 'missed_call_callback' so the incoming webhook opens by
   * saying whose call is being returned; the conversation after that is the
   * ordinary call assistant.
   */
  async placePersonalCallback(userId, { phoneNumber, kind, eventId }) {
    if (!phoneNumber) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'phoneNumber is required');
    }

    // Outbound calls always go through Twilio; the Plivo number only receives forwarded calls.
    if (!twilioRestAdapter.isConfigured()) {
      throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Twilio is not configured for call-backs.');
    }
    const settings = await CallSettingsRepository.findOne({ userId });
    const from = (await numberFor(userId, 'voice')) || settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER;
    if (!from) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'No outbound number configured. Set TWILIO_PHONE_NUMBER.');
    }

    const placed = await twilioRestAdapter.createCall({
      to: phoneNumber,
      from,
      url: webhookUrl(env.APP_URL, 'incoming'),
      statusCallback: webhookUrl(env.APP_URL, 'status'),
    });

    const call = await CallRepository.create({
      userId,
      provider: 'twilio',
      providerCallId: placed.sid,
      callerNumber: from,
      receiverNumber: phoneNumber,
      direction: 'outbound',
      status: 'ringing',
      durationSeconds: 0,
      recordingStorageKey: null,
      transcriptId: null,
      summary: null,
      callerIntent: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      purpose: 'missed_call_callback',
      metadata: { kind, personalCallEventId: String(eventId) },
    });

    emitToUser(userId, SOCKET_EVENTS.CALL_INCOMING, call);
    return call;
  },

  async simulateInboundCall(userId, input, requestId) {
    const providerCallId = `sim_${crypto.randomUUID()}`;
    const startedAt = new Date(Date.now() - input.durationSeconds * 1000);
    const endedAt = new Date();

    const call = await CallRepository.create({
      userId,
      provider: 'twilio',
      providerCallId,
      callerNumber: input.callerNumber,
      receiverNumber: input.receiverNumber,
      direction: 'inbound',
      status: 'completed',
      durationSeconds: input.durationSeconds,
      recordingStorageKey: null,
      transcriptId: null,
      summary: null,
      callerIntent: null,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
    });

    emitToUser(userId, SOCKET_EVENTS.CALL_INCOMING, {
      callId: String(call._id),
      callerNumber: call.callerNumber,
      status: 'ringing',
    });

    const smartAssist = await callAssistantService.evaluateSmartCallAssist(
      userId,
      input.utterance,
      'UTC',
      requestId
    );

    const transcript = await CallTranscriptRepository.create({
      userId,
      callId: String(call._id),
      language: 'en',
      rawText: input.utterance,
      cleanedText: input.utterance,
      turns: [
        { speaker: 'caller', text: input.utterance, timestampSeconds: 2 },
        { speaker: 'assistant', text: smartAssist.responseText || '(no reply)', timestampSeconds: 6 },
      ],
    });

    await CallRepository.updateOne(
      { _id: call._id, userId },
      { transcriptId: String(transcript._id), callerIntent: smartAssist.intent }
    );

    await CallEventRepository.create({
      userId,
      callId: String(call._id),
      eventType: 'smart_call_assist.evaluated',
      payload: smartAssist,
      occurredAt: new Date().toISOString(),
    });

    await enqueueJob(
      QUEUES.AI_CALL,
      'summarize-call',
      {
        callId: String(call._id),
        userId,
        analysisVersion: 1,
        smartAssist,
        requestId,
      },
      { jobId: `call-analysis-${String(call._id)}-v1` }
    );

    return {
      call: await CallRepository.findById(String(call._id)),
      transcript,
      smartAssist,
    };
  },

  async getRecordingLink(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');
    if (!call.metadata?.recordingUrl) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'This call has no recording');
    return { url: recordingLink(String(call._id)) };
  },

  /** The audio is kept by the phone provider and fetched when played, so it outlives server restarts. */
  async getRecordingAudio(callId) {
    const call = await CallRepository.findOne({ _id: callId });
    const recordingUrl = call?.metadata?.recordingUrl;
    if (!recordingUrl) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'This call has no recording');
    const settings = await CallSettingsRepository.findOne({ userId: call.userId });
    return telephonyAdapter.downloadRecording(recordingUrl, {
      accountSid: settings?.telephonySubaccountSid || undefined,
      authToken: decryptTenantToken(settings),
    });
  },

  async handleIncomingWebhook(params) {
    const result = await this.answerIncomingCall(params);
    return { ...result, twiml: withRecording(result.twiml, params.url) };
  },

  async answerIncomingCall(params) {
    // This fires both for a fresh inbound call (tenant found by the dialled
    // "To" number) and for Twilio reporting an outbound call we placed being
    // answered (tenant found by the existing outbound Call record) — resolve
    // whichever applies before verifying, since a subaccount's webhooks are
    // signed with its own auth token, not the main account's.
    const callSidForAuth = String(params.payload.CallSid || '');
    const outboundForAuth = callSidForAuth
      ? await CallRepository.findOne({ providerCallId: callSidForAuth, direction: 'outbound' })
      : null;
    const settingsForAuth = outboundForAuth
      ? await CallSettingsRepository.findOne({ userId: outboundForAuth.userId })
      : await CallSettingsRepository.findOne({ assignedPhoneNumber: String(params.payload.To || '') });

    const validSig = telephonyAdapter.verifyTwilioSignature({
      url: params.url,
      payload: params.payload,
      signatureHeader: params.signatureHeader,
      authToken: decryptTenantToken(settingsForAuth),
    });
    if (!validSig) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || `wh_${Date.now()}`);
    const eventKey = `incoming:${callSid}`;
    const existingWebhook = await WebhookEventRepository.findOne({
      provider: 'twilio',
      externalEventId: eventKey,
    });
    if (existingWebhook) {
      return { deduplicated: true, twiml: telephonyAdapter.buildVoiceGreetingTwiml('Thank you.', false) };
    }

    await WebhookEventRepository.create({
      provider: 'twilio',
      externalEventId: eventKey,
      eventType: 'incoming_call',
      status: 'processed',
      payload: params.payload,
      errorMessage: null,
    });

    // An outbound call we placed: Twilio requests this same webhook once the
    // callee answers. "To" is the callee here, not our number, so the usual
    // assignedPhoneNumber lookup below would never match — handle it first.
    const outboundCall = await CallRepository.findOne({ providerCallId: callSid, direction: 'outbound' });
    if (outboundCall) {
      // A reminder-escalation call runs a short fixed script, not the general
      // AI call-assistant conversation — see placeReminderEscalationCall.
      if (outboundCall.purpose === 'reminder_escalation') {
        const title = outboundCall.metadata?.title || 'you have a reminder';
        const tasks = outboundCall.metadata?.planTasks;
        return {
          deduplicated: false,
          twiml: telephonyAdapter.buildGatherTwiml({
            prompt: tasks
              ? planPrompt(tasks)
              : `This is your reminder: ${title}. Say done if you have taken care of it.`,
            actionUrl: webhookUrl(params.url, 'gather'),
          }),
        };
      }

      // A booking call opens by saying why it is calling — see modules/appointments.
      if (outboundCall.purpose === 'appointment_booking') {
        return {
          deduplicated: false,
          twiml: await appointmentConversationService.buildOpeningTwiml(outboundCall, params.url),
        };
      }

      const settings = await CallSettingsRepository.findOne({ userId: outboundCall.userId });

      // Returning a call the user did not take: say so first, instead of the
      // "how can I help" an inbound caller gets — this person did not ring us.
      if (outboundCall.purpose === 'missed_call_callback') {
        const owner = await UserRepository.findById(String(outboundCall.userId));
        const opening = { greetingMessage: callbackGreeting(owner?.name, outboundCall.metadata?.kind) };
        return {
          deduplicated: false,
          twiml:
            settings?.voiceEngine === 'relay'
              ? callConversationService.buildOpeningRelayTwiml(opening, callSid)
              : callConversationService.buildOpeningTwiml(opening, params.url),
        };
      }

      // The user asked for something to be said: say that, not the inbound greeting.
      const message = outboundCall.metadata?.message;
      if (message) {
        const owner = await UserRepository.findById(String(outboundCall.userId));
        const opening = messageOpening(owner?.name, message);
        return {
          deduplicated: false,
          twiml:
            settings?.voiceEngine === 'relay'
              ? callConversationService.buildOpeningRelayTwiml({ greetingMessage: `${opening} ${REPLY_PROMPT}` }, callSid)
              : telephonyAdapter.buildGatherTwiml({
                  preamble: opening,
                  prompt: REPLY_PROMPT,
                  actionUrl: callConversationService.gatherUrl(params.url, 0),
                  noInputUrl: callConversationService.gatherUrl(params.url, 1),
                }),
        };
      }

      // We rang them, so the inbound "the user is unavailable" greeting does not apply.
      const owner = await UserRepository.findById(String(outboundCall.userId));
      const name = String(owner?.name || '').trim();
      const opening = { greetingMessage: `Hello, this is ${name ? `${name}'s` : 'an'} AI assistant.` };
      return {
        deduplicated: false,
        twiml:
          settings?.voiceEngine === 'relay'
            ? callConversationService.buildOpeningRelayTwiml(opening, callSid)
            : callConversationService.buildOpeningTwiml(opening, params.url),
      };
    }

    const calledNumber = String(params.payload.To || '');
    const callerNumber = String(params.payload.From || 'unknown');
    const forwardedFrom = String(params.payload.ForwardedFrom || '').trim() || null;
    const assignment = await assignmentOf(calledNumber);
    // A number held by a tenant: a diverted call belongs to whoever diverted it,
    // a direct one to the tenant's receiving account.
    const matchedSettings = assignment
      ? (forwardedFrom ? await findSettingsByForwardedFrom(forwardedFrom) : await findSoleCoveredSettings(calledNumber)) ||
        (await receivingSettings(assignment.ownerUserId))
      : (await CallSettingsRepository.findOne({ assignedPhoneNumber: calledNumber })) ||
        (forwardedFrom
          ? await findSettingsByForwardedFrom(forwardedFrom)
          : await findSoleCoveredSettings(calledNumber));

    if (!matchedSettings) {
      await logUnmatchedCall(calledNumber, forwardedFrom);
      return {
        deduplicated: false,
        twiml: telephonyAdapter.buildVoiceGreetingTwiml(
          'The number you dialed is not currently configured for Smart Assistant.',
          false
        ),
      };
    }

    // Per-contact routing and the on/off switch from the call settings
    const contact = await CallContactRepository.findOne({
      userId: matchedSettings.userId,
      phoneNumber: callerNumber,
    });
    if (contact?.vipRouting === 'block') {
      return { deduplicated: false, twiml: telephonyAdapter.buildRejectTwiml() };
    }
    const assistantOff =
      matchedSettings.assistantEnabled === false || matchedSettings.availabilityMode === 'disabled';
    if (contact?.vipRouting === 'forward' || assistantOff) {
      return {
        deduplicated: false,
        twiml: matchedSettings.fallbackNumber
          ? telephonyAdapter.buildForwardTwiml(matchedSettings.fallbackNumber)
          : telephonyAdapter.buildSayAndHangupTwiml(
              'The person you are calling is not available right now. Please try again later.'
            ),
      };
    }

    // A call taken for a person is greeted by their name, and by the caller's when saved.
    const owner = matchedSettings.personalCallBackupEnabled
      ? await UserRepository.findById(String(matchedSettings.userId))
      : null;
    const ownerName = String(owner?.name || '').trim().split(/\s+/)[0] || null;
    const callerName = ownerName
      ? (contact ??
          (await CallContactRepository.findOne({
            userId: matchedSettings.userId,
            phoneNumber: { $in: phoneLookupCandidates(callerNumber) },
          })))?.name || null
      : null;
    const opening = ownerName
      ? { greetingMessage: personalGreeting(matchedSettings, ownerName, callerName) }
      : matchedSettings;

    const call = await CallRepository.create({
      userId: matchedSettings.userId,
      provider: 'twilio',
      providerCallId: callSid,
      callerNumber,
      receiverNumber: calledNumber,
      direction: 'inbound',
      status: 'ringing',
      durationSeconds: 0,
      recordingStorageKey: null,
      transcriptId: null,
      summary: null,
      callerIntent: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      // Set when the carrier diverted this call from the user's own SIM
      // (they declined it, or it rang out) rather than it being dialled directly.
      metadata: {
        ...(forwardedFrom ? { forwardedFrom } : {}),
        ...(ownerName ? { ownerName } : {}),
        ...(callerName ? { callerName } : {}),
      },
    });

    emitToUser(matchedSettings.userId, SOCKET_EVENTS.CALL_INCOMING, call);

    // Conversation mode greets and then listens; voicemail mode greets and records.
    if (matchedSettings.conversationMode !== false) {
      return {
        deduplicated: false,
        twiml:
          matchedSettings.voiceEngine === 'relay'
            ? callConversationService.buildOpeningRelayTwiml(opening, callSid)
            : callConversationService.buildOpeningTwiml(opening, params.url),
      };
    }

    return {
      deduplicated: false,
      twiml: telephonyAdapter.buildVoiceGreetingTwiml(
        matchedSettings.greetingMessage,
        matchedSettings.recordingConsentRequired,
        webhookUrl(params.url, 'recording')
      ),
    };
  },

  /**
   * A caller turn. Signature failures are rejected, but every other problem is
   * answered with usable TwiML, because an error response here makes Twilio play
   * its own "an application error has occurred" message and drop the call.
   */
  async handleGatherWebhook(params) {
    if (
      !telephonyAdapter.verifyTwilioSignature({
        url: params.url,
        payload: params.payload,
        signatureHeader: params.signatureHeader,
        authToken: await resolveAuthTokenByCallSid(String(params.payload.CallSid || '')),
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    // Twilio names no language with what it heard. Added after the signature check, which
    // covers only what Twilio itself sent.
    const { payload } = params;
    if (multilingualCalls() && payload.SpeechResult && payload.SpokenLanguage === undefined) {
      const heard = noteSpoken(String(payload.CallSid || ''), String(payload.SpeechResult));
      params = { ...params, payload: { ...payload, SpokenLanguage: heard } };
    }

    // A reminder-escalation call never reaches the general AI conversation
    // engine — it has exactly one turn to understand, so it's handled here
    // directly instead of through callConversationService.handleTurn.
    const callSid = String(params.payload.CallSid || '');
    const call = callSid ? await CallRepository.findOne({ providerCallId: callSid }) : null;
    if (call?.purpose === 'reminder_escalation' && call.metadata?.planTasks) {
      return { twiml: telephonyAdapter.buildSayAndHangupTwiml(await answerPlanCall(call, params.payload)) };
    }
    if (call?.purpose === 'reminder_escalation') {
      const speech = String(params.payload.SpeechResult || '').toLowerCase();
      const reminderId = call.metadata?.reminderId;
      if (reminderId && /\bdone\b|\bcomplete|हो गया|कर दिया/.test(speech)) {
        // Completing a repeating reminder would end the whole series (next month's EMI too).
        const reminder = await remindersService.getOne(call.userId, reminderId).catch(() => null);
        if (reminder?.reminder?.recurrenceRule && reminder.reminder.recurrenceRule !== 'none') {
          return { twiml: telephonyAdapter.buildSayAndHangupTwiml('Got it. I will remind you again next time. Goodbye.') };
        }
        // Best-effort: the reminder may already be completed, cancelled, or
        // gone by the time the call reaches this point — none of that should
        // turn into a dropped call or an error message read to the user.
        await remindersService.complete(call.userId, reminderId).catch(() => {});
        return { twiml: telephonyAdapter.buildSayAndHangupTwiml("Got it, marked as done. Goodbye.") };
      }
      return {
        twiml: telephonyAdapter.buildSayAndHangupTwiml('Okay, I will remind you again later. Goodbye.'),
      };
    }

    if (call?.purpose === 'appointment_booking') {
      return {
        twiml: await appointmentConversationService.handleTurn({
          call,
          url: params.url,
          payload: params.payload,
          requestId: params.requestId,
        }),
      };
    }

    const twiml = await callConversationService.handleTurn({
      url: params.url,
      payload: params.payload,
      requestId: params.requestId,
    });
    return { twiml };
  },

  async handleStatusWebhook(params) {
    if (
      !telephonyAdapter.verifyTwilioSignature({
        url: params.url,
        payload: params.payload,
        signatureHeader: params.signatureHeader,
        authToken: await resolveAuthTokenByCallSid(String(params.payload.CallSid || '')),
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || '');
    const rawStatus = String(params.payload.CallStatus || 'in_progress').toLowerCase();
    const mappedStatus =
      rawStatus === 'completed'
        ? 'completed'
        : ['failed', 'busy', 'no-answer', 'canceled'].includes(rawStatus)
          ? 'failed'
          : rawStatus === 'ringing'
            ? 'ringing'
            : 'in_progress';

    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (call) {
      const updated = await CallRepository.updateOne(
        { _id: call._id },
        {
          status: mappedStatus,
          durationSeconds: Number(params.payload.CallDuration || call.durationSeconds || 0),
          ...(mappedStatus === 'completed' || mappedStatus === 'failed'
            ? { endedAt: new Date().toISOString() }
            : {}),
        }
      );
      emitToUser(call.userId, SOCKET_EVENTS.CALL_STATUS, updated);
      if (call.purpose === 'appointment_booking' && (mappedStatus === 'completed' || mappedStatus === 'failed')) {
        // Reports the booking's own outcome ("Dr. Mehta's clinic did not
        // answer") in place of the generic missed-call wording below, which
        // describes someone calling the user, not the user's assistant
        // calling out.
        await appointmentsService.handleCallStatus(call, rawStatus);
      }
      if (mappedStatus === 'completed') {
        // Same jobId the conversation uses, so a call that already summarised
        // itself at hangup does not get summarised a second time here.
        await enqueueJob(
          QUEUES.AI_CALL,
          'summarize-call',
          { callId: String(call._id), userId: call.userId, analysisVersion: 1 },
          { jobId: `call-analysis-${String(call._id)}-v1` }
        );
      } else if (mappedStatus === 'failed' && call.purpose === 'missed_call_callback') {
        // The wording below is for someone ringing the user; this is the
        // assistant ringing someone else back and not getting through.
        await notificationService.dispatch({
          userId: call.userId,
          type: 'call',
          title: `Callback not answered (${call.receiverNumber})`,
          body: `Your assistant rang ${call.receiverNumber} back but could not reach them (${rawStatus}).`,
          idempotencyKey: `call-status:${callSid}:${rawStatus}`,
          metadata: { callId: String(call._id) },
        });
      } else if (mappedStatus === 'failed' && call.purpose !== 'appointment_booking') {
        // Nothing downstream of this status previously told the user
        // anything — a caller going unanswered or Twilio reporting a real
        // failure happened silently. 'busy'/'no-answer'/'canceled' means the
        // AI assistant never got to the caller (closest equivalent this app
        // has to a missed call, since there is no human picking up to miss
        // it); a bare 'failed' is the provider itself reporting a real
        // processing failure, so it gets its own distinct wording. Keyed by
        // callSid + the raw status: a flaky webhook redelivery of the same
        // status is a no-op (dispatch's own idempotencyKey), but the status
        // genuinely changing (e.g. a retried call reaching 'completed'
        // later) still gets its own notification.
        const isRealFailure = rawStatus === 'failed';
        await notificationService.dispatch({
          userId: call.userId,
          type: 'call',
          title: isRealFailure ? 'Call could not be processed' : `Missed call (${call.callerNumber})`,
          body: isRealFailure
            ? `A call from ${call.callerNumber} could not be answered due to a technical issue.`
            : `A call from ${call.callerNumber} went unanswered (${rawStatus}).`,
          idempotencyKey: `call-status:${callSid}:${rawStatus}`,
          metadata: { callId: String(call._id) },
        });
      }
    }

    return { acknowledged: true };
  },

  async handleRecordingWebhook(params) {
    if (
      !telephonyAdapter.verifyTwilioSignature({
        url: params.url,
        payload: params.payload,
        signatureHeader: params.signatureHeader,
        authToken: await resolveAuthTokenByCallSid(String(params.payload.CallSid || '')),
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || '');
    const recordingUrl = String(params.payload.RecordingUrl || '');
    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (call && recordingUrl) {
      if (!telephonyAdapter.isAllowedRecordingUrl(recordingUrl)) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'RecordingUrl is not a phone provider address');
      }
      await CallRepository.updateOne({ _id: call._id }, { metadata: { ...(call.metadata || {}), recordingUrl } });
      // A conversation the assistant held already has its transcript; keep that one
      const transcript = await CallTranscriptRepository.findOne({ callId: String(call._id) });
      if (transcript?.turns?.length) return { acknowledged: true };
      // The worker downloads and stores the audio, transcribes it, then summarises the call
      await enqueueJob(
        QUEUES.AI_CALL,
        'transcribe-recording',
        { callId: String(call._id), userId: String(call.userId), analysisVersion: 1, recordingUrl },
        { jobId: `call-rec-${callSid}` }
      );
    }
    return { acknowledged: true };
  },

  async handleTranscriptionWebhook(params) {
    if (
      !telephonyAdapter.verifyTwilioSignature({
        url: params.url,
        payload: params.payload,
        signatureHeader: params.signatureHeader,
        authToken: await resolveAuthTokenByCallSid(String(params.payload.CallSid || '')),
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || '');
    const text = String(params.payload.TranscriptionText || '');
    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (call && text) {
      await upsertCallTranscript(call, text);
      await enqueueJob(QUEUES.AI_CALL, 'summarize-call', {
        callId: String(call._id),
        userId: call.userId,
        analysisVersion: 1,
      });
    }
    return { acknowledged: true };
  },
};
