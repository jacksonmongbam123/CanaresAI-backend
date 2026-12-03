import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { sendSuccess } from '../../../utils/response.js';
import { ocrService } from '../services/ocr.service.js';
import { uploadBase64OcrSchema } from '../validators/ocr.validator.js';

export const ocrController = {
  async upload(req, res, next) {
    try {
      if (req.file) {
        const job = await ocrService.uploadImage({
          userId: req.user.id,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          buffer: req.file.buffer,
          requestId: req.requestId,
        });
        sendSuccess(res, job, 202);
        return;
      }

      const parsed = uploadBase64OcrSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Provide either a multipart image file or JSON { originalName, mimeType, base64Data }',
          parsed.error.issues
        );
      }

      const cleanBase64 = parsed.data.base64Data.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(cleanBase64, 'base64');
      const job = await ocrService.uploadImage({
        userId: req.user.id,
        originalName: parsed.data.originalName,
        mimeType: parsed.data.mimeType,
        buffer,
        requestId: req.requestId,
      });
      sendSuccess(res, job, 202);
    } catch (err) {
      next(err);
    }
  },

  async list(req, res, next) {
    try {
      const jobs = await ocrService.listJobs(req.user.id);
      sendSuccess(res, { jobs });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      const detail = await ocrService.getJob(req.user.id, String(req.params.id));
      sendSuccess(res, detail);
    } catch (err) {
      next(err);
    }
  },

  async reprocess(req, res, next) {
    try {
      const result = await ocrService.reprocess(req.user.id, String(req.params.id), req.requestId);
      sendSuccess(res, result, 202);
    } catch (err) {
      next(err);
    }
  },

  async review(req, res, next) {
    try {
      const result = await ocrService.reviewResult(req.user.id, String(req.params.id), req.body);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async deleteOne(req, res, next) {
    try {
      const result = await ocrService.deleteJob(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
