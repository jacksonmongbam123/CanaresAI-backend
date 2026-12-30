/**
 * Sends one outbound WhatsApp message on behalf of the agent (Task 7). Kept as
 * its own queue, separate from the agent-run queue itself, so a slow or
 * rate-limited Graph API call never blocks the worker that's advancing other
 * runs, and so BullMQ's own retry/backoff (4 attempts, exponential — see
 * queues/definitions/queues.js) applies to delivery without the orchestrator
 * needing to know anything about WhatsApp at all.
 */
import { getWhatsappAdapter } from '../services/whatsapp/whatsapp-provider.js';
import { WhatsappLinkRepository } from '../modules/whatsapp/whatsapp-link.repository.js';
import { numberFor, withWhatsappSender } from '../services/telephony/numbers.js';
import { logger } from '../utils/logger.js';

export async function processWhatsappOutboundJob(data) {
  // These go to a user's own linked number, so their tenant's number sends them.
  const link = data.phone ? await WhatsappLinkRepository.findOne({ phone: data.phone }) : null;
  const from = link ? await numberFor(link.userId, 'whatsapp') : null;
  return withWhatsappSender(from, () => deliver(data));
}

async function deliver(data) {
  const { phone, provider, kind, text, buttons, templateName, languageCode } = data;
  if (!phone) return;
  const adapter = getWhatsappAdapter(provider);

  if (kind === 'template') {
    // Outside the 24-hour customer window — see whatsapp-bridge.service.js's
    // _deliver. Only an approved template is allowed here, no free text,
    // whichever provider this link is on.
    await adapter.sendTemplate(phone, templateName, languageCode);
    logger.info('WhatsApp agent outbound sent', { phone, provider, kind, templateName });
    return;
  }

  if (kind === 'interactive' && Array.isArray(buttons) && buttons.length > 0) {
    await adapter.sendInteractiveButtons(phone, text, buttons);
    logger.info('WhatsApp agent outbound sent', { phone, provider, kind });
    return;
  }

  await adapter.sendText(phone, text);
  logger.info('WhatsApp agent outbound sent', { phone, provider, kind: 'text' });
}
