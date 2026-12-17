import path from 'node:path';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { storageService } from '../../../services/storage/storage.service.js';
import { validateFileMagicBytes } from '../../../utils/crypto.js';
import { subscriptionsService } from '../../subscriptions/services/subscriptions.service.js';
import { UsageLogRepository } from '../../subscriptions/subscriptions.repository.js';
import {
  DocumentAnalysisRepository,
  DocumentChunkRepository,
  DocumentPageRepository,
  DocumentRepository,
} from '../documents.repository.js';

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const MIME_BY_EXTENSION = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/**
 * Browsers and API clients often label .md, .csv and .docx uploads as
 * application/octet-stream (or leave the type empty). Fall back to the file extension;
 * the content signature is still checked afterwards.
 */
function resolveMimeType(originalName, declaredType) {
  const declared = String(declaredType || '').split(';')[0].trim().toLowerCase();
  if (ALLOWED_MIME_TYPES.has(declared)) return declared;
  return MIME_BY_EXTENSION[path.extname(originalName || '').toLowerCase()] || declared;
}

function sanitizeDocument(doc) {
  const { storageKey: _omitStorageKey, checksumSha256: _omitChecksum, ...safe } = doc;
  return safe;
}

export const documentsService = {
  async uploadDocument(input) {
    const params = { ...input, mimeType: resolveMimeType(input.originalName, input.mimeType) };
    if (!ALLOWED_MIME_TYPES.has(params.mimeType)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Unsupported MIME type: ${params.mimeType}`);
    }

    await subscriptionsService.assertQuota(params.userId, 'document', params.buffer.length);

    if (!validateFileMagicBytes(params.buffer, params.mimeType)) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'File signature does not match declared MIME type'
      );
    }

    const ext = path.extname(params.originalName).replace('.', '') || 'txt';
    const { storageKey, checksumSha256 } = await storageService.uploadPrivateObject({
      userId: params.userId,
      folder: 'documents',
      extension: ext,
      mimeType: params.mimeType,
      buffer: params.buffer,
    });

    const doc = await DocumentRepository.create({
      userId: params.userId,
      name: params.displayName?.trim() || params.originalName,
      originalName: params.originalName,
      mimeType: params.mimeType,
      fileSizeBytes: params.buffer.length,
      storageKey,
      checksumSha256,
      status: 'queued',
      pageCount: 0,
      summary: null,
      classification: null,
      extractionMethod: null,
      errorMessage: null,
    });

    await UsageLogRepository.create({
      userId: params.userId,
      category: 'document_upload',
      operation: 'documents.upload',
      provider: 'storage',
      model: null,
      units: 1,
      latencyMs: 0,
      requestId: params.requestId ?? null,
    });

    await enqueueJob(
      QUEUES.DOCUMENT,
      'extract-and-summarize',
      { documentId: String(doc._id), userId: params.userId, requestId: params.requestId },
      { jobId: `doc-${String(doc._id)}` }
    );

    return sanitizeDocument(doc);
  },

  async listDocuments(userId) {
    const docs = await DocumentRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 100 });
    return docs.map(sanitizeDocument);
  },

  async getDocument(userId, documentId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Document not found');
    const pages = await DocumentPageRepository.findMany(
      { documentId, userId },
      { sort: { pageNumber: 1 } }
    );
    const analysis = await DocumentAnalysisRepository.findOne({ documentId, userId });
    return { document: sanitizeDocument(doc), pages, analysis };
  },

  /** Raw file bytes for viewing/downloading — the doc's own stored copy, not a re-derived export. */
  async getFileContent(userId, documentId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Document not found');
    if (!doc.storageKey) {
      throw new AppError(404, ERROR_CODES.STORAGE_ERROR, 'This document has no stored file to view');
    }
    const buffer = await storageService.readPrivateObject(doc.storageKey);
    return {
      buffer,
      mimeType: doc.mimeType || 'application/octet-stream',
      fileName: doc.originalName || doc.name || 'document',
    };
  },

  /**
   * Lightest-weight lookup for "does this document exist and belong to this user" —
   * used when wiring a just-uploaded documentId into an agent run, where a missing or
   * foreign id should be silently skipped rather than thrown as a 404. Returns null
   * instead of throwing, and fetches none of the heavier page/analysis/chunk data.
   */
  async getBasicInfo(userId, documentId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) return null;
    return { id: String(doc._id), name: doc.name, status: doc.status, mimeType: doc.mimeType };
  },

  async getStatus(userId, documentId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Document not found');
    const chunkCount = await DocumentChunkRepository.count({ documentId, userId });
    return {
      id: String(doc._id),
      status: doc.status,
      pageCount: doc.pageCount,
      chunkCount,
      errorMessage: doc.errorMessage,
      updatedAt: doc.updatedAt,
    };
  },

  async triggerAnalysis(userId, documentId, requestId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Document not found');

    await DocumentRepository.updateOne({ _id: documentId, userId }, { status: 'queued', errorMessage: null });
    await enqueueJob(
      QUEUES.DOCUMENT,
      'reanalyze',
      { documentId, userId, requestId },
      { jobId: `doc-re-${documentId}-${Date.now()}` }
    );

    return { documentId, status: 'queued' };
  },

  async getSummary(userId, documentId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Document not found');
    const analysis = await DocumentAnalysisRepository.findOne({ documentId, userId });
    return {
      documentId: String(doc._id),
      status: doc.status,
      summary: analysis?.summary ?? doc.summary,
      classification: analysis?.classification ?? doc.classification,
      keyTopics: analysis?.keyTopics ?? [],
      entities: analysis?.entities ?? [],
      actionItems: analysis?.actionItems ?? [],
    };
  },

  async deleteDocument(userId, documentId) {
    const doc = await DocumentRepository.findOne({ _id: documentId, userId });
    if (!doc) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Document not found');

    await storageService.deletePrivateObject(doc.storageKey);
    await Promise.all([
      DocumentPageRepository.deleteMany({ documentId, userId }),
      DocumentChunkRepository.deleteMany({ documentId, userId }),
      DocumentAnalysisRepository.deleteMany({ documentId, userId }),
      DocumentRepository.deleteOne({ _id: documentId, userId }),
    ]);

    return { deleted: true, documentId };
  },
};
