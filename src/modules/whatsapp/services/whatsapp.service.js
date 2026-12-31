import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { assignmentOf, sendWhatsappAs, withWhatsappSender } from '../../../services/telephony/numbers.js';
import { aiGateway } from '../../../services/ai/ai.gateway.js';
import {
  isWithinCustomerWindow,
  parseWebhookPayload,
  whatsappAdapter,
} from '../../../services/whatsapp/whatsapp.adapter.js';
import { parseInboundMessage, parseStatusCallback } from '../../../services/whatsapp/twilio-whatsapp.adapter.js';
import { getWhatsappAdapter, normaliseWhatsappProvider } from '../../../services/whatsapp/whatsapp-provider.js';
import { env } from '../../../../config/env.js';
import { whatsappAgentBridge } from '../../../services/agent/whatsapp-bridge.service.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { logger } from '../../../utils/logger.js';
import { UserRepository } from '../../auth/auth.repository.js';
import { whatsappLinkService } from './whatsapp-link.service.js';
import {
  WhatsappConversationRepository,
  WhatsappMessageRepository,
} from '../whatsapp.repository.js';

const PREVIEW_LENGTH = 160;
/** How much history the assistant is given when drafting a reply. */
const CONTEXT_MESSAGES = 10;

// Meta requires opt-out keywords to be honored on every WhatsApp number,
// agent-linked or ordinary shared-inbox alike. Matches Meta's own documented
// keyword set (plus common variants); case-insensitive, whole message only,
// so it never fires on a keyword appearing inside a longer sentence.
const OPT_OUT_RE = /^(stop|unsubscribe|opt[\s-]?out|cancel|quit)$/i;
const OPT_IN_RE = /^(start|unstop|subscribe|opt[\s-]?in|resume)$/i;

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
 * One WhatsApp number, private chats.
 *
 * Every account sends from the same number, but sees only its own side of it:
 * the messages it sent, and the replies that came back after them. A reply (or
 * an automatic answer) belongs to whoever last wrote to that number before it.
 * A message from someone nobody has written to yet goes to the account that
 * runs the number, so a new enquiry is not lost.
 */
const HISTORY_LIMIT = 5000;

/** WHATSAPP_OWNER_EMAIL if set, otherwise the first administrator. */
async function numberOwnerId() {
  const email = env.WHATSAPP_OWNER_EMAIL?.trim().toLowerCase();
  const owner =
    (email ? await UserRepository.findOne({ email }) : null) ??
    (await UserRepository.findMany({ role: { $in: ['admin', 'super_admin'] } }, { sort: { createdAt: 1 }, limit: 1 }))[0];
  return owner ? String(owner._id) : null;
}

/** Each message of one chat (oldest first) with the account it belongs to. */
function attribute(messages, fallbackUserId) {
  let lastSender = null;
  return messages.map((message) => {
    const sender = message.ownerUserId ? String(message.ownerUserId) : null;
    // A send that never left does not claim the replies that follow.
    if (sender && message.status !== 'failed') lastSender = sender;
    return { message, userId: sender ?? lastSender ?? fallbackUserId };
  });
}

async function historyOf(phones) {
  const newestFirst = await WhatsappMessageRepository.findMany(
    { customerPhone: { $in: phones } },
    { sort: { createdAt: -1 }, limit: HISTORY_LIMIT }
  );
  const byPhone = new Map(phones.map((phone) => [phone, []]));
  for (const message of newestFirst.reverse()) byPhone.get(message.customerPhone)?.push(message);
  return byPhone;
}

/** One chat as `userId` may see it, or null when none of it is theirs. */
async function chatFor(userId, customerPhone) {
  const conversation = await WhatsappConversationRepository.findOne({ customerPhone });
  if (!conversation) return null;
  const all = (await historyOf([customerPhone])).get(customerPhone);
  const owner = await numberOwnerId();
  const mine = attribute(all, owner)
    .filter((entry) => entry.userId === String(userId))
    .map((entry) => entry.message);
  // A thread with no messages at all belongs to the number's owner.
  if (!mine.length && !(all.length === 0 && owner === String(userId))) return null;
  return { conversation, all, mine };
}

/** How many of this person's incoming messages are still unopened. */
function unreadFor(conversation, all, mine) {
  const count = conversation.unreadCount ?? 0;
  if (!count) return 0;
  const newest = new Set(all.filter((m) => m.direction === 'inbound').slice(-count));
  return mine.filter((m) => newest.has(m)).length;
}

