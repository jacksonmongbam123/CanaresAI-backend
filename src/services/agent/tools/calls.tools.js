import { z } from 'zod';
import { registerTool } from '../registry.js';
import { callsService } from '../../../modules/calls/services/calls.service.js';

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
      'This dials immediately: when the user has asked for the call, make it without asking them to confirm first. ' +
      "Place ONE real outbound call, via Twilio, to ONE phone number or saved contact. If the user wants something said or passed on (\"tell them to call me back at 7pm\"), you MUST put it in `message`; without it the callee only hears the standard greeting. If the user names a person rather than giving a phone number (e.g. \"call Bikram\"), call contacts.list FIRST to resolve the name to a contactId or phoneNumber — do not ask the user for a number before checking contacts.list. Always pauses for the user's explicit approval before dialling, no matter what. Never call this in a loop to call a whole contact list or 'everyone' in one go — if asked to call several people, place one call at a time so the user can approve (or decline) each one individually.",
    risk: 'sensitive',
    direct: true,
    idempotent: false,
    args: z
      .object({
        contactId: z.string().min(1).optional().describe('Id of a saved call contact to dial, from contacts.list, calls.list, or the contacts the user has configured.'),
        phoneNumber: z.string().min(5).max(32).optional().describe('Phone number to dial, with country code (e.g. +919876543210), if not calling a saved contact.'),
        message: z.string().trim().max(500).optional().describe('What to tell the callee, written as the sentence to speak to them, e.g. "Please call me back at 7 pm today."'),
        delayMinutes: z.number().int().min(1).max(1440).optional().describe('Set when the user wants the call later, e.g. "call him after 2 minutes" is 2. Omit to dial now. For a clock time, work out the minutes from now.'),
      })
      .refine((d) => Boolean(d.contactId || d.phoneNumber), { message: 'contactId or phoneNumber is required' }),
    async handler(ctx, args) {
      if (args.delayMinutes) {
        return callsService.scheduleOutboundCall(ctx.userId, args);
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
