import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { sendSuccess } from '../../../utils/response.js';
import { documentsService } from '../services/documents.service.js';
import { uploadTextDocumentSchema } from '../validators/documents.validator.js';

export const documentsController = {
  async upload(req, res, next) {
    try {
      if (req.file) {
        const doc = await documentsService.uploadDocument({
          userId: req.user.id,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          buffer: req.file.buffer,
          displayName: typeof req.body?.name === 'string' ? req.body.name : undefined,
          requestId: req.requestId,
        });
        sendSuccess(res, doc, 202);
        return;
      }

      // Support JSON text document upload for rapid ingestion
      const parsed = uploadTextDocumentSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Provide either a multipart file upload or JSON { name, content }',
          parsed.error.issues
        );
      }

      const buffer = Buffer.from(parsed.data.content, 'utf8');
      const doc = await documentsService.uploadDocument({
        userId: req.user.id,
        originalName: parsed.data.name.endsWith('.txt') ? parsed.data.name : `${parsed.data.name}.txt`,
        mimeType: 'text/plain',
        buffer,
        displayName: parsed.data.name,
        requestId: req.requestId,
      });
      sendSuccess(res, doc, 202);
    } catch (err) {
      next(err);
    }
  },

  async list(req, res, next) {
    try {
      const documents = await documentsService.listDocuments(req.user.id);
      sendSuccess(res, { documents });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      const result = await documentsService.getDocument(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async deleteOne(req, res, next) {
    try {
      const result = await documentsService.deleteDocument(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async content(req, res, next) {
    try {
      const { buffer, mimeType, fileName } = await documentsService.getFileContent(
        req.user.id,
        String(req.params.id)
      );
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Cache-Control', 'private, max-age=0, no-cache');
      res.status(200).send(buffer);
    } catch (err) {
      next(err);
    }
  },

  async status(req, res, next) {
    try {
      const result = await documentsService.getStatus(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async analyze(req, res, next) {
    try {
      const result = await documentsService.triggerAnalysis(
        req.user.id,
        String(req.params.id),
        req.requestId
      );
      sendSuccess(res, result, 202);
    } catch (err) {
      next(err);
    }
  },

  async summary(req, res, next) {
    try {
      const result = await documentsService.getSummary(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
