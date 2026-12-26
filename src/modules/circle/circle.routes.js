import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/response.js';
import { circleService } from './circle.service.js';

const requestSchema = z.object({ phoneNumber: z.string().trim().min(8).max(20) });
const groupSchema = z.object({
  name: z.string().trim().min(1).max(60),
  memberIds: z.array(z.string().min(1)).min(1).max(50),
});
const sendSchema = z.object({
  title: z.string().trim().min(1).max(160),
  types: z.array(z.enum(['reminder', 'call', 'event', 'task'])).min(1),
  at: z.string().datetime().nullable().optional(),
  includeMe: z.boolean().optional().default(false),
});

const handle = (run) => async (req, res, next) => {
  try {
    sendSuccess(res, await run(req.user.id, req));
  } catch (err) {
    next(err);
  }
};

const router = Router();
router.use(authenticate);

router.get('/', handle((userId) => circleService.overview(userId)));
router.post('/requests', validate({ body: requestSchema }), handle((userId, req) => circleService.request(userId, req.body.phoneNumber)));
router.post('/requests/:id/accept', handle((userId, req) => circleService.respond(userId, String(req.params.id), true)));
router.post('/requests/:id/reject', handle((userId, req) => circleService.respond(userId, String(req.params.id), false)));
router.delete('/links/:id', handle((userId, req) => circleService.removeLink(userId, String(req.params.id))));
router.post('/groups', validate({ body: groupSchema }), handle((userId, req) => circleService.createGroup(userId, req.body)));
router.put('/groups/:id', validate({ body: groupSchema }), handle((userId, req) => circleService.updateGroup(userId, String(req.params.id), req.body)));
router.delete('/groups/:id', handle((userId, req) => circleService.deleteGroup(userId, String(req.params.id))));
router.post('/groups/:id/send', validate({ body: sendSchema }), handle((userId, req) => circleService.sendToGroup(userId, String(req.params.id), req.body)));

export default router;
