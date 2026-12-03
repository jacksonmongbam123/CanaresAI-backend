import path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { env } from './env.js';

export const PRIVATE_STORAGE_ROOT = path.resolve(process.cwd(), 'backend', 'storage_private');

let s3Client = null;

export function getS3Client() {
  if (!env.HAS_S3) return null;
  if (!s3Client) {
    s3Client = new S3Client({
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT || undefined,
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      },
      forcePathStyle: Boolean(env.S3_ENDPOINT),
    });
  }
  return s3Client;
}
