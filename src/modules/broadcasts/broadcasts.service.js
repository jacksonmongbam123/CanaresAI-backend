import { env } from '../../../config/env.js';
import { QUEUES } from '../../constants/events.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { cancelScheduledJob, enqueueJob } from '../../queues/producers/job.producer.js';
import { notificationService } from '../../services/email/notification.service.js';
import { logger } from '../../utils/logger.js';
import { normalizePhoneNumber } from '../../utils/phone.js';
import { approvedTemplate } from '../../services/whatsapp/templates.js';
import { CollectionRepository } from '../../utils/store.js';
import { UserRepository } from '../auth/auth.repository.js';
import { CallContactRepository } from '../calls/calls.repository.js';
import { callsService } from '../calls/services/calls.service.js';
import { whatsappService } from '../whatsapp/services/whatsapp.service.js';
import { BroadcastModel } from './broadcasts.model.js';

export const BroadcastRepository = new CollectionRepository('broadcasts', BroadcastModel);

/** Every message and call costs money and lands on someone's phone, so each is bounded. */
export const broadcastLimits = { whatsapp: 200, calls: 50, perDay: 500, callGapMs: 2_000 };

const LABEL = { reminder: 'Reminder', event: 'Event', task: 'Task', note: 'Note', invitation: 'Invitation', pitch: 'Call' };
const invalid = (message) => new AppError(400, ERROR_CODES.VALIDATION_ERROR, message);
const jobId = (id) => `broadcast_${id}`;

/** The user's contacts, one per phone number, by name. */
async function contactsOf(userId) {
  const rows = await CallContactRepository.findMany({ userId }, { sort: { createdAt: -1 } });
  const byPhone = new Map();
  for (const c of rows) {
    const phoneNumber = normalizePhoneNumber(c.phoneNumber);
    if (phoneNumber && !byPhone.has(phoneNumber)) {
      byPhone.set(phoneNumber, { id: String(c._id), name: String(c.name || phoneNumber).trim(), phoneNumber });
    }
  }
  return [...byPhone.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** to = { all: true } | { letters: ['a','b'] } | { ids: [...] }, plus limit/offset to send in batches by name order */
function batch(contacts, to) {
  const from = to.offset ?? 0;
  return pick(contacts, to).slice(from, to.limit ? from + to.limit : undefined);
}

function pick(contacts, to) {
  if (to.all) return contacts;
  if (to.letters?.length) {
    const letters = new Set(to.letters.map((l) => l.trim().toLowerCase()));
    return contacts.filter((c) => letters.has(c.name.charAt(0).toLowerCase()));
  }
  const ids = new Set((to.ids ?? []).map(String));
  return contacts.filter((c) => ids.has(c.id));
}

async function assertDailyLimit(userId, adding) {
  const recent = await BroadcastRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 1000 });
  const today = recent
    .filter((b) => b.status !== 'cancelled' && Date.now() - new Date(b.createdAt).getTime() < 24 * 60 * 60 * 1000)
    .reduce((n, b) => n + b.recipients.length, 0);
  if (today + adding > broadcastLimits.perDay) {
    throw new AppError(429, ERROR_CODES.RATE_LIMITED, `You can send to ${broadcastLimits.perDay} people a day; ${today} already today.`);
  }
}

const counts = (b, channel) => ({
  sent: b.recipients.filter((r) => r[channel] === 'sent').length,
  failed: b.recipients.filter((r) => r[channel] && r[channel] !== 'sent').length,
});

export function present(b) {
  return {
    id: String(b._id),
    kind: b.kind,
    message: b.message,
    people: b.recipients.length === 1 ? b.recipients[0].name : null,
    via: b.via,
    scheduledAtUtc: b.scheduledAtUtc,
    status: b.status,
    total: b.recipients.length,
    whatsapp: b.via.includes('whatsapp') ? counts(b, 'whatsapp') : null,
    call: b.via.includes('call') ? counts(b, 'call') : null,
    failures: b.recipients
      .flatMap((r) => ['whatsapp', 'call'].filter((c) => r[c] && r[c] !== 'sent').map((c) => ({ name: r.name, channel: c, error: r[c] })))
      .slice(0, 20),
  };
}

