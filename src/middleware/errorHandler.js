import { AppError, ERROR_CODES } from '../constants/errors.js';
import { logger } from '../utils/logger.js';

function send(res, status, code, message, requestId, details) {
  res.status(status).json({
    success: false,
    error: { code, message, ...(details ? { details } : {}) },
    requestId,
  });
}

export function errorHandler(err, req, res, _next) {
  const requestId = req.requestId ?? null;

  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error(err.message, { requestId, code: err.code, path: req.path });
    }
    send(res, err.statusCode, err.code, err.message, requestId, err.details);
    return;
  }

  const name = err && typeof err === 'object' ? err.name : undefined;

  if (name === 'MulterError') {
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    send(
      res,
      tooLarge ? 413 : 400,
      ERROR_CODES.VALIDATION_ERROR,
      tooLarge ? 'Uploaded file is too large' : err.message || 'File upload failed',
      requestId
    );
    return;
  }

  // Malformed or oversized request bodies rejected by the body parser
  if (err && typeof err === 'object' && typeof err.type === 'string' && err.type.startsWith('entity.')) {
    const tooLarge = err.type === 'entity.too.large';
    send(
      res,
      tooLarge ? 413 : 400,
      ERROR_CODES.VALIDATION_ERROR,
      tooLarge ? 'Request body is too large' : 'Request body is not valid JSON',
      requestId
    );
    return;
  }

  // MongoDB / Mongoose errors that are the caller's fault, not the server's
  if (name === 'CastError') {
    const isId = err.kind === 'ObjectId' || err.path === '_id';
    send(
      res,
      isId ? 404 : 400,
      isId ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR,
      isId ? 'Resource not found' : `Invalid value for "${err.path}"`,
      requestId
    );
    return;
  }
  if (name === 'ValidationError' && err.errors) {
    const details = Object.values(err.errors).map((e) => ({ path: e.path, message: e.message }));
    send(res, 400, ERROR_CODES.VALIDATION_ERROR, 'Data validation failed', requestId, details);
    return;
  }
  if (err && typeof err === 'object' && err.code === 11000) {
    send(res, 409, ERROR_CODES.CONFLICT, 'A record with the same unique value already exists', requestId);
    return;
  }

  logger.error('Unhandled server error', {
    requestId,
    path: req.path,
    method: req.method,
    error: err instanceof Error ? err.message : String(err),
  });

  send(res, 500, ERROR_CODES.INTERNAL_ERROR, 'An unexpected internal error occurred', requestId);
}
