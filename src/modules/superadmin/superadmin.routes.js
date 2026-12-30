import { Router } from 'express';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/response.js';
import { billing } from './billing.service.js';
import { ManualBillRepository } from './superadmin.repository.js';
import { superadminService as service } from './superadmin.service.js';

const text = (max = 200) => z.string().trim().max(max);
const planId = z.enum(['free', 'pro', 'enterprise']);
const account = z.object({
  name: text(100).min(1),
  email: z.string().trim().email(),
  password: z.string().min(10).max(128).optional(),
});
const tenantFields = {
  name: text(150).min(1),
  contactName: text().optional(),
  contactEmail: text().optional(),
  contactPhone: text(32).optional(),
  notes: text(2000).optional(),
  planId: planId.optional(),
};
const bill = z.object({
  service: text(80).min(1),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  amount: z.number().min(0),
  currency: z.enum(['INR', 'USD']).default('INR'),
  note: text(300).default(''),
  paid: z.boolean().default(false),
});

const schemas = {
  tenantCreate: z.object({ ...tenantFields, owner: account.optional() }),
  tenantUpdate: z
    .object({ ...tenantFields, name: tenantFields.name.optional(), status: z.enum(['active', 'suspended']).optional(), ownerUserId: z.string().nullable().optional() })
    .strict(),
  user: account,
  userUpdate: z
    .object({ name: text(100).min(1).optional(), status: z.enum(['active', 'suspended']).optional(), tenantId: z.string().nullable().optional() })
    .strict(),
  number: z.object({ number: text(20).min(8), provider: z.enum(['twilio', 'plivo']), label: text(80).optional() }),
  assign: z
    .object({
      tenantId: z.string().nullable().optional(),
      userId: z.string().nullable().optional(),
      uses: z.array(z.enum(['voice', 'sms', 'whatsapp', 'forwarding'])).optional(),
      label: text(80).optional(),
      connect: z.boolean().optional(),
    })
    .strict(),
  bill,
  billUpdate: bill.partial(),
};

const router = Router();
router.use(authenticate, authorize('super_admin'));

/** Ids are 24 hex characters; anything else is simply not found. */
router.param('id', (req, _res, next, value) =>
  next(/^[a-f0-9]{24}$/i.test(value) ? undefined : new AppError(404, ERROR_CODES.NOT_FOUND, 'Not found'))
);

const handle = (run, status = 200) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    sendSuccess(res, await run(req), status);
  } catch (err) {
    next(err);
  }
};
const query = (req, key) => (typeof req.query[key] === 'string' && req.query[key] ? req.query[key] : undefined);

router.get('/overview', handle(() => service.overview()));
router.get('/tenants', handle(async () => ({ tenants: await service.listTenants() })));
router.post('/tenants', validate({ body: schemas.tenantCreate }), handle((req) => service.createTenant(req.user, req.body), 201));
router.get('/tenants/:id', handle((req) => service.getTenant(req.params.id)));
router.patch('/tenants/:id', validate({ body: schemas.tenantUpdate }), handle((req) => service.updateTenant(req.user, req.params.id, req.body)));
router.post('/tenants/:id/users', validate({ body: schemas.user }), handle((req) => service.createUser(req.user, req.params.id, req.body), 201));

router.get('/users', handle(async () => ({ users: await service.listUsers() })));
router.patch('/users/:id', validate({ body: schemas.userUpdate }), handle((req) => service.updateUser(req.user, req.params.id, req.body)));
router.post('/users/:id/password', handle((req) => service.resetPassword(req.user, req.params.id)));
router.get('/users/:id/records', handle((req) => service.userRecords(req.params.id)));

router.get('/numbers', handle(async () => ({ numbers: await service.listNumbers() })));
router.post('/numbers/sync', handle((req) => service.syncNumbers(req.user)));
router.post('/numbers', validate({ body: schemas.number }), handle((req) => service.addNumber(req.user, req.body), 201));
router.patch('/numbers/:id', validate({ body: schemas.assign }), handle((req) => service.assignNumber(req.user, req.params.id, req.body)));

router.get('/billing', handle((req) => billing(query(req, 'month'))));
router.post('/billing/bills', validate({ body: schemas.bill }), handle((req) => ManualBillRepository.create(req.body), 201));
router.patch('/billing/bills/:id', validate({ body: schemas.billUpdate }), handle((req) => ManualBillRepository.updateOne({ _id: req.params.id }, req.body)));
router.delete('/billing/bills/:id', handle(async (req) => ({ deleted: await ManualBillRepository.deleteOne({ _id: req.params.id }) })));

router.get(
  '/logs/activity',
  handle((req) =>
    service.activity({
      userId: query(req, 'userId'),
      tenantId: query(req, 'tenantId'),
      failed: query(req, 'failed') === 'true',
      page: Number(query(req, 'page')) || 1,
    })
  )
);
router.get('/logs/sessions', handle(async () => ({ sessions: await service.sessions() })));
router.get('/logs/audit', handle(async () => ({ logs: await service.audit() })));

export default router;
