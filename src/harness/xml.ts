/**
 * WordprocessingML DOM helpers for the harness draft: element access in schema order, paraIds,
 * and the paragraph TEXT MODEL (text offsets ↔ runs), which is what lets an edit change words
 * while keeping the formatting of the runs it touches and every non-text atom (footnote
 * references, images, fields) in place.
 */
import { randomInt } from 'crypto';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';

export type El = any;

export const NS = {
    w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    w14: 'http://schemas.microsoft.com/office/word/2010/wordml',
    r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    rel: 'http://schemas.openxmlformats.org/package/2006/relationships',
};

export const parseXml = (xml: string): El => new DOMParser().parseFromString(xml, 'text/xml');
export const serializeXml = (doc: El): string => new XMLSerializer().serializeToString(doc);

/** Element children, optionally only those named `name` (qualified, e.g. 'w:p'). */
export const kids = (el: El, name?: string): El[] => {
    const out: El[] = [];
    for (let c = el?.firstChild; c; c = c.nextSibling) if (c.nodeType === 1 && (!name || c.nodeName === name)) out.push(c);
    return out;
};
export const child = (el: El, name: string): El | undefined => kids(el, name)[0];
export const descendants = (el: El, name: string): El[] => {
    const list = el.getElementsByTagName(name);
    const out: El[] = [];
    for (let i = 0; i < list.length; i++) out.push(list.item(i));
    return out;
};
export const wAttr = (el: El, name: string): string | null => el?.getAttribute(`w:${name}`) || null;

export const mkEl = (doc: El, qname: string, attrs: Record<string, string> = {}): El => {
    const [prefix] = qname.split(':');
    const el = doc.createElementNS((NS as any)[prefix] ?? NS.w, qname);
    for (const [k, v] of Object.entries(attrs)) {
        const p = k.split(':')[0];
        el.setAttributeNS((NS as any)[p] ?? NS.w, k, v);
    }
    return el;
};

export const remove = (el: El): void => { el?.parentNode?.removeChild(el); };
export const insertAfter = (ref: El, node: El): void => { ref.parentNode.insertBefore(node, ref.nextSibling); };

// ── Schema order (CT_PPr / CT_RPr): Word rejects some out-of-order children ─────────────────

const PPR_ORDER = ['pStyle', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'widowControl', 'numPr',
    'suppressLineNumbers', 'pBdr', 'shd', 'tabs', 'suppressAutoHyphens', 'kinsoku', 'wordWrap', 'overflowPunct',
    'topLinePunct', 'autoSpaceDE', 'autoSpaceDN', 'bidi', 'adjustRightInd', 'snapToGrid', 'spacing', 'ind',
    'contextualSpacing', 'mirrorIndents', 'suppressOverlap', 'jc', 'textDirection', 'textAlignment',
    'textboxTightWrap', 'outlineLvl', 'divId', 'cnfStyle', 'rPr', 'sectPr', 'pPrChange'];
const RPR_ORDER = ['rStyle', 'rFonts', 'b', 'bCs', 'i', 'iCs', 'caps', 'smallCaps', 'strike', 'dstrike', 'outline',
    'shadow', 'emboss', 'imprint', 'noProof', 'snapToGrid', 'vanish', 'webHidden', 'color', 'spacing', 'w', 'kern',
    'position', 'sz', 'szCs', 'highlight', 'u', 'effect', 'bdr', 'shd', 'fitText', 'vertAlign', 'rtl', 'cs', 'em',
    'lang', 'eastAsianLayout', 'specVanish', 'oMath'];

const orderOf = (parent: El): string[] => parent.nodeName === 'w:pPr' ? PPR_ORDER : RPR_ORDER;

/** The child `w:<local>` of a pPr / rPr, created in schema order when missing. */
export const ensureProp = (props: El, local: string): El => {
    const existing = child(props, `w:${local}`);
    if (existing) return existing;
    const order = orderOf(props);
    const rank = order.indexOf(local);
    const el = mkEl(props.ownerDocument, `w:${local}`);
    const before = kids(props).find(c => order.indexOf(c.nodeName.slice(2)) > rank);
    props.insertBefore(el, before ?? null);
    return el;
};
export const removeProp = (props: El, local: string): void => { kids(props, `w:${local}`).forEach(remove); };

/** pPr of a paragraph / rPr of a run, created (first child) when missing. */
export const ensurePPr = (p: El): El => child(p, 'w:pPr') ?? p.insertBefore(mkEl(p.ownerDocument, 'w:pPr'), p.firstChild);
export const ensureRPr = (r: El): El => child(r, 'w:rPr') ?? r.insertBefore(mkEl(r.ownerDocument, 'w:rPr'), r.firstChild);

