import { Type } from '@google/genai';
import JSZip from 'jszip';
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
import { extractPdfText, hasUsableText } from '../utils/pdfText.js';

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

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Word files are zip archives; the text is read directly because the AI model does not accept .docx input. */
async function extractDocxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const entry = zip.file('word/document.xml');
  if (!entry) throw new Error('The file is not a valid Word document');
  const xml = await entry.async('string');
  return xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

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
    } else if (doc.mimeType === DOCX_MIME) {
      extractionMethod = 'docx_xml_text';
      fullText = await extractDocxText(buffer);
    } else if (doc.mimeType === 'application/pdf') {
      // Most PDFs already contain their text. Reading it here costs nothing
      // and keeps uploads working when the model is busy or out of quota;
      // the model is only needed for a PDF that is really a scan.
      const direct = extractPdfText(buffer);
      if (hasUsableText(direct)) {
        extractionMethod = 'pdf_embedded_text';
        fullText = direct;
      } else {
        logger.info('PDF holds no embedded text; falling back to the model', { documentId });
      }
    }

    if (!String(fullText || '').trim() && !doc.mimeType.startsWith('text/') && doc.mimeType !== DOCX_MIME && doc.mimeType !== 'application/json') {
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

    if (!String(fullText || '').trim()) {
      throw new Error('No readable text was found in this file');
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

    /**
     * Summarising is best-effort. Once the text is out the document is
     * usable — searchable, chunkable, and answerable through Analyze, which
     * asks the assistant on demand — so a summary that fails must not throw
     * the document away with it.
     */
    let analysis = null;
    try {
      const analysisRes = await aiGateway.generateStructuredOutput(
        documentAnalysisSchema,
        `Summarize and classify the following document content.\n\nDocument Name: ${doc.name}\n\nContent:\n${fullText.slice(0, 18000)}`,
        { userId, requestId, operation: 'worker.documentSummarize', thinkingLevel: 'LOW' }
      );
      analysis = analysisRes.output;

      await DocumentAnalysisRepository.deleteMany({ documentId, userId });
      await DocumentAnalysisRepository.create({
        userId,
        documentId,
        summary: analysis.summary,
        classification: analysis.classification,
        keyTopics: analysis.keyTopics,
        entities: analysis.entities,
        actionItems: analysis.actionItems,
      });
    } catch (summaryErr) {
      logger.warn('Document summary failed; the extracted text is kept', {
        documentId,
        error: summaryErr instanceof Error ? summaryErr.message : String(summaryErr),
      });
    }

    const completedDoc = await DocumentRepository.updateOne(
      { _id: documentId, userId },
      {
        status: 'completed',
        pageCount: pages.length,
        summary: analysis?.summary ?? null,
        classification: analysis?.classification ?? null,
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
      summary: analysis?.summary ?? null,
      pageCount: pages.length,
      document: completedDoc,
    });

    await notificationService.dispatch({
      userId,
      type: 'document',
      title: `Document Ready: ${doc.name}`,
      body: analysis
        ? `Extracted ${pages.length} page(s) and generated summary (${analysis.classification}).`
        : `Extracted ${pages.length} page(s). Press Analyze for a summary.`,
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
