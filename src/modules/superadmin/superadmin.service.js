import crypto from 'node:crypto';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { auditService } from '../../services/audit/audit.service.js';
import { hashPassword } from '../../utils/crypto.js';
import { toDialablePhoneNumber } from '../../utils/phone.js';
import { AuditLogRepository } from '../admin/admin.repository.js';
import { RefreshTokenRepository, SessionRepository, UserRepository } from '../auth/auth.repository.js';
import { createManagedAccount } from '../auth/services/auth.service.js';
import { CallRepository } from '../calls/calls.repository.js';
import { ReminderRepository } from '../reminders/reminders.repository.js';
import { SmsMessageRepository } from '../sms/sms.repository.js';
import { SubscriptionRepository } from '../subscriptions/subscriptions.repository.js';
import { WhatsappMessageRepository } from '../whatsapp/whatsapp.repository.js';
import { aiUsage, monthRange } from './billing.service.js';
import { connectNumber, hasPlivo, hasTwilio, listPlivoNumbers, listTwilioNumbers } from './providers.js';
import { ActivityRepository, PhoneNumberRepository, TenantRepository } from './superadmin.repository.js';

const notFound = (what) => new AppError(404, ERROR_CODES.NOT_FOUND, `${what} not found`);
const invalid = (message) => new AppError(400, ERROR_CODES.VALIDATION_ERROR, message);
const newPassword = () => `${crypto.randomBytes(9).toString('base64url')}#7a`;
const id = (row) => String(row._id);

const USES = { twilio: ['voice', 'sms', 'whatsapp'], plivo: ['forwarding', 'voice'] };

const publicUser = (u) => ({
  id: id(u),
  name: u.name,
  email: u.email,
  phoneNumber: u.phoneNumber ?? null,
  role: u.role,
  status: u.status,
  tenantId: u.tenantId ?? null,
  createdAt: u.createdAt,
});

const record = (actor, action, targetType, targetId, metadata) =>
  auditService.record({ actorUserId: actor.id, action: `superadmin.${action}`, targetType, targetId, metadata });

async function signOut(userId) {
  const now = new Date().toISOString();
  await SessionRepository.updateMany({ userId, revokedAt: null }, { revokedAt: now });
  await RefreshTokenRepository.updateMany({ userId, revokedAt: null }, { revokedAt: now });
}

async function setPlan(userId, planId) {
  const existing = await SubscriptionRepository.findOne({ userId });
  if (existing) return SubscriptionRepository.updateOne({ _id: existing._id }, { planId });
  const start = new Date();
  return SubscriptionRepository.create({
    userId,
    planId,
    status: 'active',
    currentPeriodStart: start.toISOString(),
    currentPeriodEnd: new Date(start.getTime() + 30 * 86_400_000).toISOString(),
  });
}

async function tenantOr404(tenantId) {
  const tenant = tenantId ? await TenantRepository.findOne({ _id: tenantId }) : null;
  if (!tenant) throw notFound('Tenant');
  return tenant;
}

async function userOr404(userId) {
  const user = await UserRepository.findOne({ _id: userId });
  if (!user) throw notFound('User');
  return user;
}

