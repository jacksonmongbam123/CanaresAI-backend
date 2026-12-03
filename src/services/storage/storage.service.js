import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../../config/env.js';
import { getS3Client, PRIVATE_STORAGE_ROOT } from '../../../config/storage.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';

function resolveConfinedPath(storageKey) {
  const sanitizedKey = storageKey.replace(/^\/+/, '');
  const resolved = path.resolve(PRIVATE_STORAGE_ROOT, sanitizedKey);
  if (!resolved.startsWith(PRIVATE_STORAGE_ROOT + path.sep)) {
    throw new AppError(400, ERROR_CODES.STORAGE_ERROR, 'Invalid storage key path');
  }
  return resolved;
}

export const storageService = {
  async uploadPrivateObject(params) {
    const safeExt = params.extension.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'bin';
    const objectId = crypto.randomUUID();
    const storageKey = `${params.folder}/${params.userId}/${objectId}.${safeExt}`;
    const checksumSha256 = crypto.createHash('sha256').update(params.buffer).digest('hex');

    const s3 = getS3Client();
    if (s3 && env.S3_BUCKET) {
      await s3.send(
        new PutObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: storageKey,
          Body: params.buffer,
          ContentType: params.mimeType,
          Metadata: { checksumSha256 },
        })
      );
      return { storageKey, checksumSha256 };
    }

    const filePath = resolveConfinedPath(storageKey);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, params.buffer);
    return { storageKey, checksumSha256 };
  },

  async readPrivateObject(storageKey) {
    const s3 = getS3Client();
    if (s3 && env.S3_BUCKET) {
      const res = await s3.send(
        new GetObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: storageKey,
        })
      );
      if (!res.Body) {
        throw new AppError(404, ERROR_CODES.STORAGE_ERROR, 'Stored object not found');
      }
      const chunks = [];
      for await (const chunk of res.Body) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }

    const filePath = resolveConfinedPath(storageKey);
    try {
      return await fs.readFile(filePath);
    } catch {
      throw new AppError(404, ERROR_CODES.STORAGE_ERROR, 'Stored object not found');
    }
  },

  async getSignedDownloadUrl(storageKey, expiresInSeconds = 300) {
    const s3 = getS3Client();
    if (s3 && env.S3_BUCKET) {
      const cmd = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: storageKey });
      return getSignedUrl(s3, cmd, { expiresIn: expiresInSeconds });
    }
    return null;
  },

  async deletePrivateObject(storageKey) {
    const s3 = getS3Client();
    if (s3 && env.S3_BUCKET) {
      await s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: storageKey }));
      return;
    }

    const filePath = resolveConfinedPath(storageKey);
    await fs.unlink(filePath).catch(() => {});
  },
};
