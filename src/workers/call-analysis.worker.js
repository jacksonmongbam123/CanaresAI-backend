import { Type } from '@google/genai';
import { SOCKET_EVENTS } from '../constants/events.js';
import { CallRepository, CallSummaryRepository, CallTranscriptRepository } from '../modules/calls/calls.repository.js';
import { upsertCallTranscript } from '../modules/calls/services/calls.service.js';
import { CallSettingsRepository } from '../modules/call-assistant/callAssistant.repository.js';
import { aiGateway } from '../services/ai/ai.gateway.js';
import { notificationService } from '../services/email/notification.service.js';
import { storageService } from '../services/storage/storage.service.js';
import { telephonyAdapter } from '../services/telephony/telephony.adapter.js';
import { emitToUser } from '../sockets/events.js';
import { logger } from '../utils/logger.js';
import { decryptSensitiveText } from '../utils/crypto.js';

const callSummarySchema = {
  type: Type.OBJECT,
  properties: {
    summary: { type: Type.STRING },
    callerIntent: { type: Type.STRING },
    confidence: { type: Type.NUMBER },
    proposedAction: { type: Type.STRING },
    actionItems: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ['summary', 'callerIntent', 'confidence', 'proposedAction', 'actionItems'],
};

/** Downloads the caller's recorded message, keeps a private copy and turns it into a transcript. */
async function ingestRecording(call, recordingUrl, requestId) {
  const userId = String(call.userId);
  // A subaccount's recordings are reachable only with that subaccount's own
  // credentials, not the main account's, once the number has been
  // provisioned under one (see subaccountProvisioning.service.js).
  const settings = await CallSettingsRepository.findOne({ userId });
  const audio = await telephonyAdapter.downloadRecording(recordingUrl, {
    accountSid: settings?.telephonySubaccountSid || undefined,
    authToken: settings?.telephonyAuthTokenEncrypted
      ? decryptSensitiveText(settings.telephonyAuthTokenEncrypted)
      : undefined,
  });

  const { storageKey } = await storageService.uploadPrivateObject({
    userId,
    folder: 'recordings',
    extension: 'mp3',
    mimeType: 'audio/mpeg',
    buffer: audio,
  });
  await CallRepository.updateOne({ _id: call._id }, { recordingStorageKey: storageKey });

  const transcription = await aiGateway.transcribeAudio(
    { base64: audio.toString('base64'), mimeType: 'audio/mpeg' },
    { userId, requestId, operation: 'worker.callTranscribe' }
  );
  const text = String(transcription.output || '').trim();
  if (text) {
    await upsertCallTranscript(call, text);
  }
  logger.info('Call recording stored and transcribed', { callId: String(call._id), hasText: Boolean(text) });
}

export async function processCallAnalysisJob(data) {
  const callId = String(data.callId || '');
  const userId = String(data.userId || '');
  const analysisVersion = Number(data.analysisVersion || 1);
  const requestId = data.requestId ? String(data.requestId) : undefined;

  if (!callId || !userId) return;

  const call = await CallRepository.findOne({ _id: callId, userId });
  if (!call) return;

  if (data.recordingUrl) {
    try {
      await ingestRecording(call, String(data.recordingUrl), requestId);
    } catch (err) {
      // Still summarise with whatever transcript exists rather than dropping the call
      logger.error('Call recording could not be processed', {
        callId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const transcript = await CallTranscriptRepository.findOne({ callId, userId });
  const transcriptText = transcript?.rawText || call.summary || 'Caller hung up without leaving a message.';

  const aiRes = await aiGateway.generateStructuredOutput(
    callSummarySchema,
    `Analyze this call transcript and produce a concise summary, caller intent, confidence (0-1), proposedAction, and actionItems. Write them in English even if the call was in another language.\n\nTranscript:\n${transcriptText}`,
    { userId, requestId, operation: 'worker.callAnalysis', thinkingLevel: 'LOW' }
  );

  const output = aiRes.output || {};
  const fields = {
    summary: String(output.summary || '').trim() || 'No summary could be generated for this call.',
    callerIntent: String(output.callerIntent || '').trim() || 'unknown',
    confidence: Number.isFinite(Number(output.confidence)) ? Number(output.confidence) : 0,
    entities: {},
    proposedAction: output.proposedAction || 'none',
    actionExecutionStatus:
      output.proposedAction === 'book_appointment' || output.proposedAction === 'cancel_appointment'
        ? 'awaiting_confirmation'
        : 'none',
    actionItems: Array.isArray(output.actionItems) ? output.actionItems.map(String) : [],
  };

  // The same version can run twice (status callback, then the recording transcript): keep the newer result
  const existingSummary = await CallSummaryRepository.findOne({ callId, analysisVersion });
  if (existingSummary) {
    await CallSummaryRepository.updateOne({ _id: existingSummary._id }, fields);
  } else {
    await CallSummaryRepository.create({ userId, callId, analysisVersion, ...fields });
  }

  const updatedCall = await CallRepository.updateOne(
    { _id: callId, userId },
    { summary: fields.summary, callerIntent: fields.callerIntent, status: 'completed' }
  );

  emitToUser(userId, SOCKET_EVENTS.CALL_COMPLETED, updatedCall);

  await notificationService.dispatch({
    userId,
    type: 'call',
    title: `Call Summary Ready (${call.callerNumber})`,
    body: fields.summary,
    idempotencyKey: `call-summary:${callId}:v${analysisVersion}`,
    metadata: { callId },
  });

  logger.info('Call analysis worker completed', { callId, userId });
}
