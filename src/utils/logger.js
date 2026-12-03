const REDACT_KEYS = new Set([
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'refreshTokenHash',
  'encryptedRefreshToken',
  'authorization',
  'apiKey',
  'secret',
  'otp',
]);

function redactObject(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, depth + 1));

  const output = {};
  for (const [key, val] of Object.entries(value)) {
    if (REDACT_KEYS.has(key) || key.toLowerCase().includes('secret') || key.toLowerCase().includes('password')) {
      output[key] = '[REDACTED]';
    } else {
      output[key] = redactObject(val, depth + 1);
    }
  }
  return output;
}

function writeLog(level, message, meta) {
  // LOG_LEVEL=silent keeps automated test output readable
  if (process.env.LOG_LEVEL === 'silent') return;
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(meta ? redactObject(meta) : {}),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  info: (message, meta) => writeLog('info', message, meta),
  warn: (message, meta) => writeLog('warn', message, meta),
  error: (message, meta) => writeLog('error', message, meta),
  debug: (message, meta) => {
    if (process.env.NODE_ENV !== 'production') {
      writeLog('debug', message, meta);
    }
  },
};
