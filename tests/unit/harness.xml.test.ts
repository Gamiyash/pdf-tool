/**
 * Harness text model: offsets ↔ runs, format-keeping replacements, atoms kept, fields refused.
 */
import { parseXml, serializeXml, paraText, replaceRange, setParagraphText, diffHunks, runsInRange, applyFont, parseInline, TextEditError } from '../../src/harness/xml';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const para = (inner: string) => parseXml(`<w:document ${W}><w:body><w:p>${inner}</w:p></w:body></w:document>`).getElementsByTagName('w:p').item(0);
const run = (t: string, rPr = '') => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${t}</w:t></w:r>`;
const B = '<w:b/>';
const xmlOf = (p: any) => serializeXml(p);
const runsOf = (p: any) => paraText(p).pieces.filter(x => x.kind === 'text').map(x => [x.el.textContent, !!x.run.getElementsByTagName('w:b').length]);

describe('paraText', () => {
    it('maps text across runs, tabs, breaks, links; counts atoms', () => {
        const p = para(`${run('Hello ')}${run('bold', B)}<w:r><w:tab/></w:r><w:hyperlink w:anchor="x">${run('link')}</w:hyperlink><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:br/></w:r>${run('end')}`);
        const pt = paraText(p);
        expect(pt.text).toBe('Hello bold\tlink\nend');
        expect(pt.marks).toEqual({ fn: 1, img: 0, field: 0, link: 1 });
        expect(pt.mixed).toBe(true);
    });

    it('marks complex-field results and fldSimple as field', () => {
        const p = para(`${run('Page ')}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run('3')}<w:r><w:fldChar w:fldCharType="end"/></w:r><w:fldSimple w:instr="DATE">${run('2026')}</w:fldSimple>`);
        const pt = paraText(p);
        expect(pt.text).toBe('Page 32026');
        expect(pt.pieces.filter(x => x.kind === 'text').map(x => x.field)).toEqual([false, true, true]);
        expect(pt.fieldDepthOut).toBe(0);
    });
});

describe('replaceRange / setParagraphText', () => {
    it('[E1] replacing a bold word keeps it bold; neighbours keep their format', () => {
        const p = para(`${run('Mixed ')}${run('bold', B)}${run(' text')}`);
        replaceRange(p, paraText(p), 6, 10, 'STRONG');
        expect(runsOf(p)).toEqual([['Mixed ', false], ['STRONG', true], [' text', false]]);
    });

    it('a replacement across two runs takes the first run\'s format and removes the rest', () => {
        const p = para(`${run('ab', B)}${run('cd')}`);
        replaceRange(p, paraText(p), 1, 3, 'X');
        expect(paraText(p).text).toBe('aXd');
        expect(runsOf(p)).toEqual([['aX', true], ['d', false]]);
    });

    it('[E1b] rewriting a paragraph keeps its footnote reference and image', () => {
        const p = para(`${run('Climate change is a big problem')}<w:r><w:footnoteReference w:id="2"/></w:r>${run(' for everyone.')}<w:r><w:drawing/></w:r>`);
        setParagraphText(p, 'Climate change is a serious challenge for all of us.');
        expect(paraText(p).text).toBe('Climate change is a serious challenge for all of us.');
        const x = xmlOf(p);
        expect(x).toContain('w:footnoteReference');
        expect(x).toContain('w:drawing');
        // footnote stays after the kept word "challenge"? it stays between the kept prefix and suffix
        expect(x.indexOf('w:footnoteReference')).toBeGreaterThan(x.indexOf('serious challenge'));
    });

    it('unchanged words keep their runs (minimal diff)', () => {
        const p = para(`${run('Keep ')}${run('this', B)}${run(' and change that')}`);
        setParagraphText(p, 'Keep this and change everything');
        expect(runsOf(p)).toEqual([['Keep ', false], ['this', true], [' and change everything', false]]);
    });

    it('refuses an edit overlapping a field and leaves the paragraph unchanged', () => {
        const p = para(`${run('Page ')}<w:fldSimple w:instr="PAGE">${run('3')}</w:fldSimple>`);
        const before = xmlOf(p);
        expect(() => replaceRange(p, paraText(p), 4, 6, 'x')).toThrow(TextEditError);
        expect(xmlOf(p)).toBe(before);
    });

    it('inserting into an empty paragraph creates a run', () => {
        const p = para('<w:pPr><w:jc w:val="center"/></w:pPr>');
        setParagraphText(p, 'New text');
        expect(paraText(p).text).toBe('New text');
        expect(xmlOf(p)).toMatch(/<w:pPr>.*<\/w:pPr><w:r><w:t>New text<\/w:t><\/w:r>/);
    });

    it('refuses line breaks', () => {
        const p = para(run('a'));
        expect(() => setParagraphText(p, 'a\nb')).toThrow(/line breaks/);
    });

    it('diffHunks: identical → none; replacement hunks are last-first', () => {
        expect(diffHunks('same text', 'same text')).toEqual([]);
        const h = diffHunks('one two three', 'one 2 three 4');
        expect(h[0][0]).toBeGreaterThan(h[1][0]);
    });
});

describe('format helpers', () => {
    it('runsInRange splits runs at the range and applyFont bolds only that text', () => {
        const p = para(run('make this bold please'));
        for (const r of runsInRange(p, 5, 14)) applyFont(r, { bold: true });
        expect(runsOf(p)).toEqual([['make ', false], ['this bold', true], [' please', false]]);
    });

    it('applyFont writes rPr children in schema order', () => {
        const p = para(`<w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t>x</w:t></w:r>`);
        const r = p.getElementsByTagName('w:r').item(0);
        applyFont(r, { color: '#ff0000', bold: true, font: 'Arial' });
        const names = Array.from({ length: r.firstChild.childNodes.length }, (_, i) => r.firstChild.childNodes.item(i).nodeName);
        expect(names).toEqual(['w:rFonts', 'w:b', 'w:bCs', 'w:color', 'w:sz']);
    });

    it('parseInline: bold, italic, links', () => {
        expect(parseInline('a **b** *c* [d](https://x.io) e')).toEqual([
            { text: 'a ' }, { text: 'b', bold: true }, { text: ' ' }, { text: 'c', italic: true }, { text: ' ' }, { text: 'd', url: 'https://x.io' }, { text: ' e' },
        ]);
    });
});
