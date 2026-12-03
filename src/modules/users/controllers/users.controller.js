import { sendSuccess } from '../../../utils/response.js';
import { usersService } from '../services/users.service.js';

export const usersController = {
  async getProfile(req, res, next) {
    try {
      const profile = await usersService.getProfile(req.user.id);
      sendSuccess(res, profile);
    } catch (err) {
      next(err);
    }
  },

  async updateProfile(req, res, next) {
    try {
      const profile = await usersService.updateProfile(req.user.id, req.body);
      sendSuccess(res, profile);
    } catch (err) {
      next(err);
    }
  },

  async deleteAccount(req, res, next) {
    try {
      const result = await usersService.deleteAccount(req.user.id, req.requestId);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async getSettings(req, res, next) {
    try {
      const settings = await usersService.getSettings(req.user.id);
      sendSuccess(res, settings);
    } catch (err) {
      next(err);
    }
  },

  async updateSettings(req, res, next) {
    try {
      const settings = await usersService.updateSettings(req.user.id, req.body);
      sendSuccess(res, settings);
    } catch (err) {
      next(err);
    }
  },

  async exportData(req, res, next) {
    try {
      const bundle = await usersService.exportUserData(req.user.id);
      sendSuccess(res, bundle);
    } catch (err) {
      next(err);
    }
  },
};