export const superadminService = {
  async overview() {
    const since = new Date(Date.now() - 15 * 60_000);
    const [tenants, users, numbers, recent] = await Promise.all([
      TenantRepository.findMany({}),
      UserRepository.count(),
      PhoneNumberRepository.findMany({}),
      ActivityRepository.findMany({ createdAt: { $gte: since } }, { limit: 5000 }),
    ]);
    return {
      tenants: tenants.length,
      suspendedTenants: tenants.filter((t) => t.status === 'suspended').length,
      users,
      numbers: numbers.length,
      freeNumbers: numbers.filter((n) => !n.tenantId).length,
      activeNow: new Set(recent.map((r) => r.userId)).size,
      errorsNow: recent.filter((r) => r.status >= 500).length,
    };
  },

  async listTenants() {
    const [tenants, users, numbers] = await Promise.all([
      TenantRepository.findMany({}, { sort: { createdAt: -1 } }),
      UserRepository.findMany({}),
      PhoneNumberRepository.findMany({}),
    ]);
    return tenants.map((t) => ({
      ...t,
      id: id(t),
      userCount: users.filter((u) => u.tenantId === id(t)).length,
      numbers: numbers.filter((n) => n.tenantId === id(t)).map((n) => n.number),
    }));
  },

  async getTenant(tenantId) {
    const tenant = await tenantOr404(tenantId);
    const users = await UserRepository.findMany({ tenantId }, { sort: { createdAt: 1 } });
    const numbers = await PhoneNumberRepository.findMany({ tenantId });
    const { start, end } = monthRange();
    const period = { userId: { $in: users.map(id) }, createdAt: { $gte: start, $lt: end } };
    const [calls, sms, whatsapp, ai] = users.length
      ? await Promise.all([
          CallRepository.findMany(period, { limit: 20_000 }),
          SmsMessageRepository.count(period),
          WhatsappMessageRepository.count({ ownerUserId: period.userId, createdAt: period.createdAt }),
          aiUsage(period),
        ])
      : [[], 0, 0, []];
    return {
      tenant: { ...tenant, id: id(tenant) },
      users: users.map(publicUser),
      numbers: numbers.map((n) => ({ ...n, id: id(n) })),
      usage: {
        calls: calls.length,
        callMinutes: Math.ceil(calls.reduce((s, c) => s + (Number(c.durationSeconds) || 0), 0) / 60),
        sms,
        whatsapp,
        aiTokens: ai.reduce((s, r) => s + r.tokens, 0),
      },
    };
  },

  async createTenant(actor, input) {
    const { owner, ...fields } = input;
    if (owner && (await UserRepository.findOne({ email: owner.email.trim().toLowerCase() }))) {
      throw new AppError(409, ERROR_CODES.CONFLICT, 'An account with this email already exists');
    }
    const tenant = await TenantRepository.create({ status: 'active', planId: 'free', ...fields });
    await record(actor, 'tenant_created', 'tenant', id(tenant), { name: tenant.name });
    const account = owner ? await this.createUser(actor, id(tenant), owner) : null;
    return { tenant: { ...tenant, id: id(tenant) }, account };
  },

  async updateTenant(actor, tenantId, updates) {
    const tenant = await tenantOr404(tenantId);
    const members = await UserRepository.findMany({ tenantId });
    if (updates.ownerUserId && !members.some((u) => id(u) === updates.ownerUserId)) {
      throw invalid('The receiving account must belong to this tenant');
    }
    const updated = await TenantRepository.updateOne({ _id: tenantId }, updates);
    if (updates.status === 'suspended' && tenant.status !== 'suspended') {
      for (const user of members.filter((u) => u.status === 'active' && u.role !== 'super_admin')) {
        await UserRepository.updateOne({ _id: user._id }, { status: 'suspended', suspendedByTenant: true });
        await signOut(id(user));
      }
    }
    if (updates.status === 'active' && tenant.status === 'suspended') {
      for (const user of members.filter((u) => u.suspendedByTenant)) {
        await UserRepository.updateOne({ _id: user._id }, { status: 'active', suspendedByTenant: false });
      }
    }
    if (updates.planId) {
      for (const user of members) await setPlan(id(user), updates.planId);
    }
    await record(actor, 'tenant_updated', 'tenant', tenantId, updates);
    return { ...updated, id: tenantId };
  },

  /** The password is returned once, for the superadmin to pass on. */
  async createUser(actor, tenantId, input) {
    const tenant = await tenantOr404(tenantId);
    if (tenant.status !== 'active') throw invalid('This tenant is suspended');
    const password = input.password || newPassword();
    const user = await createManagedAccount({ ...input, password, tenantId });
    await setPlan(user.id, tenant.planId);
    if (!tenant.ownerUserId) await TenantRepository.updateOne({ _id: tenantId }, { ownerUserId: user.id });
    await record(actor, 'user_created', 'user', user.id, { tenantId });
    return { user, password };
  },

  async listUsers() {
    const users = await UserRepository.findMany({}, { sort: { createdAt: -1 }, limit: 1000 });
    return users.map(publicUser);
  },

  async updateUser(actor, userId, updates) {
    const user = await userOr404(userId);
    if (user.role === 'super_admin' && updates.status && updates.status !== 'active') {
      throw invalid('A superadmin account cannot be suspended here');
    }
    if (updates.tenantId) await tenantOr404(updates.tenantId);
    const moved = updates.tenantId !== undefined && updates.tenantId !== (user.tenantId ?? null);
    const updated = await UserRepository.updateOne(
      { _id: userId },
      { ...updates, ...(updates.status ? { suspendedByTenant: false } : {}) }
    );
    if (moved && user.tenantId) {
      // Numbers and the receiving role do not follow the account out of its tenant.
      await PhoneNumberRepository.updateMany({ tenantId: user.tenantId, userId }, { userId: null });
      await TenantRepository.updateOne({ _id: user.tenantId, ownerUserId: userId }, { ownerUserId: null });
    }
    if (updates.status === 'suspended') await signOut(userId);
    await record(actor, 'user_updated', 'user', userId, updates);
    return publicUser(updated);
  },

  async resetPassword(actor, userId) {
    const user = await userOr404(userId);
    if (user.role === 'super_admin' && userId !== actor.id) throw invalid('Superadmins change their own password');
    const password = newPassword();
    await UserRepository.updateOne({ _id: userId }, { passwordHash: await hashPassword(password) });
    await signOut(userId);
    await record(actor, 'password_reset', 'user', userId, {});
    return { password };
  },

  async listNumbers() {
    const rows = await PhoneNumberRepository.findMany({}, { sort: { number: 1 } });
    return rows.map((n) => ({ ...n, id: id(n) }));
  },

  /** Brings in what the Twilio and Plivo accounts hold; assignments are kept. */
  async syncNumbers(actor) {
    const errors = [];
    let added = 0;
    const sources = [
      ['twilio', hasTwilio(), listTwilioNumbers],
      ['plivo', hasPlivo(), listPlivoNumbers],
    ];
    for (const [provider, configured, list] of sources) {
      if (!configured) continue;
      try {
        for (const found of await list()) {
          const existing = await PhoneNumberRepository.findOne({ number: found.number });
          if (existing) {
            await PhoneNumberRepository.updateOne(
              { _id: existing._id },
              { providerSid: found.providerSid, capabilities: found.capabilities }
            );
          } else {
            await PhoneNumberRepository.create({ ...found, provider, tenantId: null, userId: null, uses: [] });
            added += 1;
          }
        }
      } catch (err) {
        errors.push(`${provider}: ${err.message}`);
      }
    }
    await record(actor, 'numbers_synced', 'number', null, { added });
    return { added, errors };
  },

  /** For a number the provider's list does not show, such as a WhatsApp-only sender. */
  async addNumber(actor, { number, provider, label }) {
    const e164 = toDialablePhoneNumber(number);
    if (!/^\+\d{8,15}$/.test(e164)) throw invalid('Enter the number with its country code, such as +919812345678');
    if (await PhoneNumberRepository.findOne({ number: e164 })) {
      throw new AppError(409, ERROR_CODES.CONFLICT, 'That number is already listed');
    }
    const row = await PhoneNumberRepository.create({
      number: e164,
      provider,
      label: label ?? '',
      capabilities: [],
      tenantId: null,
      userId: null,
      uses: [],
    });
    await record(actor, 'number_added', 'number', id(row), { number: e164 });
    return { ...row, id: id(row) };
  },

  async assignNumber(actor, numberId, { tenantId, userId, uses, label, connect }) {
    const row = await PhoneNumberRepository.findOne({ _id: numberId });
    if (!row) throw notFound('Number');
    const next = {
      tenantId: tenantId === undefined ? row.tenantId : tenantId,
      userId: userId === undefined ? row.userId : userId,
      uses: uses ?? row.uses,
      ...(label !== undefined ? { label } : {}),
    };
    if (!next.tenantId) Object.assign(next, { tenantId: null, userId: null, uses: [] });
    else await tenantOr404(next.tenantId);
    if (next.userId) {
      const user = await userOr404(next.userId);
      if (user.tenantId !== next.tenantId) throw invalid('That account does not belong to the tenant');
    }
    const wrong = next.uses.find((u) => !USES[row.provider].includes(u));
    if (wrong) throw invalid(`A ${row.provider} number cannot be used for ${wrong}`);

    let updated = await PhoneNumberRepository.updateOne({ _id: numberId }, next);
    let connected = false;
    let connectError = null;
    if (connect && updated.tenantId) {
      try {
        connected = await connectNumber(updated);
      } catch (err) {
        connectError = err.message;
      }
    }
    await record(actor, 'number_assigned', 'number', numberId, { number: row.number, ...next });
    updated = { ...updated, id: id(updated) };
    return { number: updated, connected, connectError };
  },

  /** Signed-in requests, newest first, narrowed to one account or one tenant. */
  async activity({ userId, tenantId, failed, page = 1 }) {
    const filter = {};
    if (userId) filter.userId = userId;
    else if (tenantId) filter.userId = { $in: (await UserRepository.findMany({ tenantId })).map(id) };
    if (failed) filter.status = { $gte: 400 };
    const size = 100;
    const rows = await ActivityRepository.findMany(filter, {
      sort: { createdAt: -1 },
      skip: (Math.max(1, page) - 1) * size,
      limit: size + 1,
    });
    return { rows: rows.slice(0, size), more: rows.length > size };
  },

  async sessions() {
    const rows = await SessionRepository.findMany(
      { revokedAt: null, expiresAt: { $gt: new Date() } },
      { sort: { createdAt: -1 }, limit: 500 }
    );
    return Promise.all(
      rows.map(async (s) => {
        const last = await ActivityRepository.findOne({ userId: String(s.userId) }, { sort: { createdAt: -1 } });
        return {
          id: id(s),
          userId: String(s.userId),
          ipAddress: s.ipAddress,
          userAgent: s.userAgent,
          signedInAt: s.createdAt,
          lastSeenAt: last?.createdAt ?? s.createdAt,
        };
      })
    );
  },

  async audit() {
    return AuditLogRepository.findMany({}, { sort: { createdAt: -1 }, limit: 300 });
  },

  /** What an account has done. Who, when and outcome only: no message text or transcripts. */
  async userRecords(userId) {
    await userOr404(userId);
    const latest = { sort: { createdAt: -1 }, limit: 50 };
    const [calls, sms, whatsapp, reminders] = await Promise.all([
      CallRepository.findMany({ userId }, latest),
      SmsMessageRepository.findMany({ userId }, latest),
      WhatsappMessageRepository.findMany({ ownerUserId: userId }, latest),
      ReminderRepository.findMany({ userId }, latest),
    ]);
    return {
      calls: calls.map((c) => ({ at: c.createdAt, direction: c.direction, number: c.direction === 'inbound' ? c.callerNumber : c.receiverNumber, status: c.status, seconds: c.durationSeconds ?? 0 })),
      sms: sms.map((m) => ({ at: m.createdAt, direction: m.direction, number: m.direction === 'inbound' ? m.fromNumber : m.toNumber, status: m.status })),
      whatsapp: whatsapp.map((m) => ({ at: m.createdAt, direction: m.direction, number: m.customerPhone, status: m.status, error: m.errorMessage ?? null })),
      reminders: reminders.map((r) => ({ at: r.createdAt, title: r.title, due: r.scheduledAt ?? r.dueAt ?? null, status: r.status })),
    };
  },
};
