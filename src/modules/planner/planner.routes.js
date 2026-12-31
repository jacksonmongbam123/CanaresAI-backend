import { Router } from 'express';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/response.js';
import { cycleSchema, dateKeySchema, daySchema, monthSchema, weekSchema } from './planner.schema.js';
import { plannerService, todayFor } from './planner.service.js';

const handle = (run) => async (req, res, next) => {
  try {
    sendSuccess(res, await run(req.user.id, req));
  } catch (err) {
    next(err);
  }
};

/** The date in the address, refused if it is not a real one. */
const dateOf = (value) => {
  const date = dateKeySchema.safeParse(value);
  if (!date.success) throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'That is not a real date.');
  return date.data;
};

const router = Router();
router.use(authenticate);

router.get('/', handle(async (userId, req) => {
  const asked = dateKeySchema.safeParse(req.query.date);
  return plannerService.page(userId, asked.success ? asked.data : await todayFor(userId));
}));
router.put('/cycle', validate({ body: cycleSchema }), handle((userId, req) => plannerService.saveCycle(userId, req.body)));
router.put('/days/:date', validate({ body: daySchema }), handle((userId, req) => plannerService.saveDay(userId, dateOf(req.params.date), req.body)));
router.put('/weeks/:date', validate({ body: weekSchema }), handle((userId, req) => plannerService.saveWeek(userId, dateOf(req.params.date), req.body)));
router.put('/months/:date', validate({ body: monthSchema }), handle((userId, req) => plannerService.saveMonth(userId, dateOf(req.params.date), req.body)));

export default router;
