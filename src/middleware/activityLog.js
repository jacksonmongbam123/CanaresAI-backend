import { ActivityRepository } from '../modules/superadmin/superadmin.repository.js';
import { logger } from '../utils/logger.js';

/** Records each signed-in request once it has been answered, for the superadmin's logs. */
export function activityLog(req, res, next) {
  const started = Date.now();
  const path = req.originalUrl.split('?')[0].slice(0, 200);
  res.on('finish', () => {
    // The superadmin's own reading of the logs would only fill them.
    if (!req.user || path.startsWith('/api/v1/superadmin')) return;
    ActivityRepository.create({
      userId: req.user.id,
      method: req.method,
      path,
      status: res.statusCode,
      durationMs: Date.now() - started,
      ipAddress: req.ip ?? null,
      userAgent: String(req.get('user-agent') || '').slice(0, 200),
    }).catch((err) => logger.warn('Could not record activity', { error: err.message }));
  });
  next();
}
