import { z } from 'zod';

export const uploadBase64OcrSchema = z.object({
  originalName: z.string().min(1).max(200).default('image.png'),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  base64Data: z.string().min(16),
});

export const reviewOcrSchema = z.object({
  reviewStatus: z.enum(['approved', 'corrected']),
  correctedText: z.string().optional(),
  correctedFields: z.record(z.string(), z.unknown()).optional(),
});
