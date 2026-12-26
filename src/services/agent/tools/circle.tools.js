/**
 * Circle (friends and groups) for the assistant. People and groups are named the
 * way the user says them; the names are resolved here against the user's own
 * Circle, so the model never handles ids and cannot reach anyone who has not
 * accepted a friend request.
 */
import { z } from 'zod';
import { circleService } from '../../../modules/circle/circle.service.js';
import { isSamePhoneNumber } from '../../../utils/phone.js';
import { registerTool } from '../registry.js';
import { localTime } from './reminders.tools.js';

const plain = (s) => String(s ?? '').toLowerCase().replace(/\b(the|my|group|team)\b/g, ' ').replace(/\s+/g, ' ').trim();
const lower = (s) => String(s ?? '').toLowerCase().trim();

/** The one item a spoken name refers to: an exact match first, then a partial one. */
function match(items, wanted, nameOf, simplify) {
  const exact = items.filter((i) => lower(nameOf(i)) === lower(wanted));
  if (exact.length) return exact;
  const want = simplify(wanted);
  return want ? items.filter((i) => ` ${simplify(nameOf(i))} `.includes(` ${want} `)) : [];
}

function one(found, wanted, kind, all) {
  if (found.length === 1) return found[0];
  if (!found.length) {
    throw new Error(`No ${kind} called "${wanted}" in Circle. ${kind === 'group' ? 'Groups' : 'Friends'}: ${all.join(', ') || 'none yet'}.`);
  }
  throw new Error(`More than one ${kind} matches "${wanted}". Ask the user which one they mean.`);
}

function findFriend(overview, wanted) {
  const byNumber = /\d{8,}/.test(wanted) ? overview.friends.filter((f) => isSamePhoneNumber(f.phoneNumber, wanted)) : [];
  const found = byNumber.length ? byNumber : match(overview.friends, wanted, (f) => f.name, lower);
  return one(found, wanted, 'friend', overview.friends.map((f) => f.name));
}

function findGroup(overview, wanted) {
  return one(match(overview.groups, wanted, (g) => g.name, plain), wanted, 'group', overview.groups.map((g) => g.name));
}

const names = z.array(z.string().trim().min(1)).max(50);

