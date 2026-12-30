/**
 * Phase 0: storing the engine's output loses nothing.
 * A save without edits through the editor's engine must be canonically identical to the input,
 * for our builder's documents and for documents with features our JSON never modelled.
 */
import { DocxDocument, normalizeDocx, DocxEngineError } from '../../src/services/docx-engine.service';
import { buildDocx } from '../helpers/roundtrip';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildRichDocx } from '../helpers/richDoc';
import { diffPackages, readPkg, spaceLoss } from '../helpers/canon';

describe('engine: no-edit save is lossless', () => {
    let sample: Buffer, rich: Buffer;
    beforeAll(async () => { sample = await buildDocx(makeSampleStructure()); rich = await buildRichDocx(); });

    it('our builder document: every part canonically identical', async () => {
        expect(await diffPackages(sample, normalizeDocx(sample))).toEqual([]);
    });

    it('rich document (image, merged/nested table, TOC, fields, footnote, link, sections, nested lists): identical', async () => {
        expect(await diffPackages(rich, normalizeDocx(rich))).toEqual([]);
    });

    it('binary parts (images) are byte-identical', async () => {
        const a = await readPkg(rich), b = await readPkg(normalizeDocx(rich));
        expect(Object.keys(a.bin).length).toBeGreaterThan(0);
        for (const n of Object.keys(a.bin)) expect(b.bin[n]?.equals(a.bin[n])).toBe(true);
    });

    it('leading/trailing spaces in text are preserved', async () => {
        const xml = (await readPkg(normalizeDocx(rich))).xml['word/document.xml'];
        expect(spaceLoss(xml)).toBe(0);
        expect(xml).toContain('  two spaces  ');
    });

    it('saving again gives the same document.xml (stable output)', async () => {
        const once = normalizeDocx(sample);
        const twice = normalizeDocx(once);
        expect((await readPkg(twice)).xml['word/document.xml']).toBe((await readPkg(once)).xml['word/document.xml']);
    });

    it('a non-docx upload is rejected with a typed error, not a crash', () => {
        expect(() => DocxDocument.open(Buffer.from('not a zip'))).toThrow(DocxEngineError);
    });
});
