import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { isMongoConnected } from '../config/database.js';
import { env } from '../config/env.js';
import { isRedisReady } from '../config/redis.js';
import { isMailConfigured } from './services/email/mailer.js';
import { AppError, ERROR_CODES } from './constants/errors.js';
import { correlationIdMiddleware } from './middleware/correlationId.js';
import { errorHandler } from './middleware/errorHandler.js';
import { apiRateLimiter } from './middleware/rateLimit.js';
import { sanitizeInputs } from './middleware/validate.js';
import { activityLog } from './middleware/activityLog.js';
import superadminRoutes from './modules/superadmin/superadmin.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';
import agentRoutes from './modules/agent/agent.routes.js';
import appointmentsRoutes from './modules/appointments/appointments.routes.js';
import authRoutes from './modules/auth/auth.routes.js';
import callAssistantRoutes from './modules/call-assistant/callAssistant.routes.js';
import callsRoutes from './modules/calls/calls.routes.js';
import recordingsRoutes from './modules/calls/recordings.routes.js';
import plivoWebhookRoutes from './modules/calls/plivoWebhook.routes.js';
import telephonyWebhookRoutes from './modules/calls/telephonyWebhook.routes.js';
import calendarRoutes from './modules/calendar/calendar.routes.js';
import documentChatRoutes from './modules/document-chat/documentChat.routes.js';
import documentsRoutes from './modules/documents/documents.routes.js';
import notificationsRoutes from './modules/notifications/notifications.routes.js';
import ocrRoutes from './modules/ocr/ocr.routes.js';
import notesRoutes from './modules/notes/notes.routes.js';
import personalCallsRoutes from './modules/personal-calls/personalCalls.routes.js';
import remindersRoutes from './modules/reminders/reminders.routes.js';
import tasksRoutes from './modules/tasks/tasks.routes.js';
import circleRoutes from './modules/circle/circle.routes.js';
import plannerRoutes from './modules/planner/planner.routes.js';
import broadcastsRoutes from './modules/broadcasts/broadcasts.routes.js';
import razorpayWebhookRoutes from './modules/subscriptions/razorpayWebhook.routes.js';
import smsRoutes from './modules/sms/sms.routes.js';
import smsWebhookRoutes from './modules/sms/smsWebhook.routes.js';
import verifyRoutes from './modules/verify/verify.routes.js';
import whatsappRoutes from './modules/whatsapp/whatsapp.routes.js';
import whatsappWebhookRoutes from './modules/whatsapp/whatsappWebhook.routes.js';
import subscriptionsRoutes from './modules/subscriptions/subscriptions.routes.js';
import usersRoutes from './modules/users/users.routes.js';
import { sendSuccess } from './utils/response.js';

export function createBackendApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(correlationIdMiddleware);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    })
  );

  const allowedOrigins = env.CORS_ALLOWED_ORIGINS
    ? env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : [];
  if (env.APP_URL && !allowedOrigins.includes(env.APP_URL)) {
    allowedOrigins.push(env.APP_URL);
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const isLocalDev =
          env.NODE_ENV !== 'production' &&
          (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'));
        if (allowedOrigins.includes(origin) || isLocalDev) {
          return callback(null, true);
        }
        return callback(new AppError(403, ERROR_CODES.FORBIDDEN, 'Origin not allowed by CORS policy'));
      },
      credentials: true,
    })
  );

  // Razorpay and Meta both sign the exact bytes they send, so the raw body is
  // kept for their webhook routes — re-serialising the parsed body would
  // change key order and whitespace, and the digest would never match.
  const RAW_BODY_PATHS = ['/api/v1/webhooks/razorpay', '/api/v1/webhooks/whatsapp'];
  app.use(
    express.json({
      limit: '15mb',
      verify: (req, _res, buf) => {
        if (RAW_BODY_PATHS.some((prefix) => req.originalUrl.startsWith(prefix))) req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());
  app.use('/api/v1/webhooks/razorpay', razorpayWebhookRoutes);
  app.use('/api/v1/webhooks/whatsapp', whatsappWebhookRoutes);
  app.use('/api/v1', sanitizeInputs);
  app.use('/api/v1', apiRateLimiter);
  app.use('/api/v1', activityLog);

  // Health & operational status
  app.get('/api/v1/health', (_req, res) => {
    sendSuccess(res, {
      status: 'ok',
      service: 'my-smart-assistant-ai-backend',
      runtime: 'javascript-esm',
      timestamp: new Date().toISOString(),
      dependencies: {
        mongodb: isMongoConnected() ? 'connected' : 'standalone_repository',
        redis: isRedisReady() ? 'connected' : 'in_process_workers',
        geminiConfigured: Boolean(
          (process.env.GEMINI_API_KEY || env.GEMINI_API_KEY) &&
            (process.env.GEMINI_API_KEY || env.GEMINI_API_KEY) !== 'MY_GEMINI_API_KEY'
        ),
        s3Configured: env.HAS_S3,
        emailConfigured: isMailConfigured(),
        whatsappConfigured: env.HAS_WHATSAPP,
      },
    });
  });

  // 12 Domain Modules + Webhooks under /api/v1
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', usersRoutes);
  app.use('/api/v1/calls', callsRoutes);
  app.use('/api/v1/recordings', recordingsRoutes);
  app.use('/api/v1/call-settings', callAssistantRoutes);
  app.use('/api/v1/webhooks/telephony', telephonyWebhookRoutes);
  app.use('/api/v1/webhooks/plivo', plivoWebhookRoutes);
  app.use('/api/v1/appointments', appointmentsRoutes);
  app.use('/api/v1/personal-calls', personalCallsRoutes);
  app.use('/api/v1/webhooks/sms', smsWebhookRoutes);
  app.use('/api/v1/sms', smsRoutes);
  app.use('/api/v1/verify', verifyRoutes);
  app.use('/api/v1/documents', documentsRoutes);
  app.use('/api/v1/document-chats', documentChatRoutes);
  app.use('/api/v1/ocr', ocrRoutes);
  app.use('/api/v1/calendar', calendarRoutes);
  app.use('/api/v1/reminders', remindersRoutes);
  app.use('/api/v1/tasks', tasksRoutes);
  app.use('/api/v1/circle', circleRoutes);
  app.use('/api/v1/planner', plannerRoutes);
  app.use('/api/v1/broadcasts', broadcastsRoutes);
  app.use('/api/v1/notes', notesRoutes);
  app.use('/api/v1/notifications', notificationsRoutes);
  app.use('/api/v1/whatsapp', whatsappRoutes);
  app.use('/api/v1/subscriptions', subscriptionsRoutes);
  app.use('/api/v1/admin', adminRoutes);
  app.use('/api/v1/superadmin', superadminRoutes);
  app.use('/api/v1/agent', agentRoutes);

  // Unknown API routes return consistent JSON 404
  app.use('/api', (_req, _res, next) => {
    next(new AppError(404, ERROR_CODES.NOT_FOUND, 'API endpoint not found'));
  });

  app.use(errorHandler);

  return app;
}
