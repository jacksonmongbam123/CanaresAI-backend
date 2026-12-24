import { whatsappAdapter } from './whatsapp.adapter.js';
import { twilioWhatsappAdapter } from './twilio-whatsapp.adapter.js';

export const WHATSAPP_PROVIDERS = ['meta', 'twilio'];

/** Any unrecognised/omitted value falls back to 'meta' — the provider that
 *  already existed before Twilio WhatsApp support was added, so every
 *  existing caller that never passes a provider keeps behaving exactly as
 *  it did before this file existed. */
export function normaliseWhatsappProvider(provider) {
  return provider === 'twilio' ? 'twilio' : 'meta';
}

/**
 * Both adapters expose the same surface — sendText, sendTemplate,
 * downloadMedia, isConfigured — so every call site (whatsapp.service.js,
 * whatsapp-bridge.service.js, reminder.worker.js) resolves the adapter once
 * through here and never branches on provider itself.
 */
export function getWhatsappAdapter(provider) {
  return normaliseWhatsappProvider(provider) === 'twilio' ? twilioWhatsappAdapter : whatsappAdapter;
}

// The 24-hour customer-service window is a rule of the underlying WhatsApp
// Business Platform itself, which Twilio's WhatsApp API is also built on and
// enforces identically — it's computed from our own stored lastInboundAt
// timestamp, not from either provider's wire format, so one implementation
// (whatsapp.adapter.js's) already serves both; re-exported here so callers
// that otherwise only deal with this facade don't need a second import.
export { isWithinCustomerWindow } from './whatsapp.adapter.js';
