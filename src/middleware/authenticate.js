import { AppError, ERROR_CODES } from '../constants/errors.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { SessionRepository, UserRepository } from '../modules/auth/auth.repository.js';

export async function authenticate(req, _res, next) {
  try {
    const authHeader = req.header('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication token is required');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication token is empty');
    }

    const payload = verifyAccessToken(token);
    const session = await SessionRepository.findById(payload.sessionId);
    if (!session || session.revokedAt) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Session has been revoked or expired');
    }

    const user = await UserRepository.findById(payload.sub);
    if (!user || user.status !== 'active') {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'User account is inactive or unavailable');
    }

    req.user = {
      id: String(user._id),
      email: String(user.email),
      role: user.role,
      sessionId: payload.sessionId,
    };

    next();
  } catch (err) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    next(new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid or expired access token'));
  }
}
