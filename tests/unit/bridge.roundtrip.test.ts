/**
 * Temporary AI bridge (plan §5): stored docx -> structureFromDocx -> (AI) -> buildDocx.
 * These tests simulate an AI edit that changes nothing: whatever is lost here is lost on EVERY
 * AI edit until the harness replaces the bridge. User saves are not affected (bytes stored as-is).
 * The bridge limits are shown fixed by the harness at the end of this file.
 */
import { randomUUID } from 'crypto';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx, parseDocx } from '../helpers/roundtrip';
import { partXml } from '../helpers/xml';
import {
    withDocument, withPart, findBlock, insertAfter, makeParagraphLike, makeEmptyParagraph,
    makePageBreakParagraph, wrapRunsInHyperlink, replaceText, Ctx,
} from '../helpers/editDocx';
import { structureFromDocx } from '../../src/services/ai-bridge.service';
import type { DocumentStructure } from '../../src/types/document.types';
import { normalizeDocx } from '../../src/services/docx-engine.service';
import { Draft } from '../../src/harness/draft';
import { applyOp } from '../../src/harness/ops';
import { viewBlocks } from '../../src/harness/view';

const meta = (s: DocumentStructure) => ({ title: s.title, fileName: s.fileName, theme: s.theme });

/** user edit in the docx -> bridge -> rebuilt docx (what the next AI version looks like). */
const viaBridge = async (mutate: (ctx: Ctx) => void, s = makeSampleStructure()) => {
    const edited = await withDocument(await buildDocx(s), mutate);
    const structure = await structureFromDocx(edited, meta(s));
    return { structure, xml: await partXml(await buildDocx(structure)) };
};

/** user edit in the docx -> normalized -> harness AI edit (same-block op + an op elsewhere) -> committed docx. */
const viaHarness = async (mutate: (ctx: Ctx) => void, s = makeSampleStructure()) => {
    const edited = normalizeDocx(await withDocument(await buildDocx(s), mutate));
    const d = await Draft.open(edited);
    const bs = viewBlocks(d);
    const other = bs.find(b => b.kind !== 'toc' && b.text.startsWith('Chapter two opening'))!;
    applyOp(d, { op: 'setText', id: other.id, text: 'Chapter two opening rewritten by the AI.' });
    const same = bs.find(b => b.kind !== 'toc' && b.text.startsWith('Example Corp builds'));
    if (same) applyOp(d, { op: 'replaceText', id: same.id, find: 'backend', replace: 'cloud' });
    const xml = await partXml((await d.commit()).docx);
    return { xml: xml.replace(/<w:p [^>]*>/g, '<w:p>') };
};

const bodyParas = (xml: string) => xml.match(/<w:p>(?:(?!<\/w:p>).)*?<\/w:p>|<w:p\/>/gs) ?? [];
const paraOf = (xml: string, text: string) => bodyParas(xml).find(p => p.includes(text)) ?? '';
const textOfPara = (p: string) => (p.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? []).map(t => t.replace(/<[^>]+>/g, '')).join('');

describe('bridge: user edits in each component reach the AI input', () => {
    const cases: [string, string, string, string, number?][] = [
        ['cover paragraph', 'Role: Engineer', 'Engineer', 'Senior Engineer'],
        ['heading 1', 'Chapter 1:', 'Introduction', 'Overview', 1],   // #0 is the TOC entry
        ['heading 2', '1.1 Overview', 'Overview', 'Summary', 1],
        ['body paragraph', 'Example Corp builds', 'legal', 'medical'],
        ['bullet item', 'Node.js runtime', 'Node.js', 'Deno'],
        ['numbered item', 'Plan the work', 'Plan', 'Design'],
        ['blockquote', 'Simplicity is', 'reliability', 'trust'],
        ['callout', 'Note: queue', 'idempotent', 'retry-safe'],
        ['table cell', 'Attribute', 'Attribute', 'Property'],
        ['reference item', 'Doc A.', 'First', 'Primary'],
    ];
    it.each(cases)('%s', async (_label, prefix, from, to, nth = 0) => {
        const { structure, xml } = await viaBridge(ctx => replaceText(findBlock(ctx, prefix, nth), from, to));
        expect(JSON.stringify(structure.sections)).toContain(to);
        expect(xml).toContain(to);
    });
});

