import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { SOCKET_EVENTS } from '../../constants/events.js';
import {
  AgentApprovalRepository,
  AgentMessageRepository,
  AgentRunRepository,
  AgentStepRepository,
  AgentThreadRepository,
} from '../../modules/agent/agent.repository.js';
import { emitToUser } from '../../sockets/events.js';
import { logger } from '../../utils/logger.js';
import { aiGateway } from '../ai/ai.gateway.js';
import { buildInitialContents, buildSystemInstruction, getToolDeclarations } from './context.js';
import { planGoal } from './planner.js';
import { DEFAULT_WRITE_CAP_PER_RUN, requiresApproval } from './policy.js';
import { formatToolResultForModel } from './prompts.js';
import { getTool, validateToolCall } from './registry.js';
import { checkFinalAnswerGrounded, normalizeVerifyResult } from './verifier.js';

const MAX_GROUNDING_CORRECTIONS = 1;

function hashArgs(args) {
  return crypto.createHash('sha256').update(JSON.stringify(args ?? {})).digest('hex');
}

function truncate(text, n = 4000) {
  const s = String(text ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** Caps how much a step/approval row stores of a value that ultimately came from the
 *  model or a tool result — logs and step rows must never hold unbounded payloads
 *  (section 9.10). Does not touch what is sent to the model, only what is persisted. */
function capForStorage(value, maxChars = 8000) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    return { truncated: true, preview: String(value).slice(0, maxChars) };
  }
  if (!json || json.length <= maxChars) return value;
  return { truncated: true, preview: json.slice(0, maxChars) };
}

async function heartbeat(runId) {
  await AgentRunRepository.updateOne({ _id: runId }, { heartbeatAt: new Date() });
}

async function finalizeRun(run, { status, finalAnswer, terminationReason, error, tokensUsed }) {
  await AgentRunRepository.updateOne(
    { _id: String(run._id) },
    {
      status,
      finalAnswer: finalAnswer ?? null,
      terminationReason: terminationReason ?? null,
      error: error ?? null,
      finishedAt: new Date(),
      ...(Number.isFinite(tokensUsed) ? { tokensUsed } : {}),
    }
  );
  if (finalAnswer) {
    await AgentMessageRepository.create({
      threadId: String(run.threadId),
      userId: String(run.userId),
      runId: String(run._id),
      role: 'assistant',
      content: finalAnswer,
    });
  }
  const event = status === 'completed' ? SOCKET_EVENTS.AGENT_RUN_COMPLETED : SOCKET_EVENTS.AGENT_RUN_FAILED;
  emitToUser(String(run.userId), event, { runId: String(run._id), status, terminationReason, error });
}

/** Rebuilds the model-facing contents array from the thread history plus every completed
 *  step of this run. Nothing about the live conversation is held in memory between worker
 *  invocations — a resume after approval, or after a restart, reconstructs this from the
 *  database, which is also what makes recovery possible. */
async function rebuildContents(thread, run, steps) {
  const contents = await buildInitialContents(thread, run.goal);
  for (const step of steps) {
    if (step.type !== 'tool_call') continue;
    if (step.status === 'running' || step.status === 'pending') continue; // handled by caller before this is reached
    contents.push({ role: 'model', parts: [{ functionCall: { name: step.toolName, args: step.args ?? {} } }] });
    const tool = getTool(step.toolName);
    const payload =
      step.status === 'succeeded'
        ? formatToolResultForModel(step.toolName, Boolean(tool?.taintSource), step.resultPayload ?? step.resultSummary)
        : JSON.stringify({ error: step.error || step.resultSummary || 'This step did not complete.' });
    contents.push({
      role: 'function',
      parts: [{ functionResponse: { name: step.toolName, response: { content: payload } } }],
    });
  }
  return contents;
}

function computeTaint(steps) {
  return steps.some((s) => s.type === 'tool_call' && s.status === 'succeeded' && getTool(s.toolName)?.taintSource);
}

function computeWriteCount(steps) {
  return steps.filter((s) => s.type === 'tool_call' && s.status === 'succeeded' && s.risk === 'write').length;
}

