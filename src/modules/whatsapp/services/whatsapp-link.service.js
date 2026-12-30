import crypto from 'node:crypto';
import { sendWhatsappAs } from '../../../services/telephony/numbers.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { getWhatsappAdapter } from '../../../services/whatsapp/whatsapp-provider.js';
import { sha256 } from '../../../utils/crypto.js';
import { logger } from '../../../utils/logger.js';
import { WhatsappLinkRepository } from '../whatsapp-link.repository.js';

const CODE_TTL_MS = 15 * 60 * 1000; // same window as email verification (auth.service.js)
const MAX_CODE_ATTEMPTS = 5;

/** Meta sends/accepts E.164 without '+'; accept either on input, store Meta's form. */
function normalisePhone(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  if (digits.length < 8) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'A valid phone number is required');
  }
  return digits;
}

function generateCode() {
  return String(crypto.randomInt(100000, 999999));
}

/**
 * A link is never created, and a phone is never trusted, from a number alone.
 * Starting a link only ever (a) requires the requester to already be an
 * authenticated Canares user, and (b) requires them to prove control of the
 * claimed WhatsApp number by replying to a code sent to that number FROM
 * this deployment's WhatsApp number — never the reverse. See confirmLinkByCode.
 */
/**
 * One-time-per-boot self-heal for documents written before the sparse-index
 * fix above: any WhatsappLink with `phone` explicitly null gets it $unset,
 * so the sparse unique index skips it again. $unset on an already-absent
 * field is a harmless no-op, so this is safe to run unconditionally on
 * every startup — no manual shell access or script run required.
 */
export async function repairNullWhatsappPhones() {
  const count = await WhatsappLinkRepository.updateMany({ phone: null }, { $unset: { phone: '' } });
  if (count > 0) {
    logger.info('Repaired WhatsappLink documents with an explicit null phone field', { count });
  }
  return count;
}