// ── paraIds ─────────────────────────────────────────────────────────────────────────────────

export const paraIdOf = (p: El): string | null => p.getAttribute('w14:paraId') || null;

/** Fresh 8-hex paraId below 0x80000000 (Word's valid range), unique in `used` (which it joins). */
export const mintParaId = (used: Set<string>): string => {
    for (;;) {
        const id = randomInt(1, 0x7fffffff).toString(16).toUpperCase().padStart(8, '0');
        if (!used.has(id)) { used.add(id); return id; }
    }
};

export const setParaId = (p: El, id: string): void => {
    p.setAttributeNS(NS.w14, 'w14:paraId', id);
    p.setAttributeNS(NS.w14, 'w14:textId', id);
};

// ── Paragraph text model ────────────────────────────────────────────────────────────────────

export type PieceKind = 'text' | 'tab' | 'br' | 'atom';
export type AtomKind = 'fn' | 'img' | 'field' | 'other';

export interface Piece {
    kind: PieceKind;
    /** w:t for text; w:tab / w:br for tab/br; the atom element otherwise. */
    el: El;
    run: El;
    start: number;
    end: number;
    /** Inside a field result (or a w:fldSimple): visible but not editable. */
    field: boolean;
    /** Enclosing w:hyperlink, if any. */
    link: El | null;
    atom?: AtomKind;
}

export interface ParaText {
    text: string;
    pieces: Piece[];
    marks: { fn: number; img: number; field: number; link: number };
    /** Distinct run formats among text pieces > 1. */
    mixed: boolean;
    /** Complex-field depth after this paragraph (fields may span paragraphs). */
    fieldDepthOut: number;
}

const CONTAINERS = new Set(['w:hyperlink', 'w:ins', 'w:smartTag', 'w:customXml', 'w:moveTo', 'w:fldSimple', 'w:sdt', 'w:sdtContent', 'w:dir', 'w:bdo']);
const SKIPPED = new Set(['w:pPr', 'w:del', 'w:moveFrom', 'w:sdtPr', 'w:sdtEndPr', 'w:rPr', 'w:proofErr', 'w:bookmarkStart', 'w:bookmarkEnd',
    'w:commentRangeStart', 'w:commentRangeEnd', 'w:permStart', 'w:permEnd']);

/** Formatting signature of a run (for "mixed" detection), ignoring language / proofing marks. */
export const runFormatKey = (run: El): string => {
    const rPr = child(run, 'w:rPr');
    if (!rPr) return '';
    return kids(rPr).filter(c => c.nodeName !== 'w:lang' && c.nodeName !== 'w:noProof')
        .map(c => c.nodeName + (wAttr(c, 'val') ?? '') + (wAttr(c, 'ascii') ?? '') + (wAttr(c, 'fill') ?? '')).sort().join('|');
};

/**
 * Walk a paragraph's content in reading order. `fieldDepthIn` carries an open complex field
 * from earlier paragraphs (a TOC field begins in one paragraph and ends in a later one).
 */
