import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { notificationService } from '../../services/email/notification.service.js';
import { sendOwnerWhatsapp } from '../../services/whatsapp/self-notify.js';
import { logger } from '../../utils/logger.js';
import { normalizePhoneNumber } from '../../utils/phone.js';
import { UserRepository } from '../auth/auth.repository.js';
import { calendarService } from '../calendar/services/calendar.service.js';
import { remindersService } from '../reminders/services/reminders.service.js';
import { tasksService } from '../tasks/services/tasks.service.js';
import { CircleGroupRepository, CircleLinkRepository } from './circle.repository.js';

/**
 * "Circle": friends and groups. A friend request is the consent: only someone
 * who has accepted can be put in a group and be sent reminders, calls, events
 * or tasks, which are created in their own account.
 */

const DAILY_REQUEST_CAP = 20;
const MAX_GROUP_MEMBERS = 50;
const EVENT_MINUTES = 30;

const notFound = (what) => new AppError(404, ERROR_CODES.NOT_FOUND, `${what} not found`);
const invalid = (message) => new AppError(400, ERROR_CODES.VALIDATION_ERROR, message);

async function requirePhone(userId) {
  const user = await UserRepository.findById(userId);
  if (!user?.phoneNumber || !user.phoneVerified) {
    throw new AppError(409, ERROR_CODES.CONFLICT, 'Confirm your mobile number first, so friends can find you.');
  }
  return user;
}

/**
 * Requests I sent, and requests that are mine to see. An unanswered one belongs
 * to whoever has the number; an accepted one to the account that accepted it,
 * so it follows them to a new number and is not inherited with an old one.
 */
async function linksFor(user) {
  const userId = String(user._id);
  const [sent, toNumber, accepted] = await Promise.all([
    CircleLinkRepository.findMany({ requesterId: userId }),
    user.phoneVerified && user.phoneNumber ? CircleLinkRepository.findMany({ recipientPhone: user.phoneNumber }) : [],
    CircleLinkRepository.findMany({ recipientId: userId, status: 'accepted' }),
  ]);
  return { sent, received: [...toNumber.filter((l) => l.status !== 'accepted'), ...accepted] };
}

async function friendIds(user) {
  const { sent, received } = await linksFor(user);
  return new Map([
    ...sent.filter((l) => l.status === 'accepted').map((l) => [String(l.recipientId), l]),
    ...received.filter((l) => l.status === 'accepted').map((l) => [String(l.requesterId), l]),
  ]);
}

/** A notice in the app and, to the person's own confirmed number, on WhatsApp. Never fails the action. */
async function tell(userId, { key, title, body, whatsapp }) {
  try {
    await notificationService.dispatch({ userId, type: 'system', title, body, idempotencyKey: key, metadata: { circle: true } });
    if (whatsapp) await sendOwnerWhatsapp(userId, whatsapp);
  } catch (err) {
    logger.warn('Circle notice failed', { userId, error: err instanceof Error ? err.message : String(err) });
  }
}

async function person(userId) {
  const user = await UserRepository.findById(userId);
  return { userId: String(userId), name: user?.name ?? 'Unknown', phoneNumber: user?.phoneNumber ?? null };
}

async function ownGroup(userId, groupId) {
  const group = await CircleGroupRepository.findOne({ _id: groupId, ownerId: userId });
  if (!group) throw notFound('Group');
  return group;
}

async function checkMembers(user, memberIds) {
  const friends = await friendIds(user);
  const unique = [...new Set(memberIds.map(String))];
  if (!unique.length) throw invalid('Choose at least one friend for the group.');
  if (unique.length > MAX_GROUP_MEMBERS) throw invalid(`A group can have up to ${MAX_GROUP_MEMBERS} members.`);
  if (unique.some((id) => !friends.has(id))) throw invalid('Only friends who accepted your request can be added.');
  return unique;
}

