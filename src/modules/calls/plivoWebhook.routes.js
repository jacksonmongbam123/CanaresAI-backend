import { Router } from 'express';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { PLIVO_VERIFIED, toPlivoXml, toTwilioPayload, verifyPlivoSignature } from '../../services/telephony/plivo.adapter.js';
import { CallRepository } from './calls.repository.js';
import { callsService } from './services/calls.service.js';

const router = Router();

function handle(method) {
  return async (req, res, next) => {
    try {
      const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const valid = verifyPlivoSignature({
        url,
        params: req.body || {},
        nonce: req.header('x-plivo-signature-v3-nonce'),
        signature: req.header('x-plivo-signature-v3') || req.header('x-plivo-signature-ma-v3'),
      });
      if (!valid) throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid Plivo webhook signature');

      // A call we placed is filed under Plivo's request id until Plivo names the call itself.
      const { RequestUUID, CallUUID } = req.body || {};
      if (RequestUUID && CallUUID && RequestUUID !== CallUUID) {
        await CallRepository.updateOne({ providerCallId: RequestUUID, direction: 'outbound' }, { providerCallId: CallUUID });
      }

      const result = await callsService[method]({
        url,
        signatureHeader: PLIVO_VERIFIED,
        payload: toTwilioPayload(req.body),
        requestId: req.requestId,
      });
      if (result?.twiml) res.type('text/xml').status(200).send(toPlivoXml(result.twiml, { requestUrl: url }));
      else res.status(200).end();
    } catch (err) {
      next(err);
    }
  };
}

router.use(webhookRateLimiter);
router.post('/incoming', handle('handleIncomingWebhook'));
router.post('/gather', handle('handleGatherWebhook'));
router.post('/status', handle('handleStatusWebhook'));
router.post('/recording', handle('handleRecordingWebhook'));

export default router;
