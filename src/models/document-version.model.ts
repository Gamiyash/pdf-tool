import mongoose, { Schema, Types } from 'mongoose';

// ============================================================
// Stored document version — the DOCX file is the source of truth.
// One row per version; user autosaves replace `docx` of the current version (headRevision++).
// ============================================================

export type VersionAuthor = 'ai' | 'user';

export interface AiEditRecord {
    summary: string;
    ops: unknown[];
    changedIds: string[];
    createdIds: string[];
    deletedIds: string[];
    model: string;
    runId: string;
    steps: number;
    usage: { input: number; output: number; thoughts: number; cached: number };
    ms: number;
}

export interface IStoredVersion {
    conversationId: Types.ObjectId;
    version: number;
    label: string;
    parent?: number;
    author: VersionAuthor;
    docx: Buffer;
    /** Increases by one per stored user save; starts at 0. */
    headRevision: number;
    /** sha256 hex of `docx`. */
    bytesHash: string;
    editId?: string;
    /** The AI JSON a created version was built from (debugging only, never read back for edits). */
    createJson?: Record<string, any>;
    /** AI harness edit that produced this version: summary, ops, changed ids, usage. */
    ai?: AiEditRecord;
    createdAt: Date;
    updatedAt: Date;
}

const StoredVersionSchema = new Schema<IStoredVersion>(
    {
        conversationId: { type: Schema.Types.ObjectId, required: true, index: true },
        version: { type: Number, required: true },
        label: { type: String, required: true },
        parent: { type: Number },
        author: { type: String, enum: ['ai', 'user'], required: true },
        docx: { type: Buffer, required: true },
        headRevision: { type: Number, required: true, default: 0 },
        bytesHash: { type: String, required: true },
        editId: { type: String },
        createJson: { type: Schema.Types.Mixed },
        ai: { type: Schema.Types.Mixed },
    },
    { timestamps: true, collection: 'document_versions' }
);

StoredVersionSchema.index({ conversationId: 1, version: 1 }, { unique: true });
StoredVersionSchema.index({ conversationId: 1, editId: 1 }, { sparse: true });

const DocumentVersion = mongoose.model<IStoredVersion>('DocumentVersion', StoredVersionSchema);

export default DocumentVersion;
