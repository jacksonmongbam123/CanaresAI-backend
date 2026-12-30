import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { agentController } from './controllers/agent.controller.js';
import {
  approvalDecisionSchema,
  approvalsQuerySchema,
  createRunSchema,
  idParamSchema,
  listRunsQuerySchema,
  renameThreadSchema,
  speechSchema,
} from './validators/agent.validator.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { koyalEnabled, speechClip } from '../../services/telephony/koyal.js';
import { logger } from '../../utils/logger.js';

const router = Router();

router.use(authenticate);

// The Assistant tab's spoken replies, in the same voice as calls.
router.post('/speech', validate({ body: speechSchema }), async (req, res, next) => {
  try {
    if (!koyalEnabled()) {
      throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'The Koyal voice is not set up on the server.');
    }
    const id = await speechClip(req.body.text).catch((err) => {
      logger.warn('Koyal voice unavailable for a spoken reply', { error: err.message });
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, 'Could not generate the voice.');
    });
    res.json({ success: true, data: { path: `/api/v1/webhooks/plivo/tts/${id}.wav` } });
  } catch (err) {
    next(err);
  }
});

router.get('/tools', agentController.listTools);

router.post('/runs', validate({ body: createRunSchema }), agentController.createRun);
router.get('/runs', validate({ query: listRunsQuerySchema }), agentController.listRuns);
router.get('/runs/:id', validate({ params: idParamSchema }), agentController.getRun);
router.get('/runs/:id/steps', validate({ params: idParamSchema }), agentController.getRunSteps);
router.post('/runs/:id/cancel', validate({ params: idParamSchema }), agentController.cancelRun);
router.post('/runs/:id/retry', validate({ params: idParamSchema }), agentController.retryRun);

router.get('/approvals', validate({ query: approvalsQuerySchema }), agentController.listApprovals);
router.get('/approvals/:id', validate({ params: idParamSchema }), agentController.getApproval);
router.post(
  '/approvals/:id/decision',
  validate({ params: idParamSchema, body: approvalDecisionSchema }),
  agentController.decideApproval
);

router.get('/threads', agentController.listThreads);
router.get('/threads/:id', validate({ params: idParamSchema }), agentController.getThread);
router.patch('/threads/:id', validate({ params: idParamSchema, body: renameThreadSchema }), agentController.renameThread);
router.delete('/threads/:id', validate({ params: idParamSchema }), agentController.deleteThread);

export default router;
