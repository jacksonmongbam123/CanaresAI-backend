import mongoose, { Schema } from 'mongoose';

/**
 * A booking the agent is making (or has made) by phone on the user's behalf —
 * "book me a dentist checkup", "call this clinic and get me a slot Tuesday
 * afternoon". One document per request; `callId` links to the actual phone
 * call (Call model, calls.model.js) that carries the transcript, recording
 * and provider-level status — this model holds the booking-specific intent
 * and outcome instead of duplicating any of that.
 */
const appointmentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // Denormalized from the User at creation time — this is what the call script
    // speaks aloud ("calling on behalf of ___"), so it's read from the Appointment
    // doc directly rather than joining User at call time.
    requesterName: { type: String, default: null },

    // What the user asked for, in their own words / resolved by the agent.
    serviceType: { type: String, required: true, trim: true }, // e.g. "dentist checkup"
    notes: { type: String, default: null }, // any extra detail the user gave
    preferredWindow: { type: String, default: null }, // free text, e.g. "tomorrow morning" or "this week"
    questions: { type: [String], default: [] }, // what the user wants to find out on the call

    // Who is being called. Resolved either from what the user gave directly, or
    // from a web.search the agent ran first — see appointments.tools.js.
    clinicName: { type: String, required: true, trim: true },
    clinicAddress: { type: String, default: null },
    clinicPhoneNumber: { type: String, required: true, trim: true },

    status: {
      type: String,
      enum: [
        'pending_call', // created, call not yet placed (or about to be)
        'calling', // Twilio call placed, in progress
        'booked', // clinic confirmed a slot
        'declined', // clinic could not offer anything suitable
        'no_answer', // the clinic's line did not connect (busy, no answer, cancelled)
        'failed', // the call connected but ended without a clear outcome, or could not be placed
      ],
      default: 'pending_call',
      index: true,
    },

    // Filled in once the call concludes (see appointmentConversation.service.js's finish()).
    confirmedAtUtc: { type: Date, default: null }, // the slot the clinic agreed to, if any
    outcomeNotes: { type: String, default: null }, // one line of what happened, for the user to read

    callId: { type: Schema.Types.ObjectId, ref: 'Call', default: null },
  },
  { timestamps: true }
);
appointmentSchema.index({ userId: 1, createdAt: -1 });

export const AppointmentModel =
  mongoose.models.Appointment || mongoose.model('Appointment', appointmentSchema, 'appointments');
