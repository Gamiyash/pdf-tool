/**
 * The only module that talks to the editor's headless engine (@docx-editor.dev/core).
 *
 * The browser editor and this backend use the same engine and serializer (pin both to the
 * same exact version), so a document saved here is normalized exactly like one saved by the
 * editor. Block identity is the paragraph's `w14:paraId`, which the engine mints, persists
 * and de-duplicates (first occurrence keeps its id).
 *
 * Knows nothing about the AI or about our JSON schema.
 */
import type {
    AutomationBatchResponse,
    AutomationHandle,
    AutomationHost,
    AutomationOperation,
} from '@docx-editor.dev/core/dist/automation';

// Types come from the dist path (our tsconfig uses node10 resolution, which ignores package
// "exports"); the runtime import must use the exported subpath.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const automation: typeof import('@docx-editor.dev/core/dist/automation') = require('@docx-editor.dev/core/automation');

export class DocxEngineError extends Error {
    constructor(public readonly code: string, message: string, public readonly detail?: string) {
        super(message);
        this.name = 'DocxEngineError';
    }
}

export interface EngineParagraph {
    /** `w14:paraId` — stable across saves. */
    id: string;
    /** Engine handle, valid only for this open document. */
    handle: AutomationHandle;
}

export class DocxDocument {
    private readonly body: AutomationHandle;
    private disposed = false;

    private constructor(private readonly host: AutomationHost) {
        const doc = this.single({ op: 'getDocument' });
        this.body = this.single({ op: 'getBody', document: doc });
    }

    /** Open docx bytes. Throws DocxEngineError('invalid-docx') for non-docx / hostile packages. */
    static open(bytes: Buffer | Uint8Array): DocxDocument {
        let r: ReturnType<typeof automation.createServerAutomationHost>;
        try {
            r = automation.createServerAutomationHost(new Uint8Array(bytes));
        } catch (e) {
            throw new DocxEngineError('invalid-docx', 'The file is not a readable DOCX package', (e as Error).message);
        }
        if (!r.ok) throw new DocxEngineError('invalid-docx', `The file is not a valid DOCX (${r.reason})`, r.detail);
        return new DocxDocument(r.host);
    }

    /** Current revision; increases by one per committed batch. */
    get revision(): number {
        return this.host.revision();
    }

    /** Body paragraphs in reading order (including table cells), with their paraIds. */
    paragraphs(): EngineParagraph[] {
        const res = this.host.execute({ operations: [{ op: 'getParagraphs', body: this.body }] });
        const handles = this.valueOf(res, 0, 'handles').handles as AutomationHandle[];
        if (handles.length === 0) return [];
        const ids = this.host.execute({ operations: handles.map(p => ({ op: 'getParagraphId', paragraph: p }) as AutomationOperation) });
        return handles.map((handle, i) => ({ id: this.valueOf(ids, i, 'text').text as string, handle }));
    }

    /** Handle for a paraId, or undefined when no paragraph has it. */
    handleFor(id: string): AutomationHandle | undefined {
        return this.paragraphs().find(p => p.id === id)?.handle;
    }

    /** Plain text of a paragraph (model projection: fields as U+FFFC). */
    text(handle: AutomationHandle): string {
        const res = this.host.execute({ operations: [{ op: 'getText', target: handle, projection: 'model' }] });
        return this.valueOf(res, 0, 'text').text as string;
    }

    /**
     * Run one atomic batch: queries answer against the state at the start, commands commit
     * together, and if any operation is refused nothing is written.
     */
    execute(operations: AutomationOperation[], expectedRevision?: number): AutomationBatchResponse {
        this.assertOpen();
        return this.host.execute({ operations, expectedRevision });
    }

    /** Serialize the current document. */
    save(): Buffer {
        this.assertOpen();
        const s = this.host.save();
        if (!s.ok) throw new DocxEngineError(s.error.code, s.error.message, s.error.detail);
        return Buffer.from(s.bytes);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.host.dispose();
    }

    private single(op: AutomationOperation): AutomationHandle {
        const res = this.host.execute({ operations: [op] });
        return this.valueOf(res, 0, 'handle').handle as AutomationHandle;
    }

    private valueOf(res: AutomationBatchResponse, i: number, kind: string): any {
        const r = res.results[i];
        if (!r || r.status !== 'ok') {
            const err = r && r.status === 'error' ? r.error : undefined;
            throw new DocxEngineError(err?.code ?? 'skipped', err?.message ?? 'operation was not executed', err?.detail);
        }
        if (r.value.kind !== kind) throw new DocxEngineError('unexpected-value', `expected ${kind}, got ${r.value.kind}`);
        return r.value;
    }

    private assertOpen(): void {
        if (this.disposed) throw new DocxEngineError('disposed', 'document is disposed');
    }
}

/** Open, run `fn`, always dispose. */
export const withDocx = <T>(bytes: Buffer | Uint8Array, fn: (doc: DocxDocument) => T): T => {
    const doc = DocxDocument.open(bytes);
    try {
        return fn(doc);
    } finally {
        doc.dispose();
    }
};

/** Open and save once: the same normalization the browser editor applies; mints paraIds. */
export const normalizeDocx = (bytes: Buffer | Uint8Array): Buffer => withDocx(bytes, d => d.save());
