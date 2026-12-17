import { z } from 'zod';
import { registerTool } from '../registry.js';
import { ocrService } from '../../../modules/ocr/services/ocr.service.js';

// The agent cannot itself upload a new image — it has no file-bytes channel, and
// uploadImage() needs a Buffer the user supplied through the existing upload endpoint.
// "Extract information from uploaded images" therefore means: re-run extraction on an
// image the user already uploaded (ocr.extract, below), and read back what was extracted
// (ocr.list / ocr.get). Uploading stays an existing-API-only action.
export function registerOcrTools() {
  registerTool({
    name: 'ocr.list',
    specialist: 'documents',
    description:
      "List the user's OCR jobs — a separate feature from the Documents library, only for images uploaded specifically through OCR (receipts, scanned " +
      'photos, etc). A PDF or Word file uploaded through Documents is never an OCR job and never appears here, however its text was extracted — look ' +
      "it up with documents.get_info/documents.search instead. An empty list here says nothing about whether a document's text extraction succeeded.",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const jobs = await ocrService.listJobs(ctx.userId);
      return jobs.map((j) => ({
        id: String(j._id),
        originalName: j.originalName,
        status: j.status,
        reviewStatus: j.reviewStatus,
        hasResult: Boolean(j.result),
      }));
    },
    summarize(result) {
      return `Found ${result.length} OCR job(s).`;
    },
  });

  registerTool({
    name: 'ocr.get',
    specialist: 'documents',
    description: "Retrieve the previously extracted text and fields for one of the user's OCR jobs by id.",
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({ ocrJobId: z.string().min(1) }),
    async handler(ctx, args) {
      const { job, result } = await ocrService.getJob(ctx.userId, args.ocrJobId);
      return {
        id: String(job._id),
        originalName: job.originalName,
        status: job.status,
        reviewStatus: job.reviewStatus,
        errorMessage: job.errorMessage,
        extractedText: result?.correctedText ?? result?.extractedText ?? null,
        extractedFields: result?.correctedFields ?? result?.structuredFields ?? null,
      };
    },
    summarize(result) {
      return result.extractedText ? `Extracted text retrieved for "${result.originalName}".` : `No extracted result yet (status: ${result.status}).`;
    },
  });

  registerTool({
    name: 'ocr.extract',
    specialist: 'documents',
    description:
      'Re-run text/field extraction on one of the user\'s already-uploaded images by OCR job id. Use this to (re)produce extracted information; it does not accept new image uploads.',
    risk: 'write',
    idempotent: true,
    args: z.object({ ocrJobId: z.string().min(1) }),
    async handler(ctx, args) {
      return ocrService.reprocess(ctx.userId, args.ocrJobId, ctx.requestId);
    },
    async verify(ctx, args) {
      const { job } = await ocrService.getJob(ctx.userId, args.ocrJobId).catch(() => ({ job: null }));
      if (!job) return { ok: false, note: 'OCR job not found on re-read.' };
      return job.status === 'failed' ? { ok: false, note: `OCR job failed: ${job.errorMessage || 'unknown error'}.` } : { ok: true };
    },
    summarize(result) {
      return `Re-queued OCR job ${result.ocrJobId} for extraction.`;
    },
  });
}
