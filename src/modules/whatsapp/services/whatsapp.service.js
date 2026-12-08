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
import { UserRepository } from '../../auth/auth.repository.js';

const PREVIEW_LENGTH = 160;
/** How much history the assistant is given when drafting a reply. */
const CONTEXT_MESSAGES = 10;

/**
 * The deployment holds one WhatsApp Business number, configured in the
 * environment, so its inbox belongs to one account. Inbound messages arrive
 * with no app user attached, and that owner is who they are filed under —
 * every read is then scoped to the signed-in user, so a second account
 * registering on this deployment sees an empty inbox rather than somebody
 * else's customers.
 *
 * Set WHATSAPP_OWNER_EMAIL to say who that is. Without it the oldest admin
 * is used, falling back to the oldest account; both are logged, because
 * guessing wrong means filing a customer's messages under the wrong person.
 */
let cachedOwnerId;

export async function resolveInboxOwnerId({ refresh = false } = {}) {
  if (!refresh && cachedOwnerId !== undefined) return cachedOwnerId;

  const configured = env.WHATSAPP_OWNER_EMAIL;
  if (configured) {
    const user = await UserRepository.findOne({ email: String(configured).toLowerCase().trim() });
    if (user) {
      cachedOwnerId = String(user._id);
      return cachedOwnerId;
    }
    // Not cached either: the account may be created after this boot.
    logger.warn('WHATSAPP_OWNER_EMAIL does not match any account', { email: configured });
  }

  const byRole = await WhatsappOwnerFallback.oldestAdmin();
  if (byRole) {
    logger.warn('WhatsApp inbox owner inferred from the oldest admin account', {
      ownerUserId: String(byRole._id),
      hint: 'Set WHATSAPP_OWNER_EMAIL to make this explicit.',
    });
    cachedOwnerId = String(byRole._id);
    return cachedOwnerId;
  }

  const anyUser = await WhatsappOwnerFallback.oldestUser();
  if (anyUser) {
    logger.warn('WhatsApp inbox owner inferred from the oldest account', {
      ownerUserId: String(anyUser._id),
      hint: 'Set WHATSAPP_OWNER_EMAIL to make this explicit.',
    });
    cachedOwnerId = String(anyUser._id);
    return cachedOwnerId;
  }

  /**
   * Not cached. At boot there may be no accounts yet — the first person has
   * not registered — and caching that would file every later message under
   * nobody until the next restart. Only a real answer is worth keeping.
   */
  logger.error('No account to own the WhatsApp inbox yet; messages will be filed once one exists');
  return null;
}

/** Split out so the lookups can be stubbed in tests. */
export const WhatsappOwnerFallback = {
  async oldestAdmin() {
    const admins = await UserRepository.findMany(
      { role: 'admin' },
      { sort: { createdAt: 1 }, limit: 1 }
    );
    return admins[0] ?? null;
  },
  async oldestUser() {
    const users = await UserRepository.findMany({}, { sort: { createdAt: 1 }, limit: 1 });
    return users[0] ?? null;
  },
};

/** Clears the cache; used by tests and after the owner is reconfigured. */
export function resetInboxOwnerCache() {
  cachedOwnerId = undefined;
}

/**
 * Threads stored before ownership existed have no owner, so after this change
 * nobody could read them. One idempotent pass files them under the resolved
 * owner. Safe to run on every boot: once stamped, nothing matches again.
 */
export async function claimUnownedThreads() {
  const ownerUserId = await resolveInboxOwnerId();
  if (!ownerUserId) return { conversations: 0, messages: 0 };

  let conversations = 0;
  let messages = 0;

  for (const c of await WhatsappConversationRepository.findMany({ ownerUserId: null }, { limit: 500 })) {
    await WhatsappConversationRepository.updateOne({ _id: c._id }, { ownerUserId });
    conversations += 1;
  }
  for (const m of await WhatsappMessageRepository.findMany({ ownerUserId: null }, { limit: 5000 })) {
    await WhatsappMessageRepository.updateOne({ _id: m._id }, { ownerUserId });
    messages += 1;
  }

  if (conversations || messages) {
    logger.info('Filed pre-existing WhatsApp threads under the inbox owner', {
      ownerUserId,
      conversations,
      messages,
    });
  }
  return { conversations, messages };
}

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

/**
 * Finds the thread for a customer, whoever owns it.
 *
 * There is one WhatsApp number and therefore one thread per customer. Looking
 * it up by owner as well as number forks a second, parallel thread whenever
 * the resolved inbox owner differs from the account that started the
 * conversation — the inbound message then lands somewhere nobody is looking,
 * while delivery statuses keep updating the visible thread and make it seem
 * as though the webhook is broken.
 */
async function getOrCreateInboundConversation(ownerUserId, customerPhone, { customerName } = {}) {
  const existing = await WhatsappConversationRepository.findOne({ customerPhone });
  if (existing) {
    const updates = {};
    if (customerName && customerName !== existing.customerName) updates.customerName = customerName;
    // Adopt a thread nobody owns yet; never take one that belongs to someone.
    if (!existing.ownerUserId && ownerUserId) updates.ownerUserId = ownerUserId;
    if (Object.keys(updates).length === 0) return existing;
    return (await WhatsappConversationRepository.updateOne({ _id: existing._id }, updates)) ?? existing;
  }
  return WhatsappConversationRepository.create({
    ownerUserId,
    customerPhone,
    customerName: customerName ?? null,
    autoReplyEnabled: true,
  });
}

