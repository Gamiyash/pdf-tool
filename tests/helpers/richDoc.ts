/**
 * A DOCX with features our JSON schema does not model, to prove the stored file keeps them:
 * image, merged + nested table, TOC field, footnote, hyperlink, DATE field, PAGE fields in
 * header/footer, landscape section, 3-level numbered list, nested bullets, tab, line break,
 * justified paragraph with spacing/indent, mixed run formatting, blank paragraph, page break.
 */
import zlib from 'zlib';
import {
    AlignmentType, Document, ExternalHyperlink, Footer, FootnoteReferenceRun, Header, HeadingLevel, ImageRun,
    LevelFormat, Packer, PageBreak, PageNumber, PageOrientation, Paragraph, SectionType, ShadingType, SimpleField, Tab,
    Table, TableCell, TableOfContents, TableRow, TextRun, VerticalMergeType, WidthType,
} from 'docx';

const crcTable = (() => {
    const t: number[] = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
})();
const crc = (b: Buffer) => { let r = -1; for (const x of b) r = (r >>> 8) ^ crcTable[(r ^ x) & 255]; return (r ^ -1) >>> 0; };
const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
};
/** 2x2 PNG, generated so the repo needs no binary fixture. */
export const tinyPng = (): Buffer => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.from([0, 255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0]);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};

const cell = (t: string, o: Record<string, unknown> = {}) => new TableCell({ children: [new Paragraph(t)], ...o });

export const buildRichDocx = (): Promise<Buffer> => Packer.toBuffer(new Document({
    features: { updateFields: true },
    footnotes: { 1: { children: [new Paragraph('Footnote text one')] } },
    numbering: { config: [{ reference: 'num', levels: [
        { level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.START },
        { level: 1, format: LevelFormat.LOWER_LETTER, text: '%2)', alignment: AlignmentType.START },
        { level: 2, format: LevelFormat.LOWER_ROMAN, text: '%3.', alignment: AlignmentType.START },
    ] }] },
    sections: [
        {
            headers: { default: new Header({ children: [new Paragraph({ children: [new TextRun('Header L'), new TextRun({ children: [new Tab(), 'Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES] })] })] }) },
            footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT] })] })] }) },
            children: [
                new TableOfContents('Contents', { hyperlink: true, headingStyleRange: '1-3' }),
                new Paragraph({ text: 'Rich heading one', heading: HeadingLevel.HEADING_1 }),
                new Paragraph({
                    alignment: AlignmentType.JUSTIFIED, spacing: { before: 240, after: 120, line: 360 }, indent: { firstLine: 720 },
                    children: [
                        new TextRun('Mixed '), new TextRun({ text: 'bold', bold: true }), new TextRun(' and '),
                        new TextRun({ text: 'red italic', italics: true, color: 'FF0000' }), new TextRun({ text: ' highlighted', highlight: 'yellow' }),
                        new TextRun(' with a footnote'), new FootnoteReferenceRun(1), new TextRun({ children: [new Tab(), 'after tab'] }),
                        new TextRun({ text: 'line', break: 1 }), new TextRun('  two spaces  '),
                    ],
                }),
                new Paragraph({ children: [new TextRun('Link: '), new ExternalHyperlink({ link: 'https://example.com/a?b=1&c=2', children: [new TextRun({ text: 'example', style: 'Hyperlink' })] })] }),
                new Paragraph(''),
                new Paragraph({ children: [new ImageRun({ type: 'png', data: tinyPng(), transformation: { width: 40, height: 40 } })] }),
                new Paragraph({ text: 'level0 a', numbering: { reference: 'num', level: 0 } }),
                new Paragraph({ text: 'level1 b', numbering: { reference: 'num', level: 1 } }),
                new Paragraph({ text: 'level2 c', numbering: { reference: 'num', level: 2 } }),
                new Paragraph({ text: 'level0 d', numbering: { reference: 'num', level: 0 } }),
                new Paragraph({ text: 'bullet', bullet: { level: 0 } }),
                new Paragraph({ text: 'bullet nested', bullet: { level: 1 } }),
                new Table({
                    width: { size: 9000, type: WidthType.DXA }, columnWidths: [3000, 3000, 3000], rows: [
                        new TableRow({ tableHeader: true, children: [cell('H1', { shading: { type: ShadingType.CLEAR, fill: '202A44', color: 'auto' } }), cell('H2span', { columnSpan: 2 })] }),
                        new TableRow({ children: [cell('vm top', { verticalMerge: VerticalMergeType.RESTART }), cell('b'), new TableCell({ children: [new Table({ rows: [new TableRow({ children: [cell('nested 1'), cell('nested 2')] })] }), new Paragraph('')] })] }),
                        new TableRow({ children: [cell('', { verticalMerge: VerticalMergeType.CONTINUE }), cell('d'), cell('e')] }),
                    ],
                }),
                new Paragraph({ children: [new PageBreak()] }),
                new Paragraph({ children: [new TextRun('Field: '), new SimpleField('DATE \\@ "yyyy-MM-dd"', '2026-12-29')] }),
            ],
        },
        {
            properties: { type: SectionType.NEXT_PAGE, page: { size: { orientation: PageOrientation.LANDSCAPE } } },
            children: [new Paragraph({ text: 'Landscape section', heading: HeadingLevel.HEADING_2 }), new Paragraph('last para')],
        },
    ],
}));

/** N paragraphs (a Heading 2 every 20) for performance tests. */
export const buildBigDocx = (n = 3000): Promise<Buffer> => {
    const children: Paragraph[] = [];
    for (let i = 0; i < n; i++) {
        children.push(i % 20 === 0
            ? new Paragraph({ text: `Heading ${i}`, heading: HeadingLevel.HEADING_2 })
            : new Paragraph({ children: [new TextRun(`Paragraph ${i} lorem ipsum dolor sit amet, consectetur adipiscing elit. `), new TextRun({ text: 'bold part', bold: true })] }));
    }
    return Packer.toBuffer(new Document({ sections: [{ children }] }));
};
