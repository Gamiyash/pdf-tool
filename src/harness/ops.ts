/**
 * Edit operations the AI sends through doc_apply. Each op is validated (zod), then checked
 * against the draft (ids exist, text found, not a field …) BEFORE anything is mutated, so a
 * failed op leaves the draft exactly as it was. Errors carry a code and a hint for the model.
 */
import { z } from 'zod';
import { Draft, DraftError, Kind, headingLevel } from './draft';
import {
    El, NS, parseXml, kids, child, descendants, wAttr, mkEl, remove, insertAfter, paraIdOf, setParaId,
    replaceRange, setParagraphText, runsInRange, applyFont, applyParagraph, parseInline, TextEditError,
    ensurePPr, ensureProp, ensureRPr, removeProp,
} from './xml';

// ── Schemas ─────────────────────────────────────────────────────────────────────────────────

const Id = z.string().min(1);
const FontSchema = z.object({
    bold: z.boolean().optional(), italic: z.boolean().optional(), underline: z.boolean().optional(), strike: z.boolean().optional(),
    color: z.string().regex(/^#?[0-9a-fA-F]{6}$/, 'color must be a 6-digit hex like 1F3864').optional(),
    size: z.number().min(6).max(96).optional(),
    font: z.string().min(1).max(64).optional(),
    highlight: z.enum(['yellow', 'green', 'cyan', 'magenta', 'lightGray', 'none']).optional(),
});
const ParagraphSchema = z.object({
    align: z.enum(['left', 'center', 'right', 'justify']).optional(),
    spaceBefore: z.number().min(0).max(200).optional(), spaceAfter: z.number().min(0).max(200).optional(),
    lineSpacing: z.number().min(0.8).max(3).optional(),
    indentLeft: z.number().min(0).max(400).optional(), indentFirstLine: z.number().min(0).max(200).optional(),
});
export const BlockSchema = z.object({
    type: z.enum(['heading', 'paragraph', 'bullet', 'numbered', 'quote', 'callout', 'table']),
    text: z.string().optional(),
    level: z.number().int().min(1).max(6).optional(),
    items: z.array(z.object({ text: z.string(), level: z.number().int().min(0).max(8).optional() })).optional(),
    rows: z.array(z.array(z.string())).optional(),
});
export type Block = z.infer<typeof BlockSchema>;

const KINDS = ['h1', 'h2', 'h3', 'paragraph', 'quote', 'callout', 'bullet', 'numbered'] as const;

export const OpSchema = z.discriminatedUnion('op', [
    z.object({ op: z.literal('replaceText'), id: Id, find: z.string().min(1), replace: z.string(), all: z.boolean().optional() }),
    z.object({ op: z.literal('setText'), id: Id, text: z.string() }),
    z.object({ op: z.literal('insert'), afterId: Id.optional(), beforeId: Id.optional(), blocks: z.array(BlockSchema).min(1).max(100) }),
    z.object({ op: z.literal('delete'), ids: z.array(Id).min(1) }),
    z.object({ op: z.literal('setKind'), ids: z.array(Id).min(1), kind: z.enum(KINDS) }),
    z.object({ op: z.literal('format'), ids: z.array(Id).min(1), find: z.string().min(1).optional(), font: FontSchema.optional(), paragraph: ParagraphSchema.optional() }),
    z.object({ op: z.literal('move'), ids: z.array(Id).min(1), afterId: Id.optional(), beforeId: Id.optional() }),
    z.object({ op: z.literal('addRow'), tableId: Id, afterRow: z.number().int().min(0).optional(), cells: z.array(z.string()).min(1) }),
    z.object({ op: z.literal('deleteRow'), tableId: Id, row: z.number().int().min(0) }),
]);
export type Op = z.infer<typeof OpSchema>;
export const OP_NAMES = OpSchema.options.map(o => o.shape.op.value);

/** Drop nulls and empty optional ids the model sometimes sends for unused fields. */
export const cleanOpArgs = (raw: unknown): unknown => {
    if (!raw || typeof raw !== 'object') return raw;
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (v === null || v === undefined) continue;
        if ((k === 'afterId' || k === 'beforeId' || k === 'find' || k === 'tableId') && v === '') continue;
        if (Array.isArray(v) && v.length === 0 && k !== 'cells') continue;
        if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) continue;
        o[k] = v;
    }
    // Forgiving aliases for the flat tool schema (every field is offered to every op).
    const single = ['replaceText', 'setText'];
    const multi = ['delete', 'setKind', 'format', 'move'];
    if (o.op === 'setText' && o.text === undefined && typeof o.replace === 'string') { o.text = o.replace; delete o.replace; }
    if (single.includes(o.op as string) && o.id === undefined && Array.isArray(o.ids) && o.ids.length === 1) { o.id = o.ids[0]; delete o.ids; }
    if (multi.includes(o.op as string) && o.ids === undefined && typeof o.id === 'string') { o.ids = [o.id]; delete o.id; }
    if ((o.op === 'addRow' || o.op === 'deleteRow') && o.tableId === undefined && typeof o.id === 'string') { o.tableId = o.id; delete o.id; }
    return o;
};

