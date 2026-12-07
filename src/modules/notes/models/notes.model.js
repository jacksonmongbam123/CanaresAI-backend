import mongoose, { Schema } from 'mongoose';

const noteSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, default: '', trim: true, maxlength: 240 },
    body: { type: String, default: '', maxlength: 20000 },
  },
  { timestamps: true }
);

// The list is always one user's notes, newest edit first.
noteSchema.index({ userId: 1, updatedAt: -1 });

export const NoteModel = mongoose.models.Note || mongoose.model('Note', noteSchema, 'notes');
