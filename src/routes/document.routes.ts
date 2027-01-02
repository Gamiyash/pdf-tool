import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { DocumentController } from '../controllers/document.controller';
import { AppError } from '../middleware/error.middleware';

import { requireAuth } from '../middleware/auth.middleware';
import { MAX_DOCX_BYTES } from '../repositories/document-version.repository';

const router = Router();
const documentController = new DocumentController();

/** Upload cap for save-edits = the storage limit (B31: a MongoDB document holds at most 16 MB). */
export const SAVE_EDITS_LIMIT = `${MAX_DOCX_BYTES / (1024 * 1024)} MB`;

/** body-parser reports an oversize body as a plain error with type 'entity.too.large'; answer 413, not 500. */
const tooLarge = (err: any, _req: Request, _res: Response, next: NextFunction) =>
    next(err?.type === 'entity.too.large' ? new AppError(413, `Document exceeds the ${SAVE_EDITS_LIMIT} limit`) : err);

/**
 * Document Generation Routes
 *
 * POST /api/document/generate  - Generate DOCX from prompt (returns file download)
 * POST /api/document/preview   - Preview document structure as JSON (for debugging)
 */
router.post('/generate', requireAuth, documentController.generate);
router.post('/preview', requireAuth, documentController.preview);

// ── Download Stored Version (stored bytes; X-Doc-Version / X-Doc-Revision headers) ──
router.get('/conversations/:conversationId/download', requireAuth, documentController.download);

// ── Save User Edits (raw DOCX bytes stored as-is; ?baseVersion=N&baseRevision=R) ──
router.post(
    '/conversations/:conversationId/save-edits',
    requireAuth,
    express.raw({ type: 'application/octet-stream', limit: MAX_DOCX_BYTES }),
    tooLarge,
    documentController.saveUserEdits
);

export default router;