export const whatsappLinkService = {
  /** The caller's own link, if any — used by GET /whatsapp/link/status and the bridge. */
  async getForUser(userId) {
    return WhatsappLinkRepository.findOne({ userId });
  },

  /**
   * A non-null `phone` IS "verified" in this model — it is only ever written by
   * confirmLinkByCode, after the number itself replied with the right code, and
   * only ever cleared by unlink(). A separate `status` field is kept purely as a
   * display convenience for the API; isolation/authorization decisions here and
   * in the bridge are made from `phone`, not from `status`.
   */
  async getVerifiedByPhone(phone) {
    return WhatsappLinkRepository.findOne({ phone });
  },

  /**
   * Starts (or restarts) linking a WhatsApp number to the calling user.
   * Sends a 6-digit code to that number over WhatsApp (from the Twilio number
   * when one is configured, else Meta's); the user proves they
   * read it there by replying with it (confirmLinkByCode), not by typing it
   * back into the app — typing it in-app would only prove they received
   * their own message, not that the number is reachable in both directions.
   */
  async requestLink(userId, phoneInput) {
    const phone = normalisePhone(phoneInput);

    const alreadyLinkedElsewhere = await WhatsappLinkRepository.findOne({ phone });
    if (alreadyLinkedElsewhere && String(alreadyLinkedElsewhere.userId) !== String(userId)) {
      throw new AppError(409, ERROR_CODES.CONFLICT, 'This WhatsApp number is already linked to another account.');
    }

    const code = generateCode();
    const existing = await WhatsappLinkRepository.findOne({ userId });

    // Always restarts verification, even to re-confirm the same number: the previously
    // verified phone (if any) stays active and usable until this new code is confirmed,
    // since only confirmLinkByCode ever writes to `phone`.
    const update = {
      pendingPhone: phone,
      status: 'pending',
      codeHash: sha256(code),
      codeExpiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      codeAttempts: 0,
    };

    const link = existing
      ? ((await WhatsappLinkRepository.updateOne({ _id: existing._id }, update)) ?? existing)
      : // Explicit rather than relying solely on the schema default: the in-memory
        // store used outside a real MongoDB connection does not apply mongoose
        // defaults on create(), only a real Mongo-backed model does.
        await WhatsappLinkRepository.create({
          userId,
          notifyOnRunCompleted: true,
          notifyOnApprovalRequired: true,
          ...update,
        });

    // Free-form text only arrives inside WhatsApp's 24-hour window, so with
    // Twilio the user has to have messaged that number recently.
    const adapter = getWhatsappAdapter(getWhatsappAdapter('twilio').isConfigured() ? 'twilio' : 'meta');
    await sendWhatsappAs(userId, () =>
      adapter.sendText(
        phone,
        `Your Canares AI linking code is ${code}. Reply with just this code, from this WhatsApp number, within 15 minutes to connect your account. If you did not request this, ignore it.`
      )
    );

    logger.info('WhatsApp link code sent', { userId, hasExistingLink: Boolean(existing) });
    return { status: link.status, pendingPhone: phone, codeExpiresAt: update.codeExpiresAt };
  },

  /** A fresh code for a number with a link in progress, sent because it just messaged us. */
  async resendPendingCode(phone, provider) {
    const rows = await WhatsappLinkRepository.findMany({ pendingPhone: phone }, { limit: 20 });
    const live = rows
      .filter((r) => r.codeExpiresAt && new Date(r.codeExpiresAt).getTime() >= Date.now())
      .filter((r) => (r.codeAttempts ?? 0) < MAX_CODE_ATTEMPTS)
      .sort((a, b) => new Date(b.codeExpiresAt) - new Date(a.codeExpiresAt))[0];
    if (!live) return false;

    const code = generateCode();
    await WhatsappLinkRepository.updateOne({ _id: live._id }, { codeHash: sha256(code) });
    await getWhatsappAdapter(provider).sendText(
      phone,
      `Your Canares AI linking code is ${code}. Reply with just this code to connect your account. If you did not request this, ignore it.`
    );
    return true;
  },

  /**
   * Confirms a link from an INBOUND WhatsApp message — called by the webhook
   * handler, never by an authenticated in-app route, because the whole point
   * is that control of the number is proven by the number itself replying.
   * Returns the verified link, or null if `phone`+`code` matched no pending
   * link (meaning: this is not a linking attempt, handle the message as
   * ordinary shared-inbox traffic instead).
   */
  async confirmLinkByCode(phone, rawText, provider = 'meta') {
    const code = String(rawText ?? '').trim();
    if (!/^\d{6}$/.test(code)) return null;

    // pendingPhone is not unique by itself (two users could both type the same
    // number before either proves it): check every in-flight attempt for this
    // number, not just the first record found, so a collision never produces a
    // confusing "my code doesn't work" for the device's real owner.
    const candidates = await WhatsappLinkRepository.findMany({ pendingPhone: phone }, { limit: 20 });
    const providedHash = sha256(code);
    const providedBuf = Buffer.from(providedHash, 'utf8');

    let candidate = null;
    for (const row of candidates) {
      if (!row.codeHash || !row.codeExpiresAt) continue;
      if (new Date(row.codeExpiresAt).getTime() < Date.now()) continue;
      if ((row.codeAttempts ?? 0) >= MAX_CODE_ATTEMPTS) continue;
      const rowBuf = Buffer.from(row.codeHash, 'utf8');
      if (providedBuf.length === rowBuf.length && crypto.timingSafeEqual(providedBuf, rowBuf)) {
        candidate = row;
        break;
      }
    }

    if (!candidate) {
      // Record a failed attempt against every still-live candidate for this number,
      // so repeated guessing against any one of them still gets capped.
      await Promise.all(
        candidates
          .filter((row) => row.codeHash && row.codeExpiresAt && new Date(row.codeExpiresAt).getTime() >= Date.now())
          .map((row) =>
            WhatsappLinkRepository.updateOne({ _id: row._id }, { codeAttempts: (row.codeAttempts ?? 0) + 1 })
          )
      );
      return null;
    }

    try {
      const verified = await WhatsappLinkRepository.updateOne(
        { _id: candidate._id },
        {
          phone,
          pendingPhone: null,
          status: 'verified',
          codeHash: null,
          codeExpiresAt: null,
          codeAttempts: 0,
          linkedAt: new Date().toISOString(),
          revokedAt: null,
          provider: provider === 'twilio' ? 'twilio' : 'meta',
        }
      );
      logger.info('WhatsApp number linked', { userId: candidate.userId });
      return verified;
    } catch (err) {
      // Unique-index conflict: someone else verified this exact number in the
      // narrow window between this user's request and this confirmation. Fail
      // closed rather than crash the webhook handler for the whole batch.
      logger.warn('WhatsApp link confirmation lost a race for the same number', {
        userId: candidate.userId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  },

  async unlink(userId) {
    const link = await WhatsappLinkRepository.findOne({ userId });
    if (!link || !link.phone) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'No linked WhatsApp number to unlink.');
    }
    return WhatsappLinkRepository.updateOne(
      { _id: link._id },
      {
        status: 'revoked',
        pendingPhone: null,
        revokedAt: new Date().toISOString(),
        // $unset (not `phone: null`): the sparse unique index on `phone`
        // only skips documents missing the field, not ones holding an
        // explicit null, so a plain null here collides with any other
        // unlinked/pending record and throws a duplicate-key error.
        $unset: { phone: '' },
      }
    );
  },

  /** Persists the agent thread id the first time a linked number messages the agent. */
  async attachAgentThread(linkId, agentThreadId) {
    return WhatsappLinkRepository.updateOne({ _id: linkId }, { agentThreadId });
  },

  /**
   * Records that a message just arrived from this verified number — the only
   * timestamp the 24-hour customer-service window can be computed against for
   * an agent-linked number (see deliverRunOutcome in whatsapp-bridge.service.js).
   */
  async touchInbound(linkId, when = new Date().toISOString()) {
    return WhatsappLinkRepository.updateOne({ _id: linkId }, { lastInboundAt: when });
  },

  /** Meta/opt-out compliance: stop sending this number anything agent-originated
   *  until they message in again, without touching the link itself. */
  async setNotificationsEnabled(linkId, enabled) {
    return WhatsappLinkRepository.updateOne(
      { _id: linkId },
      { notifyOnRunCompleted: enabled, notifyOnApprovalRequired: enabled }
    );
  },

  /** In-app notification-preference toggle (the frontend settings UI) — a finer-
   *  grained sibling of setNotificationsEnabled, which the STOP/START keywords use. */
  async updateNotificationPrefs(userId, patch) {
    const link = await WhatsappLinkRepository.findOne({ userId });
    if (!link) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'No linked WhatsApp number to update.');
    }
    return WhatsappLinkRepository.updateOne({ _id: link._id }, patch);
  },
};
