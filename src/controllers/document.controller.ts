import { Response } from 'express';
import { randomUUID } from 'crypto';
import { AiService } from '../services/ai.service';
import { DocumentService } from '../services/document.service';
import { PromptSynthesisService } from '../services/prompt-synthesis.service';
import { asyncHandler } from '../middleware/error.middleware';
import { AppError } from '../middleware/error.middleware';
import { loggerUtil } from '../utils/logger.util';
import { GenerateDocRequest, DocumentSection, DocumentStructure } from '../types/document.types';
import { AuthRequest } from './chat.controller';
import { ConversationRepository } from '../repositories/conversation.repository';
import { MessageRepository } from '../repositories/message.repository';
import JSZip from 'jszip';
import { IConversation, IDocumentVersion } from '../models/conversation.model';
import { IStoredVersion } from '../models/document-version.model';
import { DocumentVersionRepository, sha256, MAX_DOCX_BYTES } from '../repositories/document-version.repository';
import { normalizeDocx } from '../services/docx-engine.service';
import { structureFromDocx } from '../services/ai-bridge.service';
import { contextManager } from '../context/context-manager';
import { runEdit } from '../harness/loop';
import { GeminiModel } from '../harness/model';
import path from 'path';

/** AI edit engine: the harness (default) or the old JSON bridge (AI_EDIT_ENGINE=bridge). */
export const aiEditEngine = (): 'harness' | 'bridge' => (process.env.AI_EDIT_ENGINE === 'bridge' ? 'bridge' : 'harness');

/** Header-safe text (URI-encoded, capped). */
const headerText = (s: string, max = 1500): string => encodeURIComponent(s.slice(0, max));

export class DocumentController {
    private aiService: AiService;
    private documentService: DocumentService;
    private conversationRepo: ConversationRepository;
    private promptSynthesisService: PromptSynthesisService;
    private messageRepo: MessageRepository;
    private versionRepo: DocumentVersionRepository;

    constructor() {
        this.aiService = new AiService();
        this.documentService = new DocumentService();
        this.conversationRepo = new ConversationRepository();
        this.promptSynthesisService = new PromptSynthesisService();
        this.messageRepo = new MessageRepository();
        this.versionRepo = new DocumentVersionRepository();
    }

    // ── Utility: Assign UUIDs to all sections recursively ─────────────────────
    private assignSectionIds(sections: DocumentSection[]): void {
        for (const section of sections) {
            if (!section.id) {
                section.id = randomUUID();
            }
            // Recurse into nested sections (two_column, section_block)
            if (section.sections && section.sections.length > 0) {
                this.assignSectionIds(section.sections);
            }
        }
    }

