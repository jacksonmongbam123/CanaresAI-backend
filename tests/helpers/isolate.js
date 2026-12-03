// Imported first by unit tests: keeps them away from the project's .env and data files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'backend-unit-')));
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  MONGODB_URI: '',
  REDIS_URL: '',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  CREDENTIALS_ENCRYPTION_KEY: 'c'.repeat(48),
  TWILIO_AUTH_TOKEN: 'unit-test-token',
  SMTP_HOST: '',
});
