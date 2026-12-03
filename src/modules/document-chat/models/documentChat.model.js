import mongoose, { Schema } from 'mongoose';

const documentChatSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true },
    documentIds: [{ type: Schema.Types.ObjectId, ref: 'Document', required: true }],
  },
  { timestamps: true }
);
documentChatSchema.index({ userId: 1, createdAt: -1 });

const documentMessageSchema = new Schema(
  {
    chatId: { type: Schema.Types.ObjectId, ref: 'DocumentChat', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, required: true },
    sources: [
      {
        documentId: { type: Schema.Types.ObjectId, ref: 'Document' },
        documentName: { type: String },
        pageNumber: { type: Number },
        chunkId: { type: Schema.Types.ObjectId, ref: 'DocumentChunk' },
        excerpt: { type: String },
        score: { type: Number },
      },
    ],
  },
  { timestamps: true }
);
documentMessageSchema.index({ chatId: 1, createdAt: 1 });

export const DocumentChatModel =
  mongoose.models.DocumentChat || mongoose.model('DocumentChat', documentChatSchema, 'documentChats');
export const DocumentMessageModel =
  mongoose.models.DocumentMessage ||
  mongoose.model('DocumentMessage', documentMessageSchema, 'documentMessages');
