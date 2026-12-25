/**
 * Task 7: WhatsApp as a channel for the SAME Agent Orchestrator used in-app —
 * not a separate chatbot. This module only ever translates at the edges:
 *
 *   inbound WhatsApp message  -> agentService.createRun / decideApproval
 *   a run's own status change -> an outbound WhatsApp message
 *
 * It never plans, calls a tool, or talks to the model itself — all of that
 * stays exactly as it is for in-app runs. The only engine-side change this
 * required was tagging a run with `channel: 'whatsapp'` (agent.service.js),
 * so the worker knows where, if anywhere outside the app, to deliver the
 * outcome (see deliverRunOutcome and workers/agent.worker.js).
 */
import { env } from '../../../config/env.js';
import { QUEUES } from '../../constants/events.js';
import { agentService } from '../../modules/agent/services/agent.service.js';
import { AgentApprovalRepository, AgentRunRepository } from '../../modules/agent/agent.repository.js';
import { documentsService } from '../../modules/documents/services/documents.service.js';
import { whatsappLinkService } from '../../modules/whatsapp/services/whatsapp-link.service.js';
import { enqueueJob } from '../../queues/producers/job.producer.js';
import { aiGateway } from '../ai/ai.gateway.js';
import { getWhatsappAdapter, isWithinCustomerWindow } from '../whatsapp/whatsapp-provider.js';
import { logger } from '../../utils/logger.js';

const MAX_WHATSAPP_TEXT = 4096; // Meta's own limit on a single text message body

function truncateForWhatsapp(text) {
  const clean = String(text ?? '').trim();
  return clean.length > MAX_WHATSAPP_TEXT ? `${clean.slice(0, MAX_WHATSAPP_TEXT - 1)}…` : clean;
}

/** Downloads the voice note and turns it into the agent's goal text. */
async function goalFromVoiceNote(incoming, userId, requestId, adapter) {
  const { buffer, mimeType } = await adapter.downloadMedia(incoming.mediaId);
  const transcription = await aiGateway.transcribeAudio(
    { base64: buffer.toString('base64'), mimeType: mimeType || 'audio/ogg' },
    { userId, requestId, operation: 'whatsapp.agent.transcribeVoiceNote' }
  );
  const text = String(transcription.output || '').trim();
  if (!text) {
    throw new Error('Could not make out anything in that voice note — could you try again, or type it instead?');
  }
  return `(Voice note transcript) ${text}`;
}

/** Downloads the file, ingests it the same way the in-app upload endpoint does, and
 *  hands the agent a goal that references it — the agent's own documents.* tools
 *  do the actual reading, summarizing, and answering, same as for an in-app upload. */
async function goalFromFileUpload(incoming, userId, requestId, adapter) {
  const { buffer, mimeType } = await adapter.downloadMedia(incoming.mediaId);
  const originalName = incoming.mediaFilename || `whatsapp-${incoming.type}-${Date.now()}`;
  const doc = await documentsService.uploadDocument({
    userId,
    originalName,
    mimeType: incoming.mediaMimeType || mimeType,
    buffer,
    displayName: originalName,
  });
  logger.info('WhatsApp agent: file ingested as a document', { requestId, userId, documentId: doc._id });
  const instruction = (incoming.body || '').trim();
  return (
    `The user just sent a file over WhatsApp (document id ${doc._id}, name "${originalName}"). ` +
    (instruction
      ? `Their message with it: "${instruction}". `
      : 'They did not add a message. ') +
    'Summarize what it contains and answer anything they asked, using your document tools.'
  );
}

async function buildGoalText(incoming, userId, requestId, adapter) {
  switch (incoming.type) {
    case 'audio':
    case 'voice':
      return goalFromVoiceNote(incoming, userId, requestId, adapter);
    case 'document':
    case 'image':
      return goalFromFileUpload(incoming, userId, requestId, adapter);
    case 'text':
    default:
      return (incoming.body || '').trim();
  }
}

