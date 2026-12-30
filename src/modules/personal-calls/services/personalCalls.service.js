import crypto from 'node:crypto';
import { numberFor } from '../../../services/telephony/numbers.js';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES } from '../../../constants/events.js';
import { cancelScheduledJob, enqueueJob } from '../../../queues/producers/job.producer.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { twilioRestAdapter } from '../../../services/telephony/twilioRest.adapter.js';
import { plivoRestAdapter } from '../../../services/telephony/plivo.adapter.js';
import { sha256 } from '../../../utils/crypto.js';
import { logger } from '../../../utils/logger.js';
import {
  countryCallingCode,
  isSameCountry,
  isSamePhoneNumber,
  normalizePhoneNumber,
} from '../../../utils/phone.js';
import { UserRepository } from '../../auth/auth.repository.js';
import { CallSettingsRepository } from '../../call-assistant/callAssistant.repository.js';
import { callAssistantService } from '../../call-assistant/services/callAssistant.service.js';
import { CallContactRepository, CallRepository } from '../../calls/calls.repository.js';
import { callsService } from '../../calls/services/calls.service.js';
import { PersonalCallDeviceRepository, PersonalCallEventRepository } from '../personalCalls.repository.js';

/**
 * "Cover my own number": the user keeps taking calls on their own SIM, and the
 * assistant steps in only for the ones they decline or do not answer.
 *
 *   Declined  -> the caller should get the assistant straight away. With a
 *                Plivo Indian number, the carrier diverts the rejected call
 *                to it (call forwarding "when busy") and the ordinary inbound
 *                webhook answers on the same call; nobody is rung back.
 *                Without one the number cannot be diverted to, so the
 *                assistant rings the caller back seconds later.
 *   No answer -> the assistant rings the caller back after a delay the user
 *                chooses (two minutes by default), leaving the user time to
 *                return the call themselves first.
 *
 * The backend cannot see the user's SIM, so the Android app reports each call
 * as it ends (POST /personal-calls/device-events, authenticated by a token
 * that can do nothing else). Calls the user answered or dialled are reported
 * too, but only to cancel a callback still waiting for that number; they are
 * never stored. Every callback is a real call placed to a third party without
 * a per-call approval, so the rules for when one is NOT placed all live in
 * decideCallback() below.
 */
export const DECLINED_CALLBACK_DELAY_SECONDS = 20;
/** One caller is rung back at most once in this window, however often they retry. */
const SAME_NUMBER_COOLDOWN_MS = 10 * 60 * 1000;
/** A ceiling on what a day of missed calls can cost, whoever is calling. */
const DAILY_CALLBACK_CAP = 30;
/** A report that reaches us this long after the call is not worth acting on. */
const STALE_REPORT_MS = 15 * 60 * 1000;
/** How far back "the caller already got through to the assistant" looks. */
const HANDLED_LOOKBACK_MS = 2 * 60 * 1000;
const DEVICE_TOKEN_PREFIX = 'pcd_';
export const DEVICE_EVENTS_PATH = '/api/v1/personal-calls/device-events';

const jobIdFor = (eventId) => `personal-callback-${eventId}`;

function assistantNumberFor(settings) {
  // The number the user forwards their missed and declined calls to.
  return env.PLIVO_PHONE_NUMBER || settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER || null;
}

/**
 * True when declined calls are to be diverted to the assistant: there is a
 * Plivo Indian number, which Indian mobile networks can forward to.
 */
function forwardsDeclinedCalls() {
  return plivoRestAdapter.isConfigured() && env.PLIVO_PHONE_NUMBER.startsWith('+91');
}

/** The number call-backs are placed from, or null when nothing can place them. */
function callbackNumberFor(settings) {
  // Every outbound call goes through Twilio; Plivo only receives forwarded calls.
  if (!twilioRestAdapter.isConfigured()) return null;
  return settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER || null;
}

