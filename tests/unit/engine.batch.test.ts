/** Phase 0: edits through the engine touch only their target and are atomic. */
import type { AutomationHandle } from '@docx-editor.dev/core/dist/automation';
import { DocxDocument, normalizeDocx } from '../../src/services/docx-engine.service';
import { buildRichDocx, buildBigDocx } from '../helpers/richDoc';
import { blockDelta, diffPackages } from '../helpers/canon';

let base: Buffer;
beforeAll(async () => { base = normalizeDocx(await buildRichDocx()); });

/** Open base, find the paragraph whose text starts with `prefix`, run fn, return saved bytes. */
const edit = (fn: (doc: DocxDocument, at: (prefix: string) => AutomationHandle) => void): Buffer => {
    const doc = DocxDocument.open(base);
    try {
        const ps = doc.paragraphs();
        const at = (prefix: string) => {
            const p = ps.find(x => doc.text(x.handle).startsWith(prefix));
            if (!p) throw new Error(`no paragraph starting with "${prefix}"`);
            return p.handle;
        };
        fn(doc, at);
        return doc.save();
    } finally { doc.dispose(); }
};

describe('engine: one edit changes only its target', () => {
    it('text edit in a paragraph: exactly one body block changes, no other part', async () => {
        const out = edit((d, at) => expect(d.execute([{ op: 'insertText', at: { paragraph: at('Link: '), at: 'end' }, text: ' (edited)' }]).ok).toBe(true));
        const delta = await blockDelta(base, out);
        expect(delta.changed).toHaveLength(1);
        expect(delta.gone).toBe(1);
        expect(delta.changed[0]).toContain('(edited)');
        expect((await diffPackages(base, out)).filter(p => p !== 'word/document.xml')).toEqual([]);
    });

    it('table cell edit: only the table block changes', async () => {
        const out = edit((d, at) => expect(d.execute([{ op: 'replaceSpan', span: { paragraph: at('d') }, text: 'cell edited' }]).ok).toBe(true));
        const delta = await blockDelta(base, out);
        expect(delta.changed).toHaveLength(1);
        expect(delta.changed[0].startsWith('<w:tbl>')).toBe(true);
    });

    it('alignment change: only that paragraph changes', async () => {
        const out = edit((d, at) => expect(d.execute([{ op: 'setParagraphFormat', paragraph: { paragraph: at('level0 a') }, format: { alignment: 'Centered' } }]).ok).toBe(true));
        const delta = await blockDelta(base, out);
        expect(delta.changed).toHaveLength(1);
        expect(delta.changed[0]).toContain('<w:jc w:val="center">');
    });

    it('delete a paragraph: one block gone, nothing else changed', async () => {
        const out = edit((d, at) => expect(d.execute([{ op: 'deleteParagraph', paragraph: at('Field: ') }]).ok).toBe(true));
        const delta = await blockDelta(base, out);
        expect(delta.changed).toHaveLength(0);
        expect(delta.gone).toBe(1);
    });
});

describe('engine: batches', () => {
    it('atomic: one invalid op => nothing applied, revision unchanged', () => {
        edit((d, at) => {
            const rev = d.revision;
            const r = d.execute([
                { op: 'insertText', at: { paragraph: at('last para'), at: 'end' }, text: 'X' },
                { op: 'setStyle', span: { paragraph: at('Landscape') }, name: 'NoSuchStyle' },
            ]);
            expect(r.ok).toBe(false);
            expect(r.results[0].status).toBe('skipped');
            expect(r.changed).toBe(false);
            expect(d.revision).toBe(rev);
            expect(d.text(at('last para'))).toBe('last para');
        });
    });

    it('stale revision is refused and nothing is applied', () => {
        edit((d, at) => {
            const planned = d.revision;
            d.execute([{ op: 'insertText', at: { paragraph: at('last para'), at: 'end' }, text: '!' }]);
            const r = d.execute([{ op: 'insertText', at: { paragraph: at('last para'), at: 'end' }, text: '?' }], planned);
            expect(r.ok).toBe(false);
            expect(r.results[0]).toMatchObject({ status: 'error', error: { code: 'stale-revision' } });
            expect(d.text(at('last para'))).toBe('last para!');
        });
    });

    it('two ops restructuring the same paragraph in one batch are refused', () => {
        edit((d, at) => {
            const p = at('last para');
            const r = d.execute([
                { op: 'insertParagraph', anchor: { paragraph: p }, where: 'before', text: 'a' },
                { op: 'insertText', at: { paragraph: p, at: 'end' }, text: 'b' },
            ]);
            expect(r.ok).toBe(false);
            expect(r.results[1]).toMatchObject({ status: 'error', error: { code: 'conflicting-operations' } });
        });
    });
});

describe('engine: performance', () => {
    it('3000 paragraphs: open + read ids + edit + save under 5 s', async () => {
        const big = await buildBigDocx(3000);
        const t = Date.now();
        const doc = DocxDocument.open(big);
        try {
            const ps = doc.paragraphs();
            expect(ps).toHaveLength(3000);
            doc.execute([{ op: 'insertText', at: { paragraph: ps[1500].handle, at: 'end' }, text: ' x' }]);
            doc.save();
        } finally { doc.dispose(); }
        expect(Date.now() - t).toBeLessThan(5000);
    });
});