export const whatsappAgentBridge = {
  /** True for any inbound message type the bridge can turn into an agent goal. */
  canHandle(incoming) {
    return ['text', 'audio', 'voice', 'document', 'image'].includes(incoming.type) && Boolean(incoming.body || incoming.mediaId);
  },

  /**
   * Routes one inbound message from a linked, verified number to the agent.
   * Always resolves — any failure becomes a short WhatsApp error reply, same
   * discipline as the rest of handleWebhook, so one bad message never breaks
   * the batch or leaves the user without a response.
   */
  async handleInboundMessage(link, incoming, requestId, provider = link.provider) {
    const userId = String(link.userId);
    // Replies and media downloads go through the provider the message arrived on:
    // a Twilio voice note cannot be fetched (or answered) through Meta.
    const adapter = getWhatsappAdapter(provider);
    try {
      const message = await buildGoalText(incoming, userId, requestId, adapter);
      if (!message) {
        await adapter.sendText(link.phone, "I didn't catch a message to act on — could you send that again?");
        return;
      }

      const { run, created, threadId } = await agentService.createRun(
        userId,
        {
          message,
          threadId: link.agentThreadId ? String(link.agentThreadId) : undefined,
          clientKey: incoming.waMessageId ?? undefined,
          channel: 'whatsapp',
        },
        requestId
      );

      if (!link.agentThreadId) {
        await whatsappLinkService.attachAgentThread(link._id, threadId);
      }

      logger.info('WhatsApp agent run created', { requestId, userId, runId: String(run._id), created });

      // Task 7 §4, "task progress updates": a short ack the instant a *new* run
      // starts, not on every message in an ongoing thread (a duplicate/idempotent
      // hit on an existing run would just be noise). Runs that finish instantly
      // still only cost one extra short message; nothing here blocks the run itself.
      if (created && link.notifyOnRunCompleted !== false) {
        await adapter.sendText(link.phone, "On it — I'll message you here once I'm done.").catch(() => {});
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      logger.warn('WhatsApp agent inbound handling failed', { requestId, userId, error: text });
      await adapter
        .sendText(link.phone, `Sorry, I couldn't start on that: ${truncateForWhatsapp(text)}`)
        .catch(() => {});
    }
  },

  /**
   * An interactive button reply whose id was one we generated for a pending
   * approval ("approve:<id>" / "reject:<id>") — resolved through the exact
   * same agentService.decideApproval the in-app Approve/Reject buttons use.
   * Returns false if the id wasn't one of ours, so the caller can fall back
   * to ordinary handling.
   */
  async handleApprovalReply(link, incoming, requestId, provider = link.provider) {
    // A true button payload (Meta's tappable quick replies) is the normal
    // case; Twilio has no equivalent ad-hoc button (see
    // twilio-whatsapp.adapter.js's sendInteractiveButtons), so its "buttons"
    // are a typed reply of the same "approve:<id>"/"reject:<id>" text instead
    // — falling back to the message body here is what makes that work.
    const replyId = incoming.interactiveReplyId || incoming.body;
    const match = /^(approve|reject):([a-f0-9]{24})$/i.exec(String(replyId ?? '').trim());
    if (!match) return false;

    const [, action, approvalId] = match;
    const userId = String(link.userId);
    try {
      await agentService.decideApproval(userId, approvalId, { decision: action === 'approve' ? 'approve' : 'reject' }, requestId);
      logger.info('WhatsApp approval decided via interactive reply', { requestId, userId, approvalId, action });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      logger.warn('WhatsApp approval reply handling failed', { requestId, userId, approvalId, error: text });
      await getWhatsappAdapter(provider)
        .sendText(link.phone, `Couldn't record that decision: ${truncateForWhatsapp(text)}`)
        .catch(() => {});
    }
    return true;
  },

  /**
   * Enqueues one outbound delivery for a link, honoring (a) the per-link
   * notification toggles (opt-out — see whatsapp.service.js's STOP handling)
   * and (b) Meta's 24-hour customer-service window: free-form text/interactive
   * messages are only allowed within it. Outside it, Meta requires an approved
   * template; if one is configured (WHATSAPP_AGENT_TEMPLATE_NAME) we send that
   * instead of the free-form content, and if none is configured we log and
   * skip rather than risk a free-form send Meta would reject — the run is
   * still visible in the app either way, so nothing is actually lost.
   */
  async _deliver(link, { notifyFlag, jobId, jobName, text, buttons }) {
    if (notifyFlag === false) {
      logger.info('WhatsApp agent delivery skipped: notifications off for this number', { jobId });
      return;
    }

    const provider = link.provider === 'twilio' ? 'twilio' : 'meta';

    if (isWithinCustomerWindow(link.lastInboundAt)) {
      await enqueueJob(
        QUEUES.WHATSAPP_OUTBOUND,
        jobName,
        { phone: link.phone, provider, kind: buttons ? 'interactive' : 'text', text, buttons },
        { jobId }
      );
      return;
    }

    const templateName =
      provider === 'twilio' ? env.TWILIO_WHATSAPP_AGENT_CONTENT_SID : env.WHATSAPP_AGENT_TEMPLATE_NAME;
    if (!templateName) {
      logger.warn(
        `WhatsApp agent delivery skipped: outside the 24-hour customer window and no ${
          provider === 'twilio' ? 'TWILIO_WHATSAPP_AGENT_CONTENT_SID' : 'WHATSAPP_AGENT_TEMPLATE_NAME'
        } is configured`,
        { jobId }
      );
      return;
    }

    await enqueueJob(
      QUEUES.WHATSAPP_OUTBOUND,
      jobName,
      {
        phone: link.phone,
        provider,
        kind: 'template',
        templateName,
        languageCode: env.WHATSAPP_AGENT_TEMPLATE_LANG,
      },
      { jobId }
    );
  },

  /**
   * Called by the agent worker right after processRun returns, for any run
   * tagged channel:'whatsapp'. Enqueues the outbound delivery rather than
   * sending inline, so a flaky Graph API call gets the queue's existing
   * retry/backoff for free instead of being lost.
   */
  async deliverRunOutcome(run) {
    const link = await whatsappLinkService.getForUser(String(run.userId));
    if (!link?.phone) return; // unlinked or revoked since the message was sent — nothing to deliver to

    if (run.status === 'completed' || run.status === 'failed') {
      const text =
        run.status === 'completed'
          ? truncateForWhatsapp(run.finalAnswer || 'Done.')
          : `Something went wrong working on that${run.terminationReason ? ` (${run.terminationReason})` : ''}. You can ask me to try again.`;
      await this._deliver(link, {
        notifyFlag: link.notifyOnRunCompleted,
        jobId: `wa-out-run-${run._id}`,
        jobName: run.status === 'completed' ? 'send-agent-reply' : 'send-agent-error',
        text,
      });
      return;
    }

    if (run.status === 'awaiting_approval') {
      const approval = await AgentApprovalRepository.findOne({ runId: String(run._id), status: 'pending' });
      if (!approval) return;
      const summary = approval.summary || `${approval.toolName} (${approval.risk})`;
      await this._deliver(link, {
        notifyFlag: link.notifyOnApprovalRequired,
        jobId: `wa-out-approval-${approval._id}`,
        jobName: 'send-agent-approval',
        text: `I need your OK before I do this:\n${truncateForWhatsapp(summary)}`,
        buttons: [
          { id: `approve:${approval._id}`, title: 'Approve' },
          { id: `reject:${approval._id}`, title: 'Reject' },
        ],
      });
    }
  },
};

/** Re-fetches a run by id — small helper so the worker doesn't import the repository directly. */
export async function getRunForDelivery(runId) {
  return AgentRunRepository.findOne({ _id: runId });
}
