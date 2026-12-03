import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const runtimeFallbackSecrets = {
  jwtAccess: crypto.randomBytes(32).toString('hex'),
  jwtRefresh: crypto.randomBytes(32).toString('hex'),
  credentialsKey: crypto.randomBytes(32).toString('hex'),
};

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  APP_URL: z.string().optional().default('http://localhost:3000'),
  CORS_ALLOWED_ORIGINS: z.string().optional().default(''),
  MONGODB_URI: z.string().optional().default(''),
  REDIS_URL: z.string().optional().default(''),
  JWT_ACCESS_SECRET: z.string().optional().default(''),
  JWT_REFRESH_SECRET: z.string().optional().default(''),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  CREDENTIALS_ENCRYPTION_KEY: z.string().optional().default(''),
  GEMINI_API_KEY: z.string().optional().default(''),
  AI_DEFAULT_TEXT_MODEL: z.string().default('gemini-4-hydrogen'),
  AI_EMBEDDING_MODEL: z.string().default('gemini-embedding-2'),
  STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
  S3_BUCKET: z.string().optional().default(''),
  S3_REGION: z.string().default('auto'),
  S3_ENDPOINT: z.string().optional().default(''),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  TWILIO_ACCOUNT_SID: z.string().optional().default(''),
  TWILIO_AUTH_TOKEN: z.string().optional().default(''),
  TWILIO_WEBHOOK_SECRET: z.string().optional().default(''),
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional().default(''),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().optional().default(''),
  ADMIN_BOOTSTRAP_PASSCODE: z.string().optional().default(''),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.issues);
  throw new Error('Environment validation failed');
}

const raw = parsed.data;

export const env = {
  ...raw,
  JWT_ACCESS_SECRET: raw.JWT_ACCESS_SECRET || runtimeFallbackSecrets.jwtAccess,
  JWT_REFRESH_SECRET: raw.JWT_REFRESH_SECRET || runtimeFallbackSecrets.jwtRefresh,
  CREDENTIALS_ENCRYPTION_KEY: raw.CREDENTIALS_ENCRYPTION_KEY || runtimeFallbackSecrets.credentialsKey,
  HAS_MONGODB: Boolean(raw.MONGODB_URI && raw.MONGODB_URI.trim().length > 0),
  HAS_REDIS: Boolean(raw.REDIS_URL && raw.REDIS_URL.trim().length > 0),
  HAS_S3: Boolean(
    raw.STORAGE_PROVIDER === 's3' &&
      raw.S3_BUCKET &&
      raw.S3_ACCESS_KEY_ID &&
      raw.S3_SECRET_ACCESS_KEY
  ),
};
