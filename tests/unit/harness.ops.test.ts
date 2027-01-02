/**
 * Harness draft + ops on real documents. Every commit goes through the engine and the
 * verification "every untouched block is canonically identical" (G1), so each test that
 * commits also proves G1 for that op.
 */
import JSZip from 'jszip';
import { Draft, DraftError } from '../../src/harness/draft';
import { applyOp, Op, OpSchema } from '../../src/harness/ops';
import { documentView, readBlocks, searchBlocks, readTable, viewBlocks } from '../../src/harness/view';
import { parseXml, descendants, paraText, kids } from '../../src/harness/xml';
import { normalizeDocx } from '../../src/services/docx-engine.service';
import { buildDocx } from '../helpers/roundtrip';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildRichDocx, buildBigDocx } from '../helpers/richDoc';

let sample: Buffer, rich: Buffer;
beforeAll(async () => {
    sample = normalizeDocx(await buildDocx(makeSampleStructure()));
    rich = normalizeDocx(await buildRichDocx());
});

const apply = (d: Draft, op: unknown) => applyOp(d, OpSchema.parse(op) as Op);
const docXml = async (buf: Buffer) => parseXml(await (await JSZip.loadAsync(buf)).file('word/document.xml')!.async('string'));
const byText = (d: Draft, prefix: string) => viewBlocks(d).find(b => b.kind !== 'toc' && b.text.startsWith(prefix))!;
const paraIn = (doc: any, prefix: string) => descendants(doc, 'w:p').find((p: any) => paraText(p).text.startsWith(prefix));
const tocTexts = (doc: any) => descendants(doc, 'w:p').filter((p: any) => descendants(p, 'w:hyperlink').some((h: any) => h.getAttribute('w:anchor'))).map((p: any) => paraText(p).text.replace(/\t.*/, ''));