    // ── Utility: Merge partial edit result with previous sections ──────────────
    private mergeSections(
        previous: DocumentSection[],
        updated: DocumentSection[],
        deletedIds?: string[]
    ): DocumentSection[] {
        // Step 1: Start with a deep copy of previous sections and index valid IDs
        let merged = previous.map(s => ({ ...s }));
        const previousIdSet = new Set<string>();
        for (const s of previous) {
            if (s.id) previousIdSet.add(s.id);
        }

        // Step 2: Separate updated sections into "modified" (existing id) and "new" (no id or invalid id)
        const modifiedById = new Map<string, DocumentSection>();
        const newSections: DocumentSection[] = [];

        for (const section of updated) {
            // Only classify as modified if its ID actually exists in previous version
            if (section.id && previousIdSet.has(section.id)) {
                modifiedById.set(section.id, section);
            } else {
                // If AI generated an unrecognized ID, strip it so a proper one is assigned
                const cleanSection = { ...section };
                if (cleanSection.id && !previousIdSet.has(cleanSection.id)) {
                    delete cleanSection.id;
                }
                newSections.push(cleanSection);
            }
        }

        loggerUtil.info('[MERGE] Classified updated sections', {
            modifiedCount: modifiedById.size,
            newCount: newSections.length,
            newSectionSummary: newSections.map(s => ({
                type: s.type,
                afterId: s.afterId || '(no afterId)',
                content: (s.content || '').substring(0, 80),
            })),
        });

        // Step 3: Replace modified sections in-place
        merged = merged.map(s => {
            if (s.id && modifiedById.has(s.id)) {
                const replacement = modifiedById.get(s.id)!;
                delete replacement.afterId;
                return replacement;
            }
            return s;
        });

        // Step 4: Insert new sections (BEFORE deleting, so afterId pointing to a deleted section still works!)
        let lastInsertedIndex: number | null = null;

        for (const section of newSections) {
            const cleaned = { ...section };
            delete cleaned.afterId;

            if (section.afterId) {
                const targetIdx = merged.findIndex(s => s.id === section.afterId);
                if (targetIdx !== -1) {
                    const insertPos = targetIdx + 1;
                    loggerUtil.info('[MERGE] Inserting section after targetId', {
                        afterId: section.afterId,
                        atIndex: insertPos,
                        type: section.type,
                    });
                    merged.splice(insertPos, 0, cleaned);
                    lastInsertedIndex = insertPos;
                } else {
                    // Fallback if targetId not found: if we recently inserted, continue sequentially; else append
                    if (lastInsertedIndex !== null) {
                        const baseIdx: number = lastInsertedIndex;
                        const seqInsertPos: number = baseIdx + 1;
                        loggerUtil.warn('[MERGE] afterId target not found — continuing sequentially after last inserted', {
                            afterId: section.afterId,
                            atIndex: seqInsertPos,
                            type: section.type,
                        });
                        merged.splice(seqInsertPos, 0, cleaned);
                        lastInsertedIndex = seqInsertPos;
                    } else {
                        loggerUtil.warn('[MERGE] afterId target not found — appending at end', {
                            afterId: section.afterId,
                            type: section.type,
                        });
                        merged.push(cleaned);
                        lastInsertedIndex = merged.length - 1;
                    }
                }
            } else {
                // No afterId: if part of a contiguous new section block, continue sequentially!
                if (lastInsertedIndex !== null) {
                    const baseIdx: number = lastInsertedIndex;
                    const contInsertPos: number = baseIdx + 1;
                    loggerUtil.info('[MERGE] Inserting contiguous section sequentially', {
                        atIndex: contInsertPos,
                        type: section.type,
                    });
                    merged.splice(contInsertPos, 0, cleaned);
                    lastInsertedIndex = contInsertPos;
                } else {
                    loggerUtil.info('[MERGE] Appending section at end of document', { type: section.type });
                    merged.push(cleaned);
                    lastInsertedIndex = merged.length - 1;
                }
            }
        }

        // Step 5: Remove deleted sections AFTER insertions are complete
        if (deletedIds && deletedIds.length > 0) {
            const deleteSet = new Set(deletedIds);
            const beforeLen = merged.length;
            merged = merged.filter(s => !s.id || !deleteSet.has(s.id));
            loggerUtil.info('[MERGE] After delete step', {
                requestedDeletions: deleteSet.size,
                actuallyRemovedCount: beforeLen - merged.length,
                remainingCount: merged.length,
            });
        }

        return merged;
    }


    // ── Stored versions (document_versions) ──────────────────────────────────

    /** Embedded (legacy-list) entry of a version: prompt, fileName and the AI JSON it was built from. */
    private embeddedEntry(conv: IConversation, version: number): IDocumentVersion | undefined {
        return conv.document?.versions?.find(v => v.version === version);
    }

