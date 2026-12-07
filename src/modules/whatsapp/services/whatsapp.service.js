import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
import {
  isWithinCustomerWindow,
  parseWebhookPayload,
  whatsappAdapter,
} from '../../../services/whatsapp/whatsapp.adapter.js';
import { env } from '../../../../config/env.js';
import { logger } from '../../../utils/logger.js';
import {
  WhatsappConversationRepository,
  WhatsappMessageRepository,
} from '../whatsapp.repository.js';

const PREVIEW_LENGTH = 160;
/** How much history the assistant is given when drafting a reply. */
const CONTEXT_MESSAGES = 10;

function preview(text) {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > PREVIEW_LENGTH ? `${clean.slice(0, PREVIEW_LENGTH - 1)}…` : clean;
}

/** Meta sends E.164 without '+'; accept either and store Meta's form. */
function normalisePhone(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  if (digits.length < 8) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'A valid phone number is required');
  }
  return digits;
}

async function getOrCreateConversation(customerPhone, { customerName } = {}) {
  const existing = await WhatsappConversationRepository.findOne({ customerPhone });
  if (existing) {
    if (customerName && customerName !== existing.customerName) {
      return (
        (await WhatsappConversationRepository.updateOne(
          { _id: existing._id },
          { customerName }
        )) ?? existing
      );
    }
    return existing;
  }
  return WhatsappConversationRepository.create({
    customerPhone,
    customerName: customerName ?? null,
    autoReplyEnabled: true,
  });
}

/** Drafts a reply from the recent thread. Returns null if nothing usable. */
async function draftReply(conversation, history, requestId) {
  const transcript = history
    .slice(-CONTEXT_MESSAGES)
    .map((m) => `${m.direction === 'inbound' ? 'Customer' : 'Business'}: ${m.body}`)
    .join('\n');

  const prompt = [
    'You are replying on WhatsApp on behalf of the business.',
    'Write one short reply, at most 3 sentences, plain text, no markdown.',
    'If you cannot answer confidently, say a colleague will follow up shortly.',
    'Never invent prices, delivery dates or stock levels.',
    '',
    'Conversation so far:',
    transcript,
    '',
    'Your reply:',
  ].join('\n');

  const res = await aiGateway.generateText(prompt, {
    userId: conversation.ownerUserId ? String(conversation.ownerUserId) : undefined,
    requestId,
    operation: 'whatsapp.autoReply',
    systemInstruction:
      'You are a concise, professional business assistant on WhatsApp. Be helpful and brief.',
  });

  // The gateway returns `output`, matching documentChat and the workers.
  const text = String(res?.output ?? '').trim();
  return text.length > 0 ? text : null;
}

