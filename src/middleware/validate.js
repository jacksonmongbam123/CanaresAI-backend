import { AppError, ERROR_CODES } from '../constants/errors.js';

function sanitizeNoSqlOperators(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeNoSqlOperators(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean = {};
    for (const [key, val] of Object.entries(value)) {
      if (key.startsWith('$') || key.includes('.')) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Disallowed key pattern in input: ${key}`);
      }
      clean[key] = sanitizeNoSqlOperators(val, depth + 1);
    }
    return clean;
  }
  return value;
}

export function sanitizeInputs(req, _res, next) {
  try {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      req.body = sanitizeNoSqlOperators(req.body);
    }
    if (req.query && typeof req.query === 'object') {
      sanitizeNoSqlOperators(req.query);
    }
    next();
  } catch (err) {
    next(err);
  }
}

export function validate(schemas) {
  return (req, _res, next) => {
    try {
      if (schemas.params) {
        const result = schemas.params.safeParse(req.params);
        if (!result.success) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid URL parameters', result.error.issues);
        }
        req.params = result.data;
      }
      if (schemas.query) {
        const result = schemas.query.safeParse(req.query);
        if (!result.success) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid query parameters', result.error.issues);
        }
        Object.assign(req.query, result.data);
      }
      if (schemas.body) {
        const result = schemas.body.safeParse(req.body);
        if (!result.success) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Request body validation failed', result.error.issues);
        }
        req.body = result.data;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
