import { Type } from '@google/genai';
import { QUEUES, SOCKET_EVENTS } from '../constants/events.js';
import {
  DocumentAnalysisRepository,
  DocumentPageRepository,
  DocumentRepository,
} from '../modules/documents/documents.repository.js';
import { enqueueJob } from '../queues/producers/job.producer.js';
import { aiGateway } from '../services/ai/ai.gateway.js';
import { notificationService } from '../services/email/notification.service.js';
import { storageService } from '../services/storage/storage.service.js';
import { emitToUser } from '../sockets/events.js';
import { logger } from '../utils/logger.js';

const documentAnalysisSchema = {
  type: Type.OBJECT,
  properties: {
    summary: { type: Type.STRING },
    classification: { type: Type.STRING },
    keyTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
    entities: { type: Type.ARRAY, items: { type: Type.STRING } },
    actionItems: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ['summary', 'classification', 'keyTopics', 'entities', 'actionItems'],
};

function splitIntoPages(text, charsPerPage = 3200) {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [''];
  const pages = [];
  for (let i = 0; i < normalized.length; i += charsPerPage) {
    pages.push(normalized.slice(i, i + charsPerPage));
  }
  return pages;
}

export async function processDocumentJob(data) {
  const documentId = String(data.documentId || '');
  const userId = String(data.userId || '');
  const requestId = data.requestId ? String(data.requestId) : undefined;
  if (!documentId || !userId) return;

  const doc = await DocumentRepository.findOne({ _id: documentId, userId });
  if (!doc) return;

  try {
    await DocumentRepository.updateOne({ _id: documentId, userId }, { status: 'processing' });
    emitToUser(userId, SOCKET_EVENTS.DOCUMENT_PROCESSING, { documentId, status: 'processing' });

    const buffer = await storageService.readPrivateObject(doc.storageKey);
    let fullText = '';
    let extractionMethod = 'utf8_text';

    if (doc.mimeType.startsWith('text/') || doc.mimeType === 'application/json') {
      fullText = buffer.toString('utf8');
    } else {
      extractionMethod = 'gemini_multimodal_extract';
      const extractRes = await aiGateway.generateText(
        'Extract all readable text, headings, and tables cleanly from this file. Preserve page breaks if discernible.',
        {
          userId,
          requestId,
          operation: 'worker.documentExtract',
          inlineParts: [{ mimeType: doc.mimeType, data: buffer.toString('base64') }],
        }
      );
      fullText = extractRes.output;
    }

    await DocumentPageRepository.deleteMany({ documentId, userId });
    const pages = splitIntoPages(fullText);
    for (let i = 0; i < pages.length; i++) {
      await DocumentPageRepository.create({
        userId,
        documentId,
        pageNumber: i + 1,
        text: pages[i],
      });
    }

    const analysisRes = await aiGateway.generateStructuredOutput(
      documentAnalysisSchema,
      `Summarize and classify the following document content.\n\nDocument Name: ${doc.name}\n\nContent:\n${fullText.slice(0, 18000)}`,
      { userId, requestId, operation: 'worker.documentSummarize', thinkingLevel: 'LOW' }
    );

    await DocumentAnalysisRepository.deleteMany({ documentId, userId });
    await DocumentAnalysisRepository.create({
      userId,
      documentId,
      summary: analysisRes.output.summary,
      classification: analysisRes.output.classification,
      keyTopics: analysisRes.output.keyTopics,
      entities: analysisRes.output.entities,
      actionItems: analysisRes.output.actionItems,
    });

    const completedDoc = await DocumentRepository.updateOne(
      { _id: documentId, userId },
      {
        status: 'completed',
        pageCount: pages.length,
        summary: analysisRes.output.summary,
        classification: analysisRes.output.classification,
        extractionMethod,
        errorMessage: null,
      }
    );

    await enqueueJob(
      QUEUES.EMBEDDING,
      'embed-document-chunks',
      { documentId, userId, requestId },
      { jobId: `emb-${documentId}-${Date.now()}` }
    );

    emitToUser(userId, SOCKET_EVENTS.DOCUMENT_COMPLETED, {
      documentId,
      status: 'completed',
      summary: analysisRes.output.summary,
      pageCount: pages.length,
      document: completedDoc,
    });

    await notificationService.dispatch({
      userId,
      type: 'document',
      title: `Document Ready: ${doc.name}`,
      body: `Extracted ${pages.length} page(s) and generated summary (${analysisRes.output.classification}).`,
      idempotencyKey: `doc-ready:${documentId}:${doc.updatedAt}`,
      metadata: { documentId },
    });

    logger.info('Document worker completed', { documentId, pageCount: pages.length });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await DocumentRepository.updateOne(
      { _id: documentId, userId },
      { status: 'failed', errorMessage }
    );
    emitToUser(userId, SOCKET_EVENTS.DOCUMENT_COMPLETED, {
      documentId,
      status: 'failed',
      errorMessage,
    });
    logger.error('Document worker failed', { documentId, error: errorMessage });
  }
}