export const paraText = (p: El, fieldDepthIn = 0): ParaText => {
    const pieces: Piece[] = [];
    const marks = { fn: 0, img: 0, field: 0, link: 0 };
    let text = '';
    let depth = fieldDepthIn;     // open complex fields
    let inResult = depth > 0;     // after 'separate' of the innermost open field (approximation)
    const formats = new Set<string>();

    const push = (kind: PieceKind, el: El, run: El, s: string, field: boolean, link: El | null, atom?: AtomKind) => {
        pieces.push({ kind, el, run, start: text.length, end: text.length + s.length, field, link, atom });
        text += s;
    };

    const walkRun = (run: El, simpleField: boolean, link: El | null) => {
        for (const c of kids(run)) {
            const n = c.nodeName;
            if (n === 'w:rPr') continue;
            const field = simpleField || depth > 0;
            if (n === 'w:fldChar') {
                const t = wAttr(c, 'fldCharType');
                if (t === 'begin') { depth++; inResult = false; marks.field++; }
                else if (t === 'separate') inResult = true;
                else if (t === 'end') { depth = Math.max(0, depth - 1); inResult = depth > 0; }
                push('atom', c, run, '', true, link, 'field');
            } else if (n === 'w:instrText' || n === 'w:delText' || n === 'w:delInstrText') {
                push('atom', c, run, '', true, link, 'field');
            } else if (n === 'w:t') {
                if (depth > 0 && !inResult) continue; // instruction part (should not happen with w:t)
                const s = c.textContent ?? '';
                push('text', c, run, s, field, link);
                if (s.length && !field) formats.add(runFormatKey(run));
            } else if (n === 'w:tab' || n === 'w:ptab') {
                push('tab', c, run, '\t', field, link);
            } else if (n === 'w:br' || n === 'w:cr') {
                push('br', c, run, '\n', field, link);
            } else if (n === 'w:noBreakHyphen') {
                push('atom', c, run, '', field, link, 'other');
            } else if (n === 'w:footnoteReference' || n === 'w:endnoteReference') {
                marks.fn++; push('atom', c, run, '', field, link, 'fn');
            } else if (n === 'w:drawing' || n === 'w:pict' || n === 'w:object') {
                marks.img++; push('atom', c, run, '', field, link, 'img');
            } else if (n === 'w:lastRenderedPageBreak' || n === 'w:softHyphen') {
                continue;
            } else {
                push('atom', c, run, '', field, link, 'other');
            }
        }
    };

    const walk = (el: El, simpleField: boolean, link: El | null) => {
        for (const c of kids(el)) {
            const n = c.nodeName;
            if (SKIPPED.has(n)) continue;
            if (n === 'w:r') walkRun(c, simpleField, link);
            else if (n === 'w:fldSimple') { marks.field++; walk(c, true, link); }
            else if (n === 'w:hyperlink') { marks.link++; walk(c, simpleField, c); }
            else if (CONTAINERS.has(n)) walk(c, simpleField, link);
            else if (n === 'm:oMath' || n === 'm:oMathPara') push('atom', c, c, '', true, link, 'other');
        }
    };
    walk(p, false, null);
    return { text, pieces, marks, mixed: formats.size > 1, fieldDepthOut: depth };
};

// ── Text edits on the model ─────────────────────────────────────────────────────────────────

export class TextEditError extends Error {
    constructor(public readonly code: string, message: string) { super(message); }
}

const setT = (t: El, s: string): void => {
    while (t.firstChild) t.removeChild(t.firstChild);
    t.appendChild(t.ownerDocument.createTextNode(s));
    if (/^\s|\s$/.test(s) || s.includes('  ')) t.setAttribute('xml:space', 'preserve');
};

/** A run carries only rPr (and nothing visible or atomic) → remove it. */
const pruneRun = (run: El): void => {
    if (!run.parentNode) return;
    if (kids(run).every(c => c.nodeName === 'w:rPr')) remove(run);
};

const newTextRun = (doc: El, like: El | null, s: string): El => {
    const r = mkEl(doc, 'w:r');
    const rPr = like ? child(like, 'w:rPr') : null;
    if (rPr) r.appendChild(rPr.cloneNode(true));
    const t = mkEl(doc, 'w:t');
    setT(t, s);
    r.appendChild(t);
    return r;
};

/** First run of the paragraph that holds text (formatting donor for text added to an empty paragraph). */
const donorRun = (pt: ParaText): El | null => pt.pieces.find(x => x.kind === 'text' && !x.field)?.run ?? pt.pieces[0]?.run ?? null;

/**
 * Replace text[s, e) with `s2`. The new text takes the format of the first text run it
 * overlaps (Word's behaviour); atoms (footnote refs, images, field chars) are never removed;
 * a range touching a field is refused.
 */
