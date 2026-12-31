import mongoose, { Schema } from 'mongoose';

/** One page of the 90-day planner: the cycle itself, a day, a week or a month. */
const plannerSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['cycle', 'day', 'week', 'month'], required: true },
    // 'current' for the cycle; the date (or the week's Monday) as YYYY-MM-DD, or a month as YYYY-MM.
    key: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);
plannerSchema.index({ userId: 1, kind: 1, key: 1 }, { unique: true });

export const PlannerModel = mongoose.models.PlannerPage || mongoose.model('PlannerPage', plannerSchema, 'plannerPages');
