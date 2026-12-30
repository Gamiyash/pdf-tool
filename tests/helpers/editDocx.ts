/**
 * Imitates what the browser editor does to word/document.xml, so tests can run without a browser.
 * Operates on top-level body paragraphs/tables only. Validated later against real editor output
 * (tests/fixtures/docx/*.after.docx) — see EDITOR_XML_NOTES.md.
 */
import JSZip from 'jszip';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';

type El = any;

export interface Ctx { dom: any; body: El; blocks: El[] }

const textOf = (n: El): string => {
    let t = '';
    const ts = n.getElementsByTagName('w:t');
    for (let i = 0; i < ts.length; i++) t += ts.item(i).textContent ?? '';
    return t;
};

const topBlocks = (body: El): El[] => {
    const out: El[] = [];
    for (let i = 0; i < body.childNodes.length; i++) {
        const c = body.childNodes.item(i);
        if (c.nodeType === 1 && (c.nodeName === 'w:p' || c.nodeName === 'w:tbl')) out.push(c);
    }
    return out;
};

export const withDocument = async (buf: Buffer, fn: (ctx: Ctx) => void): Promise<Buffer> => {
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml')!.async('string');
    const dom = new DOMParser().parseFromString(xml, 'text/xml');
    const body = dom.getElementsByTagName('w:body')[0];
    fn({ dom, body, blocks: topBlocks(body) });
    zip.file('word/document.xml', new XMLSerializer().serializeToString(dom));
    return (await zip.generateAsync({ type: 'nodebuffer' })) as Buffer;
};

/** n-th (0-based) top-level block whose text starts with `prefix`. */
export const findBlock = (ctx: Ctx, prefix: string, nth = 0): El => {
    const hits = topBlocks(ctx.body).filter(b => textOf(b).trim().startsWith(prefix));
    if (!hits[nth]) throw new Error(`block starting "${prefix}" #${nth} not found`);
    return hits[nth];
};

export const blockAt = (ctx: Ctx, index: number): El => topBlocks(ctx.body)[index];

export const insertAfter = (ref: El, node: El): void => {
    ref.parentNode.insertBefore(node, ref.nextSibling);
};

const stripBm = (n: El): void => {
    for (const tag of ['w:bookmarkStart', 'w:bookmarkEnd']) {
        const list = n.getElementsByTagName(tag);
        for (let i = list.length - 1; i >= 0; i--) list.item(i).parentNode.removeChild(list.item(i));
    }
};

/** Deep clone a block; keepBookmarks=true mimics copy/paste cloning the sec_ bookmark verbatim. */
export const cloneBlock = (b: El, keepBookmarks: boolean): El => {
    const c = b.cloneNode(true);
    if (!keepBookmarks) stripBm(c);
    return c;
};

/** New paragraph the way an editor creates one on Enter: copies pPr (+first run rPr) of `like`, no bookmark. */
export const makeParagraphLike = (ctx: Ctx, like: El, text: string): El => {
    const doc = ctx.dom;
    const p = doc.createElement('w:p');
    const pPr = like.getElementsByTagName('w:pPr')[0];
    if (pPr) p.appendChild(pPr.cloneNode(true));
    const r = doc.createElement('w:r');
    const rPr = like.getElementsByTagName('w:rPr')[0];
    if (rPr && rPr.parentNode.nodeName === 'w:r') r.appendChild(rPr.cloneNode(true));
    const t = doc.createElement('w:t');
    t.setAttribute('xml:space', 'preserve');
    t.appendChild(doc.createTextNode(text));
    r.appendChild(t);
    p.appendChild(r);
    return p;
};

/** New bare paragraph with NO properties (what you get after paste-as-plain-text or a naive writer). */
export const makeBareParagraph = (ctx: Ctx, text: string): El => {
    const p = ctx.dom.createElement('w:p');
    const r = ctx.dom.createElement('w:r');
    const t = ctx.dom.createElement('w:t');
    t.setAttribute('xml:space', 'preserve');
    t.appendChild(ctx.dom.createTextNode(text));
    r.appendChild(t); p.appendChild(r);
    return p;
};

export const removeBlock = (b: El): void => b.parentNode.removeChild(b);

export const replaceText = (b: El, from: string, to: string): void => {
    const ts = b.getElementsByTagName('w:t');
    for (let i = 0; i < ts.length; i++) {
        const n = ts.item(i);
        if ((n.textContent ?? '').includes(from)) { n.textContent = (n.textContent as string).replace(from, to); return; }
    }
    throw new Error(`text "${from}" not found in block`);
};

