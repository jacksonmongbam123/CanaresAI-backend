import { z } from 'zod';

export const changePlanSchema = z.object({
  planId: z.enum(['free', 'pro', 'enterprise']),
});

export const checkoutSchema = z.object({
  planId: z.enum(['pro', 'enterprise']),
});

export const verifyPaymentSchema = z.object({
  razorpay_order_id: z.string().trim().min(1).max(100),
  razorpay_payment_id: z.string().trim().min(1).max(100),
  razorpay_signature: z.string().trim().min(1).max(200),
});
