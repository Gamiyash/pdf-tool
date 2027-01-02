/**
 * generate(intent=edit) through the AI harness (default engine), with the model scripted.
 * Proves: the AI edits the user's latest saved head; result stored as v2 with the AI record;
 * v1 untouched; untouched blocks identical; no-change / aborted runs store nothing;
 * a retry with the same messageId returns the stored result instead of editing twice.
 */
import JSZip from 'jszip';
import { makeStore, makeConvRepoMock, makeVersionRepoMock, seedRow, callGenerate, callSaveEdits } from '../helpers/endpoint';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { withDocument, findBlock, replaceText } from '../helpers/editDocx';
import { normalizeDocx } from '../../src/services/docx-engine.service';
import { ToolCall } from '../../src/harness/model';
import { Draft } from '../../src/harness/draft';
import { viewBlocks } from '../../src/harness/view';

delete process.env.AI_EDIT_ENGINE;
process.env.HARNESS_TRACE = '0';

const store = makeStore();
const convRepo = makeConvRepoMock(store);
const versionRepo = makeVersionRepoMock(store);
const ai = { generateDocumentStructure: jest.fn(), editDocumentStructure: jest.fn() };
const messages = { linkDocumentVersion: jest.fn(async () => undefined) };
const cm = { recordDocEvent: jest.fn(async () => undefined), briefText: jest.fn(async () => '## Preferences\n- [p1] Formal tone') };
const synth = { synthesizePrompt: jest.fn(async () => 'Rewrite the chapter two opening paragraph.') };
let script: (step: number, contents: any[]) => ToolCall[] | Error = () => [];
const requests: any[] = [];

jest.mock('../../src/repositories/conversation.repository', () => ({ ConversationRepository: jest.fn(() => convRepo) }));
jest.mock('../../src/repositories/document-version.repository', () => ({
    ...jest.requireActual('../../src/repositories/document-version.repository'),
    DocumentVersionRepository: jest.fn(() => versionRepo),
}));
jest.mock('../../src/repositories/message.repository', () => ({ MessageRepository: jest.fn(() => messages) }));
jest.mock('../../src/services/ai.service', () => ({ AiService: jest.fn(() => ai) }));
jest.mock('../../src/services/prompt-synthesis.service', () => ({ PromptSynthesisService: jest.fn(() => synth) }));
jest.mock('../../src/context/context-manager', () => ({ contextManager: cm }));
jest.mock('../../src/harness/model', () => {
    const actual = jest.requireActual('../../src/harness/model');
    return {
        ...actual,
        GeminiModel: jest.fn(() => {
            const fake = new actual.FakeModel((step: number, contents: any[], req: any) => { requests.push(req); return script(step, contents); });
            return fake;
        }),
    };
});

import { DocumentController } from '../../src/controllers/document.controller';
const controller = new DocumentController();

const apply = (...ops: unknown[]): ToolCall => ({ name: 'doc_apply', args: { ops } });
const finish = (summary = 'Rewrote the opening paragraph of chapter two.'): ToolCall => ({ name: 'doc_finish', args: { summary } });
const docText = async (b: Buffer) => (await (await JSZip.loadAsync(b)).file('word/document.xml')!.async('string')).replace(/<[^>]+>/g, '');

let v1: Buffer, userSaved: Buffer, targetId: string;

