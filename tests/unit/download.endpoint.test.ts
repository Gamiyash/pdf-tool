/** GET download: returns the stored docx bytes of a version (no rebuild), with version/revision headers. */
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { withDocument, findBlock, replaceText } from '../helpers/editDocx';
import { makeStore, makeConvRepoMock, makeVersionRepoMock, seedRow, seedLegacy, callDownload, callSaveEdits } from '../helpers/endpoint';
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
const controller = new DocumentController();

let base: Buffer;
beforeAll(async () => { base = await buildDocx(makeSampleStructure()); });
beforeEach(() => { store.document = null; store.rows.clear(); store.log = []; store.delayMs = []; jest.clearAllMocks(); });

describe('GET download', () => {
    it('returns the stored bytes byte-identical, with X-Doc-Version / X-Doc-Revision', async () => {
        seedRow(store, 1, base, makeSampleStructure());
        const out = await callDownload(controller);
        expect(out.body!.equals(base)).toBe(true);
        expect(out.headers['x-doc-version']).toBe('1');
        expect(out.headers['x-doc-revision']).toBe('0');
        expect(out.headers['content-disposition']).toContain('sample.docx');
        expect(out.headers['content-length']).toBe(String(base.length));
    });

    it('returns what the user saved, not a rebuild', async () => {
        seedRow(store, 1, base);
        const edited = await withDocument(base, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', 'medical'));
        await callSaveEdits(controller, edited, { baseVersion: '1', baseRevision: '0' });
        const out = await callDownload(controller);
        expect(out.body!.equals(edited)).toBe(true);
        expect(out.headers['x-doc-revision']).toBe('1');
    });

    it('?version=N returns that version (default = current)', async () => {
        const v2 = await withDocument(base, ctx => replaceText(findBlock(ctx, 'Example Corp builds'), 'legal', 'v2'));
        seedRow(store, 1, base);
        seedRow(store, 2, v2);
        expect((await callDownload(controller)).body!.equals(v2)).toBe(true);
        const old = await callDownload(controller, { version: '1' });
        expect(old.body!.equals(base)).toBe(true);
        expect(old.headers['x-doc-version']).toBe('1');
    });

    it('400 for a non-numeric version, 404 for an unknown one or no document', async () => {
        seedRow(store, 1, base);
        await expect(callDownload(controller, { version: 'x' })).rejects.toMatchObject({ statusCode: 400 });
        await expect(callDownload(controller, { version: '5' })).rejects.toMatchObject({ statusCode: 404 });
        await expect(callDownload(controller, { version: '0' })).rejects.toMatchObject({ statusCode: 404 });
        store.document = null; store.rows.clear();
        await expect(callDownload(controller)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('legacy conversation (JSON only): migrated once to a normalized docx, then served from storage', async () => {
        seedLegacy(store, makeSampleStructure());
        const first = await callDownload(controller);
        const second = await callDownload(controller);
        expect(versionRepo.createVersion).toHaveBeenCalledTimes(1);
        expect(versionRepo.createVersion.mock.calls[0][0]).toMatchObject({ version: 1, author: 'ai' });
        expect(first.body!.equals(second.body!)).toBe(true);
        expect(first.body!.equals(store.rows.get(1)!.docx)).toBe(true);
        expect(await partXml(first.body!, 'word/document.xml')).toContain('w14:paraId');   // normalized by the engine
        expect(first.headers['x-doc-revision']).toBe('0');
    });
});
