import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { listTools } from '../../../services/agent/registry.js';
import { registerAllTools } from '../../../services/agent/tools/index.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { documentsService } from '../../documents/services/documents.service.js';
import { subscriptionsService } from '../../subscriptions/services/subscriptions.service.js';
import {
  AgentApprovalRepository,
  AgentMessageRepository,
  AgentRunRepository,
  AgentStepRepository,
  AgentThreadRepository,
} from '../agent.repository.js';

const ACTIVE_RUN_STATUSES = ['queued', 'running', 'awaiting_approval'];

function assertAgentEnabled() {
  if (!env.AGENT_ENABLED) {
    throw new AppError(
      503,
      ERROR_CODES.SERVICE_UNAVAILABLE,
      'The agent is not enabled on this server. It requires MongoDB and Redis to be configured for durable pause/resume and crash recovery.'
    );
  }
}

/**
 * The client (chat composer's attachment picker) uploads a file via
 * /documents/upload in the same turn as the message, then sends us the
 * resulting documentId alongside it. Without this, the agent has no
 * structured signal that anything was attached — it would have to infer
 * one from the message text alone and guess at documents.list, which is
 * fragile and (per past incidents) prone to reaching for the unrelated
 * ocr.* tools instead when the message happens to mention "image"/"JPEG".
 * This resolves each id (skipping any that don't exist or aren't the
 * caller's — most likely a stale id from an earlier, cleared attachment)
 * and returns a short note to append to the run's internal goal, never to
 * the stored chat message itself, so the chat transcript stays exactly
 * what the user typed.
 */
async function buildAttachmentNote(userId, documentIds) {
  if (!documentIds?.length) return '';
  const infos = await Promise.all(documentIds.map((id) => documentsService.getBasicInfo(userId, id).catch(() => null)));
  const found = infos.filter(Boolean);
  if (!found.length) return '';
  const lines = found.map(
    (d) => `- documentId ${d.id}: "${d.name}" (${d.mimeType || 'unknown type'}), processing status: ${d.status}`
  );
  return (
    '\n\n[The user just attached the following via the chat composer\'s own upload — this went through ' +
    'the Documents pipeline, NOT ocr.*. Use documents.get_info/search/ask with the id(s) below; do not call ' +
    "ocr.list or conclude nothing was attached just because documents.list hasn't caught up yet:\n" +
    `${lines.join('\n')}]`
  );
}

function threadTitleFromMessage(message) {
  const oneLine = String(message).replace(/\s+/g, ' ').trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine || 'New conversation';
}

async function ownedThreadOrThrow(userId, threadId) {
  const thread = await AgentThreadRepository.findOne({ _id: threadId, userId });
  if (!thread) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Thread not found');
  return thread;
}

async function ownedRunOrThrow(userId, runId) {
  const run = await AgentRunRepository.findOne({ _id: runId, userId });
  if (!run) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Agent run not found');
  return run;
}

function sanitizeApproval(approval) {
  const effectivelyExpired = approval.status === 'pending' && new Date(approval.expiresAt).getTime() < Date.now();
  return { ...approval, status: effectivelyExpired ? 'expired' : approval.status };
}

