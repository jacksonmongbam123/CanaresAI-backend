export function sendSuccess(res, data, statusCode = 200, meta = undefined) {
  const req = res.req;
  res.status(statusCode).json({
    success: true,
    data,
    ...(meta ? { meta } : {}),
    requestId: req?.requestId ?? null,
  });
}