beforeEach(async () => {
    store.document = null; store.rows.clear(); store.log = []; store.delayMs = [];
    jest.clearAllMocks();
    requests.length = 0;
    v1 = normalizeDocx(await buildDocx(makeSampleStructure()));
    seedRow(store, 1, v1, makeSampleStructure());
    userSaved = await withDocument(v1, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', 'medical'));
    await callSaveEdits(controller, userSaved, { baseVersion: '1', baseRevision: '0' });
    const d = await Draft.open(store.rows.get(1)!.docx);
    targetId = viewBlocks(d).find(b => b.text.startsWith('Chapter two opening'))!.id;
    script = () => [apply({ op: 'setText', id: targetId, text: 'Chapter two now opens with a rewritten paragraph.' }), finish()];
});

describe('generate: edit through the harness', () => {
    it('edits the user\'s latest head; stores v2 with the AI record; v1 untouched; headers carry the summary', async () => {
        const out = await callGenerate(controller, { intent: 'edit', messageId: 'm7' });
        const row2: any = store.rows.get(2)!;
        expect(row2).toMatchObject({ version: 2, parent: 1, author: 'ai', editId: 'm7', headRevision: 0 });
        expect(row2.ai).toMatchObject({ summary: 'Rewrote the opening paragraph of chapter two.', changedIds: [targetId], createdIds: [], deletedIds: [], steps: 1, model: 'fake' });
        expect(row2.ai.ops).toEqual([{ op: 'setText', id: targetId, text: 'Chapter two now opens with a rewritten paragraph.' }]);
        expect(store.rows.get(1)!.docx.equals(userSaved)).toBe(true);
        expect(out.body!.equals(row2.docx)).toBe(true);
        expect(out.headers).toMatchObject({ 'x-doc-version': '2', 'x-doc-revision': '0', 'x-edit-status': 'committed', 'x-edit-changed': targetId });
        expect(decodeURIComponent(out.headers['x-edit-summary'])).toBe('Rewrote the opening paragraph of chapter two.');
        const text = await docText(row2.docx);
        expect(text).toContain('medical technology');                   // the user's saved edit is kept
        expect(text).toContain('Chapter two now opens with a rewritten paragraph.');
        expect(store.log).toEqual(['updateHead:1:1', 'createVersion:2', 'commit:2']);
        expect(store.document!.versions[1]).toMatchObject({ version: 2, prompt: 'Rewrite the chapter two opening paragraph.', structure: { title: 'Sample Report', sections: [] } });
        expect(messages.linkDocumentVersion).toHaveBeenCalledWith('m7', 2);
        expect(ai.editDocumentStructure).not.toHaveBeenCalled();         // the bridge is not used
    });

    it('the model sees the brief, the user\'s saved text and the synthesized task', async () => {
        await callGenerate(controller, { intent: 'edit' });
        const first = requests[0].contents[0].parts[0].text as string;
        expect(first).toContain('[CONVERSATION BRIEF]\n## Preferences\n- [p1] Formal tone');
        expect(first).toContain('medical technology');
        expect(first).toContain('[TASK]\nRewrite the chapter two opening paragraph.');
    });

    it('records an ai_edit event with the model\'s summary (not the prompt)', async () => {
        await callGenerate(controller, { intent: 'edit' });
        expect(cm.recordDocEvent).toHaveBeenCalledWith(expect.any(String), { version: 2, author: 'ai', kind: 'ai_edit', text: 'Rewrote the opening paragraph of chapter two.', changed: 1 });
    });

    it('no change: returns the current head, stores nothing, no event', async () => {
        script = () => [finish('There is no such section, so nothing was changed.')];
        const out = await callGenerate(controller, { intent: 'edit', messageId: 'm8' });
        expect(out.headers['x-edit-status']).toBe('no-change');
        expect(out.headers['x-doc-version']).toBe('1');
        expect(out.headers['x-doc-revision']).toBe('1');
        expect(out.body!.equals(store.rows.get(1)!.docx)).toBe(true);
        expect(store.rows.has(2)).toBe(false);
        expect(cm.recordDocEvent).not.toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ kind: 'ai_edit' }));
    });

    it('an aborted run returns an error and stores nothing', async () => {
        script = () => new Error('503 Service Unavailable: high demand');
        await expect(callGenerate(controller, { intent: 'edit' })).rejects.toMatchObject({ statusCode: 503 });
        script = () => [apply({ op: 'setText', id: 'BADBAD00', text: 'x' })];
        await expect(callGenerate(controller, { intent: 'edit' })).rejects.toMatchObject({ statusCode: 422 });
        expect(store.rows.has(2)).toBe(false);
        expect(store.document!.currentVersion).toBe(1);
    });

    it('a retry with the same messageId returns the stored v2 without calling the AI again', async () => {
        await callGenerate(controller, { intent: 'edit', messageId: 'm9' });
        const calls = requests.length;
        const again = await callGenerate(controller, { intent: 'edit', messageId: 'm9' });
        expect(requests.length).toBe(calls);
        expect(synth.synthesizePrompt).toHaveBeenCalledTimes(1);
        expect(again.headers['x-doc-version']).toBe('2');
        expect(again.body!.equals(store.rows.get(2)!.docx)).toBe(true);
        expect(store.rows.has(3)).toBe(false);
    });

    it('a user save that lands during the AI run makes the edit fail with 409 (nothing overwritten)', async () => {
        script = (step) => {
            if (step === 1) store.rows.get(1)!.headRevision += 1; // simulate a save committed meanwhile
            return [apply({ op: 'setText', id: targetId, text: 'x' }), finish()];
        };
        await expect(callGenerate(controller, { intent: 'edit' })).rejects.toMatchObject({ statusCode: 409 });
        expect(store.rows.has(2)).toBe(false);
    });

    it('AI_EDIT_ENGINE=bridge still uses the old path', async () => {
        process.env.AI_EDIT_ENGINE = 'bridge';
        ai.editDocumentStructure.mockImplementation(async () => ({ editResult: { updatedSections: [], deletedIds: [] }, usageMetadata: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }));
        try {
            await callGenerate(controller, { intent: 'edit' });
            expect(ai.editDocumentStructure).toHaveBeenCalled();
            expect(requests.length).toBe(0);
        } finally { delete process.env.AI_EDIT_ENGINE; }
    });
});
