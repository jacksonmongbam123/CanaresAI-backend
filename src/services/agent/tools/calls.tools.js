import { z } from 'zod';
import { registerTool } from '../registry.js';
import { callsService } from '../../../modules/calls/services/calls.service.js';

// "Where authorized" for calls means the standard ownership scoping every tool here already
// gets for free: every lookup below is scoped to {_id, userId} by callsService itself, so a
// call record that isn't the caller's own is simply not found (404), never returned.
export function registerCallsTools() {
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