export const setJc = (ctx: Ctx, p: El, val: string): void => {
    let pPr = p.getElementsByTagName('w:pPr')[0];
    if (!pPr) { pPr = ctx.dom.createElement('w:pPr'); p.insertBefore(pPr, p.firstChild); }
    let jc = pPr.getElementsByTagName('w:jc')[0];
    if (!jc) { jc = ctx.dom.createElement('w:jc'); pPr.appendChild(jc); }
    jc.setAttribute('w:val', val);
};

export const stripAllBookmarks = (ctx: Ctx): void => stripBm(ctx.body);
export const stripBookmarksIn = (b: El): void => stripBm(b);

/** Edit any other package part (header1.xml, footer1.xml, numbering.xml, ...) as a DOM. */
export const withPart = async (buf: Buffer, partPath: string, fn: (dom: any) => void): Promise<Buffer> => {
    const zip = await JSZip.loadAsync(buf);
    const f = zip.file(partPath);
    if (!f) throw new Error(`part ${partPath} not found; have: ${Object.keys(zip.files).join(', ')}`);
    const dom = new DOMParser().parseFromString(await f.async('string'), 'text/xml');
    fn(dom);
    zip.file(partPath, new XMLSerializer().serializeToString(dom));
    return (await zip.generateAsync({ type: 'nodebuffer' })) as Buffer;
};

export const listParts = async (buf: Buffer): Promise<string[]> => Object.keys((await JSZip.loadAsync(buf)).files);

/** Split the first NON-EMPTY text run of a block in two at `at` (editors do this on every formatting change). Returns the 2nd run. */
export const splitFirstRun = (_ctx: Ctx, block: El, at: number): El => {
    const runs = block.getElementsByTagName('w:r');
    for (let i = 0; i < runs.length; i++) {
        const r = runs.item(i);
        const t = r.getElementsByTagName('w:t')[0];
        if (!t || !(t.textContent as string).length) continue;     // skip the builder's empty bookmark run
        const full = t.textContent as string;
        const r2 = r.cloneNode(true);
        t.textContent = full.slice(0, at); t.setAttribute('xml:space', 'preserve');
        const t2 = r2.getElementsByTagName('w:t')[0];
        t2.textContent = full.slice(at); t2.setAttribute('xml:space', 'preserve');
        r.parentNode.insertBefore(r2, r.nextSibling);
        return r2;
    }
    throw new Error('no non-empty run to split');
};

export const setRunProp = (ctx: Ctx, run: El, tag: string, attrs: Record<string, string> = {}): void => {
    let rPr = run.getElementsByTagName('w:rPr')[0];
    if (!rPr) { rPr = ctx.dom.createElement('w:rPr'); run.insertBefore(rPr, run.firstChild); }
    const old = rPr.getElementsByTagName(tag);                       // replace in place, like a real editor
    for (let i = old.length - 1; i >= 0; i--) old.item(i).parentNode.removeChild(old.item(i));
    const el = ctx.dom.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    rPr.appendChild(el);
};

export const moveBefore = (node: El, ref: El): void => { ref.parentNode.insertBefore(node, ref); };

export const setPStyle = (ctx: Ctx, p: El, style: string): void => {
    let pPr = p.getElementsByTagName('w:pPr')[0];
    if (!pPr) { pPr = ctx.dom.createElement('w:pPr'); p.insertBefore(pPr, p.firstChild); }
    let ps = pPr.getElementsByTagName('w:pStyle')[0];
    if (!ps) { ps = ctx.dom.createElement('w:pStyle'); pPr.insertBefore(ps, pPr.firstChild); }
    ps.setAttribute('w:val', style);
};

export const makeEmptyParagraph = (ctx: Ctx): El => ctx.dom.createElement('w:p');

export const makePageBreakParagraph = (ctx: Ctx): El => {
    const p = ctx.dom.createElement('w:p'), r = ctx.dom.createElement('w:r'), br = ctx.dom.createElement('w:br');
    br.setAttribute('w:type', 'page'); r.appendChild(br); p.appendChild(r); return p;
};

/** Wrap every run of a block in <w:hyperlink> (how editors store links). */
export const wrapRunsInHyperlink = (ctx: Ctx, p: El, anchor = 'x'): void => {
    const h = ctx.dom.createElement('w:hyperlink'); h.setAttribute('w:anchor', anchor);
    const runs: El[] = []; for (let i = 0; i < p.childNodes.length; i++) if (p.childNodes.item(i).nodeName === 'w:r') runs.push(p.childNodes.item(i));
    p.insertBefore(h, runs[0]); runs.forEach(r => h.appendChild(r));
};

export const getNumId = (p: El): string => p.getElementsByTagName('w:numId')[0].getAttribute('w:val');
export const setNumId = (p: El, id: string): void => p.getElementsByTagName('w:numId')[0].setAttribute('w:val', id);
