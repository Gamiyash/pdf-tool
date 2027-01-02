/**
 * POST generate with the AI mocked.
 *  create: AI JSON → build → normalize → stored as a new version (author ai, createJson).
 *  edit (temporary bridge): JSON parsed fresh from the stored head docx → AI → merge → build →
 *        normalize → new version N+1; version N keeps its bytes.
 */
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { withDocument, findBlock, replaceText } from '../helpers/editDocx';
import { makeStore, makeConvRepoMock, makeVersionRepoMock, seedRow, seedLegacy, callGenerate, callSaveEdits } from '../helpers/endpoint';
import { partXml } from '../helpers/xml';
import { normalizeDocx } from '../../src/services/docx-engine.service';

const store = makeStore();
// These tests cover the old JSON bridge (kept behind AI_EDIT_ENGINE=bridge until the harness eval passes).
process.env.AI_EDIT_ENGINE = 'bridge';
const convRepo = makeConvRepoMock(store);
const versionRepo = makeVersionRepoMock(store);
const ai = { generateDocumentStructure: jest.fn(), editDocumentStructure: jest.fn() };
const messages = { linkDocumentVersion: jest.fn(async () => undefined) };
jest.mock('../../src/repositories/conversation.repository', () => ({ ConversationRepository: jest.fn(() => convRepo) }));
jest.mock('../../src/repositories/document-version.repository', () => ({
    ...jest.requireActual('../../src/repositories/document-version.repository'),
    DocumentVersionRepository: jest.fn(() => versionRepo),
}));
jest.mock('../../src/repositories/message.repository', () => ({ MessageRepository: jest.fn(() => messages) }));
jest.mock('../../src/services/ai.service', () => ({ AiService: jest.fn(() => ai) }));
jest.mock('../../src/services/prompt-synthesis.service', () => ({
    PromptSynthesisService: jest.fn(() => ({ synthesizePrompt: jest.fn(async () => 'USER INSTRUCTION') })),
}));

// Document events go to the context manager (no DB in unit tests).
jest.mock('../../src/context/context-manager', () => ({ contextManager: { recordDocEvent: jest.fn(async () => undefined) } }));

import { DocumentController } from '../../src/controllers/document.controller';
const controller = new DocumentController();

const usage = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
const docText = async (b: Buffer) => (await partXml(b)).replace(/<[^>]+>/g, '');
/** The JSON the bridge sent to the AI (parsed out of the edit prompt). */
const aiInput = () => {
    const p: string = ai.editDocumentStructure.mock.calls[0][0];
    return JSON.parse(p.split('\n')[1]);
};

beforeEach(() => {
    store.document = null; store.rows.clear(); store.log = []; store.delayMs = [];
    jest.clearAllMocks();
    ai.generateDocumentStructure.mockImplementation(async () => ({ structure: makeSampleStructure(), usageMetadata: usage }));
});

describe('generate: create', () => {
    it('stores the normalized docx as v1 (author ai, createJson) and sends exactly those bytes', async () => {
        const out = await callGenerate(controller, { intent: 'create', messageId: 'm1' });
        const row = store.rows.get(1)!;
        expect(row).toMatchObject({ version: 1, author: 'ai', headRevision: 0 });
        expect(row.createJson?.sections?.length).toBeGreaterThan(0);
        expect(out.body!.equals(row.docx)).toBe(true);
        expect(out.headers['x-doc-version']).toBe('1');
        expect(out.headers['x-doc-revision']).toBe('0');
        expect(await partXml(row.docx)).toContain('w14:paraId');               // minted by the engine
        expect(store.document!.currentVersion).toBe(1);
        expect(store.log).toEqual(['createVersion:1', 'commit:1']);             // row first, then currentVersion
        expect(messages.linkDocumentVersion).toHaveBeenCalledWith('m1', 1);
    });

    it('standalone prompt (no conversation) returns a normalized docx without storing', async () => {
        const out = await callGenerate(controller, { conversationId: undefined, prompt: 'write a report' });
        expect(await partXml(out.body!)).toContain('w14:paraId');
        expect(out.headers['x-doc-version']).toBeUndefined();
        expect(versionRepo.createVersion).not.toHaveBeenCalled();
    });
});

