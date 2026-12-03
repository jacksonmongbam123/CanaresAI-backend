import { AppError, ERROR_CODES } from '../constants/errors.js';
import { logger } from '../utils/logger.js';

export function errorHandler(err, req, res, _next) {
  const requestId = req.requestId ?? null;

  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error(err.message, { requestId, code: err.code, path: req.path });
    }
    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      requestId,
    });
    return;
  }

  if (err && typeof err === 'object' && 'name' in err && err.name === 'MulterError') {
    res.status(400).json({
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: err.message || 'File upload failed',
      },
      requestId,
    });
    return;
  }

  logger.error('Unhandled server error', {
    requestId,
    path: req.path,
    method: req.method,
    error: err instanceof Error ? err.message : String(err),
  });

  res.status(500).json({
    success: false,
    error: {
      code: ERROR_CODES.INTERNAL_ERROR,
      message: 'An unexpected internal error occurred',
    },
    requestId,
  });
}
