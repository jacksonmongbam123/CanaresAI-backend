import mongoose, { Schema } from 'mongoose';

/**
 * A verified link between one Canares user account and one WhatsApp number.
 *
 * Deliberately separate from WhatsappConversation/WhatsappMessage (the shared
 * customer-support inbox, above): a link is how a specific authenticated user
 * gets their OWN Agent Orchestrator reachable over WhatsApp. It is never
 * created from a phone number alone — see whatsapp-link.service.js — because
 * a phone number by itself proves nothing about who controls it.
 *
 * One user has at most one link; one phone number is linked to at most one
 * user. `agentThreadId` is set once, on first verified message, and reused
 * for every later message from this number, which is what gives WhatsApp
 * conversation continuity with the same agent thread used in-app.
 */
const whatsappLinkSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    // E.164 without '+', exactly as Meta sends it. Only set once verified —
    // a pending link is keyed by userId alone until the code is confirmed,
    // so two users can race to claim the same number without a conflict
    // until one of them actually proves control of it.
    //
    // Deliberately NO `default: null` here: a sparse index only skips a
    // document that is missing this field entirely — it still indexes (and
    // enforces uniqueness on) a document where the field is explicitly set
    // to `null`. With a default of null, every never-linked or unlinked
    // document got an indexed `phone: null`, so the second such document
    // ever written threw a duplicate-key error ("A record with the same
    // unique value already exists") from Mongo. Leaving the field truly
    // absent (via $unset in whatsapp-link.service.js's unlink(), and by
    // never setting it on create()) keeps the sparse index skipping these
    // documents as intended.
    phone: { type: String, unique: true, sparse: true, index: true },
    // The number the user claims, held here only until verified.
    pendingPhone: { type: String, default: null },
    status: { type: String, enum: ['pending', 'verified', 'revoked'], required: true, default: 'pending' },
    codeHash: { type: String, default: null },
    codeExpiresAt: { type: Date, default: null },
    codeAttempts: { type: Number, default: 0 },
    agentThreadId: { type: Schema.Types.ObjectId, ref: 'AgentThread', default: null },
    linkedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    notifyOnRunCompleted: { type: Boolean, default: true },
    notifyOnApprovalRequired: { type: Boolean, default: true },
    // Which business WhatsApp number this user linked to — the number that
    // confirmed their link code, and the one their agent-run replies go back
    // out on (see whatsapp-bridge.service.js). 'meta' default keeps every link
    // created before Twilio WhatsApp support existed working unchanged.
    provider: { type: String, enum: ['meta', 'twilio'], default: 'meta' },
    // Last time a message actually arrived from this number (link-code
    // confirmations included). This is what the 24-hour customer-service
    // window for agent-originated replies is computed against — the shared
    // WhatsappConversation table never gets an entry for a linked number
    // (see whatsapp.service.js), so the window can't be read from there.
    lastInboundAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export const WhatsappLinkModel =
  mongoose.models.WhatsappLink || mongoose.model('WhatsappLink', whatsappLinkSchema);
