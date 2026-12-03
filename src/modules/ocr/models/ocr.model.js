import mongoose, { Schema } from 'mongoose';

const ocrJobSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true },
    fileSizeBytes: { type: Number, required: true },
    storageKey: { type: String, required: true },
    status: {
      type: String,
      enum: ['queued', 'processing', 'completed', 'failed'],
      default: 'queued',
      index: true,
    },
    reviewStatus: {
      type: String,
      enum: ['pending_review', 'approved', 'corrected'],
      default: 'pending_review',
    },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);
ocrJobSchema.index({ userId: 1, createdAt: -1 });

const ocrResultSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ocrJobId: { type: Schema.Types.ObjectId, ref: 'OcrJob', required: true, unique: true },
    extractedText: { type: String, default: '' },
    confidence: { type: Number, default: 0 },
    documentType: { type: String, default: 'note' },
    structuredFields: { type: Schema.Types.Mixed, default: {} },
    correctedText: { type: String, default: null },
    correctedFields: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

export const OcrJobModel = mongoose.models.OcrJob || mongoose.model('OcrJob', ocrJobSchema, 'ocrJobs');
export const OcrResultModel =
  mongoose.models.OcrResult || mongoose.model('OcrResult', ocrResultSchema, 'ocrResults');