/** Required fields per op (for error messages). */
const REQUIRED: Record<string, string[]> = {
    replaceText: ['id', 'find', 'replace'], setText: ['id', 'text'], insert: ['afterId or beforeId', 'blocks'], delete: ['ids'],
    setKind: ['ids', 'kind'], format: ['ids', 'font and/or paragraph'], move: ['ids', 'afterId or beforeId'],
    addRow: ['tableId', 'cells'], deleteRow: ['tableId', 'row'],
};

export const opErrorMessage = (e: z.ZodError, raw: unknown): string => {
    const op = (raw as { op?: string })?.op;
    const need = op && REQUIRED[op] ? ` (${op} needs: ${REQUIRED[op].join(', ')})` : op ? ` (unknown op; ops: ${Object.keys(REQUIRED).join(', ')})` : '';
    return zodMessage(e) + need;
};

export const zodMessage = (e: z.ZodError): string =>
    e.issues.slice(0, 3).map(i => `${i.path.join('.') || 'op'}: ${i.message}`).join('; ');

// ── Results ─────────────────────────────────────────────────────────────────────────────────

export interface OpResult { note: string; newIds?: string[] }

const clip = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const q = (s: string) => `"${clip(s.replace(/\s+/g, ' '))}"`;

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────

const READ_ONLY: Kind[] = ['toc', 'field'];

const editablePara = (d: Draft, id: string) => {
    const e = d.para(id);
    const k = d.kindOf(e.el);
    if (READ_ONLY.includes(k)) throw new DraftError('read-only', `block ${id} is ${k === 'toc' ? 'a table-of-contents entry (kept in sync automatically)' : 'generated by a field'}`, 'edit the headings instead; the TOC follows them');
    return e;
};

