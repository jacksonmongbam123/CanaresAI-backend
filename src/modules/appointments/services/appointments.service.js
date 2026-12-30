import { env } from '../../../../config/env.js';
import { numberFor } from '../../../services/telephony/numbers.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { SOCKET_EVENTS } from '../../../constants/events.js';
import { notificationService } from '../../../services/email/notification.service.js';
import { twilioRestAdapter } from '../../../services/telephony/twilioRest.adapter.js';
import { emitToUser } from '../../../sockets/events.js';
import { UserRepository } from '../../auth/auth.repository.js';
import { CallSettingsRepository } from '../../call-assistant/callAssistant.repository.js';
import { CallRepository } from '../../calls/calls.repository.js';
import { AppointmentRepository } from '../appointments.repository.js';

function webhookUrl(name) {
  return new URL(`/api/v1/webhooks/telephony/${name}`, env.APP_URL).toString();
}

/**
 * Booking an appointment by phone on the user's behalf. The call itself runs
 * through the SAME Twilio plumbing as every other outbound call here
 * (calls.service.js — same `incoming`/`gather`/`status` webhooks, same
 * signature verification): the Call record is tagged purpose
 * 'appointment_booking', and those webhooks branch on that to run
 * appointmentConversation.service.js instead of the general call assistant.
 */
export const appointmentsService = {
  async requestBooking(userId, input) {
    if (!twilioRestAdapter.isConfigured()) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Twilio is not configured. Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.'
      );
    }
    const settings = await CallSettingsRepository.findOne({ userId });
    const from = (await numberFor(userId, 'voice')) || settings?.assignedPhoneNumber || env.TWILIO_PHONE_NUMBER;
    if (!from) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'No outbound number configured. Set an assigned phone number in Call Settings or TWILIO_PHONE_NUMBER.'
      );
    }

    const user = await UserRepository.findById(userId);
    const appointment = await AppointmentRepository.create({
      userId,
      requesterName: user?.name || null,
      serviceType: input.serviceType,
      notes: input.notes ?? null,
      preferredWindow: input.preferredWindow ?? null,
      questions: input.questions ?? [],
      clinicName: input.clinicName,
      clinicAddress: input.clinicAddress ?? null,
      clinicPhoneNumber: input.clinicPhoneNumber,
      status: 'pending_call',
    });
    const appointmentId = String(appointment._id);

    let placed;
    try {
      placed = await twilioRestAdapter.createCall({
        to: appointment.clinicPhoneNumber,
        from,
        url: webhookUrl('incoming'),
        statusCallback: webhookUrl('status'),
      });
    } catch (err) {
      await AppointmentRepository.updateOne(
        { _id: appointment._id },
        { status: 'failed', outcomeNotes: 'The call could not be placed.' }
      );
      throw err;
    }

    const call = await CallRepository.create({
      userId,
      provider: 'twilio',
      providerCallId: placed.sid,
      callerNumber: from,
      receiverNumber: appointment.clinicPhoneNumber,
      direction: 'outbound',
      status: 'ringing',
      durationSeconds: 0,
      recordingStorageKey: null,
      transcriptId: null,
      summary: null,
      callerIntent: 'appointment_booking',
      startedAt: new Date().toISOString(),
      endedAt: null,
      purpose: 'appointment_booking',
      metadata: { appointmentId, clinicName: appointment.clinicName },
    });
    emitToUser(userId, SOCKET_EVENTS.CALL_INCOMING, call);

    return (
      (await AppointmentRepository.updateOne(
        { _id: appointment._id },
        { status: 'calling', callId: String(call._id) }
      )) || appointment
    );
  },

  async get(userId, appointmentId) {
    const appointment = await AppointmentRepository.findOne({ _id: appointmentId, userId });
    if (!appointment) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    return appointment;
  },

  async list(userId) {
    return AppointmentRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 100 });
  },

  /** The appointment an outbound call was placed for, if it is one of ours. */
  async findForCall(call) {
    const appointmentId = call?.metadata?.appointmentId;
    if (!appointmentId) return null;
    return AppointmentRepository.findOne({ _id: appointmentId, userId: call.userId });
  },

  /**
   * Closes out a booking and tells the user, whichever way it ended. Safe to
   * call more than once for the same appointment: only the first call moves
   * it out of 'calling', and the notification is keyed on the appointment.
   */
  async recordOutcome(appointment, { status, confirmedAtUtc = null, outcomeNotes = null }) {
    if (!['pending_call', 'calling'].includes(appointment.status)) return appointment;

    const parsed = confirmedAtUtc ? new Date(confirmedAtUtc) : null;
    const updated = await AppointmentRepository.updateOne(
      { _id: appointment._id },
      {
        status,
        confirmedAtUtc: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
        outcomeNotes,
      }
    );

    const title =
      status === 'booked'
        ? `Booked: ${appointment.serviceType}`
        : status === 'declined'
          ? `No slot available: ${appointment.serviceType}`
          : status === 'no_answer'
            ? `${appointment.clinicName} did not answer`
            : `Could not complete the call: ${appointment.serviceType}`;

    await notificationService.dispatch({
      userId: appointment.userId,
      type: 'call',
      title,
      body: outcomeNotes || `The call to ${appointment.clinicName} ended without a clear outcome.`,
      idempotencyKey: `appointment-outcome:${String(appointment._id)}`,
      metadata: {
        appointmentId: String(appointment._id),
        callId: appointment.callId ? String(appointment.callId) : null,
        status,
      },
    });

    return updated || appointment;
  },

  /**
   * Twilio's status webhook for one of our booking calls (see
   * calls.service.js#handleStatusWebhook). 'busy'/'no-answer'/'canceled'/
   * 'failed' means nobody ever spoke; 'completed' with the appointment still
   * 'calling' means the line dropped before the conversation reached an
   * outcome (the clinic hung up mid-sentence, or never said anything).
   */
  async handleCallStatus(call, rawStatus) {
    const appointment = await this.findForCall(call);
    if (!appointment) return;
    if (['failed', 'busy', 'no-answer', 'canceled'].includes(rawStatus)) {
      await this.recordOutcome(appointment, {
        status: 'no_answer',
        outcomeNotes: `The call to ${appointment.clinicName} did not connect (${rawStatus}). Nothing was booked.`,
      });
    } else if (rawStatus === 'completed') {
      await this.recordOutcome(appointment, {
        status: 'failed',
        outcomeNotes: `The call to ${appointment.clinicName} ended before a slot was agreed. Nothing was booked.`,
      });
    }
  },
};
