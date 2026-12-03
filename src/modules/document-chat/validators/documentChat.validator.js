import { z } from 'zod';

export const createChatSchema = z.object({
  title: z.string().min(1).max(150).optional(),
  documentIds: z.array(z.string().min(1)).min(1).max(20),
});

export const askQuestionSchema = z.object({
  question: z.string().min(1).max(4000),
});
