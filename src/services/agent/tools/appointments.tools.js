import { z } from 'zod';
import { registerTool } from '../registry.js';
import { appointmentsService } from '../../../modules/appointments/services/appointments.service.js';

/**
 * Books an appointment by PHONE on the user's behalf — "book me a dentist
 * checkup", "fix an appointment with the vet this week". Different from
 * calls.place_call, which connects the callee to the general call assistant:
 * this call has a goal of its own (agree one specific slot, or learn there
 * is none) and reports the outcome back as a notification.
 *
 * Guarded exactly like calls.place_call: risk 'sensitive' makes policy.js
 * pause for the user's own Approve/Reject before Twilio is asked to dial, no
 * matter what the model says or what autonomy setting is in effect — the
 * approval card shows who is about to be called and for what.
 *
 * Gathering the requirement and finding the clinic happen in ordinary
 * conversation turns and via web.search BEFORE this tool is called; the
 * description below is what tells the model so.
 */
export function registerAppointmentsTools() {
  registerTool({
    name: 'appointments.request',
    specialist: 'communication',
    description:
      'Book an appointment or reservation by placing ONE outbound phone call to a clinic or business on the user\'s behalf (e.g. "book me a dentist checkup", "fix an appointment with the vet", "reserve a table for four on Friday"). ' +
      'Do NOT call this as soon as the user mentions an appointment. First ask, in plain conversation, what it is for and when they want it, unless they already said both. ' +
      'Then settle WHO to call: if the user named a place, use its details; if they gave a name but no phone number, or asked you to find somewhere, call web.search to get the real name, address and phone number, tell the user which place you found, and only then call this. Never guess or invent a phone number, and ask the user for the number if a search does not turn one up. ' +
      "It dials as soon as you call it, so once you have the details do not ask for another confirmation. " +
      'The call runs on its own and the result is not available in this turn: after calling this, tell the user the call has been placed and that they will get a notification with the outcome.',
    risk: 'sensitive',
    direct: true,
    idempotent: false,
    args: z.object({
      serviceType: z.string().min(2).max(160).describe('What to book, e.g. "a dental checkup" or "a table for four".'),
      preferredWindow: z
        .string()
        .max(160)
        .nullable()
        .optional()
        .describe('When the user wants it, in their own words, e.g. "tomorrow morning". Null if they have no preference.'),
      notes: z.string().max(500).nullable().optional().describe('Anything else the user said that the clinic should know, including what they want to find out, e.g. "Ask the cost and what the checkup involves." Null if nothing.'),
      questions: z
        .array(z.string().min(2).max(160))
        .max(6)
        .nullable()
        .optional()
        .describe('Everything the user wants to find out on this call, each as a short phrase that completes "I need to check ...", e.g. "the total fee breakup for teeth cleaning". Always fill this when the user asks about fees, cost, process, duration or what to bring.'),
      clinicName: z.string().min(1).max(200).describe('Name of the clinic or business to call.'),
      clinicPhoneNumber: z
        .string()
        .min(7)
        .max(20)
        .regex(/^[+0-9 ()-]+$/)
        .describe('Number to dial, with country code, e.g. +918012345678. From the user or from web.search, never guessed.'),
      clinicAddress: z.string().max(300).nullable().optional().describe('Address, if known. Null if not.'),
    }),
    async handler(ctx, args) {
      const appointment = await appointmentsService.requestBooking(ctx.userId, args);
      return {
        appointmentId: String(appointment._id),
        callId: appointment.callId ? String(appointment.callId) : null,
        status: appointment.status,
        clinicName: appointment.clinicName,
        clinicPhoneNumber: appointment.clinicPhoneNumber,
      };
    },
    async verify(ctx, args, result) {
      const found = await appointmentsService.get(ctx.userId, result.appointmentId).catch(() => null);
      if (!found || !found.callId) {
        return { ok: false, note: 'The appointment has no call linked to it after creation.' };
      }
      return { ok: true };
    },
    summarize(result) {
      return `Calling ${result.clinicName} (${result.clinicPhoneNumber}) to book. The outcome will arrive as a notification.`;
    },
  });
}
