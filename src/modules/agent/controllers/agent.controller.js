import { sendSuccess } from '../../../utils/response.js';
import { agentService } from '../services/agent.service.js';
import { elevenLabsAdapter } from '../../../services/ai/elevenlabs.adapter.js';

export const agentController = {
  /**
   * Synthesizes one chat reply with the ElevenLabs voice and returns the raw
   * mp3 bytes — the in-app chat screen plays this directly (see
   * src/lib/speech.ts on the frontend) instead of the browser's built-in
   * speechSynthesis voice. No caching/token dance here, unlike the phone-call
   * path in ttsAudio.service.js: this is a normal authenticated
   * request/response, not a URL Twilio fetches later.
   */
  async synthesizeSpeech(req, res, next) {
    try {
      const buffer = await elevenLabsAdapter.synthesizeSpeechBuffer(req.body.text);
      res.type('audio/mpeg').status(200).send(buffer);
    } catch (err) {
      next(err);
    }
  },

  async listTools(_req, res, next) {
    try {
      sendSuccess(res, { tools: agentService.listTools() });
    } catch (err) {
      next(err);
    }
  },

  async createRun(req, res, next) {
    try {
      const { run, created, threadId } = await agentService.createRun(req.user.id, req.body, req.requestId);
      sendSuccess(res, { runId: String(run._id), threadId: threadId || String(run.threadId), status: run.status }, created ? 202 : 200);
    } catch (err) {
      next(err);
    }
  },

  async listRuns(req, res, next) {
    try {
      const { runs, nextCursor } = await agentService.listRuns(req.user.id, req.query);
      sendSuccess(res, { runs }, 200, { nextCursor });
    } catch (err) {
      next(err);
    }
  },

  async getRun(req, res, next) {
    try {
      const run = await agentService.getRun(req.user.id, req.params.id);
      sendSuccess(res, run);
    } catch (err) {
      next(err);
    }
  },

  async getRunSteps(req, res, next) {
    try {
      const steps = await agentService.getRunSteps(req.user.id, req.params.id);
      sendSuccess(res, { steps });
    } catch (err) {
      next(err);
    }
  },

  async cancelRun(req, res, next) {
    try {
      const run = await agentService.cancelRun(req.user.id, req.params.id);
      sendSuccess(res, run);
    } catch (err) {
      next(err);
    }
  },

  async retryRun(req, res, next) {
    try {
      const run = await agentService.retryRun(req.user.id, req.params.id);
      sendSuccess(res, run);
    } catch (err) {
      next(err);
    }
  },

  async listApprovals(req, res, next) {
    try {
      const approvals = await agentService.listApprovals(req.user.id, req.query);
      sendSuccess(res, { approvals });
    } catch (err) {
      next(err);
    }
  },

  async getApproval(req, res, next) {
    try {
      const approval = await agentService.getApproval(req.user.id, req.params.id);
      sendSuccess(res, approval);
    } catch (err) {
      next(err);
    }
  },

  async decideApproval(req, res, next) {
    try {
      const approval = await agentService.decideApproval(req.user.id, req.params.id, req.body, req.requestId);
      sendSuccess(res, approval);
    } catch (err) {
      next(err);
    }
  },

  async listThreads(req, res, next) {
    try {
      const threads = await agentService.listThreads(req.user.id);
      sendSuccess(res, { threads });
    } catch (err) {
      next(err);
    }
  },

  async getThread(req, res, next) {
    try {
      const detail = await agentService.getThread(req.user.id, req.params.id);
      sendSuccess(res, detail);
    } catch (err) {
      next(err);
    }
  },

  async renameThread(req, res, next) {
    try {
      const thread = await agentService.renameThread(req.user.id, req.params.id, req.body.title);
      sendSuccess(res, thread);
    } catch (err) {
      next(err);
    }
  },

  async deleteThread(req, res, next) {
    try {
      const result = await agentService.deleteThread(req.user.id, req.params.id);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