const norm = (s: string) => s.toLowerCase().replace(/[’‘`]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/\s+/g, ' ');

const occurrences = (text: string, find: string): number[] => {
    const out: number[] = [];
    for (let i = text.indexOf(find); i >= 0; i = text.indexOf(find, i + find.length)) out.push(i);
    return out;
};

const notFound = (id: string, text: string, find: string): DraftError => {
    const n = norm(text), f = norm(find);
    const i = n.indexOf(f);
    const hint = i >= 0
        ? `the block has it with different case/spacing/quotes: "${text.slice(i, i + find.length + 2).trim()}" — copy the exact text`
        : `block text: ${q(text.slice(0, 300))}`;
    return new DraftError('find-not-found', `text ${q(find)} not found in block ${id}`, hint);
};

const toDraftError = (e: unknown, id: string): never => {
    if (e instanceof TextEditError) throw new DraftError(e.code, `block ${id}: ${e.message}`);
    throw e;
};

const kindFromOp = (k: typeof KINDS[number]): Kind => (k === 'paragraph' ? 'p' : k === 'bullet' ? 'ul' : k === 'numbered' ? 'ol' : k) as Kind;

/** The element new blocks are placed next to, and whether before or after it. */
const anchorOf = (d: Draft, afterId?: string, beforeId?: string): { el: El; where: 'after' | 'before' } => {
    if (!!afterId === !!beforeId) throw new DraftError('bad-anchor', 'give exactly one of afterId or beforeId');
    const id = (afterId || beforeId)!;
    const where = afterId ? 'after' : 'before';
    if (id.startsWith('T') && d.hasTable(id)) return { el: d.table(id).el, where };
    const e = d.para(id);
    if (e.part !== 'word/document.xml') throw new DraftError('bad-anchor', `cannot insert blocks in a header/footer (${id})`);
    let el = e.el;
    // Inside a body-level content control (e.g. a TOC): place next to the whole control.
    const top = d.topOf(el);
    if (top.nodeName === 'w:sdt') el = top;
    return { el, where };
};

const place = (anchor: { el: El; where: 'after' | 'before' }, nodes: El[]): void => {
    if (anchor.where === 'after') {
        let ref = anchor.el;
        for (const n of nodes) { insertAfter(ref, n); ref = n; }
    } else for (const n of nodes) anchor.el.parentNode.insertBefore(n, anchor.el);
};

const prevElement = (el: El): El | null => { let s = el.previousSibling; while (s && s.nodeType !== 1) s = s.previousSibling; return s; };
const nextElement = (el: El): El | null => { let s = el.nextSibling; while (s && s.nodeType !== 1) s = s.nextSibling; return s; };

/** numId to use for a new list of `kind` placed at the anchor: continue an adjacent list, else a new one. */
const listNumFor = (d: Draft, kind: 'ul' | 'ol', anchor: { el: El; where: 'after' | 'before' }): string => {
    const neighbours = anchor.where === 'after' ? [anchor.el, nextElement(anchor.el)] : [prevElement(anchor.el), anchor.el];
    for (const n of neighbours) {
        if (n?.nodeName !== 'w:p') continue;
        const l = d.listOf(n);
        if (l && l.kind === kind) return l.numId;
    }
    if (kind === 'ul') {
        const t = d.findTemplate('ul', anchor.el.nodeName === 'w:p' ? anchor.el : undefined);
        const l = t ? d.listOf(t) : null;
        if (l) return l.numId;
        return d.newNum('ul', false);
    }
    return d.newNum('ol', true);
};

const paragraphFor = (d: Draft, kind: Kind, text: string, near: El | undefined, list?: { numId: string; level: number }): El => {
    const { pPr, rPr } = d.formatFor(kind, near);
    let props = pPr;
    if (list) {
        props = props ?? mkEl(d.parts.get('word/document.xml'), 'w:pPr');
        const tplLevel = wAttr(child(child(props, 'w:numPr'), 'w:ilvl'), 'val');
        d.setNumPr(props, list.numId, list.level);
        if (tplLevel !== null && Number(tplLevel) !== list.level) removeProp(props, 'ind');
        if (!child(props, 'w:pStyle')) {
            const sid = d.styleIdForKind(kind);
            if (sid) props.insertBefore(mkEl(props.ownerDocument, 'w:pStyle', { 'w:val': sid }), props.firstChild);
        }
    }
    return d.makeParagraph(props, parseInline(text).map(r => ({ ...r, rPr })));
};

// ── Tables ──────────────────────────────────────────────────────────────────────────────────

const dataTableNear = (d: Draft, near?: El): El | null => {
    const tables = kids(d.body, 'w:tbl').filter(t => kids(t, 'w:tr').length >= 2 && Math.max(...kids(t, 'w:tr').map(r => kids(r, 'w:tc').length)) >= 2);
    if (!tables.length) return null;
    if (!near) return tables[0];
    const all = kids(d.body);
    const at = all.indexOf(d.topOf(near));
    return tables.slice().sort((a, b) => Math.abs(all.indexOf(a) - at) - Math.abs(all.indexOf(b) - at))[0];
};

/** Reset a cell paragraph to one run of `text` in the paragraph's base format; fresh paraId. */
const fillCellParagraph = (d: Draft, p: El, text: string, bold?: boolean): void => {
    const rPr = d.baseRPr(p);
    for (const c of kids(p)) if (c.nodeName !== 'w:pPr') remove(c);
    const fresh = d.makeParagraph(null, parseInline(text).map(r => ({ ...r, rPr, bold: r.bold || bold })));
    for (const c of kids(fresh)) p.appendChild(c);
    setParaId(p, paraIdOf(fresh)!);
};

const resetCell = (d: Draft, tc: El, text: string, width?: number): El => {
    const tcPr = child(tc, 'w:tcPr');
    if (tcPr) {
        removeProp(tcPr, 'gridSpan'); removeProp(tcPr, 'vMerge'); removeProp(tcPr, 'hMerge');
        if (width) { const w = ensureProp(tcPr, 'tcW'); w.setAttributeNS(NS.w, 'w:w', String(width)); w.setAttributeNS(NS.w, 'w:type', 'dxa'); }
    }
    const ps = kids(tc, 'w:p');
    for (const c of kids(tc)) if (c.nodeName === 'w:tbl' || (c.nodeName === 'w:p' && c !== ps[0])) remove(c);
    let p = ps[0];
    if (!p) { p = mkEl(tc.ownerDocument, 'w:p'); tc.appendChild(p); }
    for (const b of [...descendants(p, 'w:bookmarkStart'), ...descendants(p, 'w:bookmarkEnd')]) remove(b);
    fillCellParagraph(d, p, text);
    return p;
};

const buildTable = (d: Draft, rows: string[][], near?: El): El => {
    const doc = d.parts.get('word/document.xml');
    const ncols = Math.max(...rows.map(r => r.length));
    const grid = rows.map(r => [...r, ...Array(ncols - r.length).fill('')]);
    const tpl = dataTableNear(d, near);
    let tbl: El;
    if (tpl) {
        tbl = tpl.cloneNode(true);
        const trs = kids(tbl, 'w:tr');
        const headTpl = trs[0], bodyTpl = trs[1] ?? trs[0];
        trs.forEach(remove);
        const tblGrid = child(tbl, 'w:tblGrid');
        const total = tblGrid ? kids(tblGrid, 'w:gridCol').reduce((a, g) => a + Number(wAttr(g, 'w') ?? 0), 0) || 9000 : 9000;
        const colW = Math.floor(total / ncols);
        if (tblGrid) {
            kids(tblGrid).forEach(remove);
            for (let i = 0; i < ncols; i++) tblGrid.appendChild(mkEl(doc, 'w:gridCol', { 'w:w': String(colW) }));
        }
        grid.forEach((cells, i) => {
            const tr = (i === 0 ? headTpl : bodyTpl).cloneNode(true);
            let tcs = kids(tr, 'w:tc');
            while (tcs.length < ncols) { insertAfter(tcs[tcs.length - 1], tcs[tcs.length - 1].cloneNode(true)); tcs = kids(tr, 'w:tc'); }
            while (tcs.length > ncols) { remove(tcs.pop()); }
            tcs.forEach((tc, j) => resetCell(d, tc, cells[j], colW));
            tbl.appendChild(tr);
        });
    } else {
        const colW = Math.floor(9000 / ncols);
        const border = (n: string) => `<w:${n} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
        const xml = `<w:tbl xmlns:w="${NS.w}"><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${'<w:gridCol w:w="' + colW + '"/>'.repeat(ncols)}</w:tblGrid></w:tbl>`;
        tbl = doc.importNode(parseXml(xml).documentElement, true);
        const body = d.findTemplate('p', near);
        const rPr = body ? d.baseRPr(body) : null;
        grid.forEach((cells, i) => {
            const tr = mkEl(doc, 'w:tr');
            for (const text of cells) {
                const tc = mkEl(doc, 'w:tc');
                const tcPr = mkEl(doc, 'w:tcPr');
                tcPr.appendChild(mkEl(doc, 'w:tcW', { 'w:w': String(colW), 'w:type': 'dxa' }));
                tc.appendChild(tcPr);
                tc.appendChild(d.makeParagraph(null, parseInline(text).map(r => ({ ...r, rPr, bold: r.bold || i === 0 }))));
                tr.appendChild(tc);
            }
            tbl.appendChild(tr);
        });
    }
    return tbl;
};