describe('generate: edit (temporary bridge)', () => {
    let v1: Buffer;
    let userSaved: Buffer;

    beforeEach(async () => {
        v1 = normalizeDocx(await buildDocx(makeSampleStructure()));
        seedRow(store, 1, v1, makeSampleStructure());
        userSaved = await withDocument(v1, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', 'medical'));
        await callSaveEdits(controller, userSaved, { baseVersion: '1', baseRevision: '0' });
        // AI changes the paragraph that holds the user's edit and keeps the rest.
        ai.editDocumentStructure.mockImplementation(async (prompt: string) => {
            const input = JSON.parse(prompt.split('\n')[1]);
            const target = input.sections.find((s: any) => (s.content || '').includes('Chapter two opening'));
            return { editResult: { updatedSections: [{ ...target, content: 'AI rewrote chapter two.', textRuns: undefined }], deletedIds: [] }, usageMetadata: usage };
        });
    });

    it('the AI input is parsed from the stored head docx: the user edit reaches the AI', async () => {
        await callGenerate(controller, { intent: 'edit' });
        const input = aiInput();
        expect(JSON.stringify(input.sections)).toContain('medical technology');
        expect(JSON.stringify(input.sections)).not.toContain('legal technology');
        expect(input.title).toBe('Sample Report');                               // metadata kept from the version's JSON
        expect(input.theme?.fontFamily).toBe('Calibri');
    });

    it('stores the result as v2 (parent 1) and leaves v1 byte-identical', async () => {
        const out = await callGenerate(controller, { intent: 'edit' });
        const row2 = store.rows.get(2)!;
        expect(row2).toMatchObject({ version: 2, parent: 1, author: 'ai', headRevision: 0 });
        expect(row2.createJson).toBeUndefined();
        expect(store.rows.get(1)!.docx.equals(userSaved)).toBe(true);
        expect(out.body!.equals(row2.docx)).toBe(true);
        expect(out.headers['x-doc-version']).toBe('2');
        expect(out.headers['x-doc-revision']).toBe('0');
        const text = await docText(row2.docx);
        expect(text).toContain('medical technology');                           // user edit kept
        expect(text).toContain('AI rewrote chapter two.');                      // AI edit applied
        expect(await partXml(row2.docx)).toContain('w14:paraId');
        expect(store.document!.currentVersion).toBe(2);
        expect(store.log.slice(-2)).toEqual(['createVersion:2', 'commit:2']);
    });

    it('[B30] a late autosave planned against v1 is refused after the AI edit', async () => {
        await callGenerate(controller, { intent: 'edit' });
        const late = await withDocument(userSaved, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'medical', 'LATE'));
        const out = await callSaveEdits(controller, late, { baseVersion: '1', baseRevision: '1' });
        expect(out.status).toBe(409);
        expect(out.json).toMatchObject({ code: 'stale', currentVersion: 2, currentRevision: 0 });
        expect(await docText(store.rows.get(2)!.docx)).not.toContain('LATE');
    });

    it('a concurrent generate that already created v2 gets 409, nothing overwritten', async () => {
        seedRow(store, 2, v1);
        store.document!.currentVersion = 1;                                     // conversation not yet moved
        await expect(callGenerate(controller, { intent: 'edit' })).rejects.toMatchObject({ statusCode: 409 });
        expect(store.rows.get(2)!.docx.equals(v1)).toBe(true);
    });

    it('legacy conversation (JSON only): v1 migrated once, then edited from its docx', async () => {
        store.rows.clear();
        seedLegacy(store, makeSampleStructure());
        await callGenerate(controller, { intent: 'edit' });
        expect(store.rows.get(1)!.author).toBe('ai');
        expect(store.rows.get(2)!.parent).toBe(1);
        expect(JSON.stringify(aiInput().sections)).toContain('legal technology');
    });
});