export const broadcastsService = {
  async contacts(userId) {
    return contactsOf(userId);
  },

  async list(userId) {
    const rows = await BroadcastRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 50 });
    return rows.map(present);
  },

  /** Who a send would reach, and nothing is sent. */
  async preview(userId, { to, via }) {
    const chosen = batch(await contactsOf(userId), to);
    if (!chosen.length) throw invalid('No contacts match that choice.');
    if (via.includes('call') && chosen.length > broadcastLimits.calls) {
      throw invalid(`That is ${chosen.length} people. Calls go to at most ${broadcastLimits.calls} at a time; choose fewer or use WhatsApp.`);
    }
    if (chosen.length > broadcastLimits.whatsapp) {
      throw invalid(`That is ${chosen.length} people. One send reaches at most ${broadcastLimits.whatsapp}; choose fewer, for example by letter.`);
    }
    return chosen;
  },

  async create(userId, { to, kind, message, via, at }) {
    if (at && new Date(at).getTime() < Date.now() - 60_000) throw invalid('Choose a time in the future.');
    const chosen = await this.preview(userId, { to, via });
    await assertDailyLimit(userId, chosen.length);
    const scheduledAtUtc = new Date(at ?? Date.now());
    const broadcast = await BroadcastRepository.create({
      userId,
      kind,
      message,
      via,
      scheduledAtUtc,
      status: 'scheduled',
      recipients: chosen.map((c) => ({ name: c.name, phoneNumber: c.phoneNumber, whatsapp: null, call: null })),
    });
    await this.queue(broadcast);
    return present(broadcast);
  },

  /**
   * An Excel sheet where every row has its own words, and maybe its own time.
   * Rows are checked first, so nothing is sent from a sheet with a mistake in
   * it. New numbers are saved to Contacts. Rows due together share one send.
   */
  async createBulk(userId, { kind, rows }) {
    const calls = rows.filter((r) => r.via.includes('call')).length;
    if (calls > broadcastLimits.calls) throw invalid(`That is ${calls} calls. One upload places at most ${broadcastLimits.calls}.`);
    if (rows.length > broadcastLimits.whatsapp) throw invalid(`One upload takes at most ${broadcastLimits.whatsapp} rows.`);

    const groups = new Map();
    rows.forEach((row, index) => {
      const where = `Row ${index + 2}`;
      const phoneNumber = normalizePhoneNumber(row.phoneNumber);
      if (!phoneNumber) throw invalid(`${where}: invalid mobile number.`);
      if (row.at && new Date(row.at).getTime() < Date.now() - 60_000) throw invalid(`${where}: that time has already passed.`);
      const via = [...new Set(row.via)].sort();
      const key = `${row.at ?? ''}|${via.join()}`;
      if (!groups.has(key)) groups.set(key, { at: row.at, via, recipients: [] });
      groups.get(key).recipients.push({ name: row.name, phoneNumber, message: row.message, whatsapp: null, call: null });
    });
    await assertDailyLimit(userId, rows.length);

    const { added } = await callsService.createContacts(userId, rows.map((r) => ({ name: r.name, phoneNumber: r.phoneNumber, notes: '' })));
    for (const group of groups.values()) {
      const [first] = group.recipients;
      const same = group.recipients.every((r) => r.message === first.message);
      const broadcast = await BroadcastRepository.create({
        userId,
        kind,
        message: same ? first.message : `${group.recipients.length} personal messages`,
        via: group.via,
        scheduledAtUtc: new Date(group.at ?? Date.now()),
        status: 'scheduled',
        recipients: group.recipients,
      });
      await this.queue(broadcast);
    }
    return { scheduled: rows.length, contactsAdded: added };
  },

  async queue(broadcast) {
    const id = String(broadcast._id);
    await enqueueJob(
      QUEUES.BROADCAST,
      'send',
      { broadcastId: id },
      { delayMs: Math.max(0, new Date(broadcast.scheduledAtUtc).getTime() - Date.now()), jobId: jobId(id), attempts: 1 }
    );
  },

  async cancel(userId, id) {
    const cancelled = await BroadcastRepository.updateOne({ _id: id, userId, status: 'scheduled' }, { status: 'cancelled' });
    if (!cancelled) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Only a send that is still waiting can be cancelled.');
    await cancelScheduledJob(QUEUES.BROADCAST, jobId(String(id)));
    return present(cancelled);
  },

  /** Run by the worker when the time comes. A result already recorded is never repeated. */
  async deliver(id, { resume = false } = {}) {
    const broadcast = resume
      ? await BroadcastRepository.findOne({ _id: id, status: 'sending' })
      : await BroadcastRepository.updateOne({ _id: id, status: 'scheduled' }, { status: 'sending' });
    if (!broadcast) return;
    const userId = String(broadcast.userId);
    const sender = (await UserRepository.findById(userId))?.name ?? 'CanaresAI';
    const summaryText = `${LABEL[broadcast.kind]}: ${broadcast.message.replace(/\s+/g, ' ').trim()}`;
    // A kind's own template already says what it is. The reminder template says
    // "reminder" itself, so only the other kinds carry their name into it.
    const own = broadcast.via.includes('whatsapp') ? await approvedTemplate(broadcast.kind) : null;
    const recipients = broadcast.recipients.map((r) => ({ ...r }));

    const attempt = async (recipient, channel, run) => {
      try {
        await run();
        recipient[channel] = 'sent';
      } catch (err) {
        recipient[channel] = err instanceof Error ? err.message : String(err);
      }
      await BroadcastRepository.updateOne({ _id: id }, { recipients });
    };

    for (const recipient of recipients) {
      const words = (recipient.message || broadcast.message).replace(/\s+/g, ' ').trim();
      const text = `${LABEL[broadcast.kind]}: ${words}`;
      const variable = own || broadcast.kind === 'reminder' ? words : text;
      // A call pitch is written to be spoken as it stands.
      const spoken = broadcast.kind === 'pitch' ? words : `A message from ${sender}. ${text}`;
      if (broadcast.via.includes('whatsapp') && !recipient.whatsapp) {
        const template = own ?? env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID;
        await attempt(recipient, 'whatsapp', () =>
          whatsappService.sendMessage(userId, {
            to: recipient.phoneNumber,
            provider: 'twilio',
            forceProvider: true,
            ...(template
              ? { templateName: template, components: { 1: `${variable} (from ${sender})` } }
              : { body: `${text} (from ${sender})` }),
          })
        );
      }
      if (broadcast.via.includes('call') && !recipient.call) {
        await attempt(recipient, 'call', () =>
          callsService.placeOutboundCall(userId, { phoneNumber: recipient.phoneNumber, message: spoken })
        );
        await new Promise((r) => setTimeout(r, broadcastLimits.callGapMs));
      }
    }

    const done = await BroadcastRepository.updateOne({ _id: id }, { status: 'done', recipients });
    const summary = present(done);
    const line = [
      summary.whatsapp && `WhatsApp: ${summary.whatsapp.sent} sent, ${summary.whatsapp.failed} failed`,
      summary.call && `Calls: ${summary.call.sent} placed, ${summary.call.failed} failed`,
    ].filter(Boolean).join('. ');
    await notificationService
      .dispatch({ userId, type: 'system', title: 'Sent to your contacts', body: `${summaryText}. ${line}.`, idempotencyKey: `broadcast:${id}`, metadata: { broadcastId: id } })
      .catch((err) => logger.warn('Broadcast notice failed', { id, error: err.message }));
  },

  /** After a restart: waiting sends are queued again, half-finished ones carry on. */
  async rebuild() {
    const waiting = await BroadcastRepository.findMany({ status: 'scheduled' });
    for (const b of waiting) await this.queue(b);
    const half = await BroadcastRepository.findMany({ status: 'sending' });
    for (const b of half) {
      this.deliver(String(b._id), { resume: true }).catch((err) => logger.error('Broadcast resume failed', { error: err.message }));
    }
    return waiting.length + half.length;
  },
};
