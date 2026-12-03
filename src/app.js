import fs from 'node:fs/promises';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import JSZip from 'jszip';
import { isMongoConnected } from '../config/database.js';
import { env } from '../config/env.js';
import { isRedisReady } from '../config/redis.js';
import { AppError, ERROR_CODES } from './constants/errors.js';
import { correlationIdMiddleware } from './middleware/correlationId.js';
import { errorHandler } from './middleware/errorHandler.js';
import { apiRateLimiter } from './middleware/rateLimit.js';
import { sanitizeInputs } from './middleware/validate.js';
import adminRoutes from './modules/admin/admin.routes.js';
import authRoutes from './modules/auth/auth.routes.js';
import callAssistantRoutes from './modules/call-assistant/callAssistant.routes.js';
import callsRoutes from './modules/calls/calls.routes.js';
import telephonyWebhookRoutes from './modules/calls/telephonyWebhook.routes.js';
import calendarRoutes from './modules/calendar/calendar.routes.js';
import documentChatRoutes from './modules/document-chat/documentChat.routes.js';
import documentsRoutes from './modules/documents/documents.routes.js';
import notificationsRoutes from './modules/notifications/notifications.routes.js';
import ocrRoutes from './modules/ocr/ocr.routes.js';
import remindersRoutes from './modules/reminders/reminders.routes.js';
import subscriptionsRoutes from './modules/subscriptions/subscriptions.routes.js';
import usersRoutes from './modules/users/users.routes.js';
import { sendSuccess } from './utils/response.js';

const BACKEND_ROOT = path.resolve(process.cwd(), 'backend');
const EXCLUDED_DIRS = new Set(['node_modules', '.data', 'storage_private', 'dist']);

async function collectBackendFiles(dir, baseDir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const fullPath = path.resolve(dir, entry.name);
    if (!fullPath.startsWith(baseDir + path.sep)) continue;

    if (entry.isDirectory()) {
      const nested = await collectBackendFiles(fullPath, baseDir);
      results.push(...nested);
    } else if (entry.isFile()) {
      const content = await fs.readFile(fullPath, 'utf8');
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
      results.push({
        path: `backend/${relPath}`,
        sizeBytes: Buffer.byteLength(content, 'utf8'),
        content,
      });
    }
  }
  return results;
}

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
        if (
          allowedOrigins.includes(origin) ||
          origin.startsWith('http://localhost:') ||
          origin.startsWith('http://127.0.0.1:')
        ) {
          return callback(null, true);
        }
        return callback(new AppError(403, ERROR_CODES.FORBIDDEN, 'Origin not allowed by CORS policy'));
      },
      credentials: true,
    })
  );

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());
  app.use('/api/v1', sanitizeInputs);
  app.use('/api/v1', apiRateLimiter);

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
      },
    });
  });

  // Backend source inspection & ZIP export
  app.get('/api/v1/architecture/files', async (_req, res, next) => {
    try {
      const files = await collectBackendFiles(BACKEND_ROOT, BACKEND_ROOT);
      sendSuccess(res, {
        totalFiles: files.length,
        files: files.map((f) => ({ path: f.path, sizeBytes: f.sizeBytes })),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/v1/architecture/file', async (req, res, next) => {
    try {
      const requested = typeof req.query.path === 'string' ? req.query.path : '';
      const cleanRel = requested.replace(/^backend\//, '').replace(/^\/+/, '');
      const resolved = path.resolve(BACKEND_ROOT, cleanRel);
      if (!resolved.startsWith(BACKEND_ROOT + path.sep)) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid backend file path');
      }
      const content = await fs.readFile(resolved, 'utf8');
      sendSuccess(res, { path: `backend/${cleanRel}`, content });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/v1/architecture/bundle', async (_req, res, next) => {
    try {
      const files = await collectBackendFiles(BACKEND_ROOT, BACKEND_ROOT);
      const rootEnvExample = await fs.readFile(path.resolve(process.cwd(), '.env.example'), 'utf8');
      const allFiles = [
        ...files,
        {
          path: '.env.example',
          sizeBytes: Buffer.byteLength(rootEnvExample, 'utf8'),
          content: rootEnvExample,
        },
      ];
      sendSuccess(res, {
        totalFiles: allFiles.length,
        files: allFiles,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/v1/architecture/download', async (_req, res, next) => {
    try {
      const files = await collectBackendFiles(BACKEND_ROOT, BACKEND_ROOT);
      const zip = new JSZip();
      for (const file of files) {
        zip.file(file.path, file.content);
      }
      const rootEnvExample = await fs.readFile(path.resolve(process.cwd(), '.env.example'), 'utf8');
      zip.file('.env.example', rootEnvExample);

      const archiveBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="my-smart-assistant-ai-mern-backend-js.zip"'
      );
      res.send(archiveBuffer);
    } catch (err) {
      next(err);
    }
  });

  // 12 Domain Modules + Webhooks under /api/v1
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', usersRoutes);
  app.use('/api/v1/calls', callsRoutes);
  app.use('/api/v1/call-settings', callAssistantRoutes);
  app.use('/api/v1/webhooks/telephony', telephonyWebhookRoutes);
  app.use('/api/v1/documents', documentsRoutes);
  app.use('/api/v1/document-chats', documentChatRoutes);
  app.use('/api/v1/ocr', ocrRoutes);
  app.use('/api/v1/calendar', calendarRoutes);
  app.use('/api/v1/reminders', remindersRoutes);
  app.use('/api/v1/notifications', notificationsRoutes);
  app.use('/api/v1/subscriptions', subscriptionsRoutes);
  app.use('/api/v1/admin', adminRoutes);

  // Unknown API routes return consistent JSON 404
  app.use('/api', (_req, _res, next) => {
    next(new AppError(404, ERROR_CODES.NOT_FOUND, 'API endpoint not found'));
  });

  app.use(errorHandler);
  return app;
}