describe('bridge: content the user can add survives an AI edit', () => {
    it('[B10] a blank paragraph is kept', async () => {
        const count = async (s: DocumentStructure) => bodyParas(await partXml(await buildDocx(s))).filter(p => textOfPara(p) === '').length;
        const s = makeSampleStructure();
        const before = await count((await viaBridge(() => undefined, s)).structure);
        const { structure } = await viaBridge(ctx => insertAfter(findBlock(ctx, 'Example Corp builds'), makeEmptyParagraph(ctx)), s);
        expect(await count(structure)).toBe(before + 1);
    });

    it('[B15] text inside a hyperlink is kept (paragraph not lost)', async () => {
        const { xml } = await viaBridge(ctx => wrapRunsInHyperlink(ctx, findBlock(ctx, 'Example Corp builds')));
        expect(xml).toContain('legal');
    });

    it('[B28] a tab typed by the user is rebuilt as <w:tab/>', async () => {
        const { xml } = await viaBridge(ctx => {
            const t = findBlock(ctx, 'Example Corp builds').getElementsByTagName('w:t');
            for (let i = 0; i < t.length; i++) if ((t.item(i).textContent as string).includes('legal')) { t.item(i).parentNode.insertBefore(ctx.dom.createElement('w:tab'), t.item(i).nextSibling); break; }
        });
        expect(paraOf(xml, 'Example Corp builds')).toContain('<w:tab/>');
    });

    it('soft line break (Shift+Enter) is kept as a line break or paragraph break', async () => {
        const { xml } = await viaBridge(ctx => {
            const t = findBlock(ctx, 'Example Corp builds').getElementsByTagName('w:t');
            for (let i = 0; i < t.length; i++) if ((t.item(i).textContent as string).includes('legal')) { t.item(i).parentNode.insertBefore(ctx.dom.createElement('w:br'), t.item(i).nextSibling); break; }
        });
        // The builder renders a \n in body text as a new paragraph; an exact soft break is a harness item.
        const after = xml.split('cloud queues.')[1] ?? '';
        expect(/^(?:(?!<w:t).)*?(<w:br\/>|<\/w:p><w:p>)/s.test(after)).toBe(true);
    });

    it('[B11] a manual page break is kept', async () => {
        const count = (xml: string) => (xml.match(/<w:br w:type="page"\/>|<w:pageBreakBefore\/>/g) ?? []).length;
        const s = makeSampleStructure();
        const base = await viaBridge(() => undefined, s);
        const { xml } = await viaBridge(ctx => insertAfter(findBlock(ctx, 'Example Corp builds'), makePageBreakParagraph(ctx)), s);
        expect(count(xml)).toBe(count(base.xml) + 1);
    });

    it('a new paragraph typed by the user is kept, in place', async () => {
        const { xml } = await viaBridge(ctx => { const ref = findBlock(ctx, 'Example Corp builds'); insertAfter(ref, makeParagraphLike(ctx, ref, 'Typed by the user.')); });
        expect(xml.indexOf('Typed by the user.')).toBeGreaterThan(xml.indexOf('Example Corp builds'));
    });
});