// ── Run restyling (setKind): new base look, keep inline emphasis the user set ──────────────

const propState = (rPr: El | null, local: string): string => {
    const el = rPr ? child(rPr, `w:${local}`) : null;
    if (!el) return '';
    const v = wAttr(el, 'val');
    if (['b', 'i', 'strike'].includes(local)) return v === '0' || v === 'false' ? '' : 'on';
    return v ?? 'on';
};
const EMPHASIS = ['b', 'i', 'u', 'strike', 'color', 'highlight'];

const restyleRuns = (d: Draft, p: El, newBase: El | null): void => {
    const oldBase = d.baseRPr(p);
    const pt = d.text(p);
    const runs = [...new Set(pt.pieces.filter(x => x.kind === 'text' && !x.field && !x.link).map(x => x.run))];
    for (const run of runs) {
        const old = child(run, 'w:rPr');
        const next = newBase ? newBase.cloneNode(true) : mkEl(p.ownerDocument, 'w:rPr');
        for (const local of EMPHASIS) {
            const s = propState(old, local);
            if (s === propState(oldBase, local)) continue;
            if (!s) { removeProp(next, local); if (local === 'b') removeProp(next, 'bCs'); if (local === 'i') removeProp(next, 'iCs'); continue; }
            const src = child(old, `w:${local}`);
            removeProp(next, local);
            const copy = src.cloneNode(true);
            const at = ensureProp(next, local);
            next.replaceChild(copy, at);
        }
        if (old) remove(old);
        if (next.firstChild) run.insertBefore(next, run.firstChild);
    }
};

