import { Type } from '@google/genai';
import { SOCKET_EVENTS } from '../constants/events.js';
import { OcrJobRepository, OcrResultRepository } from '../modules/ocr/ocr.repository.js';
import { aiGateway } from '../services/ai/ai.gateway.js';
import { notificationService } from '../services/email/notification.service.js';
import { storageService } from '../services/storage/storage.service.js';
import { emitToUser } from '../sockets/events.js';
import { logger } from '../utils/logger.js';

const ocrOutputSchema = {
  type: Type.OBJECT,
  properties: {
    extractedText: { type: Type.STRING },
    confidence: { type: Type.NUMBER, description: '0.0 to 1.0 estimated OCR confidence' },
    documentType: { type: Type.STRING, description: 'receipt, invoice, whiteboard, note, form, or other' },
    structuredFields: {
      type: Type.OBJECT,
      properties: {
        vendorOrTitle: { type: Type.STRING },
        date: { type: Type.STRING },
        totalAmount: { type: Type.STRING },
        currency: { type: Type.STRING },
        keyPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
    },
  },
  required: ['extractedText', 'confidence', 'documentType', 'structuredFields'],
};

export async function processOcrJob(data) {
  const ocrJobId = String(data.ocrJobId || '');
  const userId = String(data.userId || '');
  const requestId = data.requestId ? String(data.requestId) : undefined;
  if (!ocrJobId || !userId) return;

  const job = await OcrJobRepository.findOne({ _id: ocrJobId, userId });
  if (!job) return;

  try {
    await OcrJobRepository.updateOne({ _id: ocrJobId, userId }, { status: 'processing' });
    const buffer = await storageService.readPrivateObject(job.storageKey);

    const aiRes = await aiGateway.generateStructuredOutput(
      ocrOutputSchema,
      'Perform high-accuracy OCR on this image. Extract all verbatim text, estimate confidence (0-1), classify documentType, and normalize structured fields if present.',
      {
        userId,
        requestId,
        operation: 'worker.ocrExtract',
        inlineParts: [{ mimeType: job.mimeType, data: buffer.toString('base64') }],
      }
    );

    await OcrResultRepository.deleteMany({ ocrJobId, userId });
    const result = await OcrResultRepository.create({
      userId,
      ocrJobId,
      extractedText: aiRes.output.extractedText,
      confidence: aiRes.output.confidence,
      documentType: aiRes.output.documentType,
      structuredFields: aiRes.output.structuredFields,
      correctedText: null,
      correctedFields: null,
    });

    await OcrJobRepository.updateOne(
      { _id: ocrJobId, userId },
      { status: 'completed', reviewStatus: 'pending_review', errorMessage: null }
    );

    emitToUser(userId, SOCKET_EVENTS.OCR_COMPLETED, { ocrJobId, status: 'completed', result });

    await notificationService.dispatch({
      userId,
      type: 'ocr',
      title: `OCR Completed: ${job.originalName}`,
      body: `Extracted text (${Math.round(aiRes.output.confidence * 100)}% confidence) ready for review.`,
      idempotencyKey: `ocr-done:${ocrJobId}:${job.updatedAt}`,
      metadata: { ocrJobId },
    });

    logger.info('OCR worker completed', { ocrJobId });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await OcrJobRepository.updateOne(
      { _id: ocrJobId, userId },
      { status: 'failed', errorMessage }
    );
    emitToUser(userId, SOCKET_EVENTS.OCR_COMPLETED, { ocrJobId, status: 'failed', errorMessage });
    logger.error('OCR worker failed', { ocrJobId, error: errorMessage });
  }
}