function publicSettings(settings) {
  return {
    personalCallBackupEnabled: Boolean(settings?.personalCallBackupEnabled),
    missedCallbackEnabled: settings?.missedCallbackEnabled !== false,
    missedCallbackDelaySeconds: settings?.missedCallbackDelaySeconds ?? 120,
    declinedCallbackEnabled: settings?.declinedCallbackEnabled !== false,
    callbackAudience: settings?.callbackAudience || 'everyone',
  };
}

function publicEvent(event) {
  return {
    id: String(event._id),
    type: event.type,
    phoneNumber: event.phoneNumber,
    occurredAt: event.occurredAt,
    callbackStatus: event.callbackStatus,
    callbackReason: event.callbackReason,
    callbackDueAt: event.callbackDueAt,
    callbackCallId: event.callbackCallId ? String(event.callbackCallId) : null,
  };
}

async function findContact(userId, phoneNumber) {
  const contacts = await CallContactRepository.findMany({ userId }, { limit: 1000 });
  return contacts.find((c) => isSamePhoneNumber(c.phoneNumber, phoneNumber)) || null;
}

async function requireVerifiedPhone(userId) {
  const user = await UserRepository.findById(userId);
  if (!user?.phoneNumber || !user.phoneVerified) {
    throw new AppError(
      409,
      ERROR_CODES.CONFLICT,
      'Confirm your mobile number first, so the assistant knows which phone it is covering.'
    );
  }
  return user;
}