    /**
     * The stored row of a version. Legacy conversations (only versions[].structure, no row yet) are
     * migrated once, here: build the docx from that version's JSON, normalize it, store it.
     * Every read of a version's bytes (download, save, AI edit) goes through this helper.
     */
    private async storedVersion(conversationId: string, conv: IConversation, version: number): Promise<IStoredVersion | null> {
        const row = await this.versionRepo.getVersion(conversationId, version);
        if (row) return row;

        const legacy = this.embeddedEntry(conv, version);
        if (!legacy?.structure) return null;

        const docx = normalizeDocx(await this.documentService.buildDocx(legacy.structure as DocumentStructure));
        const created = await this.versionRepo.createVersion({
            conversationId, version, author: 'ai', docx, createJson: legacy.structure,
        });
        loggerUtil.info('Legacy document version migrated to document_versions', { conversationId, version, bytes: docx.length });
        // null = a concurrent request migrated it first
        return created ?? this.versionRepo.getVersion(conversationId, version);
    }

    private setDocxHeaders(res: Response, fileName: string, length: number, version?: number, revision?: number): void {
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.setHeader('Content-Length', length.toString());
        if (version !== undefined) res.setHeader('X-Doc-Version', String(version));
        if (revision !== undefined) res.setHeader('X-Doc-Revision', String(revision));
    }

    /**
     * AI edit with the harness: the model edits the stored head docx through tools; a verified
     * result becomes version N+1. Aborted runs store nothing (the document stays as it was).
     * Response: the docx bytes + X-Doc-Version / X-Doc-Revision, X-Edit-Status (committed |
     * no-change), X-Edit-Summary (URI-encoded), X-Edit-Changed (changed + created ids).
     */
    private async editWithHarness(res: Response, a: {
        conversationId: string; conv: IConversation; head: IStoredVersion; currentVersion: number; task: string; messageId?: string;
    }): Promise<void> {
        const { conversationId, conv, head, currentVersion } = a;
        const brief = await contextManager.briefText(conversationId);
        const result = await runEdit({
            docx: head.docx, version: currentVersion, task: a.task, brief,
            model: new GeminiModel('main'),
            traceDir: process.env.HARNESS_TRACE === '0' ? undefined : path.join(process.cwd(), 'logs', 'harness'),
        });
        loggerUtil.info('AI edit (harness) finished', {
            conversationId, status: result.status, reason: result.reason, steps: result.steps, toolCalls: result.toolCalls,
            ops: result.ops.length, changed: result.changedIds.length, created: result.createdIds.length, deleted: result.deletedIds.length,
            usage: result.usage, view: result.view, ms: result.ms, runId: result.runId, model: result.model,
        });

        if (result.status === 'aborted') {
            const busy = result.reason === 'model-error' && /429|503|overload|high demand/i.test(result.summary);
            throw new AppError(busy ? 503 : 422, `The AI could not complete the edit (${result.reason}). Your document was not changed.`);
        }

        if (result.status === 'no-change') {
            this.setDocxHeaders(res, `document-v${currentVersion}.docx`, head.docx.length, currentVersion, head.headRevision);
            res.setHeader('X-Edit-Status', 'no-change');
            res.setHeader('X-Edit-Summary', headerText(result.summary));
            res.send(head.docx);
            return;
        }

        // The user's head must not have moved while the AI worked (the editor is read-only, but check).
        const now = await this.versionRepo.getVersion(conversationId, currentVersion);
        if (now && now.headRevision !== head.headRevision) {
            throw new AppError(409, 'The document changed while the AI was editing. Nothing was applied; please try again.');
        }

        const version = currentVersion + 1;
        const docx = result.docx!;
        const row = await this.versionRepo.createVersion({
            conversationId, version, parent: currentVersion, author: 'ai', docx, editId: a.messageId,
            ai: {
                summary: result.summary, ops: result.ops, changedIds: result.changedIds, createdIds: result.createdIds, deletedIds: result.deletedIds,
                model: result.model, runId: result.runId, steps: result.steps, usage: result.usage, ms: result.ms,
            },
        });
        if (!row) throw new AppError(409, `Document version v${version} was created by another request; reload the conversation`);

        const meta = (this.embeddedEntry(conv, currentVersion)?.structure
            ?? conv.document?.versions?.[conv.document.versions.length - 1]?.structure
            ?? {}) as DocumentStructure;
        const { sections: _sections, ...metaOnly } = meta;
        const fileName = metaOnly.fileName || 'document.docx';
        await this.conversationRepo.commitDocumentVersion(conversationId, {
            version,
            structure: { ...metaOnly, sections: [] },
            prompt: a.task,
            fileName,
            promptTokens: result.usage.input,
            completionTokens: result.usage.output + result.usage.thoughts,
            totalTokens: result.usage.input + result.usage.output + result.usage.thoughts,
            createdAt: new Date(),
        });
        loggerUtil.info('Document version saved', { conversationId, version, parent: currentVersion, fileName, bytes: docx.length, engine: 'harness' });

        await contextManager.recordDocEvent(conversationId, {
            version, author: 'ai', kind: 'ai_edit', text: clipAtWord(result.summary, 300),
            changed: result.changedIds.length + result.createdIds.length + result.deletedIds.length,
        });
        if (a.messageId) {
            try { await this.messageRepo.linkDocumentVersion(a.messageId, version); }
            catch (e) { loggerUtil.error('Failed to link document version to message', e as Error, { conversationId, messageId: a.messageId }); }
        }

        this.setDocxHeaders(res, fileName, docx.length, version, 0);
        res.setHeader('X-Edit-Status', 'committed');
        res.setHeader('X-Edit-Summary', headerText(result.summary));
        res.setHeader('X-Edit-Changed', [...result.changedIds, ...result.createdIds].slice(0, 200).join(','));
        res.send(docx);
    }

