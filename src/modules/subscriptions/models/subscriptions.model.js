import mongoose, { Schema } from 'mongoose';

const planSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    monthlyPriceUsd: { type: Number, required: true },
    limits: { type: Schema.Types.Mixed, required: true },
    features: [{ type: String }],
  },
  { timestamps: true }
);

const subscriptionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    planId: { type: String, enum: ['free', 'pro', 'enterprise'], default: 'free' },
    status: { type: String, enum: ['active', 'past_due', 'cancelled'], default: 'active' },
    currentPeriodStart: { type: Date, required: true },
    currentPeriodEnd: { type: Date, required: true },
    providerCustomerId: { type: String, default: null },
  },
  { timestamps: true }
);

const paymentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: 'Subscription', required: true },
    amountUsd: { type: Number, default: null },
    // Amount charged in the smallest currency unit (paise for INR)
    amountMinor: { type: Number, default: null },
    currency: { type: String, default: 'USD' },
    planId: { type: String, default: null },
    provider: { type: String, default: 'internal' },
    status: { type: String, enum: ['succeeded', 'pending', 'failed'], default: 'succeeded' },
    providerOrderId: { type: String, default: null },
    providerPaymentId: { type: String, default: null },
    failureReason: { type: String, default: null },
  },
  { timestamps: true }
);
paymentSchema.index({ providerOrderId: 1 });

const usageLogSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    category: {
      type: String,
      enum: ['ai_tokens', 'document_upload', 'ocr_job', 'call_minutes'],
      required: true,
    },
    operation: { type: String, required: true },
    provider: { type: String, default: 'internal' },
    model: { type: String, default: null },
    units: { type: Number, required: true, default: 1 },
    latencyMs: { type: Number, default: 0 },
    requestId: { type: String, default: null },
  },
  { timestamps: true }
);
usageLogSchema.index({ userId: 1, createdAt: -1 });

export const PlanModel = mongoose.models.Plan || mongoose.model('Plan', planSchema, 'plans');
export const SubscriptionModel =
  mongoose.models.Subscription || mongoose.model('Subscription', subscriptionSchema, 'subscriptions');
export const PaymentModel =
  mongoose.models.Payment || mongoose.model('Payment', paymentSchema, 'payments');
export const UsageLogModel =
  mongoose.models.UsageLog || mongoose.model('UsageLog', usageLogSchema, 'usageLogs');