export const agentService = {
  listTools() {
    registerAllTools();
    return listTools();
  },

  async createRun(userId, { message, threadId, mode, clientKey, autonomy, channel, documentIds }, requestId) {
    assertAgentEnabled();
    registerAllTools();

    if (clientKey) {
      const existing = await AgentRunRepository.findOne({ userId, clientKey });
      if (existing) {
        return { run: existing, created: false };
      }
    }

    await subscriptionsService.assertQuota(userId, 'agent_run');

    const activeCount = await AgentRunRepository.count({ userId, status: { $in: ACTIVE_RUN_STATUSES } });
    if (activeCount >= env.AGENT_MAX_CONCURRENT_RUNS) {
      throw new AppError(
        429,
        ERROR_CODES.RATE_LIMITED,
        `You already have ${activeCount} agent run(s) in progress (limit ${env.AGENT_MAX_CONCURRENT_RUNS}). Wait for one to finish, or cancel it, before starting another.`
      );
    }

    let thread;
    if (threadId) {
      thread = await ownedThreadOrThrow(userId, threadId);
    } else {
      thread = await AgentThreadRepository.create({ userId, title: threadTitleFromMessage(message) });
    }

    await AgentMessageRepository.create({ threadId: String(thread._id), userId, role: 'user', content: message });
    await AgentThreadRepository.updateOne(
      { _id: thread._id, userId },
      { messageCount: (thread.messageCount || 0) + 1, lastMessageAt: new Date() }
    );

    // The stored chat message above keeps exactly what the user typed; the attachment
    // note (if any) only goes into the run's internal goal, which is what's actually
    // fed to the planner/model — see buildAttachmentNote.
    const attachmentNote = await buildAttachmentNote(userId, documentIds);

    const run = await AgentRunRepository.create({
      userId,
      threadId: String(thread._id),
      goal: message + attachmentNote,
      status: 'queued',
      autonomy: autonomy || 'ask_sensitive',
      requestId: requestId ?? null,
      clientKey: clientKey ?? undefined,
      // Task 7: which surface this run came from — see whatsapp-bridge.service.js.
      // Everything else about the run (planning, tools, approvals) is identical
      // regardless of channel; this field only tells the worker where, if
      // anywhere outside the app, to deliver the outcome.
      channel: channel || 'app',
    });

    await enqueueJob(QUEUES.AGENT, 'process-agent-run', { runId: String(run._id) }, { jobId: `agent-run-${run._id}`, attempts: 1 });

    await auditService.record({ actorUserId: userId, action: 'agent.run.created', targetType: 'AgentRun', targetId: String(run._id), requestId });

    return { run, created: true, threadId: String(thread._id) };
  },

  async listRuns(userId, { status, cursor, limit }) {
    const filter = { userId };
    if (status) filter.status = status;
    const take = limit || 20;
    const skip = cursor ? Number(cursor) : 0;
    const runs = await AgentRunRepository.findMany(filter, { sort: { createdAt: -1 }, skip, limit: take + 1 });
    const hasMore = runs.length > take;
    const page = runs.slice(0, take);
    return { runs: page, nextCursor: hasMore ? String(skip + take) : null };
  },

  async getRun(userId, runId) {
    return ownedRunOrThrow(userId, runId);
  },

  async getRunSteps(userId, runId) {
    await ownedRunOrThrow(userId, runId);
    return AgentStepRepository.findMany({ runId }, { sort: { index: 1 } });
  },

  async cancelRun(userId, runId) {
    const run = await ownedRunOrThrow(userId, runId);
    if (!ACTIVE_RUN_STATUSES.includes(run.status)) {
      throw new AppError(409, ERROR_CODES.CONFLICT, `Run is already ${run.status} and cannot be cancelled.`);
    }
    const updated = await AgentRunRepository.updateOne(
      { _id: runId, userId },
      { status: 'cancelled', terminationReason: 'cancelled_by_user', finishedAt: new Date() }
    );
    await auditService.record({ actorUserId: userId, action: 'agent.run.cancelled', targetType: 'AgentRun', targetId: runId });
    return updated;
  },

  async retryRun(userId, runId) {
    assertAgentEnabled();
    const run = await ownedRunOrThrow(userId, runId);
    if (run.status !== 'failed') {
      throw new AppError(409, ERROR_CODES.CONFLICT, `Only a failed run can be retried (status is ${run.status}).`);
    }
    const activeCount = await AgentRunRepository.count({ userId, status: { $in: ACTIVE_RUN_STATUSES } });
    if (activeCount >= env.AGENT_MAX_CONCURRENT_RUNS) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, 'Too many agent runs in progress to retry this one right now.');
    }
    const updated = await AgentRunRepository.updateOne(
      { _id: runId, userId },
      { status: 'queued', error: null, terminationReason: null, finishedAt: null }
    );
    await enqueueJob(QUEUES.AGENT, 'process-agent-run', { runId }, { jobId: `agent-retry-${runId}-${Date.now()}`, attempts: 1 });
    await auditService.record({ actorUserId: userId, action: 'agent.run.retried', targetType: 'AgentRun', targetId: runId });
    return updated;
  },

  async listApprovals(userId, { status }) {
    const filter = { userId };
    if (status) filter.status = status;
    const approvals = await AgentApprovalRepository.findMany(filter, { sort: { createdAt: -1 }, limit: 100 });
    return approvals.map(sanitizeApproval);
  },

  async getApproval(userId, approvalId) {
    const approval = await AgentApprovalRepository.findOne({ _id: approvalId, userId });
    if (!approval) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Approval not found');
    return sanitizeApproval(approval);
  },

  async decideApproval(userId, approvalId, { decision, editedArgs, note }, requestId) {
    assertAgentEnabled();
    const approval = await AgentApprovalRepository.findOne({ _id: approvalId, userId });
    if (!approval) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Approval not found');

    const expired = new Date(approval.expiresAt).getTime() < Date.now();
    if (approval.status !== 'pending' || expired) {
      throw new AppError(409, ERROR_CODES.CONFLICT, `This approval is ${expired ? 'expired' : approval.status} and can no longer be decided.`);
    }

    const nextStatus = decision === 'approve' ? 'approved' : 'rejected';
    const updated = await AgentApprovalRepository.updateOne(
      { _id: approvalId, userId },
      {
        status: nextStatus,
        decidedAt: new Date(),
        note: note ?? null,
        ...(decision === 'approve' && editedArgs ? { editedArgs } : {}),
      }
    );

    await enqueueJob(
      QUEUES.AGENT,
      'process-agent-run',
      { runId: approval.runId },
      { jobId: `agent-resume-${approval.runId}-${Date.now()}`, attempts: 1 }
    );

    await auditService.record({
      actorUserId: userId,
      action: decision === 'approve' ? 'agent.approval.approved' : 'agent.approval.rejected',
      targetType: 'AgentApproval',
      targetId: approvalId,
      requestId,
    });

    return sanitizeApproval(updated);
  },

  async listThreads(userId) {
    return AgentThreadRepository.findMany({ userId }, { sort: { lastMessageAt: -1 }, limit: 100 });
  },

  async getThread(userId, threadId) {
    const thread = await ownedThreadOrThrow(userId, threadId);
    const messages = await AgentMessageRepository.findMany({ threadId, userId }, { sort: { createdAt: 1 }, limit: 500 });
    return { thread, messages };
  },

  async renameThread(userId, threadId, title) {
    await ownedThreadOrThrow(userId, threadId);
    return AgentThreadRepository.updateOne({ _id: threadId, userId }, { title });
  },

  async deleteThread(userId, threadId) {
    await ownedThreadOrThrow(userId, threadId);
    await AgentMessageRepository.deleteMany({ threadId, userId });
    await AgentThreadRepository.deleteOne({ _id: threadId, userId });
    return { deleted: true, threadId };
  },
};
