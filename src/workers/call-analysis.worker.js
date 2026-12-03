import { Type } from '@google/genai';
import { SOCKET_EVENTS } from '../constants/events.js';
import { CallRepository, CallSummaryRepository, CallTranscriptRepository } from '../modules/calls/calls.repository.js';
import { aiGateway } from '../services/ai/ai.gateway.js';
import { notificationService } from '../services/email/notification.service.js';
import { emitToUser } from '../sockets/events.js';
import { logger } from '../utils/logger.js';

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

export async function processCallAnalysisJob(data) {
  const callId = String(data.callId || '');
  const userId = String(data.userId || '');
  const analysisVersion = Number(data.analysisVersion || 1);
  const requestId = data.requestId ? String(data.requestId) : undefined;

  if (!callId || !userId) return;

  const call = await CallRepository.findOne({ _id: callId, userId });
  if (!call) return;

  const transcript = await CallTranscriptRepository.findOne({ callId, userId });
  const transcriptText = transcript?.rawText || call.summary || 'Caller hung up without leaving a message.';

  const aiRes = await aiGateway.generateStructuredOutput(
    callSummarySchema,
    `Analyze this call transcript and produce a concise summary, caller intent, confidence (0-1), proposedAction, and actionItems.\n\nTranscript:\n${transcriptText}`,
    { userId, requestId, operation: 'worker.callAnalysis', thinkingLevel: 'LOW' }
  );

  const existingSummary = await CallSummaryRepository.findOne({ callId, analysisVersion });
  if (!existingSummary) {
    await CallSummaryRepository.create({
      userId,
      callId,
      analysisVersion,
      summary: aiRes.output.summary,
      callerIntent: aiRes.output.callerIntent,
      confidence: aiRes.output.confidence,
      entities: {},
      proposedAction: aiRes.output.proposedAction,
      actionExecutionStatus:
        aiRes.output.proposedAction === 'book_appointment' ||
        aiRes.output.proposedAction === 'cancel_appointment'
          ? 'awaiting_confirmation'
          : 'none',
      actionItems: aiRes.output.actionItems,
    });
  }

  const updatedCall = await CallRepository.updateOne(
    { _id: callId, userId },
    {
      summary: aiRes.output.summary,
      callerIntent: aiRes.output.callerIntent,
      status: 'completed',
    }
  );

  emitToUser(userId, SOCKET_EVENTS.CALL_COMPLETED, updatedCall);

  await notificationService.dispatch({
    userId,
    type: 'call',
    title: `Call Summary Ready (${call.callerNumber})`,
    body: aiRes.output.summary,
    idempotencyKey: `call-summary:${callId}:v${analysisVersion}`,
    metadata: { callId },
  });

  logger.info('Call analysis worker completed', { callId, userId });
}
