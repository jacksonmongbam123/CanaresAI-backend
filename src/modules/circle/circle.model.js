import mongoose, { Schema } from 'mongoose';

/** One friend request, and the friendship once it is accepted. */
const linkSchema = new Schema(
  {
    requesterId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    requesterPhone: { type: String, required: true },
    // The person is addressed by mobile number; they may not have an account yet.
    recipientPhone: { type: String, required: true, index: true },
    recipientId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    status: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
  },
  { timestamps: true }
);
linkSchema.index({ requesterId: 1, recipientPhone: 1 }, { unique: true });

const groupSchema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true },
    memberIds: { type: [String], default: [] },
  },
  { timestamps: true }
);

export const CircleLinkModel = mongoose.models.CircleLink || mongoose.model('CircleLink', linkSchema, 'circleLinks');
export const CircleGroupModel = mongoose.models.CircleGroup || mongoose.model('CircleGroup', groupSchema, 'circleGroups');
