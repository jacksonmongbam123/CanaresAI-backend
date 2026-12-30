/**
 * Which of the platform's numbers a user sends from, and whose a dialled number
 * is. A user whose tenant has no number assigned falls back to the server's
 * shared numbers, as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { UserRepository } from '../../modules/auth/auth.repository.js';
import { PhoneNumberRepository, TenantRepository } from '../../modules/superadmin/superadmin.repository.js';

export async function numberFor(userId, use) {
  if (!userId) return null;
  const user = await UserRepository.findById(String(userId));
  if (!user?.tenantId) return null;
  const rows = (await PhoneNumberRepository.findMany({ tenantId: String(user.tenantId) })).filter((r) =>
    r.uses?.includes(use)
  );
  const row = rows.find((r) => r.userId === String(userId)) ?? rows.find((r) => !r.userId) ?? rows[0];
  return row?.number ?? null;
}

/** The tenant and receiving account behind a number; null for a shared or unknown number. */
export async function assignmentOf(number, use) {
  const dialled = String(number || '').replace(/^whatsapp:/i, '');
  if (!dialled) return null;
  const row = await PhoneNumberRepository.findOne({ number: dialled });
  if (!row?.tenantId || (use && !row.uses?.includes(use))) return null;
  const tenant = await TenantRepository.findById(row.tenantId);
  if (!tenant || tenant.status !== 'active') return null;
  return { tenantId: String(tenant._id), ownerUserId: row.userId || tenant.ownerUserId || null };
}

/** The WhatsApp number a piece of work sends from, without passing it down every call. */
const sender = new AsyncLocalStorage();
export const withWhatsappSender = (number, fn) => (number ? sender.run(String(number), fn) : fn());
export const whatsappSender = () => sender.getStore() ?? null;
export const sendWhatsappAs = async (userId, fn) => withWhatsappSender(await numberFor(userId, 'whatsapp'), fn);
