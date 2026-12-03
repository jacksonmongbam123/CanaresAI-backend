import crypto from 'node:crypto';

export function correlationIdMiddleware(req, res, next) {
  const incoming = req.header('x-request-id');
  const requestId =
    incoming && /^[a-zA-Z0-9_-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);
  next();
}