describe('Draft basics', () => {
    it('commit without edits reproduces the document (verification passes on an untouched file)', async () => {
        const d = await Draft.open(sample);
        expect(d.changed).toBe(false);
        const r = await d.commit();
        expect(r.changedIds).toEqual([]);
        expect(r.docx.length).toBeGreaterThan(1000);
    });

    it('view: full mode for the sample, kinds from styles, TOC collapsed, header listed', async () => {
        const d = await Draft.open(sample);
        const v = documentView(d, 3);
        expect(v.mode).toBe('full');
        expect(v.text).toMatch(/^@doc v3 · full text .* · \d+ blocks/);
        expect(v.text).toMatch(/\bh1 Chapter 1: Introduction/);
        expect(v.text).toMatch(/\bh2 1\.1 Overview of the Organization/);
        expect(v.text).toMatch(/\bul Node\.js runtime/);
        expect(v.text).toMatch(/\bol Plan the work/);
        expect(v.text).toMatch(/\bquote Simplicity/);
        expect(v.text).toMatch(/table of contents: \d+ entries/);
        expect(v.text).toMatch(/H\d+\.\d+ header Sample Header/);
        expect(v.text).toMatch(/T[0-9A-F]{8} table \{/);
        expect(v.text).not.toMatch(/Chapter 1: Introduction\n.*Chapter 1: Introduction/); // TOC text not repeated
    });

    it('rich doc: footnote/link/image/field marks and merged cells are shown', async () => {
        const d = await Draft.open(rich);
        const v = documentView(d, 1).text;
        expect(v).toMatch(/Mixed bold.*\{fn:1.*mixed\}/);
        expect(v).toMatch(/Link: example \{link:1/);
        expect(v).toMatch(/\{img:1\}/);
        expect(v).toMatch(/span 2/);
        expect(v).toMatch(/merged ↑/);
        expect(v).toMatch(/lvl:1/);
    });

    it('a big document gets an outline or headings view under the token cap', async () => {
        const d = await Draft.open(normalizeDocx(await buildBigDocx(3000)));
        const v = documentView(d, 1);
        expect(v.mode).not.toBe('full');
        expect(v.tokens).toBeLessThanOrEqual(8000);
    });

    it('verification catches a change the edit did not record', async () => {
        const d = await Draft.open(sample);
        const p = byText(d, 'Example Corp builds');
        // mutate without touch(): a harness bug must never reach the stored file
        descendants(p.el, 'w:t')[0].textContent = 'tampered';
        apply(d, { op: 'replaceText', id: byText(d, 'The internship focused').id, find: 'internship', replace: 'placement' });
        await expect(d.commit()).rejects.toThrow(/verification failed: block .* changed but was not edited/);
    });

    it('verification catches a block moved without being recorded', async () => {
        const d = await Draft.open(sample);
        const a = byText(d, 'Doc A.');
        const b = byText(d, 'Doc B.');
        // reorder without touch(): content identical, only the order differs
        d.body.insertBefore(b.el, a.el);
        apply(d, { op: 'replaceText', id: byText(d, 'The internship focused').id, find: 'internship', replace: 'placement' });
        await expect(d.commit()).rejects.toThrow(/block order changed/);
    });
});

describe('text ops', () => {
    it('replaceText changes only that block; others verified identical', async () => {
        const d = await Draft.open(sample);
        const b = byText(d, 'Example Corp builds');
        const r = apply(d, { op: 'replaceText', id: b.id, find: 'backend systems', replace: 'cloud platforms' });
        expect(r.note).toContain('→');
        const out = await d.commit();
        expect(out.changedIds).toEqual([b.id]);
        expect(paraText(paraIn(await docXml(out.docx), 'Example Corp')).text).toContain('cloud platforms');
    });

    it('[E1] rich doc: replacing the bold word keeps it bold', async () => {
        const d = await Draft.open(rich);
        const b = byText(d, 'Mixed ');
        apply(d, { op: 'replaceText', id: b.id, find: 'bold', replace: 'STRONG' });
        const doc = await docXml((await d.commit()).docx);
        const run = descendants(paraIn(doc, 'Mixed '), 'w:r').find((r: any) => r.textContent === 'STRONG');
        expect(descendants(run, 'w:b').length).toBe(1);
    });

    it('[E1b] rich doc: setText keeps the footnote reference', async () => {
        const d = await Draft.open(rich);
        const b = byText(d, 'Mixed ');
        apply(d, { op: 'setText', id: b.id, text: 'Mixed and completely rewritten text with the same footnote.' });
        const doc = await docXml((await d.commit()).docx);
        expect(descendants(paraIn(doc, 'Mixed and completely'), 'w:footnoteReference').length).toBe(1);
    });

    it('replaceText errors are actionable and change nothing', async () => {
        const d = await Draft.open(sample);
        const b = byText(d, 'Example Corp builds');
        const e = (() => { try { apply(d, { op: 'replaceText', id: b.id, find: 'BACKEND  systems', replace: 'x' }); } catch (err) { return err as DraftError; } })()!;
        expect(e.code).toBe('find-not-found');
        expect(e.hint).toMatch(/different case\/spacing/);
        expect(() => apply(d, { op: 'replaceText', id: 'DEADBEEF', find: 'a', replace: 'b' })).toThrow(/no paragraph with id DEADBEEF/);
        expect(d.changed).toBe(false);
    });

    it('replaceText id "*" replaces everywhere (body, cells, header)', async () => {
        const d = await Draft.open(sample);
        const r = apply(d, { op: 'replaceText', id: '*', find: 'Example Corp', replace: 'Acme Ltd', all: true });
        expect(r.note).toMatch(/replaced \d+×/);
        const out = await d.commit();
        const doc = await docXml(out.docx);
        const all = descendants(doc, 'w:t').map((t: any) => t.textContent).join('');
        expect(all).not.toContain('Example Corp');
        expect(all).toContain('Acme Ltd');
    });

    it('setText with blank lines adds paragraphs of the same kind after it', async () => {
        const d = await Draft.open(sample);
        const b = byText(d, 'Example Corp builds');
        const r = apply(d, { op: 'setText', id: b.id, text: 'First paragraph.\n\nSecond paragraph.' });
        expect(r.newIds).toHaveLength(1);
        const out = await d.commit();
        expect(out.createdIds).toEqual(r.newIds);
    });

    it('header paragraph text can be edited; fields in it survive a rewrite', async () => {
        const d = await Draft.open(sample);
        const h = viewBlocks(d).length && d.allParas().find(e => e.part.includes('header') && paraText(e.el).text === 'Sample Header')!;
        apply(d, { op: 'setText', id: h.id, text: 'New Header' });
        const out = await d.commit();
        expect(out.changedIds).toEqual([h.id]);
        const d2 = await Draft.open(rich);
        const f = d2.allParas().find(e => e.part.includes('header') && /Page/.test(paraText(e.el).text))!;
        apply(d2, { op: 'setText', id: f.id, text: 'Header Page of' });
        const out2 = await d2.commit();
        const hx = await (await JSZip.loadAsync(out2.docx)).file(f.part)!.async('string');
        expect(hx).toContain('w:fldChar'); // the PAGE / NUMPAGES fields survive a rewrite
        expect(hx).toMatch(/PAGE/);
    });
});

describe('structure ops', () => {
    it('[E2] a paragraph inserted after a heading is body text with the body format', async () => {
        const d = await Draft.open(sample);
        const h = byText(d, 'Chapter 2: Platform');
        const r = apply(d, { op: 'insert', afterId: h.id, blocks: [{ type: 'paragraph', text: 'A **new** body paragraph.' }] });
        const out = await d.commit();
        const d2 = await Draft.open(out.docx);
        const nb = viewBlocks(d2).find(b => b.id === r.newIds![0])!;
        expect(nb.kind).toBe('p');
        expect(nb.text).toBe('A new body paragraph.');
        const body = byText(d2, 'Chapter two opening');
        const sz = (el: any) => descendants(el, 'w:sz')[0]?.getAttribute('w:val');
        expect(sz(nb.el)).toBe(sz(body.el));
        expect(descendants(nb.el, 'w:b').length).toBeGreaterThan(0); // the **new** run
    });

    it('inserting a heading adds a bookmark and a TOC entry; deleting it removes the entry', async () => {
        const d = await Draft.open(sample);
        const before = tocTexts(await docXml(sample));
        const p = byText(d, 'Chapter two opening');
        const r = apply(d, { op: 'insert', afterId: p.id, blocks: [{ type: 'heading', level: 2, text: '2.1 Architecture' }, { type: 'paragraph', text: 'Details.' }] });
        const out = await d.commit();
        const after = tocTexts(await docXml(out.docx));
        expect(after).toEqual([...before, '2.1 Architecture']);
        const d2 = await Draft.open(out.docx);
        const hd = viewBlocks(d2).find(b => b.id === r.newIds![0])!;
        expect(hd.kind).toBe('h2');
        expect(descendants(hd.el, 'w:bookmarkStart').length).toBe(1);
        apply(d2, { op: 'delete', ids: [r.newIds![0], r.newIds![1]] });
        expect(tocTexts(await docXml((await d2.commit()).docx))).toEqual(before);
    });

    it('renaming a heading updates its TOC entry', async () => {
        const d = await Draft.open(sample);
        const h = byText(d, '1.2 Internship Scope');
        apply(d, { op: 'setText', id: h.id, text: '1.2 Scope of Work' });
        const toc = tocTexts(await docXml((await d.commit()).docx));
        expect(toc).toContain('1.2 Scope of Work');
        expect(toc).not.toContain('1.2 Internship Scope');
    });

    it('bullets inserted after a bullet list continue it; a new numbered list restarts', async () => {
        const d = await Draft.open(sample);
        const last = byText(d, 'MongoDB storage');
        const listNum = d.listOf(last.el)!.numId;
        const r1 = apply(d, { op: 'insert', afterId: last.id, blocks: [{ type: 'bullet', items: [{ text: 'Kafka streams' }] }] });
        const p = byText(d, 'Chapter two opening');
        const r2 = apply(d, { op: 'insert', afterId: p.id, blocks: [{ type: 'numbered', items: [{ text: 'One' }, { text: 'Two', level: 1 }] }] });
        const out = await d.commit();
        const d2 = await Draft.open(out.docx);
        const get = (id: string) => viewBlocks(d2).find(b => b.id === id)!;
        expect(d2.listOf(get(r1.newIds![0]).el)).toMatchObject({ kind: 'ul', numId: listNum });
        const one = d2.listOf(get(r2.newIds![0]).el)!;
        const two = d2.listOf(get(r2.newIds![1]).el)!;
        expect(one.kind).toBe('ol');
        expect(one.numId).not.toBe(d2.listOf(byText(d2, 'Plan the work').el)!.numId);
        expect(two).toMatchObject({ numId: one.numId, level: 1 });
        const nb = await (await JSZip.loadAsync(out.docx)).file('word/numbering.xml')!.async('string');
        expect(nb).toContain(`<w:num w:numId="${one.numId}"`);
        expect(nb).toMatch(new RegExp(`w:numId="${one.numId}"[^]*?<w:startOverride w:val="1"`));
    });

    it('a new table copies an existing table\'s look; rows can be added and deleted', async () => {
        const d = await Draft.open(sample);
        const p = byText(d, 'Chapter two opening');
        const r = apply(d, { op: 'insert', afterId: p.id, blocks: [{ type: 'table', rows: [['Name', 'Value', 'Unit'], ['CPU', '4', 'cores']] }] });
        const tid = r.newIds![0];
        expect(tid).toMatch(/^T[0-9A-F]{8}$/);
        expect(readTable(d, tid)).toMatch(/r0: \[[0-9A-F]{8}\] Name \| \[[0-9A-F]{8}\] Value \| \[[0-9A-F]{8}\] Unit\n  r1: .*CPU/);
        apply(d, { op: 'addRow', tableId: tid, cells: ['RAM', '16', 'GB'] });
        apply(d, { op: 'deleteRow', tableId: tid, row: 1 });
        const out = await d.commit();
        const d2 = await Draft.open(out.docx);
        const t = viewBlocks(d2).find(b => b.kind === 'table' && b.text.startsWith('Name'))!;
        expect(t.text).toBe('Name | Value | Unit / RAM | 16 | GB');
        expect(descendants(t.el, 'w:shd').length).toBeGreaterThan(0); // header shading copied
    });

    it('setKind: paragraph → h2 joins the TOC; heading → paragraph leaves it; inline bold kept', async () => {
        const d = await Draft.open(sample);
        const p = byText(d, 'Chapter two opening');
        apply(d, { op: 'format', ids: [p.id], find: 'opening', font: { italic: true } });
        apply(d, { op: 'setKind', ids: [p.id], kind: 'h2' });
        const h = byText(d, '1.3 Tooling');
        apply(d, { op: 'setKind', ids: [h.id], kind: 'paragraph' });
        const out = await d.commit();
        const toc = tocTexts(await docXml(out.docx));
        expect(toc.some(t => t.startsWith('Chapter two opening'))).toBe(true);
        expect(toc).not.toContain('1.3 Tooling');
        const d2 = await Draft.open(out.docx);
        expect(byText(d2, 'Chapter two opening').kind).toBe('h2');
        expect(byText(d2, '1.3 Tooling').kind).toBe('p');
        const italicRun = descendants(byText(d2, 'Chapter two opening').el, 'w:r').find((r: any) => r.textContent === 'opening');
        expect(descendants(italicRun, 'w:i').length).toBe(1);
    });

    it('setKind paragraph → bullet makes consecutive paragraphs one list', async () => {
        const d = await Draft.open(sample);
        const a = byText(d, 'Example Corp builds');
        const h = byText(d, '1.2 Internship Scope');
        apply(d, { op: 'setKind', ids: [a.id], kind: 'bullet' });
        apply(d, { op: 'setKind', ids: [h.id], kind: 'h3' });
        const out = await d.commit();
        const d2 = await Draft.open(out.docx);
        expect(byText(d2, 'Example Corp builds').kind).toBe('ul');
        expect(byText(d2, '1.2 Internship Scope').kind).toBe('h3');
    });

    it('format: paragraph alignment and font on a whole block', async () => {
        const d = await Draft.open(sample);
        const p = byText(d, 'Chapter two opening');
        apply(d, { op: 'format', ids: [p.id], font: { color: '#C00000', size: 12 }, paragraph: { align: 'justify', spaceAfter: 6 } });
        const out = await d.commit();
        const el = paraIn(await docXml(out.docx), 'Chapter two opening');
        expect(descendants(el, 'w:jc')[0].getAttribute('w:val')).toBe('both');
        expect(descendants(el, 'w:color').every((c: any) => c.getAttribute('w:val') === 'C00000')).toBe(true);
        expect(out.changedIds).toEqual([p.id]);
    });

    it('move: a section moves; TOC order follows', async () => {
        const d = await Draft.open(sample);
        const h2 = byText(d, 'Chapter 2: Platform');
        const p2 = byText(d, 'Chapter two opening');
        const h1 = byText(d, 'Chapter 1: Introduction');
        const h1b = viewBlocks(d).filter(b => b.text.startsWith('Chapter 1: Introduction')).find(b => b.kind === 'h1')!;
        apply(d, { op: 'move', ids: [h2.kind === 'h1' ? h2.id : viewBlocks(d).filter(b => b.text.startsWith('Chapter 2')).find(b => b.kind === 'h1')!.id, p2.id], beforeId: h1b.id });
        const out = await d.commit();
        const toc = tocTexts(await docXml(out.docx));
        expect(toc.indexOf('Chapter 2: Platform')).toBeLessThan(toc.indexOf('Chapter 1: Introduction'));
        expect(h1).toBeDefined();
    });

    it('move of plain blocks (no heading) is a recorded change, not "no change"', async () => {
        const d = await Draft.open(sample);
        const a = byText(d, 'Doc A.');
        const b = byText(d, 'Doc B.');
        apply(d, { op: 'move', ids: [b.id], beforeId: a.id });
        expect(d.changed).toBe(true);
        const out = await d.commit();
        expect(out.changedIds).toEqual([b.id]);
        const after = viewBlocks(await Draft.open(out.docx)).map(x => x.text);
        expect(after.findIndex(t => t.startsWith('Doc B.'))).toBeLessThan(after.findIndex(t => t.startsWith('Doc A.')));
    });

    it('delete: tables by T id, sandwiched spacers go too; images need a read first', async () => {
        const d = await Draft.open(rich);
        const img = viewBlocks(d).find(b => /img/.test(b.marks))!;
        d.seen.clear();
        expect(() => apply(d, { op: 'delete', ids: [img.id] })).toThrow(/contains an image/);
        readBlocks(d, [img.id]);
        apply(d, { op: 'delete', ids: [img.id] });
        const t = viewBlocks(d).find(b => b.kind === 'table')!;
        apply(d, { op: 'delete', ids: [t.id] });
        const out = await d.commit();
        expect(out.deletedIds).toEqual(expect.arrayContaining([img.id, t.id]));
        const d2 = await Draft.open(out.docx);
        expect(viewBlocks(d2).some(b => /img/.test(b.marks))).toBe(false);
    });

    it('section-break paragraphs and cell paragraphs cannot be deleted', async () => {
        const d = await Draft.open(rich);
        const sect = d.allParas().find(e => descendants(e.el, 'w:sectPr').length > 0)!;
        expect(() => apply(d, { op: 'delete', ids: [sect.id] })).toThrow(/section break/);
        const cell = d.allParas().find(e => e.inTable)!;
        expect(() => apply(d, { op: 'delete', ids: [cell.id] })).toThrow(/table cell|only paragraph/);
    });

    it('search finds text in cells and headers; read returns a whole section', async () => {
        const d = await Draft.open(sample);
        expect(searchBlocks(d, 'brief mate')).toMatch(/cell Brief Mate/);
        expect(searchBlocks(d, 'sample header')).toMatch(/header Sample Header/);
        const h = viewBlocks(d).find(b => b.kind === 'h1' && b.text.startsWith('Chapter 1'))!;
        const sec = readBlocks(d, [h.id], true);
        expect(sec).toMatch(/1\.1 Overview/);
        expect(sec).toMatch(/Node\.js runtime/);
        expect(sec).not.toMatch(/Chapter 2: Platform/);
    });

    it('3000-paragraph doc: an edit + commit stays fast and verified', async () => {
        const big = normalizeDocx(await buildBigDocx(3000));
        const t0 = Date.now();
        const d = await Draft.open(big);
        const b = viewBlocks(d)[1500];
        apply(d, { op: 'setText', id: b.id, text: 'Rewritten paragraph in the middle of a large document.' });
        const out = await d.commit();
        expect(out.changedIds).toEqual([b.id]);
        expect(Date.now() - t0).toBeLessThan(20000);
    }, 60000);
});

describe('schema', () => {
    it('rejects unknown ops and bad fields with readable messages', () => {
        expect(OpSchema.safeParse({ op: 'explode' }).success).toBe(false);
        const r = OpSchema.safeParse({ op: 'replaceText', id: 'X' });
        expect(r.success).toBe(false);
    });
    it('kids helper sanity', () => { expect(kids(parseXml('<a><b/><c/></a>').documentElement).length).toBe(2); });
});
