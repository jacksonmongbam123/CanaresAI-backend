let ioInstance = null;

export function setSocketServer(io) {
  ioInstance = io;
}

export function emitToUser(userId, event, payload) {
  if (!ioInstance) return;
  ioInstance.to(`user:${userId}`).emit(event, {
    event,
    data: payload,
    emittedAt: new Date().toISOString(),
  });
}
