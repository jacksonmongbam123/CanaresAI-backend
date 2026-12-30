import { z } from 'zod';
import { registerTool } from '../registry.js';
import { callsService } from '../../../modules/calls/services/calls.service.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';

// "Where authorized" for calls means the standard ownership scoping every tool here already
// gets for free: every lookup below is scoped to {_id, userId} by callsService itself, so a
// call record that isn't the caller's own is simply not found (404), never returned.
export function registerCallsTools() {
  // Previously deliberately withheld (see tools/index.js's prior comment) for cost and
  // hardening reasons — now added with the same guard whatsapp.send_message and
  // sms.send use: risk: 'sensitive' makes policy.js pause for the user's own
  // Approve/Reject before Twilio is ever asked to dial, no matter what the model says
  // or what autonomy setting is in effect. Reuses callsService.placeOutboundCall
  // exactly as the in-app Calls tab's "Call now" button does — same validation, same
  // assigned-number lookup, same failure modes.
  registerTool({
    name: 'calls.place_call',
    specialist: 'communication',
    description:
      'When the USER wants to be called ("call me on 1 January at 10:30 for my dental check-up", "wake me with a call at 6"), do not use this tool: ' +
      'use reminders.create with callEscalationEnabled true, which rings their phone at that date and time. ' +
      'For a call to someone else on a later date or at a clock time, set `at`; any future date works. ' +
      'When the user has asked for the call, make it without asking them to confirm first. ' +
      "Place ONE real outbound call, via Twilio, to ONE phone number or saved contact. If the user wants something said or passed on (\"tell them to call me back at 7pm\"), you MUST put it in `message`; without it the callee only hears the standard greeting. If the user names a person rather than giving a phone number (e.g. \"call Bikram\"), call contacts.list FIRST to resolve the name to a contactId or phoneNumber — do not ask the user for a number before checking contacts.list. Never call this in a loop to call a whole contact list or everyone in one go.",
    risk: 'sensitive',
    direct: true,
    idempotent: false,
    args: z
      .object({
        contactId: z.string().min(1).optional().describe('Id of a saved call contact to dial, from contacts.list, calls.list, or the contacts the user has configured.'),
        phoneNumber: z.string().min(5).max(32).optional().describe('Phone number to dial, with country code (e.g. +919876543210), if not calling a saved contact.'),
        message: z.string().trim().max(500).optional().describe('What to tell the callee, written as the sentence to speak to them, e.g. "Please call me back at 7 pm today."'),
        delayMinutes: z.number().int().min(1).max(1440).optional().describe('Set when the user wants the call later, e.g. "call him after 2 minutes" is 2. Omit to dial now.'),
        at: z.string().datetime({ offset: true }).optional().describe('Date and time to place the call, ISO 8601 with offset, e.g. 2027-01-01T10:30:00+05:30. Use instead of delayMinutes for a date or clock time.'),
      })
      .refine((d) => Boolean(d.contactId || d.phoneNumber), { message: 'contactId or phoneNumber is required' }),
    async handler(ctx, args) {
      let { delayMinutes } = args;
      if (args.at) {
        delayMinutes = Math.ceil((new Date(args.at).getTime() - Date.now()) / 60_000);
        if (delayMinutes < 1) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'That time has already passed. Give a future date and time.');
        }
      }
      if (delayMinutes) {
        return callsService.scheduleOutboundCall(ctx.userId, { ...args, delayMinutes });
      }
      const call = await callsService.placeOutboundCall(ctx.userId, {
        contactId: args.contactId,
        phoneNumber: args.phoneNumber,
        message: args.message,
      });
      return {
        callId: String(call._id),
        receiverNumber: call.receiverNumber,
        status: call.status,
      };
    },
    summarize(result) {
      return result.scheduledFor
        ? `Scheduled a call to ${result.receiverNumber} for ${result.scheduledFor}. It has not been dialled yet.`
        : `Placed a call to ${result.receiverNumber}.`;
    },
  });

  registerTool({
    name: 'calls.list',
    specialist: 'communication',
    description: "List the user's call records (most recent first).",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const calls = await callsService.listCalls(ctx.userId);
      return calls.map((c) => ({
        id: String(c._id),
        callerNumber: c.callerNumber,
        direction: c.direction,
        status: c.status,
        startedAt: c.startedAt,
        durationSeconds: c.durationSeconds,
      }));
    },
    summarize(result) {
      return `Found ${result.length} call(s).`;
    },
  });

  registerTool({
    name: 'calls.delete',
    specialist: 'communication',
    description: "Delete call records from the user's call log, by id from calls.list. Removes their summaries and transcripts too.",
    risk: 'sensitive',
    idempotent: true,
    args: z.object({ callIds: z.array(z.string().min(1)).min(1).max(100) }),
    async handler(ctx, args) {
      const ids = [...new Set(args.callIds)];
      for (const id of ids) await callsService.deleteCall(ctx.userId, id);
      return { deleted: ids.length };
    },
    summarize(result) {
      return `Deleted ${result.deleted} call record(s).`;
    },
  });

  registerTool({
    name: 'calls.get_summary',
    specialist: 'communication',
    description: "Retrieve the AI-generated summary for one of the user's calls by id.",
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({ callId: z.string().min(1) }),
    async handler(ctx, args) {
      const summary = await callsService.getSummary(ctx.userId, args.callId);
      return summary
        ? {
            callId: args.callId,
            summary: summary.summary,
            callerIntent: summary.callerIntent,
            actionItems: summary.actionItems ?? [],
            analysisVersion: summary.analysisVersion,
          }
        : { callId: args.callId, summary: null };
    },
    summarize(result) {
      return result.summary ? 'Call summary retrieved.' : 'No summary available for this call yet.';
    },
  });

  registerTool({
    name: 'calls.get_transcript',
    specialist: 'communication',
    description: "Retrieve the transcript for one of the user's calls by id, where authorized (the caller's own call records only).",
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({ callId: z.string().min(1) }),
    async handler(ctx, args) {
      const transcript = await callsService.getTranscript(ctx.userId, args.callId);
      return transcript
        ? { callId: args.callId, text: transcript.cleanedText ?? transcript.rawText, turns: transcript.turns ?? [] }
        : { callId: args.callId, text: null, turns: [] };
    },
    summarize(result) {
      return result.text ? 'Transcript retrieved.' : 'No transcript available for this call yet.';
    },
  });

  registerTool({
    name: 'calls.get_intent',
    specialist: 'communication',
    description: "Retrieve the detected caller intent for one of the user's calls by id.",
    risk: 'read',
    idempotent: true,
    args: z.object({ callId: z.string().min(1) }),
    async handler(ctx, args) {
      const { call } = await callsService.getCallDetail(ctx.userId, args.callId);
      return { callId: args.callId, callerIntent: call.callerIntent, status: call.status };
    },
    summarize(result) {
      return result.callerIntent ? `Caller intent: ${result.callerIntent}.` : 'No caller intent recorded for this call.';
    },
  });
}