export const replaceRange = (p: El, pt: ParaText, s: number, e: number, s2: string): void => {
    if (s2.includes('\n')) throw new TextEditError('newline', 'text cannot contain line breaks; insert new paragraphs instead');
    const hit = pt.pieces.filter(x => x.end > x.start && x.start < e && x.end > s);
    const insideField = s === e && pt.pieces.some(x => x.field && x.kind !== 'atom' && x.start < s && x.end > s);
    if (insideField || hit.some(x => x.field)) throw new TextEditError('field', 'this text is part of a field (page number, date, TOC, …) and cannot be edited');

    let placed = s2 === '';
    for (const x of hit) {
        if (x.kind === 'text') {
            const t = x.el.textContent ?? '';
            const ls = Math.max(s, x.start) - x.start;
            const le = Math.min(e, x.end) - x.start;
            const next = !placed ? t.slice(0, ls) + s2 + t.slice(le) : t.slice(0, ls) + t.slice(le);
            placed = true;
            if (next === '') { const run = x.run; remove(x.el); pruneRun(run); } else setT(x.el, next);
        } else {
            const run = x.run; remove(x.el); pruneRun(run);
        }
    }
    if (placed) return;

    // Pure insertion (s === e), or a range of only tabs/breaks: put the text at s.
    const left = pt.pieces.filter(x => x.kind === 'text' && !x.field && x.start < s && x.end >= s).pop();
    if (left) {
        const t = left.el.textContent ?? '';
        setT(left.el, t.slice(0, s - left.start) + s2 + t.slice(s - left.start));
        return;
    }
    const right = pt.pieces.find(x => x.kind === 'text' && !x.field && x.start === s);
    if (right) { setT(right.el, s2 + (right.el.textContent ?? '')); return; }

    // No text piece at s: new run with the paragraph's text format, placed before the first
    // piece at/after s, else at the end of the paragraph.
    const doc = p.ownerDocument;
    const after = pt.pieces.find(x => x.start >= s && x.run.parentNode);
    const run = newTextRun(doc, donorRun(pt), s2);
    if (after) after.run.parentNode.insertBefore(run, after.run);
    else p.appendChild(run);
};

// ── Word-level diff (for setText: keep untouched words, their runs and atoms) ───────────────

const tokenize = (s: string): string[] => s.match(/\s+|[\p{L}\p{N}_'’-]+|[^\s\p{L}\p{N}_'’-]/gu) ?? [];

/** Minimal replace hunks turning a into b, as [start, end, replacement] in a's offsets, last first. */
export const diffHunks = (a: string, b: string): [number, number, string][] => {
    const A = tokenize(a), B = tokenize(b);
    const n = A.length, m = B.length;
    // LCS table (tokens); paragraphs are short, n*m stays small. Guard huge inputs.
    if (n * m > 4_000_000) return a === b ? [] : [[0, a.length, b]];
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const hunks: [number, number, string][] = [];
    let i = 0, j = 0, pos = 0;
    let hs = -1, he = 0, rep = '';
    const flush = () => { if (hs >= 0) { hunks.push([hs, he, rep]); hs = -1; rep = ''; } };
    while (i < n || j < m) {
        if (i < n && j < m && A[i] === B[j]) { flush(); pos += A[i].length; i++; j++; continue; }
        if (hs < 0) { hs = pos; he = pos; }
        if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { rep += B[j]; j++; }
        else { pos += A[i].length; he = pos; i++; }
    }
    flush();
    return hunks.reverse();
};

/** Apply `text` to a paragraph as minimal word-level replacements. */
export const setParagraphText = (p: El, text: string, fieldDepthIn = 0): void => {
    if (text.includes('\n')) throw new TextEditError('newline', 'text cannot contain line breaks; insert new paragraphs instead');
    const before = paraText(p, fieldDepthIn).text;
    for (const [s, e, rep] of diffHunks(before, text)) replaceRange(p, paraText(p, fieldDepthIn), s, e, rep);
};

// ── Run splitting and formatting ────────────────────────────────────────────────────────────

/** Split so that a run boundary falls at text offset `at` (no-op if one already does). */
export const splitAt = (p: El, at: number, fieldDepthIn = 0): void => {
    const pt = paraText(p, fieldDepthIn);
    const x = pt.pieces.find(q => q.kind === 'text' && q.start < at && q.end > at);
    if (!x) return;
    const run = x.run;
    const doc = p.ownerDocument;
    const t = x.el.textContent ?? '';
    const k = at - x.start;
    const tail = mkEl(doc, 'w:t');
    setT(tail, t.slice(k));
    setT(x.el, t.slice(0, k));
    const r2 = mkEl(doc, 'w:r');
    const rPr = child(run, 'w:rPr');
    if (rPr) r2.appendChild(rPr.cloneNode(true));
    r2.appendChild(tail);
    // move everything after x.el into r2
    while (x.el.nextSibling) r2.appendChild(x.el.nextSibling);
    insertAfter(run, r2);
};

export interface FontChange {
    bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean;
    color?: string; size?: number; font?: string; highlight?: string;
}

const toggle = (rPr: El, local: string, on: boolean | undefined, cs?: string) => {
    if (on === undefined) return;
    for (const name of cs ? [local, cs] : [local]) {
        const el = ensureProp(rPr, name);
        if (on) el.removeAttribute('w:val'); else el.setAttributeNS(NS.w, 'w:val', '0');
    }
};

