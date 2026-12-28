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
import { UserRepository } from '../../modules/auth/auth.repository.js';
import { emitToUser } from '../../sockets/events.js';
import { logger } from '../../utils/logger.js';
import { aiGateway } from '../ai/ai.gateway.js';
import { buildInitialContents, buildSystemInstruction, getToolDeclarations } from './context.js';
import { planGoal } from './planner.js';
import { DEFAULT_WRITE_CAP_PER_RUN, requiresApproval } from './policy.js';
import { formatToolResultForModel } from './prompts.js';
import { getTool, validateToolCall } from './registry.js';
import { checkFinalAnswerGrounded, normalizeVerifyResult } from './verifier.js';
import { findDuplicateStep } from './dedup.js';
import { isUsersOwnRecipient } from './recipient.js';
import { specialistForTool } from './specialists.js';
import { withTimeout } from '../../utils/async.js';

const MODEL_TURN_TIMEOUT_MS = 55_000;

const MAX_GROUNDING_CORRECTIONS = 1;
// A single tool call (direct or via delegate.*) is never allowed to run longer than
// this, even when the run's overall time budget has plenty left — without this a slow
// RAG/OCR call could silently run for minutes with nothing in the loop above it ever
// noticing until the NEXT turn starts (the deadline was only ever checked between
// turns, never around the call itself). Separately, it is also capped by whatever is
// actually left of the run's own deadline, so it can't make a near-exhausted run
// overshoot either.
const TOOL_CALL_TIMEOUT_MS = 60_000;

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

/** Task 5: observational only, never blocks the run (the plan is advisory — the model
 *  is free to take a shorter or different path than it sketched). Logs when a specialist
 *  the plan named never actually ran a step, so a developer can tell whether the plan
 *  and the execution habitually disagree, without that disagreement failing anyone's run. */
function logSpecialistPlanCoverage(run, steps) {
  const planned = new Set((run.plan?.steps || []).map((s) => s?.specialist).filter(Boolean));
  if (planned.size === 0) return;
  const executed = new Set(steps.filter((s) => s.type === 'tool_call' && s.specialistId).map((s) => s.specialistId));
  const missing = [...planned].filter((id) => !executed.has(id));
  if (missing.length > 0) {
    logger.info('agent.specialist.plan_coverage', { runId: String(run._id), planned: [...planned], executed: [...executed], missing });
  }
}

/**
 * Every call site below that ends a run without a `finalAnswer` (thread
 * missing, an interrupted step whose effect couldn't be confirmed, a
 * timeout, or the model call itself erroring out) used to leave the chat
 * thread with nothing at all — the run's failure and its real error were
 * only ever visible on the Task history screen (AgentRun/AgentStep
 * records), which reads independently of the chat thread. From the Chat
 * tab it looked like the message had vanished with no explanation. This
 * gives every non-completed run a short, honest stand-in reply so the
 * person sees *something* in chat, and points them at Task history's
 * execution details (which still carry the full `error` text) for the
 * specifics, rather than repeating a raw provider error in the thread.
 */
function defaultFailureMessage(terminationReason, error) {
  switch (terminationReason) {
    case 'timeout':
      return "This took longer than I'm allowed to run and had to stop partway through. You can try again — maybe with a narrower request — or check this run's execution details for what it had already done.";
    case 'thread_missing':
      return "I lost track of this conversation and couldn't continue. Please send your message again.";
    case 'outcome_unknown':
      return "Something was interrupted partway through, and I couldn't confirm whether it actually finished. Check this run's execution details before trying again, in case it already happened.";
    case 'model_error':
      return "I ran into a problem partway through and couldn't finish answering. You can try again, or check this run's execution details for what went wrong.";
    default:
      return `I wasn't able to finish this.${error ? ` (${error})` : ''} Check this run's execution details for what happened.`;
  }
}