/**
 * Executes one already-approved (or auto-approved) tool call: claims the step row,
 * runs the handler, runs its verify() post-condition, records the outcome. Never
 * throws — a tool failure is recorded on the step and fed back to the model as data,
 * not raised to the caller, so one bad call does not crash the run.
 */
async function executeStep({ run, index, tool, args, requestId }) {
  const stepKey = `${run._id}:${index}`;
  const argsHash = hashArgs(args);
  let step = await AgentStepRepository.create({
    runId: String(run._id),
    userId: String(run.userId),
    index,
    stepKey,
    type: 'tool_call',
    toolName: tool.name,
    risk: tool.risk,
    args: capForStorage(args),
    argsHash,
    status: 'running',
  });

  const ctx = { userId: String(run.userId), runId: String(run._id), requestId, stepIndex: index };
  const start = Date.now();
  try {
    const result = await tool.handler(ctx, args);
    const verdict = await normalizeVerifyResult(tool, ctx, args, result);
    const status = verdict.ok ? 'succeeded' : 'failed_verification';
    step = await AgentStepRepository.updateOne(
      { _id: step._id },
      {
        status,
        resultSummary: truncate(status === 'succeeded' ? tool.summarize(result) : `Verification failed: ${verdict.note || ''}`),
        resultPayload: capForStorage(result),
        latencyMs: Date.now() - start,
        error: status === 'failed_verification' ? verdict.note || 'Post-condition check failed.' : null,
      }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    step = await AgentStepRepository.updateOne(
      { _id: step._id },
      { status: 'failed', error: message, latencyMs: Date.now() - start }
    );
  }
  return step;
}

/** Main entry point: processes a run from its current state until it pauses (approval),
 *  finishes (completed/failed), or the job otherwise ends. Safe to call again for the
 *  same run (e.g. after an approval decision, or on crash recovery) — state is always
 *  reloaded from the database, never assumed from a prior in-memory call. */
export async function processRun(runId) {
  let run = await AgentRunRepository.findOne({ _id: runId });
  if (!run) {
    logger.warn('Agent worker got a job for a run that no longer exists', { runId });
    return;
  }
  if (['completed', 'failed', 'cancelled', 'expired'].includes(run.status)) return;

  if (run.status === 'queued') {
    run = await AgentRunRepository.updateOne({ _id: runId }, { status: 'running', startedAt: new Date(), heartbeatAt: new Date() });
    emitToUser(String(run.userId), SOCKET_EVENTS.AGENT_RUN_STARTED, { runId: String(run._id), threadId: String(run.threadId) });
  } else if (run.status === 'awaiting_approval') {
    run = await AgentRunRepository.updateOne({ _id: runId }, { status: 'running', heartbeatAt: new Date() });
  } else {
    run = await AgentRunRepository.updateOne({ _id: runId }, { heartbeatAt: new Date() }) ?? run;
  }

  const thread = await AgentThreadRepository.findOne({ _id: String(run.threadId), userId: String(run.userId) });
  if (!thread) {
    await finalizeRun(run, { status: 'failed', terminationReason: 'thread_missing', error: 'Conversation thread not found.' });
    return;
  }

  let steps = await AgentStepRepository.findMany({ runId: String(run._id) }, { sort: { index: 1 } });

  // Resolve any step this run left dangling in 'running' (a crash mid-step, found by
  // recovery before this job was enqueued) before doing anything else.
  const dangling = steps.find((s) => s.status === 'running');
  if (dangling) {
    const tool = getTool(dangling.toolName);
    const danglingCtx = { userId: String(run.userId), runId: String(run._id), stepIndex: dangling.index };

    if (tool && (dangling.risk === 'read' || tool.idempotent)) {
      // Safe to just re-run: a read has no side effect, and an idempotent write's side
      // effect is unchanged by running it again (report section 4.8: "read tools are re-run").
      try {
        const result = await tool.handler(danglingCtx, dangling.args ?? {});
        const verdict = await normalizeVerifyResult(tool, danglingCtx, dangling.args ?? {}, result);
        await AgentStepRepository.updateOne(
          { _id: dangling._id },
          {
            status: verdict.ok ? 'succeeded' : 'failed_verification',
            resultSummary: truncate(verdict.ok ? tool.summarize(result) : `Verification failed: ${verdict.note || ''}`),
            resultPayload: capForStorage(result),
            error: verdict.ok ? null : verdict.note || 'Post-condition check failed.',
          }
        );
      } catch (err) {
        await AgentStepRepository.updateOne(
          { _id: dangling._id },
          { status: 'failed', error: err instanceof Error ? err.message : String(err) }
        );
      }
    } else if (tool?.verify) {
      // Not safe to blindly re-run (a non-idempotent write/sensitive step) — check whether
      // the effect already happened before deciding anything.
      const verdict = await normalizeVerifyResult(tool, danglingCtx, dangling.args, dangling.resultPayload);
      await AgentStepRepository.updateOne(
        { _id: dangling._id },
        verdict.ok
          ? { status: 'succeeded', resultSummary: truncate(tool.summarize(dangling.resultPayload ?? {})) }
          : { status: 'outcome_unknown', error: 'Interrupted mid-execution; effect could not be confirmed.' }
      );
    } else {
      await AgentStepRepository.updateOne({ _id: dangling._id }, { status: 'outcome_unknown', error: 'Interrupted mid-execution; effect could not be confirmed and cannot be auto-verified.' });
    }
    steps = await AgentStepRepository.findMany({ runId: String(run._id) }, { sort: { index: 1 } });
    const resolved = steps.find((s) => String(s._id) === String(dangling._id));
    if (resolved?.status === 'outcome_unknown') {
      await finalizeRun(run, {
        status: 'failed',
        terminationReason: 'outcome_unknown',
        error: 'A step was interrupted and its effect could not be confirmed. Check `GET /runs/:id/steps` and use `POST /runs/:id/retry` once resolved manually if needed.',
      });
      return;
    }
  }

  // Resolve a pending approval step if one was just decided.
  const pendingApprovalStep = steps.find((s) => s.status === 'pending');
  if (pendingApprovalStep) {
    const approval = await AgentApprovalRepository.findOne({ stepId: String(pendingApprovalStep._id), userId: String(run.userId) });
    if (!approval || approval.status === 'pending') {
      // Still waiting — should not normally be re-enqueued in this state, but bail safely.
      await AgentRunRepository.updateOne({ _id: runId }, { status: 'awaiting_approval' });
      return;
    }
    if (approval.status === 'rejected') {
      await AgentStepRepository.updateOne({ _id: pendingApprovalStep._id }, { status: 'skipped', error: 'Rejected by user.' });
    } else if (approval.status === 'approved') {
      const tool = getTool(pendingApprovalStep.toolName);
      // Edited args are re-validated through the tool's own zod schema exactly like any
      // other model-proposed args — an approval never grants an argument shape the
      // registry wouldn't otherwise accept, editing included.
      const revalidated = tool
        ? validateToolCall(tool.name, approval.editedArgs ?? pendingApprovalStep.args)
        : { ok: false, error: 'Tool is no longer registered.' };

      if (!revalidated.ok) {
        await AgentStepRepository.updateOne({ _id: pendingApprovalStep._id }, { status: 'failed', error: revalidated.error });
      } else {
        const effectiveArgs = revalidated.args;
        await AgentStepRepository.updateOne({ _id: pendingApprovalStep._id }, { status: 'running', args: capForStorage(effectiveArgs) });
        const ctx = { userId: String(run.userId), runId: String(run._id), stepIndex: pendingApprovalStep.index };
        try {
          const result = await tool.handler(ctx, effectiveArgs);
          const verdict = await normalizeVerifyResult(tool, ctx, effectiveArgs, result);
          await AgentStepRepository.updateOne(
            { _id: pendingApprovalStep._id },
            {
              status: verdict.ok ? 'succeeded' : 'failed_verification',
              resultSummary: truncate(verdict.ok ? tool.summarize(result) : `Verification failed: ${verdict.note || ''}`),
              resultPayload: capForStorage(result),
              error: verdict.ok ? null : verdict.note || 'Post-condition check failed.',
            }
          );
        } catch (err) {
          await AgentStepRepository.updateOne(
            { _id: pendingApprovalStep._id },
            { status: 'failed', error: err instanceof Error ? err.message : String(err) }
          );
        }
      }
    } else {
      // expired
      await AgentStepRepository.updateOne({ _id: pendingApprovalStep._id }, { status: 'skipped', error: 'Approval expired.' });
    }
    steps = await AgentStepRepository.findMany({ runId: String(run._id) }, { sort: { index: 1 } });
  }

  // Conditional planning — only on the very first invocation of a run.
  if (steps.length === 0) {
    const plan = await planGoal(run.goal, { userId: String(run.userId), runId: String(run._id) });
    run = (await AgentRunRepository.updateOne({ _id: runId }, { plan })) ?? run;
    const planStep = await AgentStepRepository.create({
      runId: String(run._id),
      userId: String(run.userId),
      index: 0,
      stepKey: `${run._id}:0`,
      type: 'plan',
      status: 'succeeded',
      resultSummary: plan.multiStep ? `Plan: ${plan.steps.length} step(s).` : 'Single-step request; no formal plan needed.',
    });
    steps = [planStep];
  }

  let tainted = computeTaint(steps);
  let writeCount = computeWriteCount(steps);
  let toolCallCount = steps.filter((s) => s.type === 'tool_call').length;
  let nextIndex = steps.length > 0 ? Math.max(...steps.map((s) => s.index)) + 1 : 1;
  let tokensUsed = Number(run.tokensUsed) || 0;
  let groundingCorrections = 0;

  const deadlineAt = run.startedAt ? new Date(run.startedAt).getTime() + env.AGENT_RUN_TIMEOUT_MS : Date.now() + env.AGENT_RUN_TIMEOUT_MS;

  for (;;) {
    if (Date.now() > deadlineAt) {
      await finalizeRun(run, { status: 'failed', terminationReason: 'timeout', error: 'The run exceeded its time budget.', tokensUsed });
      return;
    }
    if (toolCallCount >= env.AGENT_MAX_TOOL_CALLS || nextIndex > env.AGENT_MAX_STEPS) {
      const closing = await aiGateway.generateWithTools(
        {
          contents: [
            ...(await rebuildContents(thread, run, steps)),
            { role: 'user', parts: [{ text: 'You have reached the step limit. Give your final answer now, using only what you have already found; do not call any more tools.' }] },
          ],
          tools: [],
          systemInstruction: buildSystemInstruction(),
        },
        { userId: String(run.userId), runId: String(run._id), operation: 'agent.turn.close_out' }
      );
      tokensUsed += closing.estimatedTokens || 0;
      await finalizeRun(run, {
        status: 'completed',
        finalAnswer: closing.text || 'I was not able to finish within the step limit for this run.',
        terminationReason: 'max_steps',
        tokensUsed,
      });
      return;
    }

    await heartbeat(String(run._id));
    const contents = await rebuildContents(thread, run, steps);
    const remainingMs = Math.max(1000, deadlineAt - Date.now());

    let turn;
    try {
      turn = await aiGateway.generateWithTools(
        { contents, tools: getToolDeclarations(), systemInstruction: buildSystemInstruction() },
        { userId: String(run.userId), runId: String(run._id), operation: 'agent.turn', timeoutMs: Math.min(remainingMs, 30_000) }
      );
    } catch (err) {
      await finalizeRun(run, {
        status: 'failed',
        terminationReason: 'model_error',
        error: err instanceof Error ? err.message : String(err),
        tokensUsed,
      });
      return;
    }
    tokensUsed += turn.estimatedTokens || 0;

    if (!turn.functionCalls || turn.functionCalls.length === 0) {
      const grounded = checkFinalAnswerGrounded(turn.text, steps);
      if (!grounded.ok && groundingCorrections < MAX_GROUNDING_CORRECTIONS) {
        groundingCorrections += 1;
        const correctionStep = await AgentStepRepository.create({
          runId: String(run._id),
          userId: String(run.userId),
          index: nextIndex,
          stepKey: `${run._id}:${nextIndex}`,
          type: 'final',
          status: 'failed_verification',
          resultSummary: truncate(turn.text),
          error: grounded.note,
        });
        nextIndex += 1;
        steps = [...steps, correctionStep];
        continue; // one corrective retry — rebuildContents will include the failed attempt as context next loop
      }
      const finalStatus = grounded.ok ? 'succeeded' : 'failed_verification';
      await AgentStepRepository.create({
        runId: String(run._id),
        userId: String(run.userId),
        index: nextIndex,
        stepKey: `${run._id}:${nextIndex}`,
        type: 'final',
        status: finalStatus,
        resultSummary: truncate(turn.text),
        error: grounded.ok ? null : grounded.note,
      });
      await finalizeRun(run, {
        status: 'completed',
        finalAnswer: grounded.ok
          ? turn.text
          : 'I was not able to confirm that every action in my answer actually completed successfully this run. Please check the run\'s step log before relying on it.',
        terminationReason: grounded.ok ? 'final_answer' : 'failed_verification',
        tokensUsed,
      });
      return;
    }

    for (const fc of turn.functionCalls) {
      if (toolCallCount >= env.AGENT_MAX_TOOL_CALLS || nextIndex > env.AGENT_MAX_STEPS) break;
      const validation = validateToolCall(fc.name, fc.args);
      const index = nextIndex;
      nextIndex += 1;

      if (!validation.ok) {
        const step = await AgentStepRepository.create({
          runId: String(run._id),
          userId: String(run.userId),
          index,
          stepKey: `${run._id}:${index}`,
          type: 'tool_call',
          toolName: fc.name,
          args: fc.args ?? {},
          status: 'failed',
          error: validation.error,
        });
        steps = [...steps, step];
        continue;
      }

      const { tool, args } = validation;
      toolCallCount += 1;
      const decision = requiresApproval({ risk: tool.risk, autonomy: run.autonomy, tainted, writeCountThisRun: writeCount, writeCap: DEFAULT_WRITE_CAP_PER_RUN });

      if (decision.approval) {
        const argsHash = hashArgs(args);
        const pendingStep = await AgentStepRepository.create({
          runId: String(run._id),
          userId: String(run.userId),
          index,
          stepKey: `${run._id}:${index}`,
          type: 'tool_call',
          toolName: tool.name,
          risk: tool.risk,
          args: capForStorage(args),
          argsHash,
          status: 'pending',
          resultSummary: decision.reason,
        });
        const expiresAt = new Date(Date.now() + env.AGENT_APPROVAL_TTL_HOURS * 60 * 60 * 1000);
        const approval = await AgentApprovalRepository.create({
          userId: String(run.userId),
          runId: String(run._id),
          stepId: String(pendingStep._id),
          toolName: tool.name,
          args: capForStorage(args),
          argsHash,
          summary: decision.reason,
          risk: tool.risk,
          status: 'pending',
          expiresAt,
          purgeAt: new Date(expiresAt.getTime() + 24 * 60 * 60 * 1000),
        });
        await AgentRunRepository.updateOne({ _id: runId }, { status: 'awaiting_approval', tokensUsed });
        emitToUser(String(run.userId), SOCKET_EVENTS.AGENT_APPROVAL_REQUIRED, {
          runId: String(run._id),
          approvalId: String(approval._id),
          toolName: tool.name,
          summary: decision.reason,
          args,
          expiresAt: approval.expiresAt,
        });
        return; // end the job here; a decision resumes it via a new job
      }

      const executed = await executeStep({ run, index, tool, args, requestId: run.requestId });
      steps = [...steps, executed];
      if (executed.status === 'succeeded' && tool.risk === 'write') writeCount += 1;
      if (executed.status === 'succeeded' && tool.taintSource) tainted = true;
      await AgentRunRepository.updateOne({ _id: runId }, { stepCount: steps.length, tokensUsed });
    }
  }
}
