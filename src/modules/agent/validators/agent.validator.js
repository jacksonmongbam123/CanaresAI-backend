import { z } from 'zod';

export const createRunSchema = z.object({
  message: z.string().min(1).max(4000),
  threadId: z.string().min(1).optional(),
  mode: z.enum(['auto', 'plan_only']).optional().default('auto'),
  clientKey: z.string().min(1).max(200).optional(),
  autonomy: z.enum(['ask_sensitive', 'ask_all']).optional(),
  // Document(s) the client just attached via /documents/upload in this same turn (e.g. an
  // image picked from the chat composer). Without this, the agent has no way to know a
  // document was attached except by guessing from the message text and calling documents.list
  // — which can easily miss it or reach for ocr.* instead, since OCR is an unrelated feature.
  documentIds: z.array(z.string().min(1)).max(5).optional(),
});

export const listRunsQuerySchema = z.object({
  status: z
    .enum(['queued', 'running', 'awaiting_approval', 'verifying', 'completed', 'failed', 'cancelled', 'expired'])
    .optional(),
  cursor: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
});

export const idParamSchema = z.object({ id: z.string().min(1) });

export const approvalsQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired']).optional(),
});

export const approvalDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  editedArgs: z.record(z.string(), z.unknown()).optional(),
  note: z.string().max(500).optional(),
});

export const renameThreadSchema = z.object({
  title: z.string().min(1).max(200),
});

export const speechSchema = z.object({ text: z.string().trim().min(1).max(600) });
