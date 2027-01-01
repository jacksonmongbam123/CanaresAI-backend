/**
 * Sending to the user's own contacts, who need no account or friend request:
 * a WhatsApp message and/or a phone call each. A few named people go at once,
 * like any message the user asks for, and so do "everyone" or whole letters of the
 * address book. broadcastsService limits how many people one send and one day reach.
 */
import { z } from 'zod';
import { broadcastsService } from '../../../modules/broadcasts/broadcasts.service.js';
import { isSamePhoneNumber } from '../../../utils/phone.js';
import { registerTool } from '../registry.js';
import { localTime } from './reminders.tools.js';

const shared = {
  kind: z.enum(['reminder', 'event', 'task', 'note', 'invitation']),
  message: z.string().trim().min(1).max(500),
  via: z.array(z.enum(['whatsapp', 'call'])).min(1),
  at: z.string().datetime({ offset: true }).optional(),
};

const HOW =
  'message is what they will read or hear, written to them; put an event\'s date or a task\'s deadline in it. ' +
  'via: whatsapp (default) and/or call; include call only when the user asks to call. "at" is when to send, ISO with offset; omit to send now. ' +
  'No app account or friend request is needed. Circle friends and groups use circle.send instead.';

function resolve(contacts, wanted) {
  const lower = wanted.toLowerCase().trim();
  if (/\d{8,}/.test(wanted)) {
    const byNumber = contacts.find((c) => isSamePhoneNumber(c.phoneNumber, wanted));
    if (byNumber) return byNumber;
  }
  let found = contacts.filter((c) => c.name.toLowerCase() === lower);
  if (!found.length) found = contacts.filter((c) => ` ${c.name.toLowerCase()} `.includes(` ${lower} `));
  if (!found.length) throw new Error(`No contact called "${wanted}".`);
  if (found.length > 1) {
    throw new Error(`Several contacts match "${wanted}": ${found.slice(0, 6).map((c) => c.name).join(', ')}. Ask the user which one.`);
  }
  return found[0];
}

async function send(ctx, args, to) {
  const out = await broadcastsService.create(ctx.userId, {
    to,
    kind: args.kind,
    message: args.message,
    via: args.via,
    at: args.at ?? null,
  });
  return { ...out, later: Boolean(args.at), timezone: ctx.userTimezone || 'Asia/Kolkata' };
}

function summarize(r) {
  const when = r.later ? `scheduled for ${localTime({ scheduledAtUtc: r.scheduledAtUtc, timezone: r.timezone })}` : 'being sent now';
  return `${r.kind} "${r.message}" to ${r.total} contact(s) by ${r.via.join(' and ')}: ${when}. Delivery results appear under Contacts in Circle.`;
}

export function registerContactsSendTools() {
  registerTool({
    name: 'contacts.send',
    specialist: 'communication',
    description: `Send a reminder, event, task, note or invitation to up to 20 named contacts. to is their names or numbers. ${HOW}`,
    risk: 'sensitive',
    direct: true,
    args: z.object({ to: z.array(z.string().trim().min(1)).min(1).max(20), ...shared }),
    async handler(ctx, args) {
      const contacts = await broadcastsService.contacts(ctx.userId);
      return send(ctx, args, { ids: args.to.map((n) => resolve(contacts, n).id) });
    },
    summarize,
  });

  registerTool({
    name: 'contacts.send_bulk',
    specialist: 'communication',
    description:
      'Send a reminder, event, task, note or invitation to ALL contacts (all: true) or to every contact whose name starts with given letters ' +
      `(letters: ["a","b"]). It goes at once. One send reaches at most 200 people (50 for calls) and 500 a day. For "the first 200" set limit: 200; for the next batch also set offset: 200, then 400. ${HOW}`,
    risk: 'sensitive',
    args: z.object({ all: z.boolean().optional(), letters: z.array(z.string().trim().length(1)).max(26).optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional(), ...shared }),
    async handler(ctx, args) {
      if (!args.all && !args.letters?.length) throw new Error('Say all contacts, or which starting letters.');
      const who = args.letters?.length ? { letters: args.letters } : { all: true };
      return send(ctx, args, { ...who, limit: args.limit, offset: args.offset });
    },
    summarize,
  });

  registerTool({
    name: 'contacts.send_history',
    specialist: 'communication',
    description:
      'The last sends to contacts with their id, status and how many were delivered or failed. Use it when the user asks whether ' +
      'a message or call reached people, or before cancelling a waiting send.',
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      return broadcastsService.list(ctx.userId);
    },
    summarize(rows) {
      if (!rows.length) return 'Nothing has been sent to contacts yet.';
      const b = rows[0];
      const parts = [
        b.whatsapp && `WhatsApp ${b.whatsapp.sent} sent, ${b.whatsapp.failed} failed`,
        b.call && `calls ${b.call.sent} placed, ${b.call.failed} failed`,
      ].filter(Boolean);
      return `${rows.length} recent send(s). Latest "${b.message}": ${b.status}, ${b.total} contact(s), ${parts.join(', ')}.`;
    },
  });

  registerTool({
    name: 'contacts.cancel_send',
    specialist: 'communication',
    description: 'Cancel a send to contacts that is still waiting for its time. Get the id from contacts.send_history.',
    risk: 'write',
    args: z.object({ id: z.string().min(1) }),
    async handler(ctx, args) {
      return broadcastsService.cancel(ctx.userId, args.id);
    },
    summarize(b) {
      return `Cancelled the send "${b.message}" to ${b.total} contact(s).`;
    },
  });
}
