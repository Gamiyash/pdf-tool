import { Router } from 'express';
import healthRoutes from './health.routes';
import documentRoutes from './document.routes';
import chatRoutes from './chat.routes';
import authRoutes from './auth.routes';

const router = Router();

// Mount routes
router.use('/auth', authRoutes);
router.use('/health', healthRoutes);
router.use('/document', documentRoutes);
router.use('/chat', chatRoutes);

export default router;
