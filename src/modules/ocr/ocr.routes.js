import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { ocrController } from './controllers/ocr.controller.js';
import { reviewOcrSchema } from './validators/ocr.validator.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

const router = Router();

router.use(authenticate);
router.post('/upload', upload.single('file'), ocrController.upload);
router.get('/', ocrController.list);
router.get('/:id', ocrController.getOne);
router.post('/:id/reprocess', ocrController.reprocess);
router.patch('/:id/review', validate({ body: reviewOcrSchema }), ocrController.review);
router.delete('/:id', ocrController.deleteOne);

export default router;