async function getOrCreateConversation(ownerUserId, customerPhone, { customerName } = {}) {
  const existing = await WhatsappConversationRepository.findOne({ ownerUserId, customerPhone });
  if (existing) {
    if (customerName && customerName !== existing.customerName) {
      return (
        (await WhatsappConversationRepository.updateOne(
          { _id: existing._id, ownerUserId },
          { customerName }
        )) ?? existing
      );
    }
    return existing;
  }
  return WhatsappConversationRepository.create({
    ownerUserId,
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

  async listConversations(userId) {
    // A message can arrive before anyone has registered — on a fresh
    // deployment, or before the owner account is created — and is stored
    // unowned. The owner opening the inbox adopts whatever is waiting, so
    // nothing stays invisible until the next restart.
    const ownerUserId = await resolveInboxOwnerId();
    if (ownerUserId && String(ownerUserId) === String(userId)) {
      await claimUnownedThreads();
    }

    const conversations = await WhatsappConversationRepository.findMany(
      { ownerUserId: userId },
      { sort: { updatedAt: -1 }, limit: 100 }
    );
    return conversations.map((c) => ({
      ...c,
      // The frontend needs this to know whether free-form text is allowed.
      withinWindow: isWithinCustomerWindow(c.lastInboundAt),
    }));
  },

  async listMessages(userId, customerPhone) {
    const phone = normalisePhone(customerPhone);
    // Scoped by owner, so another account asking for the same phone number
    // gets a 404 rather than somebody else's thread.
    const conversation = await WhatsappConversationRepository.findOne({
      ownerUserId: userId,
      customerPhone: phone,
    });
    if (!conversation) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Conversation not found');

    const messages = await WhatsappMessageRepository.findMany(
      { ownerUserId: userId, customerPhone: phone },
      { sort: { createdAt: 1 }, limit: 200 }
    );

    await WhatsappConversationRepository.updateOne(
      { _id: conversation._id, ownerUserId: userId },
      { unreadCount: 0 }
    );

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
    const existing = await WhatsappConversationRepository.findOne({
      ownerUserId: userId,
      customerPhone: phone,
    });
    if (!useTemplate && !isWithinCustomerWindow(existing?.lastInboundAt)) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'Outside the 24-hour window — send an approved template instead.'
      );
    }

    const conversation = existing ?? (await getOrCreateConversation(userId, phone));

    const record = await WhatsappMessageRepository.create({
      ownerUserId: userId,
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
        { _id: record._id, ownerUserId: userId },
        { waMessageId, status: 'sent', sentAt: new Date().toISOString() }
      );
      await WhatsappConversationRepository.updateOne(
        { _id: conversation._id, ownerUserId: userId },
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

    /**
     * Logged for every delivery. Without this there is no way to tell a
     * webhook that never arrived from one that arrived and was discarded,
     * which is exactly the question that matters when inbound messages go
     * missing while delivery statuses keep working.
     */
    const fields = (payload?.entry ?? [])
      .flatMap((e) => e?.changes ?? [])
      .map((c) => c?.field)
      .filter(Boolean);
    logger.info('WhatsApp webhook received', {
      requestId,
      fields,
      messageCount: messages.length,
      statusCount: statuses.length,
      from: messages.map((m) => m.from),
    });
    // Inbound messages carry no app user, so they are filed under the
    // account that owns this deployment's WhatsApp number.
    const ownerUserId = await resolveInboxOwnerId();
    let stored = 0;
    let replied = 0;

    for (const incoming of messages) {
      try {
        const phone = normalisePhone(incoming.from);
        const conversation = await getOrCreateInboundConversation(ownerUserId, phone, {
          customerName: incoming.contactName,
        });
        // File the message under whoever owns the thread, so it appears in
        // the conversation the user is actually looking at.
        const threadOwner = conversation.ownerUserId ?? ownerUserId;
        logger.info('WhatsApp inbound filed', {
          requestId,
          from: phone,
          resolvedOwner: ownerUserId ? String(ownerUserId) : null,
          conversationId: String(conversation._id),
          conversationOwner: conversation.ownerUserId ? String(conversation.ownerUserId) : null,
        });

        // The unique index on waMessageId makes a redelivery a no-op.
        const existing = incoming.waMessageId
          ? await WhatsappMessageRepository.findOne({ waMessageId: incoming.waMessageId })
          : null;
        if (existing) continue;

        await WhatsappMessageRepository.create({
          ownerUserId: threadOwner,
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
          { ownerUserId: threadOwner, customerPhone: phone },
          { sort: { createdAt: 1 }, limit: CONTEXT_MESSAGES }
        );
        const reply = await draftReply(conversation, history, requestId);
        if (!reply) continue;

        const sent = await whatsappAdapter.sendText(phone, reply);
        await WhatsappMessageRepository.create({
          ownerUserId: threadOwner,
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
          requestId,
          from: incoming?.from,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack?.split('\n').slice(0, 3).join(' | ') : undefined,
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
