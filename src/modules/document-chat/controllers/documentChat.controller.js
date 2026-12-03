import { sendSuccess } from '../../../utils/response.js';
import { documentChatService } from '../services/documentChat.service.js';

export const documentChatController = {
  async create(req, res, next) {
    try {
      const chat = await documentChatService.createChat(req.user.id, req.body);
      sendSuccess(res, chat, 201);
    } catch (err) {
      next(err);
    }
  },

  async list(req, res, next) {
    try {
      const chats = await documentChatService.listChats(req.user.id);
      sendSuccess(res, { chats });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      const detail = await documentChatService.getChatDetail(req.user.id, String(req.params.id));
      sendSuccess(res, detail);
    } catch (err) {
      next(err);
    }
  },

  async askQuestion(req, res, next) {
    try {
      const result = await documentChatService.askQuestion(
        req.user.id,
        String(req.params.id),
        req.body.question,
        req.requestId
      );
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async deleteOne(req, res, next) {
    try {
      const result = await documentChatService.deleteChat(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
