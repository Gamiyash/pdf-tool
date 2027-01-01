import mongoose, { Schema, Document } from 'mongoose';
import type { ConversationMemory, DocEvent } from '../context/types';

// ============================================================
// Document Version — stores each generated document snapshot
// ============================================================

export interface IDocumentVersion {
    version: number;
    structure: Record<string, any>;  // Full DocumentStructure JSON
    prompt: string;                   // The prompt that generated it
    fileName: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    createdAt: Date;
}

const DocumentVersionSchema = new Schema<IDocumentVersion>(
    {
        version: { type: Number, required: true },
        structure: { type: Schema.Types.Mixed, required: true },
        prompt: { type: String, required: true },
        fileName: { type: String, required: true },
        promptTokens: { type: Number },
        completionTokens: { type: Number },
        totalTokens: { type: Number },
        createdAt: { type: Date, default: Date.now },
    },
    { _id: false }
);

// ============================================================
// Conversation — a chat session between a user and the AI
// ============================================================

// Document event — one AI edit / user edit session / restore (src/context/types.ts DocEvent)
const DocEventSchema = new Schema<DocEvent>(
    {
        at: { type: Date, required: true },
        version: { type: Number, required: true },
        author: { type: String, enum: ['ai', 'user'], required: true },
        kind: { type: String, enum: ['create', 'ai_edit', 'user_edit', 'restore'], required: true },
        text: { type: String, default: '' },
        changed: { type: Number },
        lastAt: { type: Date },
    },
    { _id: false }
);

export interface IConversation extends Document {
    userId: string;
    title: string;
    status: 'active' | 'archived';
    lastMessageAt: Date;
    messageCount: number;
    /** @deprecated legacy string summary; read once to migrate into `memory` (src/context/memory.store.ts). */
    compactedMemory?: string;
    /** @deprecated legacy count of messages covered by compactedMemory. */
    compactedMessageCount: number;
    /** Structured conversation memory (src/context/types.ts). null until the first compaction / call. */
    memory?: ConversationMemory | null;
    /** Document change events, newest last (capped at CONTEXT_LIMITS.DOC_EVENTS_KEEP). */
    docEvents?: DocEvent[];
    document: {
        currentVersion: number;
        versions: IDocumentVersion[];
    } | null;
    createdAt: Date;
    updatedAt: Date;
}

const ConversationSchema = new Schema<IConversation>(
    {
        userId: {
            type: String,
            required: true,
            index: true,
        },
        title: {
            type: String,
            required: true,
            default: 'New Conversation',
            maxlength: 200,
        },
        status: {
            type: String,
            enum: ['active', 'archived'],
            default: 'active',
        },
        lastMessageAt: {
            type: Date,
            default: Date.now,
        },
        messageCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        compactedMemory: {
            type: String,
            default: null,
        },
        compactedMessageCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        // Written by src/context/memory.store.ts with atomic (pipeline / compare-and-set) updates.
        memory: {
            type: Schema.Types.Mixed,
            default: null,
        },
        docEvents: {
            type: [DocEventSchema],
            default: [],
        },
        document: {
            type: {
                currentVersion: { type: Number, default: 0 },
                versions: { type: [DocumentVersionSchema], default: [] },
            },
            default: null,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

// Compound index: fetch user's conversations sorted by recent activity
ConversationSchema.index({ userId: 1, updatedAt: -1 });

// Index for filtering by status
ConversationSchema.index({ userId: 1, status: 1 });

const Conversation = mongoose.model<IConversation>('Conversation', ConversationSchema);

export default Conversation;
