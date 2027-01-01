import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/response.js';
import { broadcastsService } from './broadcasts.service.js';

const createSchema = z.object({
  to: z.union([
    z.object({ all: z.literal(true) }),
    z.object({ letters: z.array(z.string().trim().length(1)).min(1) }),
    z.object({ ids: z.array(z.string().min(1)).min(1).max(200) }),
  ]),
  kind: z.enum(['reminder', 'event', 'task', 'note', 'invitation']),
  message: z.string().trim().min(1).max(500),
  via: z.array(z.enum(['whatsapp', 'call'])).min(1),
  at: z.string().datetime().nullable().optional(),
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

router.get('/contacts', handle(async (userId) => ({ contacts: await broadcastsService.contacts(userId) })));
router.get('/', handle(async (userId) => ({ broadcasts: await broadcastsService.list(userId) })));
router.post('/', validate({ body: createSchema }), handle((userId, req) => broadcastsService.create(userId, req.body)));
router.post('/:id/cancel', handle((userId, req) => broadcastsService.cancel(userId, String(req.params.id))));

export default router;
