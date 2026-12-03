import { z } from 'zod';

export const changePlanSchema = z.object({
  planId: z.enum(['free', 'pro', 'enterprise']),
});
