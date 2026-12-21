import { Type } from '@google/genai';
import { z } from 'zod';
import { aiGateway } from '../../ai/ai.gateway.js';
import { logger } from '../../../utils/logger.js';
import { currentDateTimePrompt, formatToolResultForModel, specialistSystemRules } from '../prompts.js';
import { getFunctionDeclarationsFor, getTool, registerTool } from '../registry.js';
import { normalizeVerifyResult } from '../verifier.js';
import { readToolNamesFor, SPECIALISTS, writableToolNamesFor } from '../specialists.js';
import { withTimeout } from '../../../utils/async.js';

/**
 * The delegate.* tools are what makes this a multi-agent engine rather than one tool
 * registry with labels on it (Task 5). Each is a real, separately-scoped agent: its own
 * short reasoning loop, its own system prompt, and — critically — its own narrower set
 * of tools (getFunctionDeclarationsFor below), so e.g. the Documents specialist cannot
 * reach a calendar tool even if it wanted to. That narrowing is enforced twice: Gemini
 * is never offered the other tools' declarations, and the handler below refuses any
 * function call outside the allowed set regardless.
 *
 * What a specialist is NOT allowed to do is execute a write or sensitive tool. Its
 * inner loop only ever calls `read` tools directly; for anything else, it proposes
 * exactly one tool+args and hands that back to the Main Orchestrator as plain data.
 * The orchestrator decides, on its own next turn, whether to actually call that tool —
 * through the engine's one existing execution path, with its one existing approval
 * gate (policy.js) completely unchanged. This is deliberate: a second, independent
 * approval/pause/resume system for nested sub-agent writes would duplicate exactly the
 * machinery this run already has, for the sake of saving one extra top-level step.
 *
 * Both the inner loop's turns and its final structured handoff go through the SAME
 * aiGateway the Main Orchestrator uses — no second AI client, no second model, no
 * second provider configuration. "Multi-agent" here means multiple scoped roles and
 * reasoning passes over one shared model and one shared tool registry, not multiple
 * independent AI systems.
 */

const INNER_MAX_TURNS = 4;
const INNER_TURN_TIMEOUT_MS = 20_000;
const INNER_CLOSE_TIMEOUT_MS = 15_000;
// Same bound orchestrator.js applies to a top-level tool call — a read tool called
// from inside a specialist's own loop (documents.ask doing RAG, ocr.extract, etc.) was
// never actually subject to INNER_TURN_TIMEOUT_MS: that value only ever bounded the AI
// model call that *decided* to call the tool, never the tool's own execution, so one
// slow call could silently run for minutes with nothing here noticing.
const TOOL_CALL_TIMEOUT_MS = 60_000;

function transcriptOf(contents) {
  return contents
    .map((c) =>
      (c.parts || [])
        .map((p) => {
          if (p.text) return p.text;
          if (p.functionCall) return `[called ${p.functionCall.name}(${JSON.stringify(p.functionCall.args ?? {})})]`;
          if (p.functionResponse) return `[result of ${p.functionResponse.name}: ${p.functionResponse.response?.content ?? ''}]`;
          return '';
        })
        .join(' ')
    )
    .join('\n');
}

/**
 * Runs one specialist's bounded inner loop and returns a structured handoff:
 * { specialist, result, proposedAction, innerToolCalls, error? }. Never throws — a
 * specialist that fails reports that in its own result text, the same fail-soft
 * contract every tool handler in this registry already has.
 */
