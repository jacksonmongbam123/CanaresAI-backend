import { koyalEnabled, withHumanVoice } from '../../../services/telephony/koyal.js';
import { sendSuccess } from '../../../utils/response.js';
import { callsService } from '../services/calls.service.js';

/** Speaks the call's lines with Koyal where it is set up. */
const voiced = (twiml, url) => (koyalEnabled() ? withHumanVoice(twiml, url) : twiml);

export const callsController = {
  async list(req, res, next) {
    try {
      const calls = await callsService.listCalls(req.user.id);
      sendSuccess(res, { calls });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      const detail = await callsService.getCallDetail(req.user.id, String(req.params.id));
      sendSuccess(res, detail);
    } catch (err) {
      next(err);
    }
  },

  async deleteCall(req, res, next) {
    try {
      sendSuccess(res, await callsService.deleteCall(req.user.id, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  },

  async transcript(req, res, next) {
    try {
      const transcript = await callsService.getTranscript(req.user.id, String(req.params.id));
      sendSuccess(res, { transcript });
    } catch (err) {
      next(err);
    }
  },

  async summary(req, res, next) {
    try {
      const summary = await callsService.getSummary(req.user.id, String(req.params.id));
      sendSuccess(res, { summary });
    } catch (err) {
      next(err);
    }
  },

  async recordingLink(req, res, next) {
    try {
      sendSuccess(res, await callsService.getRecordingLink(req.user.id, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  },

  async summarize(req, res, next) {
    try {
      const result = await callsService.rerunSummary(
        req.user.id,
        String(req.params.id),
        req.requestId
      );
      sendSuccess(res, result, 202);
    } catch (err) {
      next(err);
    }
  },

  async listContacts(req, res, next) {
    try {
      const contacts = await callsService.listContacts(req.user.id);
      sendSuccess(res, { contacts });
    } catch (err) {
      next(err);
    }
  },

  async createContact(req, res, next) {
    try {
      const contact = await callsService.createContact(req.user.id, req.body);
      sendSuccess(res, contact, 201);
    } catch (err) {
      next(err);
    }
  },

  async createContacts(req, res, next) {
    try {
      const result = await callsService.createContacts(req.user.id, req.body.contacts);
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async deleteContact(req, res, next) {
    try {
      const result = await callsService.deleteContact(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async placeCall(req, res, next) {
    try {
      const call = await callsService.placeOutboundCall(req.user.id, req.body);
      sendSuccess(res, { call }, 201);
    } catch (err) {
      next(err);
    }
  },

  async simulate(req, res, next) {
    try {
      const result = await callsService.simulateInboundCall(req.user.id, req.body, req.requestId);
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async webhookIncoming(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await callsService.handleIncomingWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
      });
      res.type('text/xml').status(200).send(await voiced(result.twiml, fullUrl));
    } catch (err) {
      next(err);
    }
  },

  async webhookGather(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await callsService.handleGatherWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
        requestId: req.requestId,
      });
      res.type('text/xml').status(200).send(await voiced(result.twiml, fullUrl));
    } catch (err) {
      next(err);
    }
  },

  async webhookStatus(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await callsService.handleStatusWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async webhookRecording(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await callsService.handleRecordingWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async webhookTranscription(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await callsService.handleTranscriptionWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
