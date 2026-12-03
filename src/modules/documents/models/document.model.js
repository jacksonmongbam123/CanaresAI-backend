import mongoose, { Schema } from 'mongoose';

const documentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true },
    fileSizeBytes: { type: Number, required: true },
    storageKey: { type: String, required: true },
    checksumSha256: { type: String, required: true },
    status: {
      type: String,
      enum: ['queued', 'processing', 'completed', 'failed'],
      default: 'queued',
      index: true,
    },
    pageCount: { type: Number, default: 0 },
    summary: { type: String, default: null },
    classification: { type: String, default: null },
    extractionMethod: { type: String, default: null },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);
documentSchema.index({ userId: 1, createdAt: -1 });

const documentPageSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true, index: true },
    pageNumber: { type: Number, required: true },
    text: { type: String, required: true },
  },
  { timestamps: true }
);
documentPageSchema.index({ documentId: 1, pageNumber: 1 });

const documentChunkSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true, index: true },
    pageNumber: { type: Number, default: 1 },
    chunkIndex: { type: Number, required: true },
    text: { type: String, required: true },
    embedding: { type: [Number], default: [] },
  },
  { timestamps: true }
);
documentChunkSchema.index({ documentId: 1, chunkIndex: 1 });

const documentAnalysisSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true, unique: true },
    summary: { type: String, required: true },
    classification: { type: String, default: 'General' },
    keyTopics: [{ type: String }],
    entities: [{ type: String }],
    actionItems: [{ type: String }],
  },
  { timestamps: true }
);

export const DocumentModel =
  mongoose.models.Document || mongoose.model('Document', documentSchema, 'documents');
export const DocumentPageModel =
  mongoose.models.DocumentPage || mongoose.model('DocumentPage', documentPageSchema, 'documentPages');
export const DocumentChunkModel =
  mongoose.models.DocumentChunk ||
  mongoose.model('DocumentChunk', documentChunkSchema, 'documentChunks');
export const DocumentAnalysisModel =
  mongoose.models.DocumentAnalysis ||
  mongoose.model('DocumentAnalysis', documentAnalysisSchema, 'documentAnalysis');
