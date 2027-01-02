/**
 * Raw engine behaviour (E1 / E1b / E2) that made the harness edit the WordprocessingML itself
 * instead of using the engine's text ops (AI_HARNESS_PLAN.md §3). The harness guarantees the
 * opposite of each fact (tests/unit/harness.ops.test.ts, [E1] [E1b] [E2]). If an engine upgrade
 * makes one of these fail, the engine fixed it: note it in the plan.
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

describe('raw engine facts (the harness does not rely on these ops)', () => {
    it('[E1] raw replaceSpan drops the bold of the replaced word', () => {
        const { doc, at } = open();
        try {
            const p = at('Mixed ');
            const span = (doc.execute([{ op: 'search', scope: { paragraph: p }, text: 'bold' }]).results[0] as any).value.spans[0];
            const r = doc.execute([{ op: 'replaceSpan', span, text: 'STRONG' }]);
            const newSpan = (r.results[0] as any).value.span;
            const font = (doc.execute([{ op: 'getFont', span: newSpan }]).results[0] as any).value.font;
            expect(font.bold).not.toBe(true);
        } finally { doc.dispose(); }
    });

    it('[E1b] raw replaceSpan over a paragraph drops its footnote reference', async () => {
        const { doc, at } = open();
        try {
            doc.execute([{ op: 'replaceSpan', span: { paragraph: at('Mixed ') }, text: 'Whole new text' }]);
            const xml = (await readPkg(doc.save())).xml['word/document.xml'];
            const para = xml.split('</w:p>').find(p => p.includes('Whole new text'))!;
            expect(para).toBeDefined();
            expect(para).not.toContain('w:footnoteReference');
        } finally { doc.dispose(); }
    });

    it('[E2] raw insertParagraph after a heading makes another heading', () => {
        const { doc, at } = open();
        try {
            const r = doc.execute([{ op: 'insertParagraph', anchor: { paragraph: at('Rich heading one') }, where: 'after', text: 'Body' }]);
            const np = (r.results[0] as any).value.handle;
            const fmt = (doc.execute([{ op: 'getParagraphFormat', paragraph: { paragraph: np } }]).results[0] as any).value.format;
            expect(fmt.style).toMatch(/heading 1/i);
        } finally { doc.dispose(); }
    });
});