/**
 * One thread per customer number, shared by everyone. `provider` only ever
 * applies to a NEW conversation — once created, a conversation stays on
 * whichever number/API first saw this customer, so replies always go out
 * the same way the customer's messages came in (see whatsapp.model.js's
 * provider field comment).
 */
async function getOrCreateConversation(customerPhone, { customerName, provider } = {}) {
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
    provider: normaliseWhatsappProvider(provider),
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

/**
 * Tells the one account the reply belongs to. A failure here must never fail
 * the webhook itself: Meta only cares that the delivery was acknowledged.
 */
async function notifyNewInboundMessage(conversation, phone, incoming) {
  try {
    const all = (await historyOf([phone])).get(phone);
    const userId = attribute(all, await numberOwnerId()).at(-1)?.userId;
    if (!userId) return;
    await notificationService.dispatch({
      userId,
      type: 'system',
      title: conversation.customerName ? `WhatsApp: ${conversation.customerName}` : `WhatsApp: ${phone}`,
      body: preview(incoming.body ?? `[${incoming.type}]`),
      // Meta's own waMessageId is already the right dedup key.
      idempotencyKey: `wa-inbound:${incoming.waMessageId ?? conversation._id}:${userId}`,
      metadata: { conversationId: String(conversation._id), customerPhone: phone },
    });
  } catch (err) {
    logger.warn('Failed to notify of inbound WhatsApp message', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * One delivery-status update (sent/delivered/read/failed), from either
 * provider: Meta bundles several into the same webhook payload as inbound
 * messages; Twilio posts each one to its own separate StatusCallback
 * webhook. Either way, by the time it gets here it's the same shape, and
 * the only thing that matters next is which of our own records it updates.
 */
async function applyStatusUpdate(update) {
  if (!update.waMessageId) return;
  // Diagnostic: the provider's actual delivery outcome for EVERY outbound
  // message, including ones we don't keep a record of (link verification
  // codes aren't stored in WhatsappMessageRepository) — this is the only
  // place that outcome is ever visible, since neither provider lets you
  // query it after the fact, only push it here once via webhook.
  logger.info('WhatsApp delivery status', {
    waMessageId: update.waMessageId,
    recipient: update.recipient,
    status: update.status,
    errorMessage: update.errorMessage ?? null,
  });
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

/** What to show in the chat for a template: the words filled into it, not its id. */
function templateText(body, components) {
  if (body?.trim()) return body.trim();
  const filled = components && !Array.isArray(components) ? Object.values(components).join(' ').trim() : '';
  return filled || 'Template message';
}

export const whatsappService = {
  status() {
    return {
      configured: whatsappAdapter.isConfigured(),
      autoReplyEnabled: env.WHATSAPP_AUTO_REPLY,
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || null,
      webhookConfigured: Boolean(env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_APP_SECRET),
      twilio: {
        configured: env.HAS_TWILIO_WHATSAPP,
        number: env.TWILIO_WHATSAPP_NUMBER || null,
      },
    };
  },

  async listConversations(userId) {
    const owner = await numberOwnerId();
    let conversations;
    if (owner === String(userId)) {
      conversations = await WhatsappConversationRepository.findMany({}, { sort: { updatedAt: -1 }, limit: 200 });
    } else {
      const sent = await WhatsappMessageRepository.findMany(
        { ownerUserId: userId },
        { sort: { createdAt: -1 }, limit: HISTORY_LIMIT }
      );
      const phones = [...new Set(sent.map((m) => m.customerPhone))];
      conversations = phones.length
        ? await WhatsappConversationRepository.findMany({ customerPhone: { $in: phones } })
        : [];
    }
    const histories = await historyOf(conversations.map((c) => c.customerPhone));

    const visible = [];
    for (const conversation of conversations) {
      const all = histories.get(conversation.customerPhone);
      const mine = attribute(all, owner)
        .filter((entry) => entry.userId === String(userId))
        .map((entry) => entry.message);
      if (!mine.length) continue;
      const last = mine.at(-1);
      const lastOf = (direction) => mine.filter((m) => m.direction === direction).at(-1)?.createdAt ?? null;
      visible.push({
        ...conversation,
        // Everything shown about the chat comes from this person's own messages.
        lastMessagePreview: preview(last.body),
        lastInboundAt: lastOf('inbound'),
        lastOutboundAt: lastOf('outbound'),
        updatedAt: last.createdAt,
        unreadCount: unreadFor(conversation, all, mine),
        // Meta's window is a fact about the number, whoever it last wrote to.
        withinWindow: isWithinCustomerWindow(conversation.lastInboundAt),
      });
    }
    return visible.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, 100);
  },

  /**
   * Removes this person's part of a chat. Other accounts' messages with the same
   * number stay, and nothing is recalled from the other phone.
   */
  async deleteConversation(userId, customerPhone) {
    const phone = normalisePhone(customerPhone);
    const chat = await chatFor(userId, phone);
    if (!chat) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Conversation not found');
    if (chat.mine.length === chat.all.length) {
      await WhatsappMessageRepository.deleteMany({ customerPhone: phone });
      await WhatsappConversationRepository.deleteOne({ _id: chat.conversation._id });
    } else {
      await WhatsappMessageRepository.deleteMany({ _id: { $in: chat.mine.map((m) => m._id) } });
    }
    return { deleted: true };
  },

  async listMessages(userId, customerPhone) {
    const phone = normalisePhone(customerPhone);
    const chat = await chatFor(userId, phone);
    if (!chat) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Conversation not found');
    const { conversation, all, mine } = chat;

    // Opening it only clears the badge if the newest incoming message is theirs.
    const newestInbound = all.filter((m) => m.direction === 'inbound').at(-1);
    if (newestInbound && mine.includes(newestInbound)) {
      await WhatsappConversationRepository.updateOne({ _id: conversation._id }, { unreadCount: 0 });
    }

    return {
      conversation: { ...conversation, withinWindow: isWithinCustomerWindow(conversation.lastInboundAt) },
      // Messages saved before this showed the template's id instead of anything readable.
      messages: mine
        .slice(-200)
        .map((m) => (/^\[template: .+\]$/.test(m.body ?? '') ? { ...m, body: 'Template message' } : m)),
    };
  },

  /**
   * A reminder typed into the chat screen. It goes out from the Twilio number on
   * the approved reminder template, so it reaches someone who has never written
   * in. The template takes the words as {{1}}, which may not hold line breaks.
   */
  async sendReminder(userId, to, text) {
    const templateName = env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID;
    if (!templateName) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'The reminder template is not set up. Add TWILIO_WHATSAPP_REMINDER_CONTENT_SID on the server.'
      );
    }
    return this.sendMessage(userId, {
      to,
      templateName,
      components: { 1: text.replace(/\s+/g, ' ').trim() },
      provider: 'twilio',
      forceProvider: true,
    });
  },

  /**
   * Sends a message from the business. Free-form text is only accepted inside
   * the 24-hour window; outside it an approved template is required, so we
   * refuse early with a message that says what to do instead. `provider`
   * picks which WhatsApp number/API sends it ('meta' default, unchanged from
   * before Twilio WhatsApp support existed) — but once a conversation with
   * this number already exists, ITS provider always wins, so a reply never
   * goes out on a different channel than the one the customer actually wrote
   * to (an explicit `provider` here only decides the channel for a brand new
   * conversation).
   */
  async sendMessage(userId, { to, body, templateName, languageCode, components, provider, forceProvider = false }) {
    const phone = normalisePhone(to);
    const useTemplate = Boolean(templateName);

    if (!useTemplate && !body?.trim()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Message body is required');
    }

    // Validate before creating anything: a refused send must not leave an
    // empty conversation sitting in the list.
    const existing = await WhatsappConversationRepository.findOne({ customerPhone: phone });
    // With forceProvider the message must leave from that provider's number, and the
    // 24-hour window only counts if the person last wrote to that same number.
    const sameNumber = !forceProvider || normaliseWhatsappProvider(existing?.provider) === normaliseWhatsappProvider(provider);
    if (!useTemplate && !(sameNumber && isWithinCustomerWindow(existing?.lastInboundAt))) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'Outside the 24-hour window — send an approved template instead.'
      );
    }

    const conversation = existing ?? (await getOrCreateConversation(phone, { provider }));
    const adapter = getWhatsappAdapter(forceProvider ? provider : (existing?.provider ?? conversation.provider ?? provider));

    const record = await WhatsappMessageRepository.create({
      // Whose chat this is: only this account sees it and the replies to it.
      ownerUserId: userId,
      conversationId: conversation._id,
      customerPhone: phone,
      direction: 'outbound',
      type: useTemplate ? 'template' : 'text',
      body: useTemplate ? templateText(body, components) : body.trim(),
      status: 'queued',
    });

    try {
      const res = await sendWhatsappAs(userId, () =>
        useTemplate
          ? adapter.sendTemplate(phone, templateName, languageCode, components ?? [])
          : adapter.sendText(phone, body.trim())
      );

      const waMessageId = res?.messages?.[0]?.id ?? null;
      const sent = await WhatsappMessageRepository.updateOne(
        { _id: record._id },
        { waMessageId, status: 'sent', sentAt: new Date().toISOString() }
      );
      await WhatsappConversationRepository.updateOne(
        { _id: conversation._id },
        {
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
   * Handles one webhook delivery. Always resolves: both providers retry
   * anything that is not acknowledged quickly, and a retry storm is worse
   * than a dropped auto-reply. `provider` says which adapter delivered this
   * payload ('meta', the default, for the existing route — Twilio's own
   * route always passes 'twilio') and decides both how `payload` is parsed
   * and which adapter sends any reply this handler writes back.
   */
  async handleWebhook(payload, requestId, provider = 'meta') {
    // Twilio says which of our numbers was written to: replies leave from it.
    const to = provider === 'twilio' ? String(payload?.To || '').replace(/^whatsapp:/i, '') : '';
    const assignment = to ? await assignmentOf(to, 'whatsapp') : null;
    return withWhatsappSender(assignment ? to : null, () =>
      this.processWebhook(payload, requestId, provider, assignment)
    );
  },

  async processWebhook(payload, requestId, provider, assignment) {
    const adapter = getWhatsappAdapter(provider);
    const { messages, statuses } =
      provider === 'twilio'
        ? { messages: payload?.From ? [parseInboundMessage(payload)] : [], statuses: [] }
        : parseWebhookPayload(payload);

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
    let stored = 0;
    let replied = 0;

    for (const incoming of messages) {
      try {
        const phone = normalisePhone(incoming.from);

        // Dedup by Meta's own message id first, before any other processing —
        // a retried webhook must be a true no-op, including for link confirmation
        // below, which should never run twice for the same inbound message.
        const existing = incoming.waMessageId
          ? await WhatsappMessageRepository.findOne({ waMessageId: incoming.waMessageId })
          : null;
        if (existing) continue;

        // Task 7: a bare 6-digit reply might be completing a pending agent-channel
        // link rather than ordinary customer traffic. Checked before the message
        // is ever filed into the shared inbox, so a successful link confirmation
        // never shows up there as a stray numeric message.
        if (incoming.type === 'text' && /^\d{6}$/.test(String(incoming.body ?? '').trim())) {
          const linked = await whatsappLinkService.confirmLinkByCode(phone, incoming.body, provider);
          if (linked) {
            logger.info('WhatsApp link confirmed via inbound code', { requestId, userId: String(linked.userId) });
            await adapter.sendText(
              phone,
              'This WhatsApp number is now connected to your Canares AI account. You can message me here to use the assistant.'
            );
            continue;
          }
        }

        // Task 7: a message from a number linked AND verified to a Canares account
        // goes to that user's own Agent Orchestrator, never the shared customer
        // inbox below — these are two entirely separate audiences on the same
        // business number. Not stored as a WhatsappMessage either: the agent
        // conversation's own record of truth is the AgentThread/AgentMessage
        // created by agentService.createRun, so there is nothing to duplicate.
        const link = await whatsappLinkService.getVerifiedByPhone(phone);
        if (link) {
          await whatsappLinkService.touchInbound(link._id, incoming.timestamp ?? new Date().toISOString());
          // WhatsApp's 24-hour window belongs to the phone number, not to whoever reads the
          // message: a chat already open with this person becomes writable too. The words
          // themselves stay with their assistant and are not filed in the inbox.
          await WhatsappConversationRepository.updateOne(
            { customerPhone: phone },
            {
              provider: normaliseWhatsappProvider(provider),
              lastInboundAt: incoming.timestamp ?? new Date().toISOString(),
            }
          );

          // Meta opt-out/opt-in compliance, checked before anything reaches the
          // agent: these must work even if a run is mid-flight for this user.
          const bodyWord = String(incoming.body ?? '').trim();
          if (incoming.type === 'text' && OPT_OUT_RE.test(bodyWord)) {
            await whatsappLinkService.setNotificationsEnabled(link._id, false);
            await adapter.sendText(
              phone,
              "You won't get Canares AI task updates on WhatsApp anymore. Reply START to turn them back on."
            );
            continue;
          }
          if (incoming.type === 'text' && OPT_IN_RE.test(bodyWord)) {
            await whatsappLinkService.setNotificationsEnabled(link._id, true);
            await adapter.sendText(phone, 'Canares AI task updates are back on for this number.');
            continue;
          }

          const handledApproval = await whatsappAgentBridge.handleApprovalReply(link, incoming, requestId, provider);
          if (!handledApproval && whatsappAgentBridge.canHandle(incoming)) {
            await whatsappAgentBridge.handleInboundMessage(link, incoming, requestId, provider);
          }
          continue;
        }

        // Someone linking their number who has only said "hi": their message has just
        // opened the 24-hour window, so the code can now be delivered.
        if (await whatsappLinkService.resendPendingCode(phone, provider)) continue;

        const conversation = await getOrCreateConversation(phone, {
          customerName: incoming.contactName,
          provider,
        });
        logger.info('WhatsApp inbound filed', {
          requestId,
          from: phone,
          conversationId: String(conversation._id),
        });

        // A stranger writing to a tenant's number lands in that tenant's inbox.
        const claimed =
          assignment?.ownerUserId &&
          !(await WhatsappMessageRepository.findMany({ customerPhone: phone }, { limit: 200 })).some((m) => m.ownerUserId);

        await WhatsappMessageRepository.create({
          ...(claimed ? { ownerUserId: assignment.ownerUserId } : {}),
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
            // Replies go out from whichever number they last wrote to.
            provider: normaliseWhatsappProvider(provider),
            lastInboundAt: incoming.timestamp ?? new Date().toISOString(),
            lastMessagePreview: preview(incoming.body ?? `[${incoming.type}]`),
            unreadCount: (conversation.unreadCount ?? 0) + 1,
          }
        );

        await notifyNewInboundMessage(conversation, phone, incoming);

        // Meta opt-out/opt-in compliance for ordinary shared-inbox customers:
        // stored above like any other inbound message (so it stays visible in
        // the thread), but answered with a plain confirmation instead of the
        // AI-drafted reply, and it flips future auto-replies to this number.
        const bodyWord = String(incoming.body ?? '').trim();
        if (incoming.type === 'text' && OPT_OUT_RE.test(bodyWord)) {
          await WhatsappConversationRepository.updateOne({ _id: conversation._id }, { autoReplyEnabled: false });
          await adapter.sendText(phone, "You won't receive automatic replies here anymore. Reply START to resume.");
          continue;
        }
        if (incoming.type === 'text' && OPT_IN_RE.test(bodyWord)) {
          await WhatsappConversationRepository.updateOne({ _id: conversation._id }, { autoReplyEnabled: true });
          await adapter.sendText(phone, 'Automatic replies are back on.');
          continue;
        }

        const replyable = env.WHATSAPP_AUTO_REPLY && conversation.autoReplyEnabled && incoming.body;
        if (!replyable) continue;

        const history = await WhatsappMessageRepository.findMany(
          { customerPhone: phone },
          { sort: { createdAt: 1 }, limit: CONTEXT_MESSAGES }
        );
        const reply = await draftReply(conversation, history, requestId);
        if (!reply) continue;

        const sent = await adapter.sendText(phone, reply);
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
          requestId,
          from: incoming?.from,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack?.split('\n').slice(0, 3).join(' | ') : undefined,
        });
      }
    }

    for (const update of statuses) {
      await applyStatusUpdate(update);
    }

    return { received: messages.length, stored, replied, statuses: statuses.length };
  },

  /**
   * Twilio reports delivery status on a separate webhook (StatusCallback),
   * rather than bundled into the same payload as inbound messages the way
   * Meta does — this is that route's handler. Reuses the exact same
   * per-update logic handleWebhook's own statuses loop above runs, just fed
   * from a different parse step.
   */
  async handleStatusCallback(payload, requestId) {
    const update = parseStatusCallback(payload);
    logger.info('WhatsApp (Twilio) status webhook received', { requestId, waMessageId: update.waMessageId, status: update.status });
    await applyStatusUpdate(update);
    return { statuses: update.waMessageId ? 1 : 0 };
  },
};
