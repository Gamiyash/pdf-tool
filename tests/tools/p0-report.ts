/**
 * Phase 0 browser check: reads DEBUG_CAPTURE_SAVES output (tests/fixtures/docx/captured/*.after.docx)
 * in save order and reports, per save:
 *   paragraphs, paraIds (missing / duplicate), bookmarks (unique ids), TOC anchors resolving,
 *   and vs the previous save: ids kept / new / gone, plus the text of new and gone paragraphs.
 * Usage: npx ts-node --transpile-only tests/tools/p0-report.ts [substring-of-file]
 */
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';

const DIR = path.join(__dirname, '..', 'fixtures', 'docx', 'captured');

interface Para { id: string | null; text: string }

const read = async (file: string) => {
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    const xml = await zip.file('word/document.xml')!.async('string');
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const ps = doc.getElementsByTagName('w:p');
    const paras: Para[] = [];
    for (let i = 0; i < ps.length; i++) {
        const p = ps[i] as any;
        const ts = p.getElementsByTagName('w:t');
        let text = '';
        for (let j = 0; j < ts.length; j++) text += ts[j].textContent ?? '';
        paras.push({ id: p.getAttribute('w14:paraId') || null, text });
    }
    const starts = [...xml.matchAll(/<w:bookmarkStart\b[^>]*>/g)].map(m => m[0]);
    const bmIds = starts.map(s => /w:id="([^"]*)"/.exec(s)?.[1]);
    const names = new Set(starts.map(s => /w:name="([^"]*)"/.exec(s)?.[1]));
    const anchors = [...xml.matchAll(/w:anchor="([^"]+)"/g)].map(m => m[1]);
    return { paras, bookmarks: starts.length, bookmarkIds: new Set(bmIds).size, anchors: anchors.length, anchorsOk: anchors.filter(a => names.has(a)).length };
};

(async () => {
    if (!fs.existsSync(DIR)) { console.log(`No captures in ${DIR}. Run the backend with DEBUG_CAPTURE_SAVES=1 and edit in the browser.`); return; }
    const filter = process.argv[2] ?? '';
    const files = fs.readdirSync(DIR).filter(f => f.endsWith('.after.docx') && f.includes(filter)).sort();
    let prev: Para[] | null = null;
    for (const f of files) {
        const r = await read(path.join(DIR, f));
        const ids = r.paras.map(p => p.id).filter((x): x is string => !!x);
        const dup = ids.length - new Set(ids).size;
        console.log(`\n${f}\n  paragraphs=${r.paras.length} withId=${ids.length} missingId=${r.paras.length - ids.length} duplicateIds=${dup}` +
            `\n  bookmarks=${r.bookmarks} uniqueBookmarkIds=${r.bookmarkIds} tocAnchors=${r.anchors} resolving=${r.anchorsOk}`);
        if (prev) {
            const before = new Map(prev.filter(p => p.id).map(p => [p.id!, p.text]));
            const now = new Map(r.paras.filter(p => p.id).map(p => [p.id!, p.text]));
            const kept = [...now.keys()].filter(id => before.has(id));
            const added = [...now.keys()].filter(id => !before.has(id));
            const gone = [...before.keys()].filter(id => !now.has(id));
            const textChanged = kept.filter(id => before.get(id) !== now.get(id));
            console.log(`  vs previous: kept=${kept.length} new=${added.length} gone=${gone.length} keptButTextChanged=${textChanged.length}`);
            added.slice(0, 8).forEach(id => console.log(`    + ${id} "${now.get(id)!.slice(0, 60)}"`));
            gone.slice(0, 8).forEach(id => console.log(`    - ${id} "${before.get(id)!.slice(0, 60)}"`));
            textChanged.slice(0, 8).forEach(id => console.log(`    ~ ${id} "${before.get(id)!.slice(0, 30)}" -> "${now.get(id)!.slice(0, 30)}"`));
        }
        prev = r.paras;
    }
})();