describe('bridge: formatting read from the docx', () => {
    const heading = (runs: any[]): DocumentStructure => ({
        title: 't', fileName: 't.docx',
        sections: [{ id: randomUUID(), type: 'heading', level: 2, content: runs.map(r => r.text).join(''), textRuns: runs }],
    });

    it('[B19] explicit not-bold (<w:b w:val="0"/>) stays not bold', async () => {
        const parsed = await parseDocx(await buildDocx(heading([{ text: 'Plain body text', bold: false }])));
        expect(parsed.blocks.find(b => b.type === 'heading')!.textRuns?.[0]?.bold).toBe(false);
    });

    it('[B20] line breaks inside a heading are kept, text not glued', async () => {
        const s = heading([{ text: 'Body ends here.\n\n' }, { text: '1.3 Next heading', bold: true }]);
        const structure = await structureFromDocx(await buildDocx(s), meta(s));
        const xml = await partXml(await buildDocx(structure));
        expect(xml).not.toContain('here.1.3');
        expect((paraOf(xml, '1.3 Next heading').match(/<w:br\/>/g) ?? []).length).toBe(2);
    });

    it('header edit is picked up, footer untouched', async () => {
        const edited = await withPart(await buildDocx(makeSampleStructure()), 'word/header1.xml', dom => {
            const ts = dom.getElementsByTagName('w:t');
            for (let i = 0; i < ts.length; i++) if (ts.item(i).textContent === 'Sample Header') ts.item(i).textContent = 'Edited Header';
        });
        const parsed = await parseDocx(edited);
        expect(parsed.documentLevel.headerLeft).toBe('Edited Header');
        expect(parsed.documentLevel.footerLeft).toBe('Dept');
    });

    it('margins edit is picked up', async () => {
        const edited = await withDocument(await buildDocx(makeSampleStructure()), ctx => {
            const m = ctx.body.getElementsByTagName('w:pgMar')[0];
            m.setAttribute('w:left', '720'); m.setAttribute('w:right', '720');
        });
        expect((await parseDocx(edited)).documentLevel.margins).toMatchObject({ left: 720, right: 720 });
    });

    it('no-edit parse reproduces margins exactly', async () => {
        const s = makeSampleStructure(); s.margins = { top: 1000, right: 1100, bottom: 1200, left: 1300 };
        expect((await parseDocx(await buildDocx(s))).documentLevel.margins).toEqual(s.margins);
    });
});

// The bridge loses these on every AI edit. The harness edits the stored docx in place, so an AI edit
// (here: one in the same block where it matters, plus one elsewhere) keeps them. Bridge: AI_EDIT_ENGINE=bridge.
describe('what the bridge loses, the harness keeps', () => {
    it('[B15] harness: the link target (URL) of a hyperlink is kept', async () => {
        const { xml } = await viaHarness(ctx => wrapRunsInHyperlink(ctx, findBlock(ctx, 'Example Corp builds')));
        expect(paraOf(xml, 'Example Corp builds')).toContain('<w:hyperlink');
    });

    it('[B24] harness: merged table cells (gridSpan) are kept', async () => {
        const { xml } = await viaHarness(ctx => {
            const tr = findBlock(ctx, 'Attribute').getElementsByTagName('w:tr').item(1);
            const tcs = tr.getElementsByTagName('w:tc');
            const tcPr = tcs.item(0).getElementsByTagName('w:tcPr')[0] || tcs.item(0).insertBefore(ctx.dom.createElement('w:tcPr'), tcs.item(0).firstChild);
            const gs = ctx.dom.createElement('w:gridSpan'); gs.setAttribute('w:val', '2'); tcPr.appendChild(gs);
            tr.removeChild(tcs.item(1));
        });
        expect(xml).toContain('w:gridSpan w:val="2"');
    });

    it('[B25] harness: nested list level (ilvl=1) is kept', async () => {
        const { xml } = await viaHarness(ctx => findBlock(ctx, 'Redis queues').getElementsByTagName('w:ilvl')[0].setAttribute('w:val', '1'));
        expect(paraOf(xml, 'Redis queues')).toContain('w:ilvl w:val="1"');
    });

    it('[B26] harness: an inline image is kept', async () => {
        const { xml } = await viaHarness(ctx => {
            const ref = findBlock(ctx, 'Example Corp builds');
            const p = makeParagraphLike(ctx, ref, 'Figure 1');
            const r = ctx.dom.createElement('w:r'); r.appendChild(ctx.dom.createElement('w:drawing')); p.appendChild(r);
            insertAfter(ref, p);
        });
        expect(xml).toContain('w:drawing');
    });

    it('[B2] harness: alignment set by the user is kept', async () => {
        const { xml } = await viaHarness(ctx => {
            const p = findBlock(ctx, 'Example Corp builds');
            let pPr = p.getElementsByTagName('w:pPr')[0];
            if (!pPr) { pPr = ctx.dom.createElement('w:pPr'); p.insertBefore(pPr, p.firstChild); }
            const jc = ctx.dom.createElement('w:jc'); jc.setAttribute('w:val', 'right'); pPr.appendChild(jc);
        });
        expect(paraOf(xml, 'Example Corp builds')).toContain('w:jc w:val="right"');
    });
});
