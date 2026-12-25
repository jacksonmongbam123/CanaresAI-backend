import { Router } from 'express';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { callsService } from './services/calls.service.js';
import { isValidRecordingToken } from './services/recordings.js';

const router = Router();

router.get('/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isValidRecordingToken(id, req.query.expires, req.query.token)) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'This recording link has expired. Open the call again.');
    }
    const audio = await callsService.getRecordingAudio(id);
    res.set({
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=600',
      // The web app is served from another origin than this API
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.header('range') || '');
    if (!range) return res.status(200).send(audio);
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : audio.length - 1, audio.length - 1);
    if (start > end) return res.status(416).set('Content-Range', `bytes */${audio.length}`).end();
    res.set('Content-Range', `bytes ${start}-${end}/${audio.length}`);
    return res.status(206).send(audio.subarray(start, end + 1));
  } catch (err) {
    next(err);
  }
});

export default router;
