/**
 * Raw engine behaviour our harness adapter must correct (plan §4, E1 / E1b / E2).
 * Pinned with it.failing: these describe what the ADAPTER must guarantee. When the harness
 * adapter exists, point these tests at it and switch them to `it`.
 */
import { DocxDocument, normalizeDocx } from '../../src/services/docx-engine.service';
import { buildRichDocx } from '../helpers/richDoc';
import { readPkg } from '../helpers/canon';

let base: Buffer;
beforeAll(async () => { base = normalizeDocx(await buildRichDocx()); });

const open = () => {
    const doc = DocxDocument.open(base);
    const ps = doc.paragraphs();
    const at = (prefix: string) => ps.find(x => doc.text(x.handle).startsWith(prefix))!.handle;
    return { doc, at };
};

describe('engine findings the harness adapter must handle', () => {
    it.failing('[E1] replacing a bold word keeps it bold', () => {
        const { doc, at } = open();
        try {
            const p = at('Mixed ');
            const span = (doc.execute([{ op: 'search', scope: { paragraph: p }, text: 'bold' }]).results[0] as any).value.spans[0];
            const r = doc.execute([{ op: 'replaceSpan', span, text: 'STRONG' }]);
            const newSpan = (r.results[0] as any).value.span;
            const font = (doc.execute([{ op: 'getFont', span: newSpan }]).results[0] as any).value.font;
            expect(font.bold).toBe(true);
        } finally { doc.dispose(); }
    });

    it.failing('[E1b] replacing a paragraph\'s text keeps its footnote', async () => {
        const { doc, at } = open();
        try {
            doc.execute([{ op: 'replaceSpan', span: { paragraph: at('Mixed ') }, text: 'Whole new text' }]);
            const xml = (await readPkg(doc.save())).xml['word/document.xml'];
            expect(xml).toContain('w:footnoteReference');
        } finally { doc.dispose(); }
    });

    it.failing('[E2] a paragraph inserted after a heading is body text, not another heading', () => {
        const { doc, at } = open();
        try {
            const r = doc.execute([{ op: 'insertParagraph', anchor: { paragraph: at('Rich heading one') }, where: 'after', text: 'Body' }]);
            const np = (r.results[0] as any).value.handle;
            const fmt = (doc.execute([{ op: 'getParagraphFormat', paragraph: { paragraph: np } }]).results[0] as any).value.format;
            expect(fmt.style).not.toBe('Heading 1');
        } finally { doc.dispose(); }
    });
});
