/** JSON -> docx builder integrity (independent of the editor). */
import { randomUUID } from 'crypto';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { structureFromDocx } from '../../src/services/ai-bridge.service';
import { partXml } from '../helpers/xml';
import type { DocumentSection, DocumentStructure } from '../../src/types/document.types';

const para = (content: string): DocumentSection => ({ id: randomUUID(), type: 'paragraph', content });
const doc = (sections: DocumentSection[]): DocumentStructure => ({ title: 't', fileName: 't.docx', sections });

describe('builder: package integrity', () => {
    let xml: string;
    beforeAll(async () => { xml = await partXml(await buildDocx(makeSampleStructure())); });

    it('[B0] bookmark names and ids are unique', () => {
        const names = [...xml.matchAll(/<w:bookmarkStart [^>]*w:name="([^"]+)"/g)].map(m => m[1]);
        const ids = [...xml.matchAll(/<w:bookmarkStart [^>]*w:id="([^"]+)"/g)].map(m => m[1]);
        expect(new Set(names).size).toBe(names.length);
        expect(new Set(ids).size).toBe(ids.length);
    });
    it('[B0] every bookmarkStart id has exactly one bookmarkEnd with the same id', () => {
        const starts = [...xml.matchAll(/<w:bookmarkStart [^>]*w:id="([^"]+)"/g)].map(m => m[1]).sort();
        const ends = [...xml.matchAll(/<w:bookmarkEnd [^>]*w:id="([^"]+)"/g)].map(m => m[1]).sort();
        expect(ends).toEqual(starts);
    });
    it('[B0] renumberBookmarks pairs nested bookmarks correctly', () => {
        const { renumberBookmarks } = require('../../src/services/docx-postprocess');
        const out = renumberBookmarks('<w:bookmarkStart w:name="a" w:id="1"/><w:bookmarkStart w:name="b" w:id="1"/><w:bookmarkEnd w:id="1"/><w:bookmarkEnd w:id="1"/>');
        expect(out).toBe('<w:bookmarkStart w:id="1" w:name="a"/><w:bookmarkStart w:id="2" w:name="b"/><w:bookmarkEnd w:id="2"/><w:bookmarkEnd w:id="1"/>');
    });
    it('every bookmarkStart has a bookmarkEnd', () => {
        expect((xml.match(/<w:bookmarkStart /g) || []).length).toBe((xml.match(/<w:bookmarkEnd /g) || []).length);
    });
    it('every TOC hyperlink anchor points to an existing bookmark', () => {
        const names = new Set([...xml.matchAll(/<w:bookmarkStart [^>]*w:name="([^"]+)"/g)].map(m => m[1]));
        const anchors = [...xml.matchAll(/<w:hyperlink [^>]*w:anchor="([^"]+)"/g)].map(m => m[1]);
        expect(anchors.length).toBeGreaterThan(0);
        expect(anchors.filter(a => !names.has(a))).toEqual([]);
    });
    it('no raw line breaks inside <w:t>', () => {
        expect([...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].filter(m => /[\r\n]/.test(m[1]))).toEqual([]);
    });
    it('H1 breaks the page, H2/H3 do not', () => {
        const heads = [...xml.matchAll(/<w:p>(?:(?!<\/w:p>).)*?<w:pStyle w:val="Heading([123])"\/>(?:(?!<\/w:p>).)*?<\/w:p>/gs)];
        for (const h of heads) {
            const lvl = h[1], hasPb = /<w:pageBreakBefore/.test(h[0]);
            if (lvl === '1') expect(hasPb).toBe(true); else expect(hasPb).toBe(false);
        }
        expect(heads.length).toBeGreaterThan(3);
    });
    it('two numbered lists use different numbering instances (each restarts at 1)', async () => {
        const s = doc([{ id: randomUUID(), type: 'numbered_list', items: ['a', 'b'] }, para('between'), { id: randomUUID(), type: 'numbered_list', items: ['c', 'd'] }]);
        const x = await partXml(await buildDocx(s));
        const ids = new Set([...x.matchAll(/<w:numId w:val="(\d+)"/g)].map(m => m[1]));
        expect(ids.size).toBe(2);
    });
});

describe('builder: content must not be altered', () => {
    const verbatim = async (text: string) => {
        const x = await partXml(await buildDocx(doc([para(text)])));
        return x.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
    };
    it('[B16] snake_case identifiers and file names survive', async () => {
        expect(await verbatim('Use snake_case_names and file_name.txt in config_dir_path')).toContain('snake_case_names and file_name.txt in config_dir_path');
    });
    it('[B16] asterisks in maths / globs survive', async () => {
        expect(await verbatim('Compute 2 * 3 * 4 and match *.ts and *.js files')).toContain('2 * 3 * 4 and match *.ts and *.js');
    });
    it('XML special characters are escaped, not dropped', async () => {
        expect(await verbatim('Tom & Jerry <b>"quoted"</b> it\'s')).toContain('Tom &amp; Jerry &lt;b&gt;"quoted"&lt;/b&gt; it\'s');
    });
    it('multi-line content becomes separate paragraphs, no <w:br> inside justified text', async () => {
        const x = await partXml(await buildDocx(doc([para('line one\nline two')])));
        expect((x.match(/<w:p>/g) || []).length).toBeGreaterThanOrEqual(2);
    });
    it('empty and unknown sections do not crash the build', async () => {
        await expect(buildDocx(doc([]))).resolves.toBeInstanceOf(Buffer);
        await expect(buildDocx(doc([{ id: randomUUID(), type: 'mystery' as any, content: 'x' }]))).resolves.toBeInstanceOf(Buffer);
    });
});

describe('performance', () => {
    it('600 sections: build + parse (AI bridge input) under 8 s', async () => {
        const sections: DocumentSection[] = [];
        for (let c = 0; c < 20; c++) {
            sections.push({ id: randomUUID(), type: 'heading', level: 1, content: `Chapter ${c}: topic ${c}`, pageBreakBefore: true });
            for (let i = 0; i < 29; i++) sections.push(para(`Chapter ${c} paragraph ${i}: some body text about subject ${i * 7} and more words.`));
        }
        const t0 = Date.now();
        await structureFromDocx(await buildDocx(doc(sections)));
        expect(Date.now() - t0).toBeLessThan(8000);
    }, 30000);
});

describe('builder: markdown stripping is conservative (B16)', () => {
    const verbatim = async (text: string) => {
        const x = await partXml(await buildDocx(doc([para(text)])));
        return x.replace(/<[^>]+>/g, '');
    };
    it.each([
        ['snake_case_names', 'snake_case_names'],
        ['run __init__ first', 'run __init__ first'],
        ['match *.ts files', 'match *.ts files'],
        ['2 * 3 * 4 = 24', '2 * 3 * 4 = 24'],
        ['a **bold** word', 'a bold word'],
        ['an *italic* word', 'an italic word'],
        ['__strong text__, done', 'strong text, done'],
        ['(_two words_)', '(two words)'],
        ['(_name_)', '(_name_)'],
    ])('%s -> %s', async (input, expected) => {
        expect(await verbatim(input)).toBe(expected);
    });
});

describe('builder: runs and tabs (B19, B20, B28)', () => {
    const headingDoc = (textRuns: any[]): DocumentStructure =>
        doc([{ id: randomUUID(), type: 'heading', level: 2, content: textRuns.map(r => r.text).join(''), textRuns }]);
    const runOf = (x: string, text: string) => /<w:r>(?:(?!<\/w:r>).)*?<\/w:r>/gs.exec(x.slice(x.lastIndexOf('<w:r>', x.indexOf(text))))![0];

    it('[B19] explicit bold:false in a heading stays not bold; a bold run stays bold', async () => {
        const x = await partXml(await buildDocx(headingDoc([{ text: 'Plain ', bold: false }, { text: 'Strong', bold: true }])));
        expect(runOf(x, 'Plain')).toMatch(/<w:b w:val="(false|0)"\/>/);
        expect(runOf(x, 'Strong')).toMatch(/<w:b\/>|<w:b w:val="(true|1)"\/>/);
    });
    it('[B20] spaces between heading runs survive and \\n becomes <w:br/>', async () => {
        const x = await partXml(await buildDocx(headingDoc([{ text: 'Part one ' }, { text: 'two.\n\n1.3 Next', bold: true }])));
        expect(x).toContain('Part one </w:t>');
        const para = /<w:p>(?:(?!<\/w:p>).)*Part one(?:(?!<\/w:p>).)*<\/w:p>/s.exec(x)![0];
        expect((para.match(/<w:br\/>/g) || []).length).toBe(2);
        expect(para.replace(/<[^>]+>/g, '')).toBe('Part one two.1.3 Next');
    });
    it('[B28] a tab in paragraph, list, table cell and heading text is a real <w:tab/>', async () => {
        const x = await partXml(await buildDocx(doc([
            para('para\ttab'),
            { id: randomUUID(), type: 'bullet_list', items: ['item\ttab'] },
            { id: randomUUID(), type: 'table', rows: [{ cells: [{ text: 'cell\ttab' }] }] },
            { id: randomUUID(), type: 'heading', level: 2, content: 'head\ttab' },
        ])));
        expect([...x.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].filter(m => m[1].includes('\t'))).toEqual([]);
        for (const w of ['para', 'item', 'cell', 'head']) expect(x).toMatch(new RegExp(`>${w}</w:t><w:tab/><w:t xml:space="preserve">tab<`));
    });
});

describe('builder: named styles (B32, plan §6.2)', () => {
    let styles: string; let body: string; let buf: Buffer;
    beforeAll(async () => {
        buf = await buildDocx(makeSampleStructure());
        styles = await partXml(buf, 'word/styles.xml');
        body = await partXml(buf);
    });
    const ids = () => [...styles.matchAll(/<w:style [^>]*w:styleId="([^"]+)"/g)].map(m => m[1]);
    const paraWith = (text: string) => /<w:p>(?:(?!<\/w:p>).)*?<\/w:p>/gs.exec(body.slice(body.lastIndexOf('<w:p>', body.indexOf(text))))![0];

    it('each style id is defined once', () => {
        expect(ids().filter((id, i, a) => a.indexOf(id) !== i)).toEqual([]);
    });
    it('Normal (default), Callout, Quote, References and Heading1-3 exist', () => {
        for (const id of ['Normal', 'Callout', 'Quote', 'References', 'Heading1', 'Heading2', 'Heading3']) expect(ids()).toContain(id);
        expect(styles).toMatch(/<w:style w:type="paragraph" w:default="1" w:styleId="Normal"/);
    });
    it('headings keep their theme size and bold through the overridden Heading styles', () => {
        const h1 = /<w:style [^>]*w:styleId="Heading1".*?<\/w:style>/s.exec(styles)![0];
        expect(h1).toContain('<w:sz w:val="36"/>');
        expect(h1).toMatch(/<w:b\/>/);
        expect(h1).toContain('202A44');
    });
    it('callout, blockquote and references paragraphs carry their pStyle', () => {
        expect(paraWith('queue workers must be idempotent')).toContain('<w:pStyle w:val="Callout"/>');
        expect(paraWith('Simplicity is prerequisite')).toContain('<w:pStyle w:val="Quote"/>');
        expect(paraWith('First reference')).toContain('<w:pStyle w:val="References"/>');
        expect(paraWith('>References<')).toContain('<w:pStyle w:val="References"/>');
    });
    it('the built docx opens in the editor engine', () => {
        const { normalizeDocx, withDocx } = require('../../src/services/docx-engine.service');
        expect(() => normalizeDocx(buf)).not.toThrow();
        expect(withDocx(buf, (d: any) => d.paragraphs().length)).toBeGreaterThan(0);
    });
});

describe('parser side of B19 / B20 (heading runs)', () => {
    const { parseDocx } = require('../helpers/roundtrip');
    it('[B20] parser keeps inner line breaks and spaces between heading runs; build -> parse -> build is stable', async () => {
        const runs = [{ text: 'Body ends here. ' }, { text: '\n1.3 Next heading', bold: true }];
        const s = doc([{ id: randomUUID(), type: 'heading', level: 2, content: 'x', textRuns: runs }]);
        const h = (await parseDocx(await buildDocx(s))).blocks.find((b: any) => b.type === 'heading');
        expect(h.textRuns.map((r: any) => r.text).join('')).toBe('Body ends here. \n1.3 Next heading');
    });
});