export const applyFont = (run: El, f: FontChange): void => {
    const rPr = ensureRPr(run);
    toggle(rPr, 'b', f.bold, 'bCs');
    toggle(rPr, 'i', f.italic, 'iCs');
    toggle(rPr, 'strike', f.strike);
    if (f.underline !== undefined) ensureProp(rPr, 'u').setAttributeNS(NS.w, 'w:val', f.underline ? 'single' : 'none');
    if (f.color) ensureProp(rPr, 'color').setAttributeNS(NS.w, 'w:val', f.color.replace('#', '').toUpperCase());
    if (f.size) for (const n of ['sz', 'szCs']) ensureProp(rPr, n).setAttributeNS(NS.w, 'w:val', String(Math.round(f.size * 2)));
    if (f.font) {
        const rf = ensureProp(rPr, 'rFonts');
        for (const a of ['ascii', 'hAnsi', 'cs', 'eastAsia']) rf.setAttributeNS(NS.w, `w:${a}`, f.font);
        for (const a of ['asciiTheme', 'hAnsiTheme', 'cstheme', 'eastAsiaTheme']) rf.removeAttribute(`w:${a}`);
    }
    if (f.highlight !== undefined) {
        if (f.highlight === 'none') removeProp(rPr, 'highlight');
        else ensureProp(rPr, 'highlight').setAttributeNS(NS.w, 'w:val', f.highlight);
    }
};

/** Runs whose text lies entirely inside [s, e) after splitting at both ends. */
export const runsInRange = (p: El, s: number, e: number, fieldDepthIn = 0): El[] => {
    splitAt(p, e, fieldDepthIn);
    splitAt(p, s, fieldDepthIn);
    const pt = paraText(p, fieldDepthIn);
    const runs = new Set<El>();
    for (const x of pt.pieces) if (x.kind === 'text' && !x.field && x.start >= s && x.end <= e && x.end > x.start) runs.add(x.run);
    return [...runs];
};

export interface ParagraphChange {
    align?: 'left' | 'center' | 'right' | 'justify';
    spaceBefore?: number; spaceAfter?: number;   // pt
    lineSpacing?: number;                        // multiple, e.g. 1.15
    indentLeft?: number; indentFirstLine?: number; // pt
}

export const applyParagraph = (p: El, f: ParagraphChange): void => {
    const pPr = ensurePPr(p);
    if (f.align) ensureProp(pPr, 'jc').setAttributeNS(NS.w, 'w:val', f.align === 'justify' ? 'both' : f.align);
    if (f.spaceBefore !== undefined || f.spaceAfter !== undefined || f.lineSpacing !== undefined) {
        const sp = ensureProp(pPr, 'spacing');
        if (f.spaceBefore !== undefined) sp.setAttributeNS(NS.w, 'w:before', String(Math.round(f.spaceBefore * 20)));
        if (f.spaceAfter !== undefined) sp.setAttributeNS(NS.w, 'w:after', String(Math.round(f.spaceAfter * 20)));
        if (f.lineSpacing !== undefined) {
            sp.setAttributeNS(NS.w, 'w:line', String(Math.round(f.lineSpacing * 240)));
            sp.setAttributeNS(NS.w, 'w:lineRule', 'auto');
        }
    }
    if (f.indentLeft !== undefined || f.indentFirstLine !== undefined) {
        const ind = ensureProp(pPr, 'ind');
        if (f.indentLeft !== undefined) ind.setAttributeNS(NS.w, 'w:left', String(Math.round(f.indentLeft * 20)));
        if (f.indentFirstLine !== undefined) {
            ind.removeAttribute('w:hanging');
            ind.setAttributeNS(NS.w, 'w:firstLine', String(Math.round(f.indentFirstLine * 20)));
        }
    }
};

/**
 * Build runs from text with inline marks: **bold**, *italic*, [label](url). Returns run specs;
 * the caller materializes them with a donor rPr.
 */
export interface RunSpec { text: string; bold?: boolean; italic?: boolean; url?: string }
export const parseInline = (s: string): RunSpec[] => {
    const out: RunSpec[] = [];
    const re = /\*\*(.+?)\*\*|\*(?!\s)(.+?)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let last = 0;
    for (let m: RegExpExecArray | null; (m = re.exec(s));) {
        if (m.index > last) out.push({ text: s.slice(last, m.index) });
        if (m[1] !== undefined) out.push({ text: m[1], bold: true });
        else if (m[2] !== undefined) out.push({ text: m[2], italic: true });
        else out.push({ text: m[3], url: m[4] });
        last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ text: s.slice(last) });
    return out.filter(r => r.text.length > 0);
};
