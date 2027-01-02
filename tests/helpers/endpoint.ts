/**
 * Drives DocumentController endpoints with in-memory repositories (no DB).
 * The calling test file jest-mocks the repository / AI modules to return these mocks.
 */
import { createHash } from 'crypto';
import type { DocumentStructure } from '../../src/types/document.types';

export const CONV_ID = '6b33d59fa7672ba936d5e30b';

export interface Row {
    conversationId: string; version: number; label: string; parent?: number; author: 'ai' | 'user';
    docx: Buffer; headRevision: number; bytesHash: string; editId?: string; createJson?: any;
}

export interface Store {
    /** Embedded conversation.document (legacy list + currentVersion). null = no document yet. */
    document: { currentVersion: number; versions: any[] } | null;
    /** document_versions rows by version. */
    rows: Map<number, Row>;
    /** Delay (ms) applied before each successive updateHead's compare-and-swap (simulates a slow request). */
    delayMs: number[];
    /** Order of repository writes, e.g. ['createVersion:2', 'commit:2']. */
    log: string[];
}

export const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export const makeStore = (): Store => ({ document: null, rows: new Map(), delayMs: [], log: [] });

/** Legacy conversation: only versions[].structure, no document_versions row. */
export const seedLegacy = (store: Store, structure: DocumentStructure, version = 1) => {
    store.document = {
        currentVersion: version,
        versions: Array.from({ length: version }, (_, i) => ({
            version: i + 1, structure: JSON.parse(JSON.stringify(structure)), prompt: 'p', fileName: structure.fileName, createdAt: new Date(),
        })),
    };
    store.rows.clear();
};

/** New-style conversation: version rows hold the docx. */
export const seedRow = (store: Store, version: number, docx: Buffer, structure?: DocumentStructure) => {
    if (!store.document) store.document = { currentVersion: 0, versions: [] };
    store.document.versions.push({ version, structure: structure ?? { title: 'T', fileName: 'sample.docx', sections: [] }, prompt: 'p', fileName: structure?.fileName ?? 'sample.docx', createdAt: new Date() });
    store.document.currentVersion = Math.max(store.document.currentVersion, version);
    store.rows.set(version, { conversationId: CONV_ID, version, label: `v${version}`, author: 'ai', docx: Buffer.from(docx), headRevision: 0, bytesHash: sha(docx) });
};

const copyRow = (r: Row | undefined): Row | null => (r ? { ...r, docx: Buffer.from(r.docx) } : null);

export const makeVersionRepoMock = (store: Store) => ({
    createVersion: jest.fn(async (v: any) => {
        if (store.rows.has(v.version)) return null;
        const row: Row = { label: `v${v.version}`, ...v, docx: Buffer.from(v.docx), headRevision: 0, bytesHash: sha(v.docx) };
        store.rows.set(v.version, row);
        store.log.push(`createVersion:${v.version}`);
        return copyRow(row);
    }),
    getVersion: jest.fn(async (_c: string, version: number) => copyRow(store.rows.get(version))),
    getLatest: jest.fn(async () => copyRow([...store.rows.values()].sort((a, b) => b.version - a.version)[0])),
    getByEditId: jest.fn(async (_c: string, editId: string) => copyRow([...store.rows.values()].find(r => r.editId === editId))),
    updateHead: jest.fn(async (_c: string, version: number, expected: number, bytes: Buffer, hash: string) => {
        const d = store.delayMs.shift() ?? 0;
        if (d) await new Promise(r => setTimeout(r, d));
        const row = store.rows.get(version);              // compare-and-swap, atomic like findOneAndUpdate
        if (!row || row.headRevision !== expected) return null;
        row.docx = Buffer.from(bytes); row.bytesHash = hash; row.headRevision += 1;
        store.log.push(`updateHead:${version}:${row.headRevision}`);
        return copyRow(row);
    }),
});

export const makeConvRepoMock = (store: Store) => ({
    findByIdAndUser: jest.fn(async () => ({ _id: CONV_ID, document: store.document ? JSON.parse(JSON.stringify(store.document)) : null })),
    commitDocumentVersion: jest.fn(async (_id: string, entry: any) => {
        if (!store.document) store.document = { currentVersion: 0, versions: [] };
        store.document.versions.push(JSON.parse(JSON.stringify(entry)));
        store.document.currentVersion = entry.version;
        store.log.push(`commit:${entry.version}`);
    }),
    // Old JSON write path: must never be called any more.
    updateDocumentVersion: jest.fn(),
    saveDocumentVersion: jest.fn(),
    getLatestDocumentVersion: jest.fn(),
});

export interface Out { status: number; json?: any; body?: Buffer; headers: Record<string, string> }

const makeRes = (resolve: (o: Out) => void): any => {
    const out: Out = { status: 200, headers: {} };
    return {
        status(c: number) { out.status = c; return this; },
        setHeader(k: string, v: string) { out.headers[k.toLowerCase()] = v; },
        json(j: any) { out.json = j; resolve(out); },
        send(b: Buffer) { out.body = b; resolve(out); },
    };
};

const call = (handler: any, req: any): Promise<Out> =>
    new Promise((resolve, reject) => handler({ userId: 'u1', params: { conversationId: CONV_ID }, query: {}, ...req }, makeRes(resolve), (err: any) => (err ? reject(err) : reject(new Error('next() without error')))));

/** Errors (AppError) reject with { statusCode }; 200/409 responses resolve. */
export const callSaveEdits = (controller: any, body: Buffer, query: Record<string, string> = {}): Promise<Out> =>
    call(controller.saveUserEdits, { body, query });

export const callDownload = (controller: any, query: Record<string, string> = {}): Promise<Out> =>
    call(controller.download, { query });

export const callGenerate = (controller: any, body: Record<string, any>): Promise<Out> =>
    call(controller.generate, { body: { conversationId: CONV_ID, ...body } });