    /**
     * Generate or edit a DOCX document
     * POST /api/document/generate
     * Body: { conversationId?, intent?, prompt?, documentType?, template? }
     *
     * create: AI JSON → buildDocx → normalizeDocx → new version (author ai, createJson).
     * edit (TEMPORARY BRIDGE): stored head docx of the current version → parse to JSON → AI (as today)
     *       → mergeSections → buildDocx → normalizeDocx → new version N+1. Version N stays untouched.
     */
    generate = asyncHandler(async (req: AuthRequest, res: Response) => {
        const {
            prompt,
            documentType,
            template,
            conversationId,
            intent,
            messageId,
        } = req.body as GenerateDocRequest;

        const userId = req.userId!;

        // Validate: either conversationId or prompt must be provided
        if (!conversationId && (!prompt || typeof prompt !== 'string' || prompt.trim().length === 0)) {
            throw new AppError(400, 'Either conversationId or a non-empty prompt string is required');
        }

        let conv: IConversation | null = null;
        if (conversationId) {
            // Security check: ensure user owns this conversation
            conv = await this.conversationRepo.findByIdAndUser(conversationId, userId);
            if (!conv) {
                throw new AppError(404, 'Conversation not found or access denied');
            }
        }

        loggerUtil.info('Document generation request received', {
            promptLength: prompt?.length || 0,
            documentType: documentType || 'auto',
            template: template || 'generic',
            conversationId: conversationId || 'none',
            intent: intent || 'create',
            userId
        });

        // ── Idempotent AI edit: the same triggering message never edits twice ──────
        if (intent === 'edit' && conversationId && messageId) {
            const done = await this.versionRepo.getByEditId(conversationId, messageId);
            if (done) {
                loggerUtil.info('AI edit already applied for this message; returning it', { conversationId, messageId, version: done.version });
                this.setDocxHeaders(res, `document-v${done.version}.docx`, done.docx.length, done.version, done.headRevision);
                res.setHeader('X-Edit-Status', 'committed');
                if (done.ai?.summary) res.setHeader('X-Edit-Summary', headerText(done.ai.summary));
                res.send(done.docx);
                return;
            }
        }

        // ── Step 1: Resolve the prompt ────────────────────────────────────────────
        let finalPrompt: string;

        if (conversationId) {
            loggerUtil.info('Synthesizing prompt from conversation history', { conversationId });
            finalPrompt = await this.promptSynthesisService.synthesizePrompt(conversationId, intent);
            loggerUtil.info('Prompt synthesis complete', {
                conversationId,
                synthesizedLength: finalPrompt.length,
            });
        } else {
            finalPrompt = prompt!.trim();
        }

        // ── Step 2: Branch by intent ──────────────────────────────────────────────
        let structure: DocumentStructure;
        let usageMetadata: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;
        let parent: number | undefined;   // version an AI edit started from
        let changedBlocks: number | undefined;   // AI edit: updated + deleted sections

        const currentVersion = conv?.document?.currentVersion ?? 0;
        const head = intent === 'edit' && conversationId && conv && currentVersion >= 1
            ? await this.storedVersion(conversationId, conv, currentVersion)
            : null;

        if (head && conv && conversationId && aiEditEngine() === 'harness') {
            await this.editWithHarness(res, { conversationId, conv, head, currentVersion, task: finalPrompt, messageId });
            return;
        }

        if (head && conv) {
            // ── EDIT FLOW (temporary bridge): JSON parsed fresh from the stored head docx ──
            const meta = (this.embeddedEntry(conv, currentVersion)?.structure
                ?? conv.document?.versions?.[conv.document.versions.length - 1]?.structure
                ?? {}) as DocumentStructure;
            const { sections: _ignored, ...metaOnly } = meta;
            const current = await structureFromDocx(head.docx, metaOnly);
            parent = currentVersion;

            loggerUtil.info('Edit mode: using stored head docx', {
                conversationId,
                version: currentVersion,
                headRevision: head.headRevision,
                sections: current.sections.length,
            });

            const editPrompt = [
                `=== CURRENT DOCUMENT STRUCTURE (with section UUIDs) ===`,
                JSON.stringify(current),
                `\n=== USER EDIT INSTRUCTION ===`,
                finalPrompt,
            ].join('\n');

            const { editResult, usageMetadata: editUsage } =
                await this.aiService.editDocumentStructure(editPrompt, template || 'generic');

            usageMetadata = editUsage;

            // Assign UUIDs to new sections
            this.assignSectionIds(editResult.updatedSections);

            const mergedSections = this.mergeSections(
                current.sections,
                editResult.updatedSections,
                editResult.deletedIds
            );

            structure = { ...current, sections: mergedSections };
            changedBlocks = editResult.updatedSections.length + (editResult.deletedIds?.length || 0);

            loggerUtil.info('Edit merge complete', {
                previousSections: current.sections.length,
                updatedSections: editResult.updatedSections.length,
                deletedIds: editResult.deletedIds?.length || 0,
                mergedSections: mergedSections.length,
            });
        } else {
            if (intent === 'edit') {
                loggerUtil.warn('Edit requested but no previous version found — generating fresh', { conversationId });
            }
            // ── CREATE FLOW: full document generation ─────────────────────────────
            const result = await this.aiService.generateDocumentStructure(
                finalPrompt, documentType?.trim(), template || 'generic'
            );
            structure = result.structure;
            usageMetadata = result.usageMetadata;

            // Assign UUIDs to all sections
            this.assignSectionIds(structure.sections);
        }

        // ── Step 3: Build, normalize once through the editor's engine (mints paraIds) ──
        const docx = normalizeDocx(await this.documentService.buildDocx(structure));
        const fileName = structure.fileName || 'document.docx';

        // ── Step 4: Store as a new version (row first, then move currentVersion) ──
        let storedVersion: number | undefined;
        if (conversationId) {
            const version = currentVersion + 1;
            const row = await this.versionRepo.createVersion({
                conversationId,
                version,
                parent,
                author: 'ai',
                docx,
                createJson: parent === undefined ? (structure as any) : undefined,
            });
            if (!row) {
                throw new AppError(409, `Document version v${version} was created by another request; reload the conversation`);
            }
            await this.conversationRepo.commitDocumentVersion(conversationId, {
                version,
                structure,
                prompt: finalPrompt,
                fileName,
                promptTokens: usageMetadata?.promptTokens,
                completionTokens: usageMetadata?.completionTokens,
                totalTokens: usageMetadata?.totalTokens,
                createdAt: new Date(),
            });
            storedVersion = version;

            loggerUtil.info('Document version saved', { conversationId, version, parent, fileName, bytes: docx.length });

            // Document event for the conversation context (never throws)
            await contextManager.recordDocEvent(conversationId, parent === undefined
                ? { version, author: 'ai', kind: 'create', text: `Created "${structure.title || fileName}" (${structure.sections?.length ?? 0} sections)` }
                : { version, author: 'ai', kind: 'ai_edit', text: clipAtWord(finalPrompt, 300), changed: changedBlocks });

            // Link the saved document version back to the triggering assistant message
            if (messageId) {
                try {
                    await this.messageRepo.linkDocumentVersion(messageId, version);
                } catch (linkErr) {
                    loggerUtil.error('Failed to link document version to message', linkErr as Error, { conversationId, messageId });
                }
            }
        }

        // ── Step 5: Send the stored bytes ─────────────────────────────────────────
        this.setDocxHeaders(res, fileName, docx.length, storedVersion, storedVersion !== undefined ? 0 : undefined);
        loggerUtil.info('Document generated and sent successfully', { fileName, fileSize: docx.length });
        res.send(docx);
    });

