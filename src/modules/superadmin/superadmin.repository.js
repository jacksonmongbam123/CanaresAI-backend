import mongoose, { Schema } from 'mongoose';
import { CollectionRepository } from '../../utils/store.js';

/** A customer business. Its user accounts carry its id in User.tenantId. */
const tenantSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    contactName: { type: String, default: '' },
    contactEmail: { type: String, default: '' },
    contactPhone: { type: String, default: '' },
    notes: { type: String, default: '' },
    planId: { type: String, enum: ['free', 'pro', 'enterprise'], default: 'free' },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    // Receives what arrives on the tenant's numbers when no one account is chosen.
    ownerUserId: { type: String, default: null },
  },
  { timestamps: true }
);

/** The platform's Twilio and Plivo numbers, and which tenant holds each. */
const phoneNumberSchema = new Schema(
  {
    number: { type: String, required: true, unique: true },
    provider: { type: String, enum: ['twilio', 'plivo'], required: true },
    providerSid: { type: String, default: null },
    label: { type: String, default: '' },
    capabilities: { type: [String], default: [] },
    tenantId: { type: String, default: null, index: true },
    userId: { type: String, default: null },
    uses: { type: [String], default: [] },
  },
  { timestamps: true }
);

const ACTIVITY_DAYS = Number(process.env.ACTIVITY_LOG_DAYS) || 30;

/** One signed-in request: who, what and how it went. No bodies or query strings. */
const activitySchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    method: { type: String, required: true },
    path: { type: String, required: true },
    status: { type: Number, required: true },
    durationMs: { type: Number, default: 0 },
    ipAddress: { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: true }
);
activitySchema.index({ createdAt: 1 }, { expireAfterSeconds: ACTIVITY_DAYS * 86_400 });
activitySchema.index({ userId: 1, createdAt: -1 });

/** Bills for services that offer no billing API, typed in by the superadmin. */
const manualBillSchema = new Schema(
  {
    service: { type: String, required: true, trim: true },
    month: { type: String, required: true, index: true },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    note: { type: String, default: '' },
    paid: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const model = (name, schema, collection) => mongoose.models[name] || mongoose.model(name, schema, collection);

export const TenantRepository = new CollectionRepository('tenants', model('Tenant', tenantSchema, 'tenants'));
export const PhoneNumberRepository = new CollectionRepository(
  'phoneNumbers',
  model('PhoneNumber', phoneNumberSchema, 'phoneNumbers')
);
export const ActivityRepository = new CollectionRepository(
  'activityLogs',
  model('ActivityLog', activitySchema, 'activityLogs')
);
export const ManualBillRepository = new CollectionRepository(
  'manualBills',
  model('ManualBill', manualBillSchema, 'manualBills')
);
