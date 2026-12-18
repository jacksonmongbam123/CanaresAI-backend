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

/**
 * What a model is asked when it is handed a file with no text layer of its own.
 *
 * A scanned PDF only needs its text read out. A picture needs more than that: the
 * question that follows an image upload is usually "what is this?", and a photo of
 * a part, a site or a product may hold no text at all — asked only to "extract all
 * readable text", the model has nothing to return and the upload fails or stores an
 * empty answer. So an image is described first and transcribed second, under two
 * fixed labels the assistant can quote from later.
 */
const SCAN_READ_PROMPT =
  'Extract all readable text, headings, and tables cleanly from this file. Preserve page breaks if discernible.';

const IMAGE_READ_PROMPT = [
  'Read this image for someone who cannot see it and will be asked questions about it later.',
  'Answer in exactly two labelled parts.',
  '',
  'WHAT IT SHOWS: Say plainly what the picture is — the kind of image (photo, screenshot, receipt, invoice, label, drawing, chart, handwritten note) and what is in it: the objects, people, setting, colours, and any brand, product or model names you can make out. Be specific; name the thing rather than calling it "an object" or "a device". Mention anything that looks damaged, unusual or important.',
  '',
  'TEXT IN THE IMAGE: Copy out every piece of visible text exactly as written, top to bottom, keeping numbers, units, dates, codes and table rows intact. If there is no text at all, write "None".',
].join('\n');

/**
 * True when a model's "extraction" is not about the file at all but a request to be
 * sent one — what a model says when the file never reached it. Cheap insurance: file
 * routing (ai.gateway.js) is what stops this happening, but if it ever does again the
 * document must end up failed, with a reason, not "completed" with this stored as its
 * contents for the assistant to read back to the user as though it were the file.
 *
 * Kept deliberately narrow, so a real file is not thrown away for containing such a
 * sentence: only a short reply is ever judged (a non-answer is a line or two; a real
 * extraction rarely is), and never one that follows the labelled format an image
 * reading is asked for.
 */
function looksLikeNoFileReply(text) {
  const reply = String(text || '').trim();
  if (!reply || reply.length > 500) return false;
  if (/WHAT IT SHOWS\s*:/i.test(reply)) return false;
  const lower = reply.toLowerCase();
  // "Please send the document" is also what a scanned letter might say; it only
  // counts when the reply is talking about its own job of reading the file.
  const aboutItsOwnTask = /\b(extract|transcrib|analy[sz]e|process|read it|help you|i can|i'll|i will|me to)\b/.test(lower);
  return (
    (aboutItsOwnTask &&
      /(please|kindly)\s+(upload|provide|share|attach|send)\b.{0,60}\b(file|image|document|photo|picture)/.test(lower)) ||
    /(\bno\b|\bnot\b|n't\b).{0,40}\b(file|image|document|attachment)s?\b.{0,40}\b(attached|provided|included|shared|uploaded)/.test(lower) ||
    /(can't|cannot|unable to|n't)\s+(see|view|access|open)\b.{0,40}\b(file|image|document|attachment)/.test(lower)
  );
}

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
      const isImage = doc.mimeType.startsWith('image/');
      // The gateway sends this to a provider that can actually read the file
      // (see fileReaders in ai.gateway.js), whichever AI_PROVIDER is set.
      const extractRes = await aiGateway.generateText(isImage ? IMAGE_READ_PROMPT : SCAN_READ_PROMPT, {
        userId,
        requestId,
        operation: 'worker.documentExtract',
        inlineParts: [{ mimeType: doc.mimeType, data: buffer.toString('base64') }],
      });
      extractionMethod = `${extractRes.provider}_${isImage ? 'image_read' : 'multimodal_extract'}`;
      fullText = extractRes.output;
      if (looksLikeNoFileReply(fullText)) {
        throw new Error(
          `The AI model (${extractRes.provider}) replied as though no file was attached, so nothing was read from it`
        );
      }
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
