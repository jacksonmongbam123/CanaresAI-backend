import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../../middleware/authenticate.js';
import { documentsController } from './controllers/documents.controller.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const router = Router();

router.use(authenticate);
router.post('/upload', upload.single('file'), documentsController.upload);
router.get('/', documentsController.list);
router.get('/:id', documentsController.getOne);
router.delete('/:id', documentsController.deleteOne);
router.get('/:id/status', documentsController.status);
router.get('/:id/content', documentsController.content);
router.post('/:id/analyze', documentsController.analyze);
router.get('/:id/summary', documentsController.summary);

export default router;
