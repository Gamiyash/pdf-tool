import { createHash } from 'crypto';
import { Types } from 'mongoose';
import DocumentVersion, { AiEditRecord, IStoredVersion, VersionAuthor } from '../models/document-version.model';
import { AppError } from '../middleware/error.middleware';

/**
 * Largest docx we store: a MongoDB document holds at most 16 MB (B31), and the row also carries
 * metadata. Checked on every write (create, AI edit, user save) so no path can hit the BSON limit.
 */
export const MAX_DOCX_BYTES = 15 * 1024 * 1024;

const assertStorable = (bytes: Buffer): void => {
    if (bytes.length > MAX_DOCX_BYTES) {
        const mb = (n: number) => (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '');
        throw new AppError(413, `The document is ${mb(bytes.length)} MB; the limit is ${mb(MAX_DOCX_BYTES)} MB (large images are the usual cause). Nothing was saved.`);
    }
};

export const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** lean() returns BSON Binary for Buffer fields; give callers a plain Buffer. */
const toBuffer = (v: any): Buffer => {
    if (Buffer.isBuffer(v)) return v;
    if (v && v.buffer) return Buffer.from(v.buffer);
    return Buffer.from(v ?? []);
};

const out = (row: any): IStoredVersion | null => (row ? { ...row, docx: toBuffer(row.docx) } : null);

export interface NewVersion {
    conversationId: string;
    version: number;
    label?: string;
    parent?: number;
    author: VersionAuthor;
    docx: Buffer;
    editId?: string;
    createJson?: Record<string, any>;
    ai?: AiEditRecord;
}

/**
 * document_versions: one row per version holding the full docx.
 * Write a row first, then move conversation.document.currentVersion (crash safety).
 */
export class DocumentVersionRepository {
    /** Returns the stored row, or null when (conversationId, version) already exists. */
    async createVersion(v: NewVersion): Promise<IStoredVersion | null> {
        assertStorable(v.docx);
        try {
            const row = await DocumentVersion.create({
                conversationId: new Types.ObjectId(v.conversationId),
                version: v.version,
                label: v.label ?? `v${v.version}`,
                parent: v.parent,
                author: v.author,
                docx: v.docx,
                headRevision: 0,
                bytesHash: sha256(v.docx),
                editId: v.editId,
                createJson: v.createJson,
                ai: v.ai,
            });
            return out(row.toObject());
        } catch (e: any) {
            if (e?.code === 11000) return null;
            throw e;
        }
    }

    async getVersion(conversationId: string, version: number): Promise<IStoredVersion | null> {
        return out(await DocumentVersion.findOne({ conversationId: new Types.ObjectId(conversationId), version }).lean().exec());
    }

    /** The version an AI edit with this id produced (idempotent retries). */
    async getByEditId(conversationId: string, editId: string): Promise<IStoredVersion | null> {
        return out(await DocumentVersion.findOne({ conversationId: new Types.ObjectId(conversationId), editId }).lean().exec());
    }

    async getLatest(conversationId: string): Promise<IStoredVersion | null> {
        return out(await DocumentVersion.findOne({ conversationId: new Types.ObjectId(conversationId) }).sort({ version: -1 }).lean().exec());
    }

    /**
     * Replace the head bytes of a version if nobody saved in between (compare-and-swap on headRevision).
     * Returns the updated row, or null when the stored revision is not `expectedRevision`.
 * Both writes throw AppError 413 above MAX_DOCX_BYTES.
     */
    async updateHead(conversationId: string, version: number, expectedRevision: number, bytes: Buffer, hash: string): Promise<IStoredVersion | null> {
        assertStorable(bytes);
        return out(await DocumentVersion.findOneAndUpdate(
            { conversationId: new Types.ObjectId(conversationId), version, headRevision: expectedRevision },
            { $set: { docx: bytes, bytesHash: hash }, $inc: { headRevision: 1 } },
            { returnDocument: 'after' }
        ).lean().exec());
    }
}
