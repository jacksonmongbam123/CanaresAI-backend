import { env } from '../../../config/env.js';
import { sendWhatsappAs } from '../telephony/numbers.js';
import { UserRepository } from '../../modules/auth/auth.repository.js';
import { NotificationPreferenceRepository } from '../../modules/notifications/notifications.repository.js';
import { logger } from '../../utils/logger.js';
import { toDialablePhoneNumber } from '../../utils/phone.js';
import { approvedTemplate } from './templates.js';
import { getWhatsappAdapter } from './whatsapp-provider.js';

const KIND_LABEL = {
  emi: 'EMI due',
  insurance: 'Insurance premium due',
  utility: 'Bill due',
  event: 'Upcoming event',
  friend: 'Friend request',
  task: 'New task',
  general: 'Reminder',
  urgent_call: 'Urgent call',
};

function formatWhen(at, timezone) {
  const format = (timeZone) =>
    new Date(at).toLocaleString('en-IN', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  try {
    return format(timezone || 'UTC');
  } catch {
    return format('UTC');
  }
}

/**
 * Sends the user a WhatsApp copy of their own reminder, bill, insurance premium
 * or event, to the mobile number they have confirmed. Sent through Twilio and
 * kept out of the WhatsApp inbox, which other signed-in users can read.
 *
 * WhatsApp only takes free text within 24 hours of the person's last message to
 * the number; outside that it needs an approved template, so one is used when
 * configured. Never throws: a failed copy must not disturb the call or the push.
 */
export async function sendOwnerWhatsapp(userId, { kind, title, at, timezone, from }) {
  try {
    const adapter = getWhatsappAdapter('twilio');
    if (!adapter.isConfigured()) return false;

    const user = await UserRepository.findById(userId);
    if (!user?.phoneNumber || !user.phoneVerified) return false;
    const prefs = await NotificationPreferenceRepository.findOne({ userId });
    if (prefs?.whatsappEnabled === false) return false;

    // Template variables may not contain line breaks.
    const words = `${title}${at ? ` (${formatWhen(at, timezone)})` : ''}`.replace(/\s+/g, ' ');
    const label = KIND_LABEL[kind] ?? KIND_LABEL.general;
    const text = `${label}: ${words}`;
    const to = toDialablePhoneNumber(user.phoneNumber);
    // The friend request template takes only who is asking.
    const own = kind === 'friend' && !from ? null : await approvedTemplate(kind);
    const contentSid = own ?? env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID;
    const variable = own ? (kind === 'friend' ? from : words) : label === KIND_LABEL.general ? words : text;
    await sendWhatsappAs(userId, () =>
      contentSid ? adapter.sendTemplate(to, contentSid, undefined, { 1: variable }) : adapter.sendText(to, text)
    );
    return true;
  } catch (err) {
    logger.warn('Could not send the WhatsApp copy', { userId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}