    /**
     * Generate document structure only (preview/debug)
     * POST /api/document/preview
     */
    preview = asyncHandler(async (req: AuthRequest, res: Response) => {
        const { prompt, documentType, template } = req.body as GenerateDocRequest;

        if (!prompt || typeof prompt !== 'string' || prompt.trim().length === 0) {
            throw new AppError(400, 'Prompt is required and must be a non-empty string');
        }

        const { structure, usageMetadata } = await this.aiService.generateDocumentStructure(
            prompt.trim(),
            documentType?.trim(),
            template || 'generic'
        );

        res.status(200).json({
            success: true,
            message: 'Document structure generated',
            data: structure,
            usage: usageMetadata,
        });
    });

    /**
     * Download the stored docx bytes of a version (default: current). No rebuild.
     * GET /api/document/conversations/:conversationId/download?version=N
     * Headers: X-Doc-Version, X-Doc-Revision.
     */
    download = asyncHandler(async (req: AuthRequest, res: Response) => {
        const { conversationId } = req.params;
        const versionParam = req.query.version as string | undefined;
        const userId = req.userId!;

        if (!conversationId) {
            throw new AppError(400, 'Conversation ID is required');
        }

        const conv = await this.conversationRepo.findByIdAndUser(conversationId, userId);
        const currentVersion = conv?.document?.currentVersion ?? 0;
        if (!conv || currentVersion < 1) {
            throw new AppError(404, 'No generated document found for this conversation');
        }

        let targetVersion = currentVersion;
        if (versionParam !== undefined && versionParam !== '') {
            if (!/^\d+$/.test(versionParam)) {
                throw new AppError(400, 'Invalid version parameter');
            }
            const requested = Number(versionParam);
            if (requested < 1 || requested > currentVersion) {
                throw new AppError(404, `Document version v${requested} not found`);
            }
            targetVersion = requested;
        }

        const row = await this.storedVersion(conversationId, conv, targetVersion);
        if (!row) {
            throw new AppError(404, `Document version v${targetVersion} is missing`);
        }

        const fileName = this.embeddedEntry(conv, targetVersion)?.fileName
            || (row.createJson as any)?.fileName
            || `document-v${targetVersion}.docx`;

        this.setDocxHeaders(res, fileName, row.docx.length, targetVersion, row.headRevision);
        loggerUtil.info('Document downloaded', { conversationId, version: targetVersion, revision: row.headRevision, fileSize: row.docx.length });
        res.send(row.docx);
    });

