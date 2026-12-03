import crypto from 'node:crypto';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES, SOCKET_EVENTS } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { telephonyAdapter } from '../../../services/telephony/telephony.adapter.js';
import { emitToUser } from '../../../sockets/events.js';
import { WebhookEventRepository } from '../../admin/admin.repository.js';
import { CallSettingsRepository } from '../../call-assistant/callAssistant.repository.js';
import { callAssistantService } from '../../call-assistant/services/callAssistant.service.js';
import {
  CallContactRepository,
  CallEventRepository,
  CallRepository,
  CallSummaryRepository,
  CallTranscriptRepository,
} from '../calls.repository.js';

export const callsService = {
  async listCalls(userId) {
    return CallRepository.findMany({ userId }, { sort: { startedAt: -1 }, limit: 100 });
  },

  async getCallDetail(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');

    const [transcript, summary, events] = await Promise.all([
      CallTranscriptRepository.findOne({ callId, userId }),
      CallSummaryRepository.findOne({ callId, userId }),
      CallEventRepository.findMany({ callId, userId }, { sort: { occurredAt: 1 } }),
    ]);

    return { call, transcript, summary, events };
  },

  async getTranscript(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');
    return CallTranscriptRepository.findOne({ callId, userId });
  },

  async getSummary(userId, callId) {
    const call = await CallRepository.findOne({ _id: callId, userId });
    if (!call) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Call record not found');
    return CallSummaryRepository.findOne({ callId, userId });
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
    return CallContactRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 200 });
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
        { speaker: 'assistant', text: smartAssist.responseText, timestampSeconds: 6 },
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

  async handleIncomingWebhook(params) {
    const validSig = telephonyAdapter.verifyTwilioSignature({
      url: params.url,
      payload: params.payload,
      signatureHeader: params.signatureHeader,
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

    const calledNumber = String(params.payload.To || '');
    const callerNumber = String(params.payload.From || 'unknown');
    const matchedSettings = await CallSettingsRepository.findOne({ assignedPhoneNumber: calledNumber });

    if (!matchedSettings) {
      return {
        deduplicated: false,
        twiml: telephonyAdapter.buildVoiceGreetingTwiml(
          'The number you dialed is not currently configured for Smart Assistant.',
          false
        ),
      };
    }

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
    });

    emitToUser(matchedSettings.userId, SOCKET_EVENTS.CALL_INCOMING, call);

    return {
      deduplicated: false,
      twiml: telephonyAdapter.buildVoiceGreetingTwiml(
        matchedSettings.greetingMessage,
        matchedSettings.recordingConsentRequired
      ),
    };
  },

  async handleStatusWebhook(params) {
    if (
      !telephonyAdapter.verifyTwilioSignature({
        url: params.url,
        payload: params.payload,
        signatureHeader: params.signatureHeader,
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || '');
    const rawStatus = String(params.payload.CallStatus || 'in_progress').toLowerCase();
    const mappedStatus =
      rawStatus === 'completed'
        ? 'completed'
        : rawStatus === 'failed' || rawStatus === 'busy' || rawStatus === 'no-answer'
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
      if (mappedStatus === 'completed') {
        await enqueueJob(QUEUES.AI_CALL, 'summarize-call', {
          callId: String(call._id),
          userId: call.userId,
          analysisVersion: 1,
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
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || '');
    const recordingUrl = String(params.payload.RecordingUrl || '');
    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (call && recordingUrl) {
      await CallRepository.updateOne(
        { _id: call._id },
        { recordingStorageKey: `recordings/${call.userId}/${callSid}.wav` }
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
      })
    ) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid telephony webhook signature');
    }

    const callSid = String(params.payload.CallSid || '');
    const text = String(params.payload.TranscriptionText || '');
    const call = await CallRepository.findOne({ providerCallId: callSid });
    if (call && text) {
      const transcript = await CallTranscriptRepository.create({
        userId: call.userId,
        callId: String(call._id),
        language: 'en',
        rawText: text,
        cleanedText: text,
        turns: [{ speaker: 'caller', text, timestampSeconds: 0 }],
      });
      await CallRepository.updateOne({ _id: call._id }, { transcriptId: String(transcript._id) });
      await enqueueJob(QUEUES.AI_CALL, 'summarize-call', {
        callId: String(call._id),
        userId: call.userId,
        analysisVersion: 1,
      });
    }
    return { acknowledged: true };
  },
};
