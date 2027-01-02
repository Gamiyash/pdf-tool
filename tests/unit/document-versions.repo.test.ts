/** DocumentVersionRepository against a mocked mongoose model: the queries it sends. */
const model = { create: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn() };
jest.mock('../../src/models/document-version.model', () => ({ __esModule: true, default: model }));

import { Types } from 'mongoose';
import { DocumentVersionRepository, sha256, MAX_DOCX_BYTES } from '../../src/repositories/document-version.repository';

const CID = '6b33d59fa7672ba936d5e30b';
const chain = (value: any) => {
    const q: any = { sort: jest.fn(() => q), lean: jest.fn(() => q), exec: jest.fn(async () => value) };
    return q;
};
const repo = new DocumentVersionRepository();
const bytes = Buffer.from('docx-bytes');

beforeEach(() => jest.clearAllMocks());

describe('DocumentVersionRepository', () => {
    it('createVersion stores bytes, sha256, headRevision 0 and a default label', async () => {
        model.create.mockImplementation(async (d: any) => ({ toObject: () => d }));
        const row = await repo.createVersion({ conversationId: CID, version: 3, parent: 2, author: 'ai', docx: bytes });
        const arg = model.create.mock.calls[0][0];
        expect(arg).toMatchObject({ version: 3, parent: 2, author: 'ai', headRevision: 0, label: 'v3', bytesHash: sha256(bytes) });
        expect(arg.conversationId).toBeInstanceOf(Types.ObjectId);
        expect(row!.docx.equals(bytes)).toBe(true);
    });

    it('createVersion returns null on a duplicate (conversationId, version)', async () => {
        model.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 11000 }));
        expect(await repo.createVersion({ conversationId: CID, version: 1, author: 'ai', docx: bytes })).toBeNull();
    });

    it('createVersion rethrows other errors', async () => {
        model.create.mockRejectedValue(new Error('db down'));
        await expect(repo.createVersion({ conversationId: CID, version: 1, author: 'ai', docx: bytes })).rejects.toThrow('db down');
    });

    it('[B31] every write refuses a docx over the storage limit (413) and stores nothing', async () => {
        const big = Buffer.alloc(MAX_DOCX_BYTES + 1);
        await expect(repo.createVersion({ conversationId: CID, version: 2, author: 'ai', docx: big })).rejects.toMatchObject({ statusCode: 413, message: expect.stringMatching(/limit is 15 MB.*Nothing was saved/) });
        await expect(repo.updateHead(CID, 1, 0, big, sha256(big))).rejects.toMatchObject({ statusCode: 413 });
        expect(model.create).not.toHaveBeenCalled();
        expect(model.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('a docx of exactly the limit is stored', async () => {
        model.create.mockImplementation(async (d: any) => ({ toObject: () => d }));
        const max = Buffer.alloc(MAX_DOCX_BYTES);
        expect(await repo.createVersion({ conversationId: CID, version: 2, author: 'ai', docx: max })).not.toBeNull();
    });

    it('getVersion converts a BSON Binary (lean) to a Buffer', async () => {
        model.findOne.mockReturnValue(chain({ version: 1, docx: { buffer: new Uint8Array(bytes) } }));
        const row = await repo.getVersion(CID, 1);
        expect(model.findOne.mock.calls[0][0]).toMatchObject({ version: 1 });
        expect(Buffer.isBuffer(row!.docx) && row!.docx.equals(bytes)).toBe(true);
    });

    it('getLatest sorts by version descending', async () => {
        const q = chain({ version: 4, docx: bytes });
        model.findOne.mockReturnValue(q);
        expect((await repo.getLatest(CID))!.version).toBe(4);
        expect(q.sort).toHaveBeenCalledWith({ version: -1 });
    });

    it('updateHead is a compare-and-swap on headRevision and increments it', async () => {
        model.findOneAndUpdate.mockReturnValue(chain({ version: 1, headRevision: 6, docx: bytes }));
        const row = await repo.updateHead(CID, 1, 5, bytes, 'h');
        const [filter, update, opts] = model.findOneAndUpdate.mock.calls[0];
        expect(filter).toMatchObject({ version: 1, headRevision: 5 });
        expect(update).toEqual({ $set: { docx: bytes, bytesHash: 'h' }, $inc: { headRevision: 1 } });
        expect(opts).toMatchObject({ returnDocument: 'after' });
        expect(row!.headRevision).toBe(6);
    });

    it('updateHead returns null when the revision does not match', async () => {
        model.findOneAndUpdate.mockReturnValue(chain(null));
        expect(await repo.updateHead(CID, 1, 0, bytes, 'h')).toBeNull();
    });
});
