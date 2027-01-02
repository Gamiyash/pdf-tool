/**
 * Document events recorded by the controller: generate (create / AI edit) and saveUserEdits (only when bytes changed).
 * Repositories and AI mocked in memory (tests/helpers/endpoint.ts); the ContextManager is mocked.
 */
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { withDocument, findBlock, replaceText } from '../helpers/editDocx';
import { makeStore, makeConvRepoMock, makeVersionRepoMock, seedRow, callGenerate, callSaveEdits, CONV_ID } from '../helpers/endpoint';
import { normalizeDocx } from '../../src/services/docx-engine.service';

const store = makeStore();
const convRepo = makeConvRepoMock(store);
const versionRepo = makeVersionRepoMock(store);
process.env.AI_EDIT_ENGINE = 'bridge'; // edit events of the bridge path; the harness path has its own test
const ai = { generateDocumentStructure: jest.fn(), editDocumentStructure: jest.fn() };
const synth = { synthesizePrompt: jest.fn(async (..._a: any[]) => 'Shorten the introduction and add three next steps.') };
const cm = { recordDocEvent: jest.fn(async (..._a: any[]) => undefined) };
jest.mock('../../src/repositories/conversation.repository', () => ({ ConversationRepository: jest.fn(() => convRepo) }));
jest.mock('../../src/repositories/document-version.repository', () => ({
    ...jest.requireActual('../../src/repositories/document-version.repository'),
    DocumentVersionRepository: jest.fn(() => versionRepo),
}));
jest.mock('../../src/repositories/message.repository', () => ({ MessageRepository: jest.fn(() => ({ linkDocumentVersion: jest.fn(async () => undefined) })) }));
jest.mock('../../src/services/ai.service', () => ({ AiService: jest.fn(() => ai) }));
jest.mock('../../src/services/prompt-synthesis.service', () => ({ PromptSynthesisService: jest.fn(() => synth) }));
jest.mock('../../src/context/context-manager', () => ({ contextManager: cm }));

import { DocumentController } from '../../src/controllers/document.controller';
const controller = new DocumentController();

const usage = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
let v1: Buffer;
beforeAll(async () => { v1 = normalizeDocx(await buildDocx(makeSampleStructure())); });

beforeEach(() => {
    store.document = null; store.rows.clear(); store.log = []; store.delayMs = [];
    jest.clearAllMocks();
    cm.recordDocEvent.mockImplementation(async () => undefined);
    ai.generateDocumentStructure.mockImplementation(async () => ({ structure: makeSampleStructure(), usageMetadata: usage }));
});

describe('generate records document events', () => {
    it('create → kind create with title and section count; synthesis gets the intent', async () => {
        const out = await callGenerate(controller, { intent: 'create' });
        expect(out.headers['x-doc-version']).toBe('1');
        expect(synth.synthesizePrompt).toHaveBeenCalledWith(CONV_ID, 'create');
        const n = makeSampleStructure().sections.length;
        expect(cm.recordDocEvent).toHaveBeenCalledTimes(1);
        expect(cm.recordDocEvent).toHaveBeenCalledWith(CONV_ID, { version: 1, author: 'ai', kind: 'create', text: `Created "Sample Report" (${n} sections)` });
    });

    it('bridge edit → kind ai_edit, text = the instruction clipped to 300 chars, changed = updated + deleted', async () => {
        seedRow(store, 1, v1, makeSampleStructure());
        const long = 'X'.repeat(500);
        synth.synthesizePrompt.mockImplementationOnce(async () => long);
        ai.editDocumentStructure.mockImplementation(async (prompt: string) => {
            const input = JSON.parse(prompt.split('\n')[1]);
            const paras = input.sections.filter((s: any) => s.type === 'paragraph');
            return { editResult: { updatedSections: [{ ...paras[0], content: 'changed', textRuns: undefined }, { type: 'paragraph', content: 'new one' }], deletedIds: [paras[1].id] }, usageMetadata: usage };
        });
        const out = await callGenerate(controller, { intent: 'edit' });
        expect(out.headers['x-doc-version']).toBe('2');
        expect(synth.synthesizePrompt).toHaveBeenCalledWith(CONV_ID, 'edit');
        expect(cm.recordDocEvent).toHaveBeenCalledWith(CONV_ID, { version: 2, author: 'ai', kind: 'ai_edit', text: `${'X'.repeat(299)}…`, changed: 3 });
    });

    it('no event when generate is refused (409 on a concurrent version)', async () => {
        seedRow(store, 1, v1, makeSampleStructure());
        seedRow(store, 2, v1);
        store.document!.currentVersion = 1;
        ai.editDocumentStructure.mockImplementation(async () => ({ editResult: { updatedSections: [], deletedIds: [] }, usageMetadata: usage }));
        await expect(callGenerate(controller, { intent: 'edit' })).rejects.toMatchObject({ statusCode: 409 });
        expect(cm.recordDocEvent).not.toHaveBeenCalled();
    });

    it('standalone prompt (no conversation) → no event', async () => {
        await callGenerate(controller, { conversationId: undefined, prompt: 'write a report' });
        expect(cm.recordDocEvent).not.toHaveBeenCalled();
    });
});

describe('saveUserEdits records user_edit only when the bytes changed', () => {
    const q = (v: number, r: number) => ({ baseVersion: String(v), baseRevision: String(r) });
    const edit = () => withDocument(v1, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', 'medical'));

    beforeEach(() => seedRow(store, 1, v1, makeSampleStructure()));

    it('changed → one user_edit event, response unchanged', async () => {
        const out = await callSaveEdits(controller, await edit(), q(1, 0));
        expect(out.json).toEqual({ success: true, version: 1, revision: 1, changed: true });
        expect(cm.recordDocEvent).toHaveBeenCalledTimes(1);
        expect(cm.recordDocEvent).toHaveBeenCalledWith(CONV_ID, { version: 1, author: 'user', kind: 'user_edit', text: 'User edited the document in the editor' });
    });

    it('same bytes (hash skip) → no event', async () => {
        const out = await callSaveEdits(controller, Buffer.from(v1), q(1, 0));
        expect(out.json).toMatchObject({ changed: false });
        expect(cm.recordDocEvent).not.toHaveBeenCalled();
    });

    it('stale base (409) → no event', async () => {
        const out = await callSaveEdits(controller, await edit(), q(1, 5));
        expect(out.status).toBe(409);
        expect(cm.recordDocEvent).not.toHaveBeenCalled();
    });

    it('bad params / unreadable body (400) → no event', async () => {
        await expect(callSaveEdits(controller, await edit(), {})).rejects.toMatchObject({ statusCode: 400 });
        await expect(callSaveEdits(controller, Buffer.from('nope'), q(1, 0))).rejects.toMatchObject({ statusCode: 400 });
        expect(cm.recordDocEvent).not.toHaveBeenCalled();
    });

    it('lost compare-and-swap race (409) → no event', async () => {
        versionRepo.updateHead.mockImplementationOnce(async () => null);
        const out = await callSaveEdits(controller, await edit(), q(1, 0));
        expect(out.status).toBe(409);
        expect(cm.recordDocEvent).not.toHaveBeenCalled();
    });
});