export function registerCircleTools() {
  const common = { specialist: 'communication' };

  registerTool({
    ...common,
    name: 'circle.list',
    description: "List the user's Circle: friends, groups with their members, friend requests received and requests still waiting.",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const o = await circleService.overview(ctx.userId);
      return {
        phoneVerified: o.phoneVerified,
        friends: o.friends.map((f) => ({ name: f.name, phoneNumber: f.phoneNumber })),
        groups: o.groups.map((g) => ({ name: g.name, members: g.members.map((m) => m.name) })),
        requestsReceived: o.incoming.map((r) => ({ name: r.name, phoneNumber: r.phoneNumber })),
        requestsSent: o.outgoing.map((r) => ({ phoneNumber: r.phoneNumber, declined: r.declined })),
      };
    },
    summarize(r) {
      return `Circle: ${r.friends.length} friend(s), ${r.groups.length} group(s), ${r.requestsReceived.length} request(s) to answer.`;
    },
  });

  registerTool({
    ...common,
    name: 'circle.send',
    description:
      'Give a Circle group and/or named Circle friends a reminder, phone call, calendar event or task, all at once; each is created in that ' +
      "person's own account. types: one or more of reminder, call, event, task. Include call only when the user asks for them to be called or rung. " +
      '"at" is an ISO time with offset; omit it to remind or call right now (an event always needs a time). ' +
      'title is what they will read or hear, written to them ("Review meeting on the 1st floor"). ' +
      'Set includeMe true when the user includes themselves ("remind us", "me and the team").',
    // Rings and messages other people: asked-for, so it runs at once like calls and messages do.
    risk: 'sensitive',
    direct: true,
    args: z.object({
      group: z.string().trim().min(1).optional(),
      friends: names.optional(),
      title: z.string().trim().min(1).max(160),
      types: z.array(z.enum(['reminder', 'call', 'event', 'task'])).min(1),
      at: z.string().datetime({ offset: true }).optional(),
      includeMe: z.boolean().optional(),
    }),
    async handler(ctx, args) {
      const o = await circleService.overview(ctx.userId);
      const ids = (args.friends ?? []).map((n) => findFriend(o, n).userId);
      let groupName = null;
      if (args.group) {
        const group = findGroup(o, args.group);
        groupName = group.name;
        ids.push(...group.members.map((m) => m.userId));
      }
      if (!ids.length) throw new Error('Say which group or friends this is for.');
      const { results } = await circleService.sendToFriends(ctx.userId, ids, {
        title: args.title,
        types: args.types,
        at: args.at ?? null,
        includeMe: args.includeMe ?? false,
      });
      return { group: groupName, title: args.title, types: args.types, at: args.at ?? null, timezone: ctx.userTimezone || 'Asia/Kolkata', results };
    },
    async verify(ctx, args, result) {
      const failed = result.results.filter((r) => !r.ok);
      return failed.length === result.results.length
        ? { ok: false, note: failed.map((r) => `${r.name}: ${r.errors.join(', ')}`).join('. ') }
        : { ok: true };
    },
    summarize(r) {
      const done = r.results.filter((x) => x.ok).map((x) => x.name);
      const failed = r.results.filter((x) => !x.ok).map((x) => `${x.name} (${x.errors.join(', ')})`);
      const when = r.at ? ` for ${localTime({ scheduledAtUtc: r.at, timezone: r.timezone })}` : ' for now';
      return (
        `Sent ${r.types.join(', ')} "${r.title}"${when} to ${done.join(', ') || 'nobody'}${r.group ? ` (group ${r.group})` : ''}.` +
        (failed.length ? ` Failed for ${failed.join('; ')}.` : '')
      );
    },
  });

  registerTool({
    ...common,
    name: 'circle.add_friend',
    description: 'Send a Circle friend request to a mobile number. Resolve a name to a number with contacts.list first; never guess a number.',
    risk: 'sensitive',
    direct: true,
    args: z.object({ phoneNumber: z.string().trim().min(8).max(20) }),
    async handler(ctx, args) {
      await circleService.request(ctx.userId, args.phoneNumber);
      return { phoneNumber: args.phoneNumber };
    },
    summarize(r) {
      return `Friend request to ${r.phoneNumber} is on record. They accept it in Circle.`;
    },
  });

  registerTool({
    ...common,
    name: 'circle.respond_request',
    description: 'Accept or reject a friend request the user has received. from is the sender\'s name or number.',
    risk: 'write',
    args: z.object({ from: z.string().trim().min(1), accept: z.boolean() }),
    async handler(ctx, args) {
      const { incoming } = await circleService.overview(ctx.userId);
      const found = /\d{8,}/.test(args.from)
        ? incoming.filter((r) => isSamePhoneNumber(r.phoneNumber, args.from))
        : match(incoming, args.from, (r) => r.name, lower);
      if (found.length !== 1) {
        throw new Error(`Friend requests waiting: ${incoming.map((r) => `${r.name} (${r.phoneNumber})`).join(', ') || 'none'}.`);
      }
      await circleService.respond(ctx.userId, found[0].linkId, args.accept);
      return { name: found[0].name, accept: args.accept };
    },
    summarize(r) {
      return `${r.accept ? 'Accepted' : 'Rejected'} the friend request from ${r.name}.`;
    },
  });

  registerTool({
    ...common,
    name: 'circle.create_group',
    description: 'Create a Circle group from friends, by their names.',
    risk: 'write',
    args: z.object({ name: z.string().trim().min(1).max(60), members: names.min(1) }),
    async handler(ctx, args) {
      const o = await circleService.overview(ctx.userId);
      if (o.groups.some((g) => lower(g.name) === lower(args.name))) throw new Error(`A group called "${args.name}" already exists.`);
      const members = args.members.map((n) => findFriend(o, n));
      await circleService.createGroup(ctx.userId, { name: args.name, memberIds: members.map((m) => m.userId) });
      return { name: args.name, members: members.map((m) => m.name) };
    },
    summarize(r) {
      return `Created group "${r.name}" with ${r.members.join(', ')}.`;
    },
  });

  registerTool({
    ...common,
    name: 'circle.update_group',
    description: 'Add or remove members of a Circle group, or rename it.',
    risk: 'write',
    args: z.object({
      group: z.string().trim().min(1),
      newName: z.string().trim().min(1).max(60).optional(),
      add: names.optional(),
      remove: names.optional(),
    }),
    async handler(ctx, args) {
      const o = await circleService.overview(ctx.userId);
      const group = findGroup(o, args.group);
      const ids = new Set(group.members.map((m) => m.userId));
      for (const n of args.add ?? []) ids.add(findFriend(o, n).userId);
      for (const n of args.remove ?? []) ids.delete(findFriend(o, n).userId);
      const name = args.newName ?? group.name;
      await circleService.updateGroup(ctx.userId, group.id, { name, memberIds: [...ids] });
      return { name, members: o.friends.filter((f) => ids.has(f.userId)).map((f) => f.name) };
    },
    summarize(r) {
      return `Group "${r.name}" now has ${r.members.join(', ')}.`;
    },
  });

  registerTool({
    ...common,
    name: 'circle.delete_group',
    description: 'Delete a Circle group. The friends themselves stay.',
    risk: 'sensitive',
    args: z.object({ group: z.string().trim().min(1) }),
    async handler(ctx, args) {
      const group = findGroup(await circleService.overview(ctx.userId), args.group);
      await circleService.deleteGroup(ctx.userId, group.id);
      return { name: group.name };
    },
    summarize(r) {
      return `Deleted the group "${r.name}".`;
    },
  });

  registerTool({
    ...common,
    name: 'circle.remove_friend',
    description: 'Remove someone from the user\'s Circle friends (and from their groups).',
    risk: 'sensitive',
    args: z.object({ friend: z.string().trim().min(1) }),
    async handler(ctx, args) {
      const friend = findFriend(await circleService.overview(ctx.userId), args.friend);
      await circleService.removeLink(ctx.userId, friend.linkId);
      return { name: friend.name };
    },
    summarize(r) {
      return `Removed ${r.name} from Circle.`;
    },
  });
}
