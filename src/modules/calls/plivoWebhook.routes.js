import { Router } from 'express';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { PLIVO_VERIFIED, speakAnyLanguage, toPlivoXml, toTwilioPayload, verifyPlivoSignature } from '../../services/telephony/plivo.adapter.js';
import { getClip, hearCaller, multilingualCalls } from '../../services/telephony/callSpeech.js';
import { koyalEnabled, withHumanVoice } from '../../services/telephony/koyal.js';
import { logger } from '../../utils/logger.js';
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

      const payload = toTwilioPayload(req.body);
      const started = Date.now();
      let heardAt = started;
      // A recorded reply takes the place of Plivo's own speech recognition.
      if (method === 'handleGatherWebhook' && multilingualCalls() && req.body?.RecordUrl) {
        try {
          const heard = await hearCaller(req.body.RecordUrl, { requestId: req.requestId });
          payload.SpeechResult = heard.text;
          payload.SpokenLanguage = heard.language || 'unknown';
        } catch (err) {
          logger.warn('Could not hear a call turn', { error: err.message, requestId: req.requestId });
          payload.SpeechResult = '';
        }
        heardAt = Date.now();
      }

      const result = await callsService[method]({
        url,
        signatureHeader: PLIVO_VERIFIED,
        payload,
        requestId: req.requestId,
      });
      if (!result?.twiml) return res.status(200).end();
      const repliedAt = Date.now();
      const human = koyalEnabled();
      let xml = toPlivoXml(result.twiml, { requestUrl: url, keepSpeak: human });
      if (human) {
        xml = await withHumanVoice(xml, url, (line) => (multilingualCalls() ? speakAnyLanguage(line, url) : line));
      }
      // Where the pause on a call goes, to be read in the server log.
      logger.info('Call turn timing', {
        step: method,
        hearMs: heardAt - started,
        replyMs: repliedAt - heardAt,
        voiceMs: Date.now() - repliedAt,
        requestId: req.requestId,
      });
      res.type('text/xml').status(200).send(xml);
    } catch (err) {
      next(err);
    }
  };
}

router.use(webhookRateLimiter);
// Audio for one spoken line, under an unguessable short-lived id.
router.get('/tts/:file', async (req, res) => {
  const clip = getClip(String(req.params.file).replace(/\.wav$/, ''));
  if (!clip) return res.status(404).end();
  try {
    // The web app plays these from its own domain.
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.type('audio/wav').send(await clip);
  } catch {
    return res.status(502).end();
  }
});
router.post('/incoming', handle('handleIncomingWebhook'));
router.post('/gather', handle('handleGatherWebhook'));
router.post('/status', handle('handleStatusWebhook'));
router.post('/recording', handle('handleRecordingWebhook'));

export default router;
