import { AppError, ERROR_CODES } from '../constants/errors.js';

export function authorize(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      next(new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication required'));
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      next(new AppError(403, ERROR_CODES.FORBIDDEN, 'Insufficient permissions for this resource'));
      return;
    }
    next();
  };
}