async function finalizeRun(run, { status, finalAnswer, terminationReason, error, tokensUsed, steps }) {
  if (steps) logSpecialistPlanCoverage(run, steps);
  const effectiveFinalAnswer = finalAnswer ?? (status !== 'completed' ? defaultFailureMessage(terminationReason, error) : null);
  await AgentRunRepository.updateOne(
    { _id: String(run._id) },
    {
      status,
      finalAnswer: effectiveFinalAnswer,
      terminationReason: terminationReason ?? null,
      error: error ?? null,
      finishedAt: new Date(),
      ...(Number.isFinite(tokensUsed) ? { tokensUsed } : {}),
    }
  );
  if (effectiveFinalAnswer) {
    await AgentMessageRepository.create({
      threadId: String(run.threadId),
      userId: String(run.userId),
      runId: String(run._id),
      role: 'assistant',
      content: effectiveFinalAnswer,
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
  return steps.filter((s) => s.type === 'tool_call' && s.status === 'succeeded' && (s.risk === 'write' || getTool(s.toolName)?.direct)).length;
}

/** Task 5: how many tool calls each specialist has already made this run, recomputed
 *  from persisted steps every invocation — same pattern as computeTaint/computeWriteCount
 *  above, so it is correct across a resume after approval or a crash recovery, not just
 *  within one in-memory loop. Counts every attempted call (including one later found to
 *  be a duplicate or over the cap) so the cap itself cannot be bypassed by retrying. */
function computeSpecialistCallCounts(steps) {
  const counts = {};
  for (const s of steps) {
    if (s.type !== 'tool_call' || !s.specialistId) continue;
    counts[s.specialistId] = (counts[s.specialistId] || 0) + 1;
  }
  return counts;
}

/**
 * Executes one already-approved (or auto-approved) tool call: claims the step row,
 * runs the handler, runs its verify() post-condition, records the outcome. Never
 * throws — a tool failure is recorded on the step and fed back to the model as data,
 * not raised to the caller, so one bad call does not crash the run.
 */
async function executeStep({ run, index, tool, args, requestId, specialistId, deadlineAt, userTimezone }) {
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
    specialistId: specialistId ?? null,
    status: 'running',
  });

  const ctx = { userId: String(run.userId), runId: String(run._id), requestId, stepIndex: index, deadlineAt, userTimezone };
  const start = Date.now();
  try {
    const callBudget = deadlineAt
      ? Math.min(TOOL_CALL_TIMEOUT_MS, Math.max(1000, deadlineAt - Date.now()))
      : TOOL_CALL_TIMEOUT_MS;
    const result = await withTimeout(tool.handler(ctx, args), callBudget, `Tool "${tool.name}" took too long and was abandoned.`);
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

  // Fetched once per run and threaded into every buildSystemInstruction() call below —
  // see currentDateTimePrompt() in prompts.js for why the model needs this at all.
  const runUser = await UserRepository.findOne({ _id: String(run.userId) });
  const userTimezone = runUser?.timezone;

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
    const earlier = (await buildInitialContents(thread, run.goal)).slice(-5, -1)
      .map((c) => c.role + ': ' + (c.parts || []).map((p) => p.text || '').join(' ').slice(0, 400)).join('\n');
    const plan = await planGoal(run.goal, { earlier, userId: String(run.userId), runId: String(run._id) });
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
  // Task 5 (multi-agent coordination): per-specialist call budget, dedup, and decision
  // logging. Recomputed from persisted steps, same as the counters above.
  let specialistCallCounts = computeSpecialistCallCounts(steps);

  const deadlineAt = run.startedAt ? new Date(run.startedAt).getTime() + env.AGENT_RUN_TIMEOUT_MS : Date.now() + env.AGENT_RUN_TIMEOUT_MS;

  let timeoutRetries = 0;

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
          systemInstruction: buildSystemInstruction({ plan: run.plan, timezone: userTimezone }),
        },
        { userId: String(run.userId), runId: String(run._id), operation: 'agent.turn.close_out' }
      );
      tokensUsed += closing.estimatedTokens || 0;
      await finalizeRun(run, {
        status: 'completed',
        finalAnswer: closing.text || 'I was not able to finish within the step limit for this run.',
        terminationReason: 'max_steps',
        tokensUsed,
        steps,
      });
      return;
    }

    await heartbeat(String(run._id));
    const contents = await rebuildContents(thread, run, steps);
    const remainingMs = Math.max(1000, deadlineAt - Date.now());

    let turn;
    try {
      turn = await aiGateway.generateWithTools(
        { contents, tools: getToolDeclarations(), systemInstruction: buildSystemInstruction({ plan: run.plan, timezone: userTimezone }) },
        {
          userId: String(run.userId),
          runId: String(run._id),
          operation: 'agent.turn',
          timeoutMs: Math.min(remainingMs, MODEL_TURN_TIMEOUT_MS),
          // Each step is its own model call, so long deliberation is paid for several times per task.
          thinkingLevel: 'LOW',
        }
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      // A slow reply is usually a one-off. Nothing has been executed yet in this turn,
      // so asking again is safe.
      if (/timed out/i.test(errorMessage) && timeoutRetries < 1 && deadlineAt - Date.now() > 5000) {
        timeoutRetries += 1;
        logger.warn('Model turn timed out, asking again', { runId: String(run._id) });
        continue;
      }
      // This used to only be stored on the AgentRun document (readable via
      // scripts/inspect-last-run.js or the Task history screen) and never
      // printed to the process logs — invisible to anyone without shell
      // access to the DB. Log it too so it shows up in Render's log stream.
      logger.error('Agent turn failed with a model error', {
        runId: String(run._id),
        userId: String(run.userId),
        error: errorMessage,
      });
      await finalizeRun(run, {
        status: 'failed',
        terminationReason: 'model_error',
        error: errorMessage,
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
        steps,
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
      const specialistId = specialistForTool(tool.name);
      const argsHashForDedup = hashArgs(args);

      // Task 5: decide which specialist this call belongs to, and log that decision —
      // deterministic, from the registry, never from anything the model said.
      if (specialistId) {
        logger.info('agent.specialist.decision', { runId: String(run._id), stepIndex: index, specialist: specialistId, tool: tool.name });
      }

      // Task 5: avoid duplicate task execution — the same (tool, args) pair already
      // succeeded once in this run, so reuse that outcome instead of doing the work
      // (or asking for approval) again.
      const duplicate = findDuplicateStep(steps, tool.name, argsHashForDedup);
      if (duplicate) {
        const reused = await AgentStepRepository.create({
          runId: String(run._id),
          userId: String(run.userId),
          index,
          stepKey: `${run._id}:${index}`,
          type: 'tool_call',
          toolName: tool.name,
          risk: tool.risk,
          args: capForStorage(args),
          argsHash: argsHashForDedup,
          specialistId,
          status: 'succeeded',
          resultSummary: `(duplicate call — reusing the result of step ${duplicate.index})`,
          resultPayload: duplicate.resultPayload,
          dedupedFrom: duplicate._id,
          latencyMs: 0,
        });
        steps = [...steps, reused];
        specialistCallCounts[specialistId] = (specialistCallCounts[specialistId] || 0) + 1;
        logger.info('agent.specialist.dedup', { runId: String(run._id), tool: tool.name, reusedStepIndex: duplicate.index });
        continue;
      }

      // Task 5: per-specialist execution limit, independent of the run's global cap —
      // one specialist being chatty should not silently eat the whole run's budget.
      if (specialistId && (specialistCallCounts[specialistId] || 0) >= env.AGENT_MAX_CALLS_PER_SPECIALIST) {
        const capped = await AgentStepRepository.create({
          runId: String(run._id),
          userId: String(run.userId),
          index,
          stepKey: `${run._id}:${index}`,
          type: 'tool_call',
          toolName: tool.name,
          risk: tool.risk,
          args: capForStorage(args),
          argsHash: argsHashForDedup,
          specialistId,
          status: 'failed',
          error: `The ${specialistId} specialist has reached its call limit for this run (${env.AGENT_MAX_CALLS_PER_SPECIALIST}).`,
        });
        steps = [...steps, capped];
        specialistCallCounts[specialistId] = (specialistCallCounts[specialistId] || 0) + 1;
        logger.warn('agent.specialist.limit_reached', { runId: String(run._id), specialist: specialistId, limit: env.AGENT_MAX_CALLS_PER_SPECIALIST });
        continue;
      }

      const knownRecipient = tainted && tool.direct && (await isUsersOwnRecipient(String(run.userId), run.goal, args));
      const decision = requiresApproval({ risk: tool.risk, autonomy: run.autonomy, tainted, writeCountThisRun: writeCount, writeCap: DEFAULT_WRITE_CAP_PER_RUN, direct: tool.direct, knownRecipient });

      if (decision.blocked) {
        const held = await AgentStepRepository.create({
          runId: String(run._id),
          userId: String(run.userId),
          index,
          stepKey: `${run._id}:${index}`,
          type: 'tool_call',
          toolName: tool.name,
          risk: tool.risk,
          args: capForStorage(args),
          argsHash: argsHashForDedup,
          specialistId,
          status: 'failed',
          error: decision.reason,
        });
        steps = [...steps, held];
        if (specialistId) specialistCallCounts[specialistId] = (specialistCallCounts[specialistId] || 0) + 1;
        await AgentRunRepository.updateOne({ _id: runId }, { stepCount: steps.length, tokensUsed });
        continue;
      }

      if (decision.approval) {
        const argsHash = argsHashForDedup;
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
          specialistId,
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
          specialistId,
          summary: decision.reason,
          risk: tool.risk,
          status: 'pending',
          expiresAt,
          purgeAt: new Date(expiresAt.getTime() + 24 * 60 * 60 * 1000),
        });
        if (specialistId) specialistCallCounts[specialistId] = (specialistCallCounts[specialistId] || 0) + 1;
        await AgentRunRepository.updateOne({ _id: runId }, { status: 'awaiting_approval', tokensUsed });
        emitToUser(String(run.userId), SOCKET_EVENTS.AGENT_APPROVAL_REQUIRED, {
          runId: String(run._id),
          approvalId: String(approval._id),
          toolName: tool.name,
          specialist: specialistId,
          summary: decision.reason,
          args,
          expiresAt: approval.expiresAt,
        });
        return; // end the job here; a decision resumes it via a new job
      }

      const executed = await executeStep({ run, index, tool, args, requestId: run.requestId, specialistId, deadlineAt, userTimezone });
      steps = [...steps, executed];
      if (specialistId) specialistCallCounts[specialistId] = (specialistCallCounts[specialistId] || 0) + 1;
      if (executed.status === 'succeeded' && (tool.risk === 'write' || tool.direct)) writeCount += 1;
      if (executed.status === 'succeeded' && tool.taintSource) tainted = true;
      await AgentRunRepository.updateOne({ _id: runId }, { stepCount: steps.length, tokensUsed });
      emitToUser(String(run.userId), SOCKET_EVENTS.AGENT_STEP, {
        runId: String(run._id),
        stepIndex: executed.index,
        toolName: executed.toolName,
        specialist: specialistId,
        status: executed.status,
      });
    }
  }
}
