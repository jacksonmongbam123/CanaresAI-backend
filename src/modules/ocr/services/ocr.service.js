import path from 'node:path';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { storageService } from '../../../services/storage/storage.service.js';
import { validateFileMagicBytes } from '../../../utils/crypto.js';
import { subscriptionsService } from '../../subscriptions/services/subscriptions.service.js';
import { UsageLogRepository } from '../../subscriptions/subscriptions.repository.js';
import { OcrJobRepository, OcrResultRepository } from '../ocr.repository.js';

const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function sanitizeJob(job) {
  const { storageKey: _omit, ...safe } = job;
  return safe;
}

export const ocrService = {
  async uploadImage(params) {
    if (!ALLOWED_IMAGE_MIME.has(params.mimeType)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Unsupported image type: ${params.mimeType}`);
    }

    await subscriptionsService.assertQuota(params.userId, 'ocr', params.buffer.length);

    if (!validateFileMagicBytes(params.buffer, params.mimeType)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Image signature does not match MIME type');
    }

    const ext = path.extname(params.originalName).replace('.', '') || 'png';
    const { storageKey } = await storageService.uploadPrivateObject({
      userId: params.userId,
      folder: 'ocr',
      extension: ext,
      mimeType: params.mimeType,
      buffer: params.buffer,
    });

    const job = await OcrJobRepository.create({
      userId: params.userId,
      originalName: params.originalName,
      mimeType: params.mimeType,
      fileSizeBytes: params.buffer.length,
      storageKey,
      status: 'queued',
      reviewStatus: 'pending_review',
      errorMessage: null,
    });

    await UsageLogRepository.create({
      userId: params.userId,
      category: 'ocr_job',
      operation: 'ocr.upload',
      provider: 'storage',
      model: null,
      units: 1,
      latencyMs: 0,
      requestId: params.requestId ?? null,
    });

    await enqueueJob(
      QUEUES.OCR,
      'process-ocr',
      { ocrJobId: String(job._id), userId: params.userId, requestId: params.requestId },
      { jobId: `ocr-${String(job._id)}` }
    );

    return sanitizeJob(job);
  },

  async listJobs(userId) {
    const jobs = await OcrJobRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 100 });
    const results = await OcrResultRepository.findMany({ userId });
    const resultMap = new Map(results.map((r) => [String(r.ocrJobId), r]));
    return jobs.map((j) => ({
      ...sanitizeJob(j),
      result: resultMap.get(String(j._id)) ?? null,
    }));
  },

  async getJob(userId, ocrJobId) {
    const job = await OcrJobRepository.findOne({ _id: ocrJobId, userId });
    if (!job) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'OCR job not found');
    const result = await OcrResultRepository.findOne({ ocrJobId, userId });
    return { job: sanitizeJob(job), result };
  },

  async reprocess(userId, ocrJobId, requestId) {
    const job = await OcrJobRepository.findOne({ _id: ocrJobId, userId });
    if (!job) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'OCR job not found');

    await OcrJobRepository.updateOne(
      { _id: ocrJobId, userId },
      { status: 'queued', errorMessage: null }
    );

    await enqueueJob(
      QUEUES.OCR,
      'reprocess-ocr',
      { ocrJobId, userId, requestId },
      { jobId: `ocr-re-${ocrJobId}-${Date.now()}` }
    );

    return { ocrJobId, status: 'queued' };
  },

  async reviewResult(userId, ocrJobId, input) {
    const job = await OcrJobRepository.findOne({ _id: ocrJobId, userId });
    if (!job) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'OCR job not found');

    const updatedJob = await OcrJobRepository.updateOne(
      { _id: ocrJobId, userId },
      { reviewStatus: input.reviewStatus }
    );

    const updatedResult = await OcrResultRepository.updateOne(
      { ocrJobId, userId },
      {
        ...(input.correctedText !== undefined ? { correctedText: input.correctedText } : {}),
        ...(input.correctedFields !== undefined ? { correctedFields: input.correctedFields } : {}),
      }
    );

    return { job: updatedJob ? sanitizeJob(updatedJob) : null, result: updatedResult };
  },

  async deleteJob(userId, ocrJobId) {
    const job = await OcrJobRepository.findOne({ _id: ocrJobId, userId });
    if (!job) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'OCR job not found');

    await storageService.deletePrivateObject(job.storageKey);
    await OcrResultRepository.deleteMany({ ocrJobId, userId });
    await OcrJobRepository.deleteOne({ _id: ocrJobId, userId });
    return { deleted: true, ocrJobId };
  },
};
