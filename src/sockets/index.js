import { Server as SocketIOServer } from 'socket.io';
import { verifyAccessToken } from '../utils/jwt.js';
import { SessionRepository } from '../modules/auth/auth.repository.js';
import { logger } from '../utils/logger.js';
import { setSocketServer } from './events.js';
import { env } from '../../config/env.js';

export function initSocketServer(httpServer) {
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS
    ? env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : [];
  if (env.APP_URL && !allowedOrigins.includes(env.APP_URL)) {
    allowedOrigins.push(env.APP_URL);
  }

  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const isLocalDev = env.NODE_ENV !== 'production' && origin.startsWith('http://localhost:');
        if (allowedOrigins.includes(origin) || isLocalDev) {
          return callback(null, true);
        }
        return callback(new Error('Origin not allowed by Socket.IO CORS policy'));
      },
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    try {
      const authToken =
        socket.handshake.auth?.token ||
        socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');

      if (!authToken) {
        return next(new Error('Authentication token required'));
      }

      const payload = verifyAccessToken(authToken);
      const session = await SessionRepository.findById(payload.sessionId);
      if (!session || session.revokedAt) {
        return next(new Error('Session revoked'));
      }

      socket.data.userId = payload.sub;
      socket.data.role = payload.role;
      next();
    } catch {
      next(new Error('Unauthorized socket connection'));
    }
  });

  io.on('connection', (socket) => {
    const userId = String(socket.data.userId);
    const personalRoom = `user:${userId}`;
    socket.join(personalRoom);

    logger.debug('Socket client connected to user room', { userId, socketId: socket.id });

    socket.on('subscribe', () => {
      socket.emit('error', { message: 'Room membership is server-authorized only' });
    });

    socket.on('disconnect', () => {
      logger.debug('Socket client disconnected', { userId, socketId: socket.id });
    });
  });

  setSocketServer(io);
  return io;
}
