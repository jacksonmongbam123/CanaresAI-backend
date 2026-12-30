import { env } from '../../../../config/env.js';
import { assignmentOf, numberFor } from '../../../services/telephony/numbers.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { SOCKET_EVENTS } from '../../../constants/events.js';
import { telephonyAdapter } from '../../../services/telephony/telephony.adapter.js';
import { twilioRestAdapter } from '../../../services/telephony/twilioRest.adapter.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { emitToUser } from '../../../sockets/events.js';
import { CallSettingsRepository } from '../../call-assistant/callAssistant.repository.js';
import { SmsMessageRepository } from '../sms.repository.js';

function webhookUrl(name) {
  return new URL(`/api/v1/webhooks/sms/${name}`, env.APP_URL).toString();
}

export const smsService = {
  async list(userId) {
    return SmsMessageRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 200 });
  },

  /** Sends a plain SMS from the user's assigned number (falls back to TWILIO_PHONE_NUMBER). */
  async send(userId, { to, body }) {
    const settings = await CallSettingsRepository.findOne({ userId });
    const from = (await numberFor(userId, 'sms')) || settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER;
    if (!from) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'No sending number configured. Set an assigned phone number in Call Settings or TWILIO_PHONE_NUMBER.'
      );
    }

    const placed = await twilioRestAdapter.sendSms({
      to,
      from,
      body,
      statusCallback: webhookUrl('status'),
    });

    const message = await SmsMessageRepository.create({
      userId,
      direction: 'outbound',
      fromNumber: from,
      toNumber: to,
      body,
      providerMessageId: placed.sid,
      status: 'sent',
    });

    emitToUser(userId, SOCKET_EVENTS.SMS_STATUS, message);
    return message;
  },

  /** Inbound SMS webhook — matched to a user the same way inbound calls are (assignedPhoneNumber). */
  async handleInboundWebhook({ url, payload, signatureHeader }) {
    if (!telephonyAdapter.verifyTwilioSignature({ url, payload, signatureHeader })) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid SMS webhook signature');
    }

    const to = String(payload.To || '');
    const from = String(payload.From || '');
    const body = String(payload.Body || '');
    const messageSid = String(payload.MessageSid || payload.SmsMessageSid || '');

    const assignment = await assignmentOf(to, 'sms');
    const settings = assignment?.ownerUserId
      ? { userId: assignment.ownerUserId }
      : await CallSettingsRepository.findOne({ assignedPhoneNumber: to });
    if (!settings) {
      // No matching user; acknowledge Twilio with empty TwiML so it doesn't retry.
      return { twiml: '<Response></Response>' };
    }

    const existing = messageSid
      ? await SmsMessageRepository.findOne({ providerMessageId: messageSid })
      : null;
    if (existing) return { twiml: '<Response></Response>' };

    const message = await SmsMessageRepository.create({
      userId: settings.userId,
      direction: 'inbound',
      fromNumber: from,
      toNumber: to,
      body,
      providerMessageId: messageSid || null,
      status: 'received',
    });

    emitToUser(settings.userId, SOCKET_EVENTS.SMS_INCOMING, message);
    await notificationService.dispatch({
      userId: settings.userId,
      type: 'sms',
      title: `New text from ${from}`,
      body: body.slice(0, 160),
      idempotencyKey: `sms-inbound:${messageSid || `${from}:${Date.now()}`}`,
      metadata: { messageId: String(message._id) },
    });

    return { twiml: '<Response></Response>' };
  },

  /** Delivery status callback for an outbound SMS we sent. */
  async handleStatusWebhook({ url, payload, signatureHeader }) {
    if (!telephonyAdapter.verifyTwilioSignature({ url, payload, signatureHeader })) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid SMS webhook signature');
    }

    const messageSid = String(payload.MessageSid || payload.SmsSid || '');
    const status = String(payload.MessageStatus || '').toLowerCase();
    if (!messageSid || !status) return { acknowledged: true };

    const message = await SmsMessageRepository.findOne({ providerMessageId: messageSid });
    if (!message) return { acknowledged: true };

    const mapped = ['delivered', 'sent', 'failed', 'undelivered'].includes(status)
      ? status === 'undelivered'
        ? 'failed'
        : status
      : message.status;

    const updated = await SmsMessageRepository.updateOne(
      { _id: message._id },
      { status: mapped, errorMessage: payload.ErrorMessage || null }
    );
    emitToUser(message.userId, SOCKET_EVENTS.SMS_STATUS, updated);
    return { acknowledged: true };
  },
};