    /**
     * Save the editor's docx bytes as the new head of the current version. Stored as-is: no parse,
     * no rebuild, no engine. Revision-checked so an older or stale save can never overwrite a newer one.
     * POST /api/document/conversations/:conversationId/save-edits?baseVersion=N&baseRevision=R
     * Body: raw application/octet-stream docx (≤ 15 MB).
     *   400 missing/invalid base params, empty or unreadable docx · 413 too large
     *   409 { code: 'stale', currentVersion, currentRevision } when base is not the stored head
     *   200 { success, version, revision, changed }
     */
    saveUserEdits = asyncHandler(async (req: AuthRequest, res: Response) => {
        const { conversationId } = req.params;
        const userId = req.userId!;
        const baseVersionParam = req.query.baseVersion as string | undefined;
        const baseRevisionParam = req.query.baseRevision as string | undefined;

        if (!baseVersionParam || !/^\d+$/.test(baseVersionParam) || !baseRevisionParam || !/^\d+$/.test(baseRevisionParam)) {
            throw new AppError(400, 'baseVersion and baseRevision query parameters (non-negative integers) are required');
        }
        const baseVersion = Number(baseVersionParam);
        const baseRevision = Number(baseRevisionParam);

        const buffer = req.body as Buffer;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
            throw new AppError(400, 'Request body must be a non-empty DOCX binary');
        }
        if (buffer.length > MAX_DOCX_BYTES) {
            throw new AppError(413, `Document exceeds the ${MAX_DOCX_BYTES / (1024 * 1024)} MB limit`);
        }
        await assertReadableDocx(buffer);

        const conv = await this.conversationRepo.findByIdAndUser(conversationId, userId);
        const currentVersion = conv?.document?.currentVersion ?? 0;
        if (!conv || currentVersion < 1) {
            throw new AppError(404, 'Document not found for this conversation');
        }

        const head = await this.storedVersion(conversationId, conv, currentVersion);
        if (!head) throw new AppError(404, `Version v${currentVersion} not found`);

        const stale = (currentRevision: number) => {
            loggerUtil.warn('Stale save refused', { conversationId, baseVersion, baseRevision, currentVersion, currentRevision });
            res.status(409).json({ success: false, code: 'stale', currentVersion, currentRevision });
        };

        if (baseVersion !== currentVersion || baseRevision !== head.headRevision) {
            return stale(head.headRevision);
        }

        const hash = sha256(buffer);
        if (hash === head.bytesHash) {
            res.status(200).json({ success: true, version: currentVersion, revision: head.headRevision, changed: false });
            return;
        }

        const updated = await this.versionRepo.updateHead(conversationId, currentVersion, baseRevision, buffer, hash);
        if (!updated) {
            // Another save committed between our read and our write.
            const now = await this.versionRepo.getVersion(conversationId, currentVersion);
            return stale(now?.headRevision ?? head.headRevision);
        }

        loggerUtil.info('User edits saved', { conversationId, version: currentVersion, revision: updated.headRevision, bytes: buffer.length });
        // Document event (never throws; consecutive saves of one editing session are coalesced by the store)
        await contextManager.recordDocEvent(conversationId, { version: currentVersion, author: 'user', kind: 'user_edit', text: 'User edited the document in the editor' });
        res.status(200).json({ success: true, version: currentVersion, revision: updated.headRevision, changed: true });
    });
}

/** Upload cap for one docx: defined with the storage rule in the repository. */
export { MAX_DOCX_BYTES };

/** Cheap validation for user saves (no engine): the zip opens and has word/document.xml. */
const assertReadableDocx = async (buffer: Buffer): Promise<void> => {
    let zip: JSZip;
    try {
        zip = await JSZip.loadAsync(buffer);
    } catch {
        throw new AppError(400, 'The uploaded file is not a readable DOCX package');
    }
    if (!zip.file('word/document.xml')) {
        throw new AppError(400, 'The uploaded file is not a DOCX document (word/document.xml missing)');
    }
};

/** First `max` chars of a text, cut at a word boundary, with "…" when shortened (document event lines). */
const clipAtWord = (text: string, max: number): string => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max - 1);
    const sp = cut.lastIndexOf(' ');
    return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.-]+$/, '')}…`;
};
