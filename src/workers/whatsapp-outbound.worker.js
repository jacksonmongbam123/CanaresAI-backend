/**
 * Sends one outbound WhatsApp message on behalf of the agent (Task 7). Kept as
 * its own queue, separate from the agent-run queue itself, so a slow or
 * rate-limited Graph API call never blocks the worker that's advancing other
 * runs, and so BullMQ's own retry/backoff (4 attempts, exponential — see
 * queues/definitions/queues.js) applies to delivery without the orchestrator
 * needing to know anything about WhatsApp at all.
 */
import { whatsappAdapter } from '../services/whatsapp/whatsapp.adapter.js';
import { logger } from '../utils/logger.js';

export async function processWhatsappOutboundJob(data) {
  const { phone, kind, text, buttons, templateName, languageCode } = data;
  if (!phone) return;

  if (kind === 'template') {
    // Outside the 24-hour customer window — see whatsapp-bridge.service.js's
    // _deliver. Meta only allows an approved template here, no free text.
    await whatsappAdapter.sendTemplate(phone, templateName, languageCode);
    logger.info('WhatsApp agent outbound sent', { phone, kind, templateName });
    return;
  }

  if (kind === 'interactive' && Array.isArray(buttons) && buttons.length > 0) {
    await whatsappAdapter.sendInteractiveButtons(phone, text, buttons);
    logger.info('WhatsApp agent outbound sent', { phone, kind });
    return;
  }

  await whatsappAdapter.sendText(phone, text);
  logger.info('WhatsApp agent outbound sent', { phone, kind: 'text' });
}
