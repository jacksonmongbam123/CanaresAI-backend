import mongoose, { Schema } from 'mongoose';

/**
 * One WhatsApp Business Account (WABA) + phone number a customer connected
 * through Meta Embedded Signup, scoped to the CanaresAI account that
 * connected it (`userId`).
 *
 * Deliberately separate from WhatsappConversation/WhatsappMessage: those
 * model the shared single-number inbox CanaresAI's own account already
 * uses (see whatsapp.model.js's own doc comment), and are not yet
 * tenant-scoped by phoneNumberId — wiring inbound/outbound messages to look
 * up the owning tenant from phoneNumberId here is the next step, not done
 * by this model alone.
 *
 * No per-tenant access token is stored: Meta grants our single System User
 * token (env.WHATSAPP_ACCESS_TOKEN) access to each customer's WABA as part
 * of the signup grant, so every connected tenant is reachable with the one
 * token already configured for CanaresAI's own number.
 */
const whatsappTenantAccountSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    wabaId: { type: String, required: true, unique: true, index: true },
    phoneNumberId: { type: String, required: true, unique: true, index: true },
    businessId: { type: String, default: null },
    displayPhoneNumber: { type: String, default: null },
    verifiedName: { type: String, default: null },
    status: { type: String, enum: ['pending', 'active', 'disabled'], required: true, default: 'pending' },
    connectedAt: { type: Date, default: null },
    disabledAt: { type: Date, default: null },
    // Set once /subscribed_apps succeeds, so a retry can skip it rather than
    // re-subscribing (harmless either way, but worth knowing happened).
    webhookSubscribedAt: { type: Date, default: null },
    // Whatever error, if any, stopped the signup from reaching 'active' —
    // shown back to the connecting user rather than just a generic failure.
    lastError: { type: String, default: null },
  },
  { timestamps: true }
);

export const WhatsappTenantAccountModel =
  mongoose.models.WhatsappTenantAccount ||
  mongoose.model('WhatsappTenantAccount', whatsappTenantAccountSchema);