export const personalCallsService = {
  async getStatus(userId) {
    const [{ settings }, user, device, events] = await Promise.all([
      callAssistantService.getSettings(userId),
      UserRepository.findById(userId),
      PersonalCallDeviceRepository.findOne({ userId }),
      PersonalCallEventRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 20 }),
    ]);
    const assistantNumber = (await numberFor(settings?.userId, 'forwarding')) || assistantNumberFor(settings);
    return {
      settings: publicSettings(settings),
      phoneNumber: user?.phoneNumber ?? null,
      phoneVerified: Boolean(user?.phoneVerified),
      // The one to point the carrier's call forwarding at, and the one callers are rung back from.
      assistantNumber,
      callbackNumber: (await numberFor(settings?.userId, 'voice')) || callbackNumberFor(settings),
      callingConfigured: Boolean(callbackNumberFor(settings)),
      declinedForwarded: forwardsDeclinedCalls(),
      device: device
        ? {
            label: device.label ?? null,
            platform: device.platform,
            registeredAt: device.createdAt ?? null,
            lastEventAt: device.lastEventAt ?? null,
          }
        : null,
      recentEvents: events.map(publicEvent),
    };
  },

  async updateSettings(userId, updates) {
    if (updates.personalCallBackupEnabled === true) await requireVerifiedPhone(userId);
    await callAssistantService.getSettings(userId); // creates the defaults on first use
    await CallSettingsRepository.updateOne({ userId }, updates);
    if (updates.personalCallBackupEnabled === false) {
      await this.cancelPending(userId, () => true, 'backup_turned_off');
    }
    return this.getStatus(userId);
  },

  /**
   * Issues the phone its reporting token. Shown once: only the hash is kept,
   * and registering again replaces it, which signs the previous phone out.
   */
  async registerDevice(userId, input = {}) {
    await requireVerifiedPhone(userId);
    const deviceToken = `${DEVICE_TOKEN_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
    const fields = {
      tokenHash: sha256(deviceToken),
      label: input.label ?? null,
      platform: input.platform ?? 'android',
    };
    const existing = await PersonalCallDeviceRepository.findOne({ userId });
    if (existing) await PersonalCallDeviceRepository.updateOne({ _id: existing._id }, fields);
    else await PersonalCallDeviceRepository.create({ userId, ...fields, lastEventAt: null });
    return { deviceToken, reportPath: DEVICE_EVENTS_PATH };
  },

  async unregisterDevice(userId) {
    const removed = await PersonalCallDeviceRepository.deleteOne({ userId });
    return { removed: Boolean(removed) };
  },

  async authenticateDevice(authorizationHeader) {
    const token = String(authorizationHeader || '').replace(/^Bearer\s+/i, '').trim();
    const device = token.startsWith(DEVICE_TOKEN_PREFIX)
      ? await PersonalCallDeviceRepository.findOne({ tokenHash: sha256(token) })
      : null;
    if (!device) throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Unknown or replaced device token');
    return device;
  },

  /** One finished call on the user's SIM, as the phone saw it. */
  async reportEvent(device, input) {
    const userId = String(device.userId);
    const user = await UserRepository.findById(userId);
    // A call log writes local callers without a country code; they are in
    // the same country as the SIM that received the call.
    const phoneNumber = normalizePhoneNumber(
      input.phoneNumber,
      countryCallingCode(user?.phoneNumber) ?? undefined
    );

    if (input.type === 'answered' || input.type === 'outgoing') {
      // The user is talking to this person themselves; a callback still
      // waiting for the same number would only get in the way. That is all
      // these two are for, so nothing about them is stored.
      const cancelled = phoneNumber
        ? await this.cancelPending(
            userId,
            (pending) => isSamePhoneNumber(pending.phoneNumber, phoneNumber),
            input.type === 'outgoing' ? 'user_called_back' : 'user_answered_later'
          )
        : 0;
      await PersonalCallDeviceRepository.updateOne({ _id: device._id }, { lastEventAt: new Date().toISOString() });
      return { deduplicated: false, event: null, cancelled };
    }

    const duplicate = await PersonalCallEventRepository.findOne({ userId, deviceEventId: input.eventId });
    if (duplicate) return { deduplicated: true, event: publicEvent(duplicate) };

    const now = Date.now();
    const reportedAt = input.occurredAt ? new Date(input.occurredAt).getTime() : now;
    // A phone clock set ahead must not turn into "this call is still fresh".
    const occurredAt = new Date(Math.min(Number.isNaN(reportedAt) ? now : reportedAt, now));

    let event;
    try {
      event = await PersonalCallEventRepository.create({
        userId,
        deviceEventId: input.eventId,
        type: input.type,
        phoneNumber,
        occurredAt: occurredAt.toISOString(),
        callbackStatus: 'none',
        callbackReason: null,
        callbackDueAt: null,
        callbackCallId: null,
      });
    } catch (err) {
      // The same report arriving twice at once: the unique index picked a winner.
      const winner = await PersonalCallEventRepository.findOne({ userId, deviceEventId: input.eventId });
      if (winner) return { deduplicated: true, event: publicEvent(winner) };
      throw err;
    }
    await PersonalCallDeviceRepository.updateOne({ _id: device._id }, { lastEventAt: new Date().toISOString() });

    const decision = await this.decideCallback(userId, event);
    if (!decision.schedule) {
      event = await PersonalCallEventRepository.updateOne(
        { _id: event._id },
        { callbackStatus: 'skipped', callbackReason: decision.reason }
      );
      return { deduplicated: false, event: publicEvent(event) };
    }

    const delayMs = decision.delaySeconds * 1000;
    event = await PersonalCallEventRepository.updateOne(
      { _id: event._id },
      { callbackStatus: 'scheduled', callbackDueAt: new Date(Date.now() + delayMs).toISOString() }
    );
    await enqueueJob(
      QUEUES.PERSONAL_CALLBACK,
      'personal-callback',
      { eventId: String(event._id), userId },
      // attempts: 1 — a retried job would ring the same person twice.
      { jobId: jobIdFor(String(event._id)), delayMs, attempts: 1 }
    );
    return { deduplicated: false, event: publicEvent(event) };
  },

  /**
   * Whether a missed/declined call earns a callback, and how soon. Every
   * "no" has a reason the app can show ("not called back: not a contact").
   */
  async decideCallback(userId, event) {
    const no = (reason) => ({ schedule: false, reason });
    const settings = await CallSettingsRepository.findOne({ userId });
    const prefs = publicSettings(settings);

    if (!prefs.personalCallBackupEnabled) return no('backup_off');
    if (event.type === 'missed' && !prefs.missedCallbackEnabled) return no('missed_callback_off');
    if (event.type === 'declined' && forwardsDeclinedCalls()) return no('declined_forwarded');
    if (event.type === 'declined' && !prefs.declinedCallbackEnabled) return no('declined_callback_off');
    if (!event.phoneNumber) return no('no_caller_id');
    if (Date.now() - new Date(event.occurredAt).getTime() > STALE_REPORT_MS) return no('reported_late');

    const assistantNumber = (await numberFor(settings?.userId, 'forwarding')) || assistantNumberFor(settings);
    const callbackNumber = (await numberFor(settings?.userId, 'voice')) || callbackNumberFor(settings);
    if (!callbackNumber) return no('calling_not_configured');

    const user = await UserRepository.findById(userId);
    if (
      isSamePhoneNumber(event.phoneNumber, user?.phoneNumber) ||
      isSamePhoneNumber(event.phoneNumber, assistantNumber) ||
      isSamePhoneNumber(event.phoneNumber, callbackNumber)
    ) {
      return no('own_number');
    }

    const contact = await findContact(userId, event.phoneNumber);
    if (contact?.vipRouting === 'block') return no('blocked_contact');
    if (prefs.callbackAudience === 'contacts_only' && !contact) return no('not_a_contact');
    // "One ring" fraud works by getting a missed call returned to a
    // premium-rate number abroad. A stranger calling from another country is
    // therefore never rung back automatically; a saved contact abroad still is.
    if (!contact && !isSameCountry(event.phoneNumber, user?.phoneNumber)) return no('international_number');

    const recent = await PersonalCallEventRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 300 });
    const others = recent.filter((e) => String(e._id) !== String(event._id));
    const sameCaller = others.find(
      (e) =>
        ['scheduled', 'placed'].includes(e.callbackStatus) &&
        isSamePhoneNumber(e.phoneNumber, event.phoneNumber) &&
        Date.now() - new Date(e.createdAt ?? e.occurredAt).getTime() < SAME_NUMBER_COOLDOWN_MS
    );
    if (sameCaller) {
      return no(sameCaller.callbackStatus === 'scheduled' ? 'callback_already_pending' : 'recently_called_back');
    }
    const placedToday = others.filter(
      (e) =>
        e.callbackStatus === 'placed' &&
        Date.now() - new Date(e.createdAt ?? e.occurredAt).getTime() < 24 * 60 * 60 * 1000
    ).length;
    if (placedToday >= DAILY_CALLBACK_CAP) return no('daily_limit');

    return {
      schedule: true,
      delaySeconds:
        event.type === 'missed' ? prefs.missedCallbackDelaySeconds : DECLINED_CALLBACK_DELAY_SECONDS,
    };
  },

  async cancelPending(userId, matches, reason) {
    const pending = await PersonalCallEventRepository.findMany({ userId, callbackStatus: 'scheduled' });
    let cancelled = 0;
    for (const event of pending) {
      if (!matches(event)) continue;
      await PersonalCallEventRepository.updateOne(
        { _id: event._id },
        { callbackStatus: 'cancelled', callbackReason: reason }
      );
      await cancelScheduledJob(QUEUES.PERSONAL_CALLBACK, jobIdFor(String(event._id)));
      cancelled += 1;
    }
    return cancelled;
  },

  /**
   * The delay is up. Everything that could have changed while it ran is
   * looked at again before anyone's phone rings.
   */
  async processCallbackJob(data) {
    const eventId = String(data?.eventId || '');
    if (!eventId) return;
    const event = await PersonalCallEventRepository.findById(eventId);
    // Cancelled, already placed, or a duplicate delivery of this job.
    if (!event || event.callbackStatus !== 'scheduled') return;
    const userId = String(event.userId);
    const skip = (reason) =>
      PersonalCallEventRepository.updateOne({ _id: event._id }, { callbackStatus: 'skipped', callbackReason: reason });

    try {
      const settings = await CallSettingsRepository.findOne({ userId });
      if (!settings?.personalCallBackupEnabled) return void (await skip('backup_off'));
      // Scheduled before the Indian number was added.
      if (event.type === 'declined' && forwardsDeclinedCalls()) return void (await skip('declined_forwarded'));

      // Did the caller reach the assistant some other way in the meantime?
      // An inbound call from them is the carrier having diverted the declined
      // call (or them ringing the assistant's number directly); an outbound
      // one is the user or the agent having rung them from the app.
      const since = new Date(event.occurredAt).getTime() - HANDLED_LOOKBACK_MS;
      const calls = await CallRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 50 });
      const handled = calls.find((c) => {
        const at = new Date(c.startedAt ?? c.createdAt).getTime();
        if (!(at >= since)) return false;
        const other = c.direction === 'outbound' ? c.receiverNumber : c.callerNumber;
        return isSamePhoneNumber(other, event.phoneNumber);
      });
      if (handled) {
        return void (await skip(handled.direction === 'outbound' ? 'already_called' : 'answered_by_assistant'));
      }

      const call = await callsService.placePersonalCallback(userId, {
        phoneNumber: event.phoneNumber,
        kind: event.type,
        eventId,
      });
      await PersonalCallEventRepository.updateOne(
        { _id: event._id },
        { callbackStatus: 'placed', callbackCallId: String(call._id) }
      );

      const contact = await findContact(userId, event.phoneNumber);
      const who = contact?.name || event.phoneNumber;
      await notificationService.dispatch({
        userId,
        type: 'call',
        title: `Calling back ${who}`,
        body:
          event.type === 'declined'
            ? `You declined a call from ${who}. Your assistant is calling them back and will send you a summary.`
            : `You missed a call from ${who}. Your assistant is calling them back and will send you a summary.`,
        idempotencyKey: `personal-callback:${eventId}:placed`,
        metadata: { callId: String(call._id), personalCallEventId: eventId },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('Personal-call callback failed', { userId, eventId, error: message });
      await PersonalCallEventRepository.updateOne(
        { _id: event._id },
        { callbackStatus: 'failed', callbackReason: 'call_not_placed' }
      ).catch(() => {});
      await notificationService
        .dispatch({
          userId,
          type: 'call',
          title: `Could not call back ${event.phoneNumber}`,
          body: `Your assistant tried to return a ${event.type} call but the call could not be placed: ${message}`,
          idempotencyKey: `personal-callback:${eventId}:failed`,
          metadata: { personalCallEventId: eventId },
        })
        .catch(() => {});
    }
  },

  /**
   * Without Redis the delay is an in-process timer, which a restart loses.
   * Called once at startup: anything still 'scheduled' is re-armed, unless it
   * is so overdue that ringing the caller now would only confuse them.
   */
  async rebuildScheduledCallbacks() {
    const pending = await PersonalCallEventRepository.findMany({ callbackStatus: 'scheduled' });
    let rebuilt = 0;
    for (const event of pending) {
      const overdueMs = Date.now() - new Date(event.callbackDueAt ?? event.occurredAt).getTime();
      if (overdueMs > 10 * 60 * 1000) {
        await PersonalCallEventRepository.updateOne(
          { _id: event._id },
          { callbackStatus: 'skipped', callbackReason: 'server_was_down' }
        );
        continue;
      }
      await enqueueJob(
        QUEUES.PERSONAL_CALLBACK,
        'personal-callback',
        { eventId: String(event._id), userId: String(event.userId) },
        { jobId: jobIdFor(String(event._id)), delayMs: Math.max(0, -overdueMs), attempts: 1 }
      );
      rebuilt += 1;
    }
    return rebuilt;
  },
};
