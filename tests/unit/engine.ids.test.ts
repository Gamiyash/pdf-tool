/** Phase 0: w14:paraId is a reliable block id (headless engine; the browser is checked manually). */
import JSZip from 'jszip';
import { DocxDocument, normalizeDocx, withDocx } from '../../src/services/docx-engine.service';
import { buildRichDocx } from '../helpers/richDoc';
import { paraIds, readPkg } from '../helpers/canon';

const ids = (buf: Buffer) => withDocx(buf, d => d.paragraphs().map(p => p.id));
const texts = (buf: Buffer) => withDocx(buf, d => d.paragraphs().map(p => d.text(p.handle)));
const mutateDocument = async (buf: Buffer, fn: (xml: string) => string) => {
    const z = await JSZip.loadAsync(buf);
    z.file('word/document.xml', fn(await z.file('word/document.xml')!.async('string')));
    return z.generateAsync({ type: 'nodebuffer' });
};
/** The `w:p` element whose text contains `needle`. */
const paraXml = (xml: string, needle: string) =>
    [...xml.matchAll(/<w:p [^>]*>(?:(?!<\/w:p>).)*?<\/w:p>/gs)].map(m => m[0]).find(p => p.includes(needle))!;

describe('engine: paragraph ids', () => {
    let rich: Buffer, base: Buffer;
    beforeAll(async () => { rich = await buildRichDocx(); base = normalizeDocx(rich); });

    it('every paragraph gets a unique id, the same on every open', () => {
        const a = ids(rich), b = ids(rich);
        expect(new Set(a).size).toBe(a.length);
        expect(b).toEqual(a);
    });

    it('ids are written into the saved file and survive save + reopen', async () => {
        const xml = (await readPkg(base)).xml['word/document.xml'];
        expect(paraIds(xml).length).toBeGreaterThanOrEqual(ids(rich).length);
        expect(ids(base)).toEqual(ids(rich));
    });

    it('ids we write ourselves are kept', async () => {
        let n = 0;
        const custom = await mutateDocument(base, x => x.replace(/w14:paraId="[^"]+"/g, () => `w14:paraId="${(0x10000000 + ++n).toString(16).toUpperCase()}"`));
        expect(ids(custom).every(id => id.startsWith('1000'))).toBe(true);
        expect(paraIds((await readPkg(normalizeDocx(custom))).xml['word/document.xml']).every(id => id.startsWith('1000'))).toBe(true);
    });

    it('an out-of-range id (>= 0x80000000) is replaced with a valid one', async () => {
        const bad = await mutateDocument(base, x => x.replace(/w14:paraId="[^"]+"/, 'w14:paraId="FFFFFFFF"'));
        const first = ids(bad)[0];
        expect(first).not.toBe('FFFFFFFF');
        expect(parseInt(first, 16)).toBeLessThan(0x80000000);
    });

    it('a duplicated paragraph (paste) gets a fresh id; the original keeps its id', async () => {
        const orig = paraXml((await readPkg(base)).xml['word/document.xml'], 'Link: ');
        const origId = /w14:paraId="([^"]+)"/.exec(orig)![1];
        const dup = await mutateDocument(base, x => x.replace(orig, orig + orig.replace('Link: ', 'COPY: ')));
        const t = texts(dup), i = ids(dup);
        expect(i[t.findIndex(s => s.startsWith('Link'))]).toBe(origId);
        expect(i[t.findIndex(s => s.startsWith('COPY'))]).not.toBe(origId);
        expect(new Set(i).size).toBe(i.length);
    });

    it('inserting a paragraph keeps every existing id and adds one new unique id', () => {
        const doc = DocxDocument.open(base);
        try {
            const before = doc.paragraphs();
            const r = doc.execute([{ op: 'insertParagraph', anchor: { paragraph: before[3].handle }, where: 'after', text: 'new' }]);
            expect(r.ok).toBe(true);
            const after = doc.paragraphs().map(p => p.id);
            expect(before.every(p => after.includes(p.id))).toBe(true);
            expect(after.length).toBe(before.length + 1);
            expect(new Set(after).size).toBe(after.length);
        } finally { doc.dispose(); }
    });
});
