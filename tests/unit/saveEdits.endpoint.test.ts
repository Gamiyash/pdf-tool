/**
 * saveUserEdits as the browser calls it: the editor's docx bytes are stored as-is on the head of the
 * current version, revision-checked. Nothing is parsed or rebuilt. DB and AI are mocked (in-memory).
 */
import fs from 'fs';
import JSZip from 'jszip';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { withDocument, findBlock, replaceText } from '../helpers/editDocx';
import { makeStore, makeConvRepoMock, makeVersionRepoMock, seedRow, seedLegacy, callSaveEdits, sha } from '../helpers/endpoint';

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

import { DocumentController, MAX_DOCX_BYTES } from '../../src/controllers/document.controller';
const controller = new DocumentController();

let base: Buffer;
const edit = (word: string, from: Buffer = base) =>
    withDocument(from, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', word));
const q = (v: number | string, r: number | string) => ({ baseVersion: String(v), baseRevision: String(r) });
const head = (v = 1) => store.rows.get(v)!;

beforeAll(async () => { base = await buildDocx(makeSampleStructure()); });

beforeEach(() => {
    store.document = null; store.rows.clear(); store.delayMs = []; store.log = [];
    jest.clearAllMocks();
    seedRow(store, 1, base);
});

afterEach(() => expect(convRepo.updateDocumentVersion).not.toHaveBeenCalled());   // old JSON write path is gone

describe('POST save-edits: byte storage', () => {
    it('stores the exact bytes the editor sent and bumps the revision', async () => {
        const body = await edit('medical');
        const out = await callSaveEdits(controller, body, q(1, 0));
        expect(out.status).toBe(200);
        expect(out.json).toEqual({ success: true, version: 1, revision: 1, changed: true });
        expect(head().docx.equals(body)).toBe(true);
        expect(head().bytesHash).toBe(sha(body));
        expect(head().headRevision).toBe(1);
    });

    it('consecutive saves each carry the revision they were based on', async () => {
        await callSaveEdits(controller, await edit('one'), q(1, 0));
        const second = await edit('two');
        const out = await callSaveEdits(controller, second, q(1, 1));
        expect(out.json).toMatchObject({ revision: 2, changed: true });
        expect(head().docx.equals(second)).toBe(true);
    });

    it('[B1/B17 replaced] a no-edit save (same bytes) writes nothing and reports changed:false', async () => {
        const out = await callSaveEdits(controller, Buffer.from(base), q(1, 0));
        expect(out.json).toEqual({ success: true, version: 1, revision: 0, changed: false });
        expect(versionRepo.updateHead).not.toHaveBeenCalled();
        expect(head().headRevision).toBe(0);
    });

    it('[B1/B17 replaced] stored bytes are never parsed or rebuilt (header edit survives verbatim)', async () => {
        const zip = await JSZip.loadAsync(base);
        const xml = (await zip.file('word/header1.xml')!.async('string')).replace('Sample Header', 'New Header');
        zip.file('word/header1.xml', xml);
        const body = (await zip.generateAsync({ type: 'nodebuffer' })) as Buffer;
        await callSaveEdits(controller, body, q(1, 0));
        expect(head().docx.equals(body)).toBe(true);
    });

    it('legacy conversation (JSON only): migrated once, then the save is stored', async () => {
        seedLegacy(store, makeSampleStructure());
        const body = await edit('legacy');
        const out = await callSaveEdits(controller, body, q(1, 0));
        expect(out.json).toMatchObject({ version: 1, revision: 1, changed: true });
        expect(versionRepo.createVersion).toHaveBeenCalledTimes(1);
        expect(head().docx.equals(body)).toBe(true);
        await callSaveEdits(controller, await edit('again'), q(1, 1));
        expect(versionRepo.createVersion).toHaveBeenCalledTimes(1);
    });

    it('404 when the conversation has no document', async () => {
        store.document = null; store.rows.clear();
        await expect(callSaveEdits(controller, base, q(1, 0))).rejects.toMatchObject({ statusCode: 404 });
    });
});

describe('POST save-edits: validation', () => {
    it.each([
        ['no params', {}],
        ['only baseVersion', { baseVersion: '1' }],
        ['only baseRevision', { baseRevision: '0' }],
        ['non-numeric', { baseVersion: 'abc', baseRevision: '0' }],
        ['negative', { baseVersion: '1', baseRevision: '-1' }],
        ['legacy ?version=', { version: '1' }],
    ])('[B29] 400 without valid baseVersion/baseRevision (%s), nothing written', async (_n, query) => {
        await expect(callSaveEdits(controller, await edit('X'), query as any)).rejects.toMatchObject({ statusCode: 400 });
        expect(versionRepo.updateHead).not.toHaveBeenCalled();
        expect(head().docx.equals(base)).toBe(true);
    });

    it('rejects an empty body with 400', async () => {
        await expect(callSaveEdits(controller, Buffer.alloc(0), q(1, 0))).rejects.toMatchObject({ statusCode: 400 });
    });

    it('[B22] a corrupt / non-docx body is rejected with 400, not a 500 crash', async () => {
        await expect(callSaveEdits(controller, Buffer.from('not a zip'), q(1, 0))).rejects.toMatchObject({ statusCode: 400 });
        expect(head().docx.equals(base)).toBe(true);
    });

    it('[B22] a zip without word/document.xml is rejected with 400', async () => {
        const zip = new JSZip(); zip.file('hello.txt', 'hi');
        const body = (await zip.generateAsync({ type: 'nodebuffer' })) as Buffer;
        await expect(callSaveEdits(controller, body, q(1, 0))).rejects.toMatchObject({ statusCode: 400 });
    });

    it('[B31] a body over 15 MB is rejected with 413', async () => {
        expect(MAX_DOCX_BYTES).toBe(15 * 1024 * 1024);
        await expect(callSaveEdits(controller, Buffer.alloc(MAX_DOCX_BYTES + 1), q(1, 0))).rejects.toMatchObject({ statusCode: 413 });
        expect(versionRepo.updateHead).not.toHaveBeenCalled();
    });
});

describe('POST save-edits: concurrency', () => {
    it('[B29/B30] 409 when baseVersion is not the current version (old version / AI made a new one), nothing written', async () => {
        seedRow(store, 2, base);                                         // AI edit created v2
        const out = await callSaveEdits(controller, await edit('LATE'), q(1, 0));
        expect(out.status).toBe(409);
        expect(out.json).toMatchObject({ code: 'stale', currentVersion: 2, currentRevision: 0 });
        expect(versionRepo.updateHead).not.toHaveBeenCalled();
        expect(head(1).docx.equals(base)).toBe(true);
        expect(head(2).docx.equals(base)).toBe(true);
    });

    it('[B30] 409 when baseRevision is outdated, nothing written', async () => {
        const first = await edit('FIRST');
        await callSaveEdits(controller, first, q(1, 0));
        const out = await callSaveEdits(controller, await edit('STALE'), q(1, 0));
        expect(out.status).toBe(409);
        expect(out.json).toMatchObject({ code: 'stale', currentVersion: 1, currentRevision: 1 });
        expect(head().docx.equals(first)).toBe(true);
    });

    it('[B23] an OLDER save that finishes last must not overwrite a NEWER one', async () => {
        const older = await edit('OLDER');
        const newer = await edit('NEWER');
        store.delayMs = [300, 0];                       // first request's write is slow (busy server / network)
        const [o, n] = await Promise.all([
            callSaveEdits(controller, older, q(1, 0)),
            new Promise(r => setTimeout(r, 20)).then(() => callSaveEdits(controller, newer, q(1, 0))),
        ]);
        expect(n.json).toMatchObject({ changed: true, revision: 1 });
        expect(o.status).toBe(409);
        expect(o.json).toMatchObject({ code: 'stale', currentRevision: 1 });
        expect(head().docx.equals(newer)).toBe(true);
    });
});

describe('DEBUG_CAPTURE_SAVES', () => {
    const spies: jest.SpyInstance[] = [];
    afterEach(() => { process.env.DEBUG_CAPTURE_SAVES = '0'; spies.splice(0).forEach(s => s.mockRestore()); });

    it('writes the stored head as .before.docx and the editor bytes as .after.docx', async () => {
        process.env.DEBUG_CAPTURE_SAVES = '1';
        const written: Record<string, Buffer> = {};
        spies.push(jest.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined));
        spies.push(jest.spyOn(fs, 'writeFileSync').mockImplementation((p: any, d: any) => { written[String(p)] = d; }));
        const body = await edit('captured');
        const out = await callSaveEdits(controller, body, q(1, 0));
        expect(out.json).toMatchObject({ changed: true });
        const after = Object.keys(written).find(k => k.endsWith('.after.docx'))!;
        const before = Object.keys(written).find(k => k.endsWith('.before.docx'))!;
        expect(written[after].equals(body)).toBe(true);
        expect(written[before].equals(base)).toBe(true);
    });

    it('a failing capture does not break the save', async () => {
        process.env.DEBUG_CAPTURE_SAVES = '1';
        spies.push(jest.spyOn(fs, 'mkdirSync').mockImplementation(() => { throw new Error('disk full'); }));
        const out = await callSaveEdits(controller, await edit('x'), q(1, 0));
        expect(out.json).toMatchObject({ changed: true });
    });
});
