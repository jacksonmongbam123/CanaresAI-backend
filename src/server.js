import http from 'node:http';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { env } from '../config/env.js';
import { connectRedis, disconnectRedis } from '../config/redis.js';
import { createBackendApp } from './app.js';
import { promoteSuperAdmins, repairNullUserPhones } from './modules/auth/services/auth.service.js';
import { repairNullWhatsappPhones } from './modules/whatsapp/services/whatsapp-link.service.js';
import { initSocketServer } from './sockets/index.js';
import { initRelayWebSocketServer } from './sockets/relay.ws.js';
import { logger } from './utils/logger.js';
import { startWorkers, stopWorkers } from './workers/worker-manager.js';

async function bootstrap() {
  await connectDatabase();

  // Self-heals WhatsappLink documents stuck with an explicit `phone: null`
  // from before the sparse-index fix (see whatsapp-link.service.js) — this
  // is what used to make "Unlink this number" fail with "A record with the
  // same unique value already exists." Never fatal: a failure here must not
  // crash the whole backend.
  try {
    await repairNullWhatsappPhones();
  } catch (err) {
    logger.error('Failed to repair WhatsappLink null-phone documents on startup', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // The same repair for user accounts: a stored `phoneNumber: null` on the
  // first email sign-up is what made every later sign-up fail as a
  // "duplicate". Never fatal, for the same reason as above.
  try {
    await repairNullUserPhones();
  } catch (err) {
    logger.error('Failed to repair user null-phoneNumber documents on startup', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    await promoteSuperAdmins();
  } catch (err) {
    logger.error('Could not promote superadmins', { error: err instanceof Error ? err.message : String(err) });
  }

  await connectRedis();

  const app = createBackendApp();
  const httpServer = http.createServer(app);
  initSocketServer(httpServer);
  initRelayWebSocketServer(httpServer);

  await startWorkers();

  httpServer.listen(env.PORT, '0.0.0.0', () => {
    logger.info(`My Smart Assistant AI backend listening on port ${env.PORT}`);
  });

  const shutdown = async () => {
    logger.info('Shutting down backend gracefully');
    await stopWorkers();
    await disconnectRedis();
    await disconnectDatabase();
    httpServer.close(() => process.exit(0));
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

bootstrap().catch((err) => {
  logger.error('Backend bootstrap failed', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
