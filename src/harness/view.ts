/**
 * What the AI sees of the draft: a compact, deterministic text view (not JSON), one line per
 * block: `id kind text {marks}`. Small documents are sent in full (most edits then need no
 * read); larger ones as an outline, expanded on demand with doc_read / doc_outline.
 */
import { Draft, Kind, headingLevel } from './draft';
import { El, kids, child, descendants, wAttr, paraIdOf } from './xml';
import { estimateTokens } from '../context/tokens';

export interface ViewLimits { FULL_MAX_TOKENS: number; OUTLINE_MAX_TOKENS: number; PREVIEW_CHARS: number; READ_MAX_TOKENS: number }
export const VIEW_LIMITS: ViewLimits = { FULL_MAX_TOKENS: 6000, OUTLINE_MAX_TOKENS: 8000, PREVIEW_CHARS: 80, READ_MAX_TOKENS: 12000 };

/** One visible block in reading order. Tables are one block; paragraphs inside them are cells. */
export interface ViewBlock { id: string; kind: Kind | 'table'; el: El; text: string; marks: string }

const oneLine = (s: string) => s.replace(/\t/g, ' → ').replace(/\n/g, ' ⏎ ');
const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}… [${s.length}c]` : s);

const marksOf = (d: Draft, p: El): string => {
    const pt = d.text(p);
    const m: string[] = [];
    if (pt.marks.fn) m.push(`fn:${pt.marks.fn}`);
    if (pt.marks.img) m.push(`img:${pt.marks.img}`);
    if (pt.marks.link) m.push(`link:${pt.marks.link}`);
    if (pt.marks.field) m.push(`field:${pt.marks.field}`);
    if (pt.mixed) m.push('mixed');
    const list = d.listOf(p);
    if (list && list.level > 0) m.push(`lvl:${list.level}`);
    return m.length ? ` {${m.join(' ')}}` : '';
};

const kindLabel = (k: Kind | 'table') => k;

/** Cells of a table: rows of { id, text, note } (note: span / merged). */
export const tableGrid = (d: Draft, t: El): { id: string; text: string; note: string }[][] =>
    kids(t, 'w:tr').map(tr => kids(tr, 'w:tc').map(tc => {
        const ps = kids(tc, 'w:p');
        const tcPr = child(tc, 'w:tcPr');
        const span = wAttr(child(tcPr, 'w:gridSpan'), 'val');
        const vm = child(tcPr, 'w:vMerge');
        const note = [span ? `span ${span}` : '', vm && wAttr(vm, 'val') !== 'restart' ? 'merged ↑' : '', kids(tc, 'w:tbl').length ? 'nested table' : '']
            .filter(Boolean).join(', ');
        return { id: ps.map(paraIdOf).find(Boolean) ?? '?', text: ps.map(p => d.text(p).text).join(' ⏎ '), note };
    }));

/** Visible blocks: body paragraphs (no empty spacers, TOC collapsed) and tables. */
export const viewBlocks = (d: Draft): ViewBlock[] => {
    const out: ViewBlock[] = [];
    const visit = (el: El) => {
        if (el.nodeName === 'w:p') {
            const id = paraIdOf(el);
            if (!id) return;
            const pt = d.text(el);
            const kind = d.kindOf(el, pt);
            if (kind === 'empty') return;
            out.push({ id, kind, el, text: pt.text, marks: marksOf(d, el) });
        } else if (el.nodeName === 'w:tbl') {
            const id = d.tableId(el);
            if (!id) return;
            const g = tableGrid(d, el);
            out.push({ id, kind: 'table', el, text: g.map(r => r.map(c => c.text).join(' | ')).join(' / '), marks: ` {${g.length}×${Math.max(...g.map(r => r.length))}}` });
        } else if (el.nodeName === 'w:sdt' || el.nodeName === 'w:customXml') {
            const content = child(el, 'w:sdtContent') ?? el;
            for (const c of kids(content)) visit(c);
        }
    };
    for (const el of kids(d.body)) visit(el);
    return out;
};

/** Header/footer paragraphs with text. */
export const furnitureLines = (d: Draft): string[] =>
    d.allParas().filter(e => e.part !== 'word/document.xml').map(e => ({ e, t: d.text(e.el).text.trim() }))
        .filter(x => x.t).map(x => `${x.e.id} ${x.e.id.startsWith('H') ? 'header' : 'footer'} ${oneLine(x.t)}${marksOf(d, x.e.el)}`);

const blockLine = (d: Draft, b: ViewBlock, full: boolean): string[] => {
    if (b.kind === 'table') {
        const g = tableGrid(d, b.el);
        if (!full) return [`${b.id} table${b.marks} ${clipText(oneLine(g[0]?.map(c => c.text).join(' | ') ?? ''), 80)}`];
        return [`${b.id} table${b.marks}`, ...g.map((r, i) => `  r${i}: ${r.map(c => `[${c.id}] ${oneLine(c.text)}${c.note ? ` (${c.note})` : ''}`).join(' | ')}`)];
    }
    const text = oneLine(b.text);
    const heading = headingLevel(b.kind as Kind) > 0 || b.kind === 'title';
    return [`${b.id} ${kindLabel(b.kind)} ${full || heading ? text : clipText(text, VIEW_LIMITS.PREVIEW_CHARS)}${b.marks}`];
};

/** Collapse consecutive TOC entries into one line. */
const withTocCollapsed = (blocks: ViewBlock[], render: (b: ViewBlock) => string[]): string[] => {
    const lines: string[] = [];
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].kind === 'toc') {
            let j = i;
            while (j + 1 < blocks.length && blocks[j + 1].kind === 'toc') j++;
            lines.push(`(table of contents: ${j - i + 1} entries, updated automatically from the headings)`);
            i = j;
            continue;
        }
        lines.push(...render(blocks[i]));
    }
    return lines;
};

export interface DocView { text: string; mode: 'full' | 'outline' | 'headings'; tokens: number; blocks: number }

/** The block view for the first message. Marks what it shows in full as seen. */
export const documentView = (d: Draft, version: number, limits: ViewLimits = VIEW_LIMITS): DocView => {
    const blocks = viewBlocks(d);
    const words = blocks.reduce((a, b) => a + (b.text.match(/\S+/g)?.length ?? 0), 0);
    const furniture = furnitureLines(d);
    const headOf = (mode: string) => `@doc v${version} · ${mode} · ${blocks.length} blocks · ~${words} words`;
    let head = headOf('full text (every block shown completely)');
    const build = (lines: string[]) => [head, ...(furniture.length ? ['', ...furniture] : []), '', ...lines].join('\n');

    const full = build(withTocCollapsed(blocks, b => blockLine(d, b, true)));
    if (estimateTokens(full) <= limits.FULL_MAX_TOKENS) {
        blocks.forEach(b => { d.seen.add(b.id); if (b.kind === 'table') descendants(b.el, 'w:p').forEach(p => { const id = paraIdOf(p); if (id) d.seen.add(id); }); });
        return { text: full, mode: 'full', tokens: estimateTokens(full), blocks: blocks.length };
    }
    head = headOf('outline (long blocks cut; doc_read to see them)');
    const outline = build(withTocCollapsed(blocks, b => blockLine(d, b, false)));
    if (estimateTokens(outline) <= limits.OUTLINE_MAX_TOKENS) return { text: outline, mode: 'outline', tokens: estimateTokens(outline), blocks: blocks.length };

    // Very large: headings only, with the size of each section.
    head = headOf('headings only (doc_read with section=true, or doc_outline, to see content)');
    const lines: string[] = [];
    let count = 0, wc = 0;
    const flush = () => { if (count) lines.push(`   … ${count} blocks, ~${wc} words`); count = 0; wc = 0; };
    for (const b of blocks) {
        if (headingLevel(b.kind as Kind) > 0 || b.kind === 'title') { flush(); lines.push(`${b.id} ${b.kind} ${oneLine(b.text)}`); }
        else if (b.kind !== 'toc') { count++; wc += b.text.match(/\S+/g)?.length ?? 0; }
    }
    flush();
    const skel = build(lines);
    return { text: skel, mode: 'headings', tokens: estimateTokens(skel), blocks: blocks.length };
};

// ── Read tools ──────────────────────────────────────────────────────────────────────────────

const capped = (lines: string[], maxTokens: number): string => {
    const out: string[] = [];
    let t = 0;
    for (const l of lines) {
        t += estimateTokens(l) + 1;
        if (t > maxTokens) { out.push(`… output truncated (${lines.length - out.length} more lines); ask for fewer ids`); break; }
        out.push(l);
    }
    return out.join('\n');
};

const markSeen = (d: Draft, b: ViewBlock) => {
    d.seen.add(b.id);
    if (b.kind === 'table') descendants(b.el, 'w:p').forEach(p => { const id = paraIdOf(p); if (id) d.seen.add(id); });
};

/** Full text of blocks; a heading id with section=true returns its whole section. */
export const readBlocks = (d: Draft, ids: string[], section = false): string => {
    const blocks = viewBlocks(d);
    const byId = new Map(blocks.map((b, i) => [b.id, i]));
    const lines: string[] = [];
    const missing: string[] = [];
    for (const id of ids) {
        const i = byId.get(id);
        if (i === undefined) {
            if (d.hasPara(id)) { // cell / header / footer / empty paragraph
                const e = d.para(id);
                d.seen.add(id);
                lines.push(`${id} ${e.part === 'word/document.xml' ? (e.inTable ? 'cell' : d.kindOf(e.el)) : id.startsWith('H') ? 'header' : 'footer'} ${oneLine(d.text(e.el).text)}${marksOf(d, e.el)}`);
            } else missing.push(id);
            continue;
        }
        const b = blocks[i];
        const lvl = headingLevel(b.kind as Kind);
        let end = i + 1;
        if (section && lvl > 0) while (end < blocks.length && !(headingLevel(blocks[end].kind as Kind) > 0 && headingLevel(blocks[end].kind as Kind) <= lvl)) end++;
        for (const x of blocks.slice(i, end)) { markSeen(d, x); lines.push(...blockLine(d, x, true)); }
    }
    if (missing.length) lines.push(`unknown ids: ${missing.join(', ')} (use ids exactly as shown)`);
    return capped(lines, VIEW_LIMITS.READ_MAX_TOKENS);
};

/** Preview lines for a range of blocks (default: all), max `limit` lines. */
export const outlineRange = (d: Draft, fromId?: string, toId?: string, limit = 300): string => {
    const blocks = viewBlocks(d);
    let a = fromId ? blocks.findIndex(b => b.id === fromId) : 0;
    let b = toId ? blocks.findIndex(x => x.id === toId) : blocks.length - 1;
    if (a < 0) return `unknown fromId ${fromId}`;
    if (b < 0) return `unknown toId ${toId}`;
    if (b < a) [a, b] = [b, a];
    const slice = blocks.slice(a, b + 1);
    const lines = withTocCollapsed(slice.slice(0, limit), x => blockLine(d, x, false));
    if (slice.length > limit) lines.push(`… ${slice.length - limit} more blocks; call doc_outline with fromId=${slice[limit].id}`);
    return lines.join('\n');
};

/** Search block text (and cells, headers, footers). Case-insensitive unless regex. Max 30 hits. */
export const searchBlocks = (d: Draft, text?: string, kind?: string, regex = false): string => {
    let re: RegExp | null = null;
    if (text) {
        try { re = regex ? new RegExp(text, 'i') : new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
        catch { return `invalid regex: ${text}`; }
    }
    const hits: string[] = [];
    let total = 0;
    for (const e of d.allParas()) {
        const pt = d.text(e.el);
        const k = e.part !== 'word/document.xml' ? (e.id.startsWith('H') ? 'header' : 'footer') : e.inTable ? 'cell' : d.kindOf(e.el, pt);
        if (kind && k !== kind) continue;
        if (k === 'empty') continue;
        let snippet = pt.text;
        if (re) {
            const m = re.exec(pt.text);
            if (!m) continue;
            const s = Math.max(0, m.index - 40);
            snippet = (s > 0 ? '…' : '') + pt.text.slice(s, m.index + m[0].length + 40) + (m.index + m[0].length + 40 < pt.text.length ? '…' : '');
        }
        total++;
        d.seen.add(e.id);
        if (hits.length < 30) hits.push(`${e.id} ${k} ${oneLine(clipText(snippet, 160))}${marksOf(d, e.el)}`);
    }
    if (!total) return 'no matches';
    return [...hits, ...(total > hits.length ? [`… ${total - hits.length} more matches; narrow the search`] : [])].join('\n');
};

/** Grid of a table with cell ids and row numbers. */
export const readTable = (d: Draft, id: string): string => {
    const t = d.table(id);
    const b: ViewBlock = { id: t.id, kind: 'table', el: t.el, text: '', marks: '' };
    markSeen(d, b);
    const g = tableGrid(d, t.el);
    return [`${t.id} table ${g.length}×${Math.max(...g.map(r => r.length))}`, ...g.map((r, i) => `  r${i}: ${r.map(c => `[${c.id}] ${oneLine(c.text)}${c.note ? ` (${c.note})` : ''}`).join(' | ')}`)].join('\n');
};
