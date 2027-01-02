/**
 * Bugs found in the architecture audit (2026-12-29): B29–B32.
 * B29–B31 fixed in Phase 1 of docs/DOC_EDIT_FLOW_PLAN.md (backend halves; byte storage + revision check).
 * The frontend halves of B29/B30 (view mode for old versions, flush before AI edit) are checked
 * manually — the frontend has no test runner.
 */
import fs from 'fs';
import path from 'path';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { withDocument, findBlock, replaceText } from '../helpers/editDocx';
import { makeStore, makeConvRepoMock, makeVersionRepoMock, seedRow, callSaveEdits } from '../helpers/endpoint';
import { partXml } from '../helpers/xml';

const store = makeStore();
const convRepo = makeConvRepoMock(store);
const versionRepo = makeVersionRepoMock(store);
jest.mock('../../src/repositories/conversation.repository', () => ({ ConversationRepository: jest.fn(() => convRepo) }));
jest.mock('../../src/repositories/document-version.repository', () => ({
    ...jest.requireActual('../../src/repositories/document-version.repository'),
    DocumentVersionRepository: jest.fn(() => versionRepo),
}));
jest.mock('../../src/repositories/message.repository', () => ({ MessageRepository: jest.fn(() => ({})) }));
jest.mock('../../src/services/ai.service', () => ({ AiService: jest.fn(() => ({})) }));
jest.mock('../../src/services/prompt-synthesis.service', () => ({ PromptSynthesisService: jest.fn(() => ({})) }));

// Document events go to the context manager (no DB in unit tests).
jest.mock('../../src/context/context-manager', () => ({ contextManager: { recordDocEvent: jest.fn(async () => undefined) } }));

import { DocumentController } from '../../src/controllers/document.controller';
import { MAX_DOCX_BYTES } from '../../src/repositories/document-version.repository';
const controller = new DocumentController();

let base: Buffer;
const reset = async () => {
    base = base ?? await buildDocx(makeSampleStructure());
    store.document = null; store.rows.clear(); store.delayMs = []; store.log = [];
    jest.clearAllMocks();
    seedRow(store, 1, base);
};
const edited = async (word: string) =>
    withDocument(base, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', word));

describe('concurrency (B29, B30)', () => {
    beforeEach(reset);

    // Old frontend sent no version and the server fell back to currentVersion: an editor showing an
    // OLD version wrote into the LATEST one. Now the base is mandatory and must be the stored head.
    it('[B29] a save without baseVersion/baseRevision is refused (400), nothing written', async () => {
        await expect(callSaveEdits(controller, await edited('UNVERSIONED'))).rejects.toMatchObject({ statusCode: 400 });
        expect(versionRepo.updateHead).not.toHaveBeenCalled();
        expect(store.rows.get(1)!.docx.equals(base)).toBe(true);
    });

    it('[B29] a save from an old version (baseVersion < current) gets 409, nothing written', async () => {
        seedRow(store, 2, base);
        const out = await callSaveEdits(controller, await edited('OLDVIEW'), { baseVersion: '1', baseRevision: '0' });
        expect(out.status).toBe(409);
        expect(versionRepo.updateHead).not.toHaveBeenCalled();
    });

    // A late autosave planned against an older head (e.g. pending while an AI edit ran) must not land.
    it('[B30] a save planned against an outdated revision gets 409 and is not written', async () => {
        const first = await edited('FIRST');
        await callSaveEdits(controller, first, { baseVersion: '1', baseRevision: '0' });
        const out = await callSaveEdits(controller, await edited('STALE'), { baseVersion: '1', baseRevision: '0' });
        expect(out.status).toBe(409);
        expect(out.json).toMatchObject({ code: 'stale', currentVersion: 1, currentRevision: 1 });
        expect(store.rows.get(1)!.docx.equals(first)).toBe(true);
    });
});

describe('storage limit (B31)', () => {
    // MongoDB documents hold at most 16 MB; the save route accepted 25 MB.
    it('[B31] save-edits upload limit is at most 15 MB', () => {
        const src = fs.readFileSync(path.join(__dirname, '../../src/routes/document.routes.ts'), 'utf8');
        // the upload cap is the shared storage limit, which stays under the 16 MB BSON document limit
        expect(src).toMatch(/express\.raw\(\{[^}]*limit:\s*MAX_DOCX_BYTES/);
        expect(MAX_DOCX_BYTES).toBeLessThanOrEqual(15 * 1024 * 1024);
    });
});

describe('builder styles.xml (B32)', () => {
    const styleIds = async () => {
        const xml = await partXml(await buildDocx(makeSampleStructure()), 'word/styles.xml');
        return [...xml.matchAll(/<w:style [^>]*w:styleId="([^"]+)"/g)].map(m => m[1]);
    };

    it('[B32] every style id is defined once', async () => {
        const ids = await styleIds();
        expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    });

    it('[B32] a Normal paragraph style exists (needed to reset an inserted paragraph to body text)', async () => {
        expect(await styleIds()).toContain('Normal');
    });
});