// ── Apply ───────────────────────────────────────────────────────────────────────────────────

export const applyOp = (d: Draft, op: Op): OpResult => {
    switch (op.op) {
        case 'replaceText': {
            const targets = op.id === '*'
                ? d.allParas().filter(e => !READ_ONLY.includes(d.kindOf(e.el)))
                : [editablePara(d, op.id)];
            const plan: { el: El; at: number[] }[] = [];
            for (const e of targets) {
                const text = d.text(e.el).text;
                let at = occurrences(text, op.find);
                if (op.id !== '*') {
                    if (!at.length) throw notFound(op.id, text, op.find);
                    if (at.length > 1 && !op.all) throw new DraftError('ambiguous', `text ${q(op.find)} occurs ${at.length} times in block ${op.id}`, 'add surrounding words to `find` so it is unique, or set all: true');
                }
                if (!op.all && op.id !== '*') at = at.slice(0, 1);
                if (at.length) plan.push({ el: e.el, at });
            }
            if (!plan.length) throw new DraftError('find-not-found', `text ${q(op.find)} not found in any block`, 'use doc_search to find the exact text');
            // Preflight on clones (fields etc.), then apply.
            for (const { el, at } of plan) {
                const clone = el.cloneNode(true);
                try { for (const s of [...at].reverse()) replaceRange(clone, d.text(clone), s, s + op.find.length, op.replace); }
                catch (e) { toDraftError(e, d.idOf(el) ?? '?'); }
            }
            let n = 0;
            for (const { el, at } of plan) {
                d.touch(el);
                for (const s of [...at].reverse()) { replaceRange(el, d.text(el), s, s + op.find.length, op.replace); n++; }
            }
            return { note: op.id === '*' ? `replaced ${n}× ${q(op.find)} → ${q(op.replace)} in ${plan.length} blocks` : `${op.id}: ${q(op.find)} → ${q(op.replace)}${n > 1 ? ` (${n}×)` : ''}` };
        }

        case 'setText': {
            const e = editablePara(d, op.id);
            const depth = d.depthOf(e.el);
            const parts = op.text.split(/\n+/).map(s => s.trim()).filter(Boolean);
            const first = parts[0] ?? '';
            const before = d.text(e.el).text;
            try { setParagraphText(e.el.cloneNode(true), first, depth); } catch (err) { toDraftError(err, op.id); }
            d.touch(e.el);
            setParagraphText(e.el, first, depth);
            const newIds: string[] = [];
            if (parts.length > 1) {
                if (e.part !== 'word/document.xml') throw new DraftError('newline', 'header/footer text cannot contain line breaks');
                const kind = d.kindOf(e.el);
                const list = d.listOf(e.el);
                let ref = e.el;
                for (const text of parts.slice(1)) {
                    const p = paragraphFor(d, kind === 'empty' ? 'p' : kind, text, e.el, list ? { numId: list.numId, level: list.level } : undefined);
                    insertAfter(ref, p);
                    ref = p;
                    const id = paraIdOf(p)!;
                    newIds.push(id); d.createdIds.add(id); d.touch(p);
                }
                d.markIndexDirty();
            }
            return { note: `${op.id}: ${q(before)} → ${q(first)}${newIds.length ? ` (+${newIds.length} new paragraphs)` : ''}`, newIds };
        }

        case 'insert': {
            const anchor = anchorOf(d, op.afterId, op.beforeId);
            const near = anchor.el.nodeName === 'w:p' ? anchor.el : undefined;
            for (const b of op.blocks) {
                if (b.type === 'table' && !(b.rows?.length && b.rows.some(r => r.length))) throw new DraftError('bad-block', 'a table block needs rows (first row = header)');
                if ((b.type === 'bullet' || b.type === 'numbered') && !b.items?.length && !b.text) throw new DraftError('bad-block', `a ${b.type} block needs items`);
                if (b.type === 'table' && anchor.el.parentNode?.nodeName === 'w:tc') throw new DraftError('bad-anchor', 'tables cannot be inserted inside a table cell');
            }
            const nodes: El[] = [];
            const newIds: string[] = [];
            let cursor = anchor;
            for (const b of op.blocks) {
                const made: El[] = [];
                if (b.type === 'heading') {
                    const lvl = Math.min(6, b.level ?? 1);
                    made.push(paragraphFor(d, `h${lvl}` as Kind, (b.text ?? '').replace(/\s*\n\s*/g, ' '), near));
                } else if (b.type === 'paragraph' || b.type === 'quote' || b.type === 'callout') {
                    const kind: Kind = b.type === 'paragraph' ? 'p' : b.type;
                    const parts = (b.text ?? '').split(/\n+/).map(s => s.trim());
                    for (const t of parts.length ? parts : ['']) made.push(paragraphFor(d, kind, t, near));
                } else if (b.type === 'bullet' || b.type === 'numbered') {
                    const kind = b.type === 'bullet' ? 'ul' : 'ol';
                    const numId = listNumFor(d, kind, cursor);
                    const items = b.items?.length ? b.items : (b.text ?? '').split(/\n+/).filter(Boolean).map(text => ({ text, level: 0 }));
                    for (const it of items) made.push(paragraphFor(d, kind, it.text, near, { numId, level: it.level ?? 0 }));
                } else {
                    const t = buildTable(d, b.rows!, near);
                    made.push(t);
                }
                place(cursor, made);
                for (const m of made) {
                    nodes.push(m);
                    const id = m.nodeName === 'w:tbl' ? 'T' + (descendants(m, 'w:p').map(paraIdOf).find(Boolean) ?? '') : paraIdOf(m)!;
                    newIds.push(id);
                    d.createdIds.add(id);
                    for (const p of m.nodeName === 'w:tbl' ? descendants(m, 'w:p') : []) d.createdIds.add(paraIdOf(p)!);
                }
                cursor = { el: made[made.length - 1], where: 'after' };
                if (anchor.where === 'before') cursor = anchor; // keep order: each block goes before the anchor
            }
            // A table must not end the body or touch another table.
            for (const t of nodes.filter(n => n.nodeName === 'w:tbl')) {
                const nx = nextElement(t);
                if (!nx || nx.nodeName === 'w:tbl' || nx.nodeName === 'w:sectPr') {
                    const p = d.makeParagraph(null, []);
                    insertAfter(t, p);
                    nodes.push(p);
                }
            }
            d.markIndexDirty();
            for (const n of nodes) { d.touch(n); if (n.nodeName === 'w:p' && headingLevel(d.kindOf(n))) d.tocDirty = true; }
            return { note: `inserted ${op.blocks.length} block(s) ${op.afterId ? 'after ' + op.afterId : 'before ' + op.beforeId}: ${newIds.join(', ')}`, newIds };
        }

        case 'delete': {
            const targets: El[] = [];
            for (const id of op.ids) {
                if (id.startsWith('T') && d.hasTable(id)) {
                    const t = d.table(id).el;
                    if (t.parentNode !== d.body) throw new DraftError('nested', `table ${id} is inside another table; delete its row instead`);
                    if (descendants(t, 'w:drawing').length && !d.seen.has(id)) throw new DraftError('unseen', `table ${id} contains images`, 'read it with doc_table first, and delete it only if the user asked');
                    targets.push(t);
                    continue;
                }
                const e = d.para(id);
                if (e.part !== 'word/document.xml') throw new DraftError('header', `${id} is a header/footer paragraph`, 'use setText with the new text (empty to clear)');
                if (e.inTable && kids(e.el.parentNode, 'w:p').length < 2) throw new DraftError('cell', `${id} is the only paragraph of a table cell`, 'use setText to clear it, deleteRow to remove the row, or delete the table by its T… id');
                if (child(child(e.el, 'w:pPr'), 'w:sectPr')) throw new DraftError('section-break', `${id} carries a section break (page layout)`, 'change its text instead of deleting it');
                const pt = d.text(e.el);
                if ((pt.marks.img || pt.marks.field) && !d.seen.has(id)) throw new DraftError('unseen', `${id} contains ${pt.marks.img ? 'an image' : 'a field'}`, 'read it with doc_read first, and delete it only if the user asked');
                targets.push(e.el);
            }
            // Empty spacer paragraphs sandwiched between deleted blocks go too.
            const set = new Set(targets.map(t => (t.parentNode === d.body ? t : null)).filter(Boolean));
            const body = kids(d.body);
            let lastDeleted = -1;
            body.forEach((el, i) => {
                if (!set.has(el)) return;
                if (lastDeleted >= 0) {
                    const between = body.slice(lastDeleted + 1, i);
                    if (between.length && between.every(b => b.nodeName === 'w:p' && d.kindOf(b) === 'empty' && !child(child(b, 'w:pPr'), 'w:sectPr') && !kids(b, 'w:bookmarkStart').length)) between.forEach(b => targets.push(b));
                }
                lastDeleted = i;
            });
            const unique = [...new Set(targets)];
            for (const el of unique) {
                if (el.parentNode === d.body) { if (el.nodeName === 'w:p' && headingLevel(d.kindOf(el))) d.tocDirty = true; d.markDeleted(el); }
                else d.touch(el);
                remove(el);
            }
            d.markIndexDirty();
            const extra = unique.length - op.ids.length;
            return { note: `deleted ${op.ids.join(', ')}${extra > 0 ? ` (+${extra} empty spacer paragraphs)` : ''}` };
        }

        case 'setKind': {
            const kind = kindFromOp(op.kind);
            const entries = op.ids.map(id => {
                const e = editablePara(d, id);
                if (e.part !== 'word/document.xml') throw new DraftError('header', `${id} is a header/footer paragraph`);
                return e;
            });
            let lastList: { el: El; numId: string } | null = null;
            const changed: string[] = [];
            for (const e of entries) {
                const cur = d.kindOf(e.el);
                if (cur === kind) continue;
                const { pPr, rPr } = d.formatFor(kind, e.el);
                let props = pPr ? pPr.cloneNode(true) : mkEl(e.el.ownerDocument, 'w:pPr');
                if (kind === 'ul' || kind === 'ol') {
                    const numId: string = lastList && nextElement(lastList.el) === e.el ? lastList.numId : listNumFor(d, kind, { el: e.el, where: 'before' });
                    d.setNumPr(props, numId, 0);
                    if (!child(props, 'w:pStyle')) { const sid = d.styleIdForKind(kind); if (sid) props.insertBefore(mkEl(props.ownerDocument, 'w:pStyle', { 'w:val': sid }), props.firstChild); }
                    lastList = { el: e.el, numId };
                } else removeProp(props, 'numPr');
                d.touch(e.el);
                restyleRuns(d, e.el, rPr);
                const old = child(e.el, 'w:pPr');
                const sect = old ? child(old, 'w:sectPr') : null;
                if (sect) { removeProp(props, 'sectPr'); props.appendChild(sect.cloneNode(true)); }
                if (old) remove(old);
                e.el.insertBefore(props, e.el.firstChild);
                if (headingLevel(cur) || headingLevel(kind)) d.tocDirty = true;
                changed.push(e.id);
            }
            d.markIndexDirty();
            return { note: changed.length ? `${changed.join(', ')} → ${op.kind}` : `already ${op.kind}` };
        }

        case 'format': {
            if (!op.font && !op.paragraph) throw new DraftError('bad-op', 'format needs font and/or paragraph');
            if (op.find && op.paragraph) throw new DraftError('bad-op', 'paragraph formatting applies to whole blocks; drop `find`');
            const paras: El[] = [];
            for (const id of op.ids) {
                if (id.startsWith('T') && d.hasTable(id)) { paras.push(...descendants(d.table(id).el, 'w:p')); continue; }
                paras.push(editablePara(d, id).el);
            }
            const plan: { el: El; at: number[] }[] = paras.map(el => ({ el, at: op.find ? occurrences(d.text(el).text, op.find) : [] }));
            if (op.find && !plan.some(x => x.at.length)) {
                throw op.ids.length === 1 ? notFound(op.ids[0], d.text(paras[0]).text, op.find) : new DraftError('find-not-found', `text ${q(op.find)} not found in the given blocks`);
            }
            let n = 0;
            for (const { el, at } of plan) {
                if (op.find && !at.length) continue;
                d.touch(el);
                if (op.font) {
                    if (op.find) {
                        for (const s of at) for (const r of runsInRange(el, s, s + op.find.length, d.depthOf(el))) { applyFont(r, op.font); n++; }
                    } else {
                        const pt = d.text(el);
                        for (const r of new Set(pt.pieces.filter(x => x.kind === 'text' && !x.field).map(x => x.run))) { applyFont(r, op.font); n++; }
                    }
                }
                if (op.paragraph) applyParagraph(el, op.paragraph);
            }
            return { note: `formatted ${op.find ? `${q(op.find)} in ` : ''}${op.ids.join(', ')}` };
        }

        case 'move': {
            const anchorId = op.afterId || op.beforeId;
            if (anchorId && op.ids.includes(anchorId)) throw new DraftError('bad-anchor', 'the anchor cannot be one of the moved blocks');
            const els = op.ids.map(id => {
                const el = id.startsWith('T') && d.hasTable(id) ? d.table(id).el : d.para(id).el;
                if (el.parentNode !== d.body) throw new DraftError('not-top-level', `${id} is not a top-level block (inside a table, header or content control)`);
                return el;
            });
            const anchor = anchorOf(d, op.afterId, op.beforeId);
            // A move changes order, not content: touch() records it (else the edit looks like no change).
            for (const el of els) d.touch(el);
            for (const el of els) if (el.nodeName === 'w:p' && headingLevel(d.kindOf(el))) d.tocDirty = true;
            for (const el of els) remove(el);
            place(anchor, els);
            d.markIndexDirty();
            return { note: `moved ${op.ids.join(', ')} ${op.afterId ? 'after ' + op.afterId : 'before ' + op.beforeId}` };
        }

        case 'addRow': {
            const t = d.table(op.tableId).el;
            const rows = kids(t, 'w:tr');
            const after = op.afterRow ?? rows.length - 1;
            if (after >= rows.length) throw new DraftError('bad-row', `table has rows 0-${rows.length - 1}`);
            const tpl = rows[after === 0 && rows.length > 1 ? 1 : after];
            const tr = tpl.cloneNode(true);
            const tcs = kids(tr, 'w:tc');
            if (op.cells.length > tcs.length) throw new DraftError('bad-row', `this row has ${tcs.length} cells, got ${op.cells.length}`);
            d.touch(t);
            const newIds = tcs.map((tc, j) => paraIdOf(resetCell(d, tc, op.cells[j] ?? ''))!);
            for (const b of [...descendants(tr, 'w:bookmarkStart'), ...descendants(tr, 'w:bookmarkEnd')]) remove(b);
            insertAfter(rows[after], tr);
            newIds.forEach(id => d.createdIds.add(id));
            d.markIndexDirty();
            return { note: `${op.tableId}: added row after row ${after}`, newIds };
        }

        case 'deleteRow': {
            const t = d.table(op.tableId).el;
            const rows = kids(t, 'w:tr');
            if (op.row >= rows.length) throw new DraftError('bad-row', `table has rows 0-${rows.length - 1}`);
            if (rows.length === 1) throw new DraftError('last-row', 'this is the only row', `delete the table with delete { ids: ["${op.tableId}"] }`);
            const merged = (r: El | undefined) => !!r && descendants(r, 'w:vMerge').length > 0;
            if (merged(rows[op.row]) || merged(rows[op.row + 1])) throw new DraftError('merged', 'this row is part of vertically merged cells', 'edit the cell text instead');
            d.touch(t);
            remove(rows[op.row]);
            d.markIndexDirty();
            return { note: `${op.tableId}: deleted row ${op.row}` };
        }
    }
};

// ensurePPr / ensureRPr are re-exported for tests that build fixtures by hand.
export { ensurePPr, ensureRPr };