async function runSpecialist(specialistId, ctx, instruction, context, deadlineAt) {
  const spec = SPECIALISTS[specialistId];
  const readNames = readToolNamesFor(specialistId);
  const writableNames = writableToolNamesFor(specialistId);
  const declarations = getFunctionDeclarationsFor(readNames);
  const systemInstruction = {
    parts: [
      { text: specialistSystemRules(spec.label, spec.description) },
      { text: currentDateTimePrompt(ctx.userTimezone) },
    ],
  };

  const contents = [
    {
      role: 'user',
      parts: [
        {
          text:
            `Task from the main orchestrator: ${instruction}` +
            (context && Object.keys(context).length ? `\nAdditional context: ${JSON.stringify(context)}` : ''),
        },
      ],
    },
  ];
  const innerToolCalls = [];
  const refused = [];

  for (let turn = 0; turn < INNER_MAX_TURNS; turn += 1) {
    if (Date.now() >= deadlineAt) break;
    let out;
    try {
      out = await aiGateway.generateWithTools(
        { contents, tools: declarations, systemInstruction },
        {
          userId: ctx.userId,
          runId: ctx.runId,
          operation: `agent.specialist.${specialistId}.turn`,
          timeoutMs: Math.min(INNER_TURN_TIMEOUT_MS, Math.max(1000, deadlineAt - Date.now())),
        }
      );
    } catch (err) {
      return {
        specialist: specialistId,
        result: `The ${spec.label} specialist could not be reached.`,
        proposedAction: null,
        innerToolCalls,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!out.functionCalls || out.functionCalls.length === 0) {
      contents.push({ role: 'model', parts: [{ text: out.text || '' }] });
      break;
    }

    for (const fc of out.functionCalls) {
      if (!readNames.includes(fc.name)) {
        // Defence in depth: even though this tool was never offered, refuse it by name
        // too, and log it as a decision worth knowing about rather than silently eating it.
        refused.push(fc.name);
        logger.warn('Specialist attempted a call outside its scope', { specialist: specialistId, tool: fc.name });
        contents.push({ role: 'model', parts: [{ functionCall: { name: fc.name, args: fc.args ?? {} } }] });
        contents.push({
          role: 'function',
          parts: [
            {
              functionResponse: {
                name: fc.name,
                response: { content: JSON.stringify({ error: `The ${spec.label} specialist cannot call "${fc.name}".` }) },
              },
            },
          ],
        });
        continue;
      }

      const tool = getTool(fc.name);
      const start = Date.now();
      let result = null;
      let error = null;
      try {
        const callBudget = Math.min(TOOL_CALL_TIMEOUT_MS, Math.max(1000, deadlineAt - Date.now()));
        result = await withTimeout(tool.handler(ctx, fc.args ?? {}), callBudget, `Tool "${fc.name}" took too long and was abandoned.`);
        const verdict = await normalizeVerifyResult(tool, ctx, fc.args ?? {}, result);
        if (!verdict.ok) error = verdict.note || 'Post-condition check failed.';
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      innerToolCalls.push({
        tool: fc.name,
        args: fc.args ?? {},
        ok: !error,
        summary: error ? null : tool.summarize(result),
        error,
        latencyMs: Date.now() - start,
      });
      contents.push({ role: 'model', parts: [{ functionCall: { name: fc.name, args: fc.args ?? {} } }] });
      contents.push({
        role: 'function',
        parts: [
          {
            functionResponse: {
              name: fc.name,
              response: { content: error ? JSON.stringify({ error }) : formatToolResultForModel(fc.name, Boolean(tool.taintSource), result) },
            },
          },
        ],
      });
    }
  }

  const closeSchema = {
    type: Type.OBJECT,
    properties: {
      result: { type: Type.STRING, description: 'What you found or concluded, in plain words, for the main orchestrator.' },
      ...(writableNames.length > 0
        ? {
            proposedTool: {
              type: Type.STRING,
              enum: [...writableNames, ''],
              description: 'Exact name of one tool you want the orchestrator to run on your behalf, or empty string if none.',
            },
            proposedArgs: {
              type: Type.STRING,
              description: 'JSON-encoded arguments object for proposedTool, or empty string if proposedTool is empty.',
            },
          }
        : {}),
    },
    required: ['result'],
  };

  let close;
  try {
    close = await aiGateway.generateStructuredOutput(
      closeSchema,
      `You are the ${spec.label} specialist. Task: "${instruction}". Your work so far:\n${transcriptOf(contents)}\n\n` +
        'Give your final result for the orchestrator now. You cannot take any action yourself — if an action is needed, propose it instead.',
      {
        userId: ctx.userId,
        runId: ctx.runId,
        operation: `agent.specialist.${specialistId}.close`,
        thinkingLevel: 'LOW',
        timeoutMs: Math.min(INNER_CLOSE_TIMEOUT_MS, Math.max(1000, deadlineAt - Date.now())),
      }
    );
  } catch (err) {
    return {
      specialist: specialistId,
      result: innerToolCalls.length
        ? `Gathered information but could not summarize it: ${innerToolCalls.map((c) => c.summary || c.error).filter(Boolean).join('; ')}`
        : 'The specialist could not finish (model error).',
      proposedAction: null,
      innerToolCalls,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let proposedAction = null;
  const proposedToolName = close.output?.proposedTool;
  if (proposedToolName && writableNames.includes(proposedToolName)) {
    let args = {};
    try {
      args = close.output.proposedArgs ? JSON.parse(close.output.proposedArgs) : {};
    } catch {
      args = {};
    }
    proposedAction = { tool: proposedToolName, args };
  }

  return {
    specialist: specialistId,
    result: close.output?.result || '',
    proposedAction,
    innerToolCalls,
    ...(refused.length ? { refused } : {}),
  };
}

function registerDelegateTool(specialistId) {
  const spec = SPECIALISTS[specialistId];
  // A delegate tool is only a taint source if the specialist it wraps can itself read
  // something written by someone other than the user (a document, an OCR result, a call
  // transcript) — exactly mirroring each underlying tool's own taintSource flag, not a
  // blanket assumption. Calendar and Reminders only ever surface the user's own
  // structured data, so delegating to them must not force every later write in the run
  // to need approval the way reading a document already correctly does.
  const readNames = readToolNamesFor(specialistId);
  const taintSource = readNames.some((name) => getTool(name)?.taintSource);
  registerTool({
    name: `delegate.${specialistId}`,
    specialist: specialistId,
    description:
      `Hand off a sub-task to the ${spec.label} specialist: ${spec.description} ` +
      'Give it a clear instruction in plain words (and any concrete values it needs, like an id or a date, in context). ' +
      'It investigates and reports back a result, and may propose one follow-up action — you decide whether to actually take it.',
    // Read-tier: the specialist itself never writes anything — see module doc above.
    risk: 'read',
    idempotent: true,
    taintSource,
    args: z.object({
      instruction: z.string().min(1).max(1000),
      context: z.record(z.string(), z.unknown()).optional(),
    }),
    async handler(ctx, args) {
      // This tool's own inner loop budget (turns + close call), but never more than
      // what's actually left of the run's real deadline — ctx.deadlineAt, set by the
      // orchestrator. Without that cap this always granted itself a fresh ~95s on top
      // of however much of the run's 120s budget earlier steps had already spent,
      // which is exactly how a delegate.* call ended up running past the run's own
      // "exceeded its time budget" cutoff instead of inside it.
      const localBudget = Date.now() + INNER_MAX_TURNS * INNER_TURN_TIMEOUT_MS + INNER_CLOSE_TIMEOUT_MS;
      const deadlineAt = ctx.deadlineAt ? Math.min(localBudget, ctx.deadlineAt) : localBudget;
      // No tool call anywhere else in this engine logs its own args/result content (only
      // metadata — names, ids, counts) — keep that convention here too, since `instruction`
      // can echo text the model pulled from a document, call transcript, or OCR result.
      logger.info('agent.specialist.delegate', {
        runId: ctx.runId,
        userId: ctx.userId,
        specialist: specialistId,
        instructionLength: args.instruction.length,
      });
      const outcome = await runSpecialist(specialistId, ctx, args.instruction, args.context, deadlineAt);
      logger.info('agent.specialist.result', {
        runId: ctx.runId,
        specialist: specialistId,
        toolCalls: outcome.innerToolCalls.length,
        proposed: outcome.proposedAction?.tool ?? null,
        error: outcome.error ?? null,
      });
      return outcome;
    },
    summarize(result) {
      const calls = result.innerToolCalls?.length ?? 0;
      const proposal = result.proposedAction ? `; proposes calling ${result.proposedAction.tool}` : '';
      return `${spec.label} specialist: ${calls} tool call(s)${proposal}.`;
    },
  });
}

export function registerDelegateTools() {
  for (const id of Object.keys(SPECIALISTS)) registerDelegateTool(id);
}