export const circleService = {
  async overview(userId) {
    const user = await UserRepository.findById(userId);
    const { sent, received } = await linksFor(user);
    const friends = await Promise.all(
      [...(await friendIds(user))].map(async ([id, link]) => ({ linkId: String(link._id), ...(await person(id)) }))
    );
    const incoming = await Promise.all(
      received
        .filter((l) => l.status === 'pending')
        .map(async (l) => ({ linkId: String(l._id), ...(await person(l.requesterId)) }))
    );
    const groups = await CircleGroupRepository.findMany({ ownerId: userId }, { sort: { createdAt: -1 } });
    const byId = new Map(friends.map((f) => [f.userId, f]));
    return {
      phoneVerified: Boolean(user?.phoneVerified && user.phoneNumber),
      friends: friends.sort((a, b) => a.name.localeCompare(b.name)),
      incoming,
      // Only the number typed: whether it has an account is not the sender's to learn.
      outgoing: sent
        .filter((l) => l.status !== 'accepted')
        .map((l) => ({ linkId: String(l._id), phoneNumber: l.recipientPhone, declined: l.status === 'rejected' })),
      groups: groups.map((g) => ({
        id: String(g._id),
        name: g.name,
        members: g.memberIds.filter((id) => byId.has(id)).map((id) => ({ userId: id, name: byId.get(id).name })),
      })),
    };
  },

  async request(userId, rawNumber) {
    const user = await requirePhone(userId);
    const phone = normalizePhoneNumber(rawNumber);
    if (!phone) throw invalid('Enter a valid mobile number.');
    if (phone === user.phoneNumber) throw invalid('That is your own number.');

    const { sent, received } = await linksFor(user);
    const theirs = received.find((l) => l.requesterPhone === phone);
    // They already asked me: asking them back is a yes.
    if (theirs && theirs.status !== 'rejected') {
      if (theirs.status === 'pending') await this.respond(userId, String(theirs._id), true);
      return this.overview(userId);
    }
    // Asked before (pending, accepted or declined): say nothing again, so nobody is pestered.
    if (sent.some((l) => l.recipientPhone === phone)) return this.overview(userId);
    const today = sent.filter((l) => Date.now() - new Date(l.createdAt).getTime() < 24 * 60 * 60 * 1000);
    if (today.length >= DAILY_REQUEST_CAP) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, 'You have sent the most friend requests allowed in a day.');
    }
    // I turned them down earlier and have changed my mind: my request replaces theirs.
    if (theirs) await CircleLinkRepository.deleteOne({ _id: theirs._id });

    const recipient = await UserRepository.findOne({ phoneNumber: phone });
    const found = recipient?.phoneVerified ? recipient : null;
    const link = await CircleLinkRepository.create({
      requesterId: userId,
      requesterPhone: user.phoneNumber,
      recipientPhone: phone,
      recipientId: found ? String(found._id) : null,
      status: 'pending',
    });
    if (found) {
      const text = `${user.name} (${user.phoneNumber}) wants to add you as a friend. Open CanaresAI, then Circle, to accept or reject.`;
      await tell(String(found._id), {
        key: `circle-request:${link._id}`,
        title: 'Friend request',
        body: text,
        whatsapp: { kind: 'friend', title: text, from: `${user.name} (${user.phoneNumber})` },
      });
    }
    return this.overview(userId);
  },

  async respond(userId, linkId, accept) {
    const user = await requirePhone(userId);
    const link = await CircleLinkRepository.findOne({ _id: linkId, recipientPhone: user.phoneNumber, status: 'pending' });
    if (!link) throw notFound('Friend request');
    await CircleLinkRepository.updateOne(
      { _id: link._id },
      { status: accept ? 'accepted' : 'rejected', recipientId: userId }
    );
    if (accept) {
      await tell(String(link.requesterId), {
        key: `circle-accepted:${link._id}`,
        title: 'Friend request accepted',
        body: `${user.name} accepted your friend request.`,
      });
    }
    return this.overview(userId);
  },

  /** Unfriend, or withdraw a request. Either side may; both drop out of the other's groups. */
  async removeLink(userId, linkId) {
    const user = await UserRepository.findById(userId);
    const link = await CircleLinkRepository.findOne({ _id: linkId });
    const mine = link && String(link.requesterId) === String(userId);
    const toMe =
      link &&
      (link.status === 'accepted'
        ? String(link.recipientId) === String(userId)
        : user?.phoneVerified && link.recipientPhone === user.phoneNumber);
    if (!mine && !toMe) throw notFound('Friend');
    // A declined request stays, so that it cannot simply be sent again.
    if (link.status === 'rejected') return this.overview(userId);
    await CircleLinkRepository.deleteOne({ _id: link._id });
    if (link.status === 'accepted') {
      const pair = [String(link.requesterId), String(link.recipientId)];
      for (const [owner, other] of [pair, [...pair].reverse()]) {
        for (const group of await CircleGroupRepository.findMany({ ownerId: owner })) {
          if (!group.memberIds.includes(other)) continue;
          await CircleGroupRepository.updateOne(
            { _id: group._id },
            { memberIds: group.memberIds.filter((id) => id !== other) }
          );
        }
      }
    }
    return this.overview(userId);
  },

  async createGroup(userId, { name, memberIds }) {
    const user = await requirePhone(userId);
    await CircleGroupRepository.create({ ownerId: userId, name, memberIds: await checkMembers(user, memberIds) });
    return this.overview(userId);
  },

  async updateGroup(userId, groupId, { name, memberIds }) {
    const user = await requirePhone(userId);
    await ownGroup(userId, groupId);
    await CircleGroupRepository.updateOne({ _id: groupId }, { name, memberIds: await checkMembers(user, memberIds) });
    return this.overview(userId);
  },

  async deleteGroup(userId, groupId) {
    await ownGroup(userId, groupId);
    await CircleGroupRepository.deleteOne({ _id: groupId });
    return this.overview(userId);
  },

  /**
   * Creates the chosen items in every member's own account. Friendship is
   * checked again here, and one member's failure does not stop the others.
   */
  async sendToGroup(userId, groupId, input) {
    const group = await ownGroup(userId, groupId);
    if (!group.memberIds.length) throw invalid('This group has no members yet.');
    return this.sendToFriends(userId, group.memberIds, input);
  },

  async sendToFriends(userId, friendUserIds, { title, types, at, includeMe }) {
    const user = await requirePhone(userId);
    const friends = await friendIds(user);
    const members = [...new Set(friendUserIds.map(String))].filter((id) => friends.has(id));
    if (!members.length) throw invalid('None of them is a friend in Circle yet.');

    const wants = new Set(types);
    if (!at && wants.has('event')) throw invalid('Choose a date and time for the event.');
    if (at && new Date(at).getTime() < Date.now() - 60_000) throw invalid('Choose a time in the future.');
    const due = new Date(at ?? Date.now() + 5_000).toISOString();

    const results = [];
    for (const memberId of includeMe ? [String(userId), ...members] : members) {
      const member = await UserRepository.findById(memberId);
      if (!member) continue;
      const own = memberId === String(userId);
      const text = own ? title : `${title} (from ${user.name})`;
      const timezone = member.timezone || 'Asia/Kolkata';
      const failed = [];
      const attempt = async (label, run) => {
        try {
          await run();
        } catch (err) {
          failed.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      // A call is a reminder that also rings, so the two make one item.
      if (wants.has('reminder') || wants.has('call')) {
        await attempt(wants.has('call') ? 'call' : 'reminder', () =>
          remindersService.create(memberId, {
            title: text.slice(0, 200),
            scheduledAtUtc: due,
            timezone,
            callEscalationEnabled: wants.has('call'),
          })
        );
      }
      if (wants.has('event')) {
        await attempt('event', () =>
          calendarService.createEvent(memberId, {
            title: text.slice(0, 200),
            startAt: due,
            endAt: new Date(new Date(due).getTime() + EVENT_MINUTES * 60_000).toISOString(),
            timezone,
          })
        );
      }
      if (wants.has('task')) {
        await attempt('task', () => tasksService.create(memberId, { title: text.slice(0, 240), dueAtUtc: at ? due : null }));
      }

      if (!own) {
        await tell(memberId, {
          key: `circle-send:${userId}:${memberId}:${due}:${Date.now()}`,
          title: `${user.name} sent you: ${[...wants].join(', ')}`,
          body: title,
          // Reminders and events message them when due; a task on its own has no such moment.
          whatsapp: wants.size === 1 && wants.has('task') ? { kind: 'task', title: text, at: at ? due : null, timezone } : null,
        });
      }
      results.push({ userId: memberId, name: member.name, ok: failed.length === 0, errors: failed });
    }
    return { results };
  },
};