export const whatsappService = {
  status() {
    return {
      configured: whatsappAdapter.isConfigured(),
      autoReplyEnabled: env.WHATSAPP_AUTO_REPLY,
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || null,
      webhookConfigured: Boolean(env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_APP_SECRET),
    };
  },

  async listConversations() {
    const conversations = await WhatsappConversationRepository.findMany(
      {},
      { sort: { updatedAt: -1 }, limit: 100 }
    );
    return conversations.map((c) => ({
      ...c,
      // The frontend needs this to know whether free-form text is allowed.
      withinWindow: isWithinCustomerWindow(c.lastInboundAt),
    }));
  },

  async listMessages(customerPhone) {
    const phone = normalisePhone(customerPhone);
    const conversation = await WhatsappConversationRepository.findOne({ customerPhone: phone });
    if (!conversation) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Conversation not found');

    const messages = await WhatsappMessageRepository.findMany(
      { customerPhone: phone },
      { sort: { createdAt: 1 }, limit: 200 }
    );

    await WhatsappConversationRepository.updateOne({ _id: conversation._id }, { unreadCount: 0 });

    return {
      conversation: { ...conversation, withinWindow: isWithinCustomerWindow(conversation.lastInboundAt) },
      messages,
    };
  },

  /**
   * Sends a message from the business. Free-form text is only accepted inside
   * the 24-hour window; outside it Meta requires an approved template, so we
   * refuse early with a message that says what to do instead.
   */
  async sendMessage(userId, { to, body, templateName, languageCode, components }) {
    const phone = normalisePhone(to);
    const useTemplate = Boolean(templateName);

    if (!useTemplate && !body?.trim()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Message body is required');
    }

    // Validate before creating anything: a refused send must not leave an
    // empty conversation sitting in the list.
    const existing = await WhatsappConversationRepository.findOne({ customerPhone: phone });
    if (!useTemplate && !isWithinCustomerWindow(existing?.lastInboundAt)) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'Outside the 24-hour window — send an approved template instead.'
      );
    }

    const conversation = existing ?? (await getOrCreateConversation(phone));

    const record = await WhatsappMessageRepository.create({
      conversationId: conversation._id,
      customerPhone: phone,
      direction: 'outbound',
      type: useTemplate ? 'template' : 'text',
      body: useTemplate ? `[template: ${templateName}]` : body.trim(),
      status: 'queued',
    });

    try {
      const res = useTemplate
        ? await whatsappAdapter.sendTemplate(phone, templateName, languageCode, components ?? [])
        : await whatsappAdapter.sendText(phone, body.trim());

      const waMessageId = res?.messages?.[0]?.id ?? null;
      const sent = await WhatsappMessageRepository.updateOne(
        { _id: record._id },
        { waMessageId, status: 'sent', sentAt: new Date().toISOString() }
      );
      await WhatsappConversationRepository.updateOne(
        { _id: conversation._id },
        {
          ownerUserId: conversation.ownerUserId ?? userId,
          lastOutboundAt: new Date().toISOString(),
          lastMessagePreview: preview(record.body),
        }
      );
      return sent ?? record;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await WhatsappMessageRepository.updateOne(
        { _id: record._id },
        { status: 'failed', errorMessage: message }
      );
      throw err;
    }
  },

  /**
   * Handles one webhook delivery. Always resolves: Meta retries anything that
   * is not acknowledged quickly, and a retry storm is worse than a dropped
   * auto-reply.
   */
  async handleWebhook(payload, requestId) {
    const { messages, statuses } = parseWebhookPayload(payload);
    let stored = 0;
    let replied = 0;

    for (const incoming of messages) {
      try {
        const phone = normalisePhone(incoming.from);
        const conversation = await getOrCreateConversation(phone, {
          customerName: incoming.contactName,
        });

        // The unique index on waMessageId makes a redelivery a no-op.
        const existing = incoming.waMessageId
          ? await WhatsappMessageRepository.findOne({ waMessageId: incoming.waMessageId })
          : null;
        if (existing) continue;

        await WhatsappMessageRepository.create({
          conversationId: conversation._id,
          customerPhone: phone,
          direction: 'inbound',
          waMessageId: incoming.waMessageId,
          type: incoming.type,
          body: incoming.body ?? '',
          status: 'received',
        });
        stored += 1;

        await WhatsappConversationRepository.updateOne(
          { _id: conversation._id },
          {
            lastInboundAt: incoming.timestamp ?? new Date().toISOString(),
            lastMessagePreview: preview(incoming.body ?? `[${incoming.type}]`),
            unreadCount: (conversation.unreadCount ?? 0) + 1,
          }
        );

        const replyable = env.WHATSAPP_AUTO_REPLY && conversation.autoReplyEnabled && incoming.body;
        if (!replyable) continue;

        const history = await WhatsappMessageRepository.findMany(
          { customerPhone: phone },
          { sort: { createdAt: 1 }, limit: CONTEXT_MESSAGES }
        );
        const reply = await draftReply(conversation, history, requestId);
        if (!reply) continue;

        const sent = await whatsappAdapter.sendText(phone, reply);
        await WhatsappMessageRepository.create({
          conversationId: conversation._id,
          customerPhone: phone,
          direction: 'outbound',
          waMessageId: sent?.messages?.[0]?.id ?? null,
          type: 'text',
          body: reply,
          status: 'sent',
          generated: true,
          sentAt: new Date().toISOString(),
        });
        await WhatsappConversationRepository.updateOne(
          { _id: conversation._id },
          { lastOutboundAt: new Date().toISOString(), lastMessagePreview: preview(reply) }
        );
        replied += 1;
      } catch (err) {
        // One bad message must not stop the rest of the batch.
        logger.warn('WhatsApp inbound handling failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const update of statuses) {
      if (!update.waMessageId) continue;
      try {
        await WhatsappMessageRepository.updateOne(
          { waMessageId: update.waMessageId },
          { status: update.status, errorMessage: update.errorMessage ?? null }
        );
      } catch (err) {
        logger.warn('WhatsApp status update failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { received: messages.length, stored, replied, statuses: statuses.length };
  },
};
