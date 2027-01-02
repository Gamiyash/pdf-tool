/**
 * The edit draft: one in-memory working copy of the stored DOCX for one AI edit.
 *
 * Edits are made on the WordprocessingML DOM (exact control over runs, tables, lists); the
 * result goes once through the editor's engine at commit (`normalizeDocx`), so the stored file
 * is serialized exactly like an editor save. Before anything is returned, `commit` verifies that
 * every block the edit did not touch is canonically identical to the original.
 *
 * Ids: body paragraph = its w14:paraId; table = 'T' + paraId of its first cell paragraph;
 * header/footer paragraph = 'H<n>.<i>' / 'F<n>.<i>' (part number, paragraph index).
 */
import JSZip from 'jszip';
import { normalizeDocx } from '../services/docx-engine.service';
import { canonNode } from './canon';
import {
    El, NS, parseXml, serializeXml, kids, child, descendants, wAttr, mkEl, remove, insertAfter,
    paraIdOf, mintParaId, setParaId, paraText, ParaText, ensureProp, removeProp,
} from './xml';

export type Kind = 'title' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'p' | 'ul' | 'ol' | 'quote' | 'callout'
    | 'ref' | 'caption' | 'toc' | 'field' | 'empty';

export const HEADING_KINDS: Kind[] = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
export const headingLevel = (k: Kind): number => HEADING_KINDS.indexOf(k) + 1; // 0 = not a heading

export interface ParaEntry {
    id: string;
    el: El;
    part: string;            // 'word/document.xml' or header/footer part
    inTable: boolean;
}

export interface TableEntry { id: string; el: El }

export class DraftError extends Error {
    constructor(public readonly code: string, message: string, public readonly hint?: string) { super(message); }
}

interface StyleInfo { name: string; basedOn?: string; numId?: string; outline?: number }

const DOC = 'word/document.xml';

export class Draft {
    readonly parts = new Map<string, El>();           // parsed XML parts we may edit
    body!: El;
    private styles = new Map<string, StyleInfo>();    // styleId → info
    private styleIdByName = new Map<string, string>();
    private numFmt = new Map<string, string>();       // `${numId}:${ilvl}` → numFmt
    private paras = new Map<string, ParaEntry>();
    private tables = new Map<string, TableEntry>();
    private tableIdOf = new Map<El, string>();
    private fieldDepth = new Map<El, number>();
    private usedIds = new Set<string>();
    private dirtyIndex = true;

    /** Top-level body elements (or header/footer paragraphs) the edit touched. */
    readonly touched = new Set<El>();
    /** Their ids at the time they were first touched (a table's id can change with its first row). */
    private touchedOldIds = new Set<string>();
    /** Ids (at open) of top-level body blocks the edit removed. */
    readonly deletedIds = new Set<string>();
    /** Ids created by this edit. */
    readonly createdIds = new Set<string>();
    /** Ids whose full content the model has seen (delete guard for images / fields). */
    readonly seen = new Set<string>();
    tocDirty = false;
    /** Ids of TOC entries the harness rewrote (not reported as changed by the edit). */
    private tocIds = new Set<string>();

    private baseCanon = new Map<string, string>();    // top-level id → canonical XML at open
    private basePartCanon = new Map<string, string>(); // header/footer part → canonical XML at open
    private tocTemplates = new Map<number, El>();     // level → TOC entry paragraph (clone)
    private tocLevels = 0;

    private constructor(private readonly zip: JSZip, readonly original: Buffer) {}

    static async open(docx: Buffer): Promise<Draft> {
        const zip = await JSZip.loadAsync(docx);
        const d = new Draft(zip, docx);
        await d.load();
        return d;
    }

    // ── Loading ─────────────────────────────────────────────────────────────────────────────

    private async load(): Promise<void> {
        const names = Object.keys(this.zip.files);
        const xmlParts = [DOC, 'word/styles.xml', 'word/numbering.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml',
            ...names.filter(n => /^word\/(header|footer)\d+\.xml$/.test(n))];
        for (const n of xmlParts) {
            const f = this.zip.file(n);
            if (f) this.parts.set(n, parseXml(await f.async('string')));
        }
        const doc = this.parts.get(DOC);
        if (!doc) throw new DraftError('invalid-docx', 'word/document.xml is missing');
        this.body = doc.getElementsByTagName('w:body').item(0);
        this.loadStyles();
        this.loadNumbering();
        this.reindex();
        for (const el of kids(this.body)) {
            const id = this.topId(el);
            if (id) this.baseCanon.set(id, canonNode(el));
        }
        for (const [n, x] of this.parts) if (/header|footer/.test(n)) this.basePartCanon.set(n, canonNode(x.documentElement));
        this.captureToc();
    }

    private loadStyles(): void {
        const st = this.parts.get('word/styles.xml');
        if (!st) return;
        for (const s of descendants(st, 'w:style')) {
            if (wAttr(s, 'type') !== 'paragraph') continue;
            const id = wAttr(s, 'styleId');
            if (!id) continue;
            const name = (wAttr(child(s, 'w:name'), 'val') ?? id).toLowerCase();
            const pPr = child(s, 'w:pPr');
            const numId = wAttr(child(child(pPr, 'w:numPr'), 'w:numId'), 'val') ?? undefined;
            const ol = wAttr(child(pPr, 'w:outlineLvl'), 'val');
            this.styles.set(id, { name, basedOn: wAttr(child(s, 'w:basedOn'), 'val') ?? undefined, numId, outline: ol !== null ? Number(ol) : undefined });
            this.styleIdByName.set(name, id);
        }
    }

    private loadNumbering(): void {
        this.numFmt.clear();
        const nb = this.parts.get('word/numbering.xml');
        if (!nb) return;
        const abs = new Map<string, Map<string, string>>();
        for (const a of descendants(nb, 'w:abstractNum')) {
            const lv = new Map<string, string>();
            for (const l of kids(a, 'w:lvl')) lv.set(wAttr(l, 'ilvl') ?? '0', wAttr(child(l, 'w:numFmt'), 'val') ?? 'decimal');
            abs.set(wAttr(a, 'abstractNumId') ?? '', lv);
        }
        for (const n of descendants(nb, 'w:num')) {
            const lv = abs.get(wAttr(child(n, 'w:abstractNumId'), 'val') ?? '');
            if (lv) for (const [ilvl, fmt] of lv) this.numFmt.set(`${wAttr(n, 'numId')}:${ilvl}`, fmt);
        }
    }

    // ── Index ───────────────────────────────────────────────────────────────────────────────

    markIndexDirty(): void { this.dirtyIndex = true; }

    private reindex(): void {
        this.paras.clear(); this.tables.clear(); this.tableIdOf.clear(); this.fieldDepth.clear(); this.usedIds.clear();
        let depth = 0;
        for (const p of descendants(this.body, 'w:p')) {
            this.fieldDepth.set(p, depth);
            for (const f of descendants(p, 'w:fldChar')) {
                const t = wAttr(f, 'fldCharType');
                if (t === 'begin') depth++; else if (t === 'end') depth = Math.max(0, depth - 1);
            }
            const id = paraIdOf(p);
            if (!id) continue;
            this.usedIds.add(id);
            if (!this.paras.has(id)) this.paras.set(id, { id, el: p, part: DOC, inTable: this.inTable(p) });
        }
        for (const t of descendants(this.body, 'w:tbl')) {
            const first = descendants(t, 'w:p').map(paraIdOf).find(Boolean);
            if (!first) continue;
            const id = 'T' + first;
            this.tables.set(id, { id, el: t });
            this.tableIdOf.set(t, id);
        }
        for (const [part, x] of this.parts) {
            const m = /^word\/(header|footer)(\d+)\.xml$/.exec(part);
            if (!m) continue;
            let d2 = 0;
            descendants(x, 'w:p').forEach((p, i) => {
                this.fieldDepth.set(p, d2);
                for (const f of descendants(p, 'w:fldChar')) {
                    const t = wAttr(f, 'fldCharType');
                    if (t === 'begin') d2++; else if (t === 'end') d2 = Math.max(0, d2 - 1);
                }
                const id = `${m[1] === 'header' ? 'H' : 'F'}${m[2]}.${i}`;
                this.paras.set(id, { id, el: p, part, inTable: this.inTable(p) });
            });
        }
        this.dirtyIndex = false;
    }

    private ensureIndex(): void { if (this.dirtyIndex) this.reindex(); }

    private inTable(p: El): boolean {
        for (let a = p.parentNode; a; a = a.parentNode) if (a.nodeName === 'w:tbl') return true;
        return false;
    }

    /** The body child that contains `el`. */
    topOf(el: El): El {
        let a = el;
        while (a.parentNode && a.parentNode !== this.body) a = a.parentNode;
        return a;
    }

    /** Verification id of a body child: paraId, 'T…' for a table, 'S…' for an sdt. */
    topId(el: El): string | null {
        if (el.nodeName === 'w:p') return paraIdOf(el);
        const first = descendants(el, 'w:p').map(paraIdOf).find(Boolean);
        if (!first) return null;
        return (el.nodeName === 'w:tbl' ? 'T' : 'S') + first;
    }

    para(id: string): ParaEntry {
        this.ensureIndex();
        const e = this.paras.get(id);
        if (!e) throw new DraftError('unknown-id', `no paragraph with id ${id}`,
            this.tables.has(id) ? 'that is a table id; use doc_table to get its cell ids' : 'use ids exactly as shown in the outline (8 hex characters, or H1.0 / F1.0 for header/footer)');
        return e;
    }
    table(id: string): TableEntry {
        this.ensureIndex();
        const e = this.tables.get(id) ?? (this.tables.get('T' + id));
        if (!e) throw new DraftError('unknown-id', `no table with id ${id}`, 'table ids start with T, e.g. T62F3A148');
        return e;
    }
    hasPara(id: string): boolean { this.ensureIndex(); return this.paras.has(id); }
    hasTable(id: string): boolean { this.ensureIndex(); return this.tables.has(id); }
    tableId(t: El): string | undefined { this.ensureIndex(); return this.tableIdOf.get(t); }
    /** Field depth at the start of a paragraph. */
    depthOf(p: El): number { this.ensureIndex(); return this.fieldDepth.get(p) ?? 0; }
    text(p: El): ParaText { return paraText(p, this.depthOf(p)); }
    allParas(): ParaEntry[] { this.ensureIndex(); return [...this.paras.values()]; }
    idOf(p: El): string | null {
        this.ensureIndex();
        const own = paraIdOf(p);
        if (own) return own;
        for (const e of this.paras.values()) if (e.el === p) return e.id;
        return null;
    }

    // ── Kinds ───────────────────────────────────────────────────────────────────────────────

    styleIdOf(p: El): string | null { return wAttr(child(child(p, 'w:pPr'), 'w:pStyle'), 'val'); }

    private styleChain(id: string | null): StyleInfo[] {
        const out: StyleInfo[] = [];
        for (let i = 0, cur = id; cur && i < 8; i++) {
            const s = this.styles.get(cur);
            if (!s) break;
            out.push(s);
            cur = s.basedOn ?? null;
        }
        return out;
    }

    /** List kind of a paragraph ('ul' | 'ol'), with level, or null. */
    listOf(p: El): { kind: 'ul' | 'ol'; level: number; numId: string } | null {
        const numPr = child(child(p, 'w:pPr'), 'w:numPr');
        let numId = wAttr(child(numPr, 'w:numId'), 'val');
        const ilvl = wAttr(child(numPr, 'w:ilvl'), 'val') ?? '0';
        if (!numId) numId = this.styleChain(this.styleIdOf(p)).find(s => s.numId)?.numId ?? null;
        if (!numId || numId === '0') return null;
        const fmt = this.numFmt.get(`${numId}:${ilvl}`) ?? this.numFmt.get(`${numId}:0`);
        if (!fmt) return null;
        return { kind: fmt === 'bullet' ? 'ul' : 'ol', level: Number(ilvl), numId };
    }

    kindOf(p: El, pt = this.text(p)): Kind {
        const chain = this.styleChain(this.styleIdOf(p));
        const name = chain[0]?.name ?? '';
        const hasText = pt.text.trim().length > 0;
        if (!hasText && pt.marks.img === 0 && pt.marks.fn === 0) return 'empty';
        const textPieces = pt.pieces.filter(x => x.kind === 'text' && x.end > x.start);
        if (textPieces.length && textPieces.every(x => x.field)) return /^toc /.test(name) ? 'toc' : 'field';
        if (/^toc /.test(name)) return 'toc';
        if (textPieces.length && textPieces.every(x => x.link && x.link.getAttribute('w:anchor'))) return 'toc';
        if (name === 'title') return 'title';
        const hm = /^heading (\d)$/.exec(name) ?? chain.map(s => /^heading (\d)$/.exec(s.name)).find(Boolean);
        if (hm) return `h${Math.min(6, Number(hm[1]))}` as Kind;
        const ol = chain.find(s => s.outline !== undefined)?.outline;
        const direct = wAttr(child(child(p, 'w:pPr'), 'w:outlineLvl'), 'val');
        const lvl = direct !== null ? Number(direct) : ol;
        if (lvl !== undefined && lvl >= 0 && lvl <= 5) return `h${lvl + 1}` as Kind;
        const list = this.listOf(p);
        if (list) return list.kind;
        if (/quote/.test(name)) return 'quote';
        if (/callout/.test(name)) return 'callout';
        if (/reference|bibliograph/.test(name)) return 'ref';
        if (name === 'caption') return 'caption';
        return 'p';
    }

    // ── Templates (E2: new blocks copy a neighbour of the same kind) ───────────────────────

    /** A paragraph of `kind` with text, nearest to `near` (before it first), else anywhere. */
    findTemplate(kind: Kind, near?: El): El | null {
        const all = descendants(this.body, 'w:p').filter(p => !this.isTocEntry(p));
        const ok = (p: El) => {
            if (this.kindOf(p) !== kind) return false;
            if (kind !== 'p') return true;
            return !this.inTable(p); // body text template: not a table cell
        };
        if (near) {
            const i = all.indexOf(near);
            if (i >= 0) {
                for (let k = i; k >= 0; k--) if (ok(all[k])) return all[k];
                for (let k = i + 1; k < all.length; k++) if (ok(all[k])) return all[k];
            }
        }
        return all.find(ok) ?? null;
    }

    private isTocEntry(p: El): boolean {
        const pt = this.text(p);
        const tp = pt.pieces.filter(x => x.kind === 'text' && x.end > x.start);
        return tp.length > 0 && tp.every(x => x.link && x.link.getAttribute('w:anchor'));
    }

    /** rPr of the run carrying most of the paragraph's text (its "base" format), cloned. */
    baseRPr(p: El): El | null {
        const pt = this.text(p);
        const len = new Map<El, number>();
        for (const x of pt.pieces) if (x.kind === 'text' && !x.field && !x.link) len.set(x.run, (len.get(x.run) ?? 0) + (x.end - x.start));
        let best: El | null = null, n = -1;
        for (const [r, l] of len) if (l > n) { best = r; n = l; }
        const rPr = best ? child(best, 'w:rPr') : null;
        return rPr ? rPr.cloneNode(true) : null;
    }

    styleIdForKind(kind: Kind): string | null {
        const names: Partial<Record<Kind, string[]>> = {
            title: ['title'], h1: ['heading 1'], h2: ['heading 2'], h3: ['heading 3'], h4: ['heading 4'], h5: ['heading 5'], h6: ['heading 6'],
            quote: ['quote', 'intense quote'], callout: ['callout'], ref: ['references', 'bibliography'], caption: ['caption'],
            ul: ['list paragraph'], ol: ['list paragraph'],
        };
        for (const n of names[kind] ?? []) { const id = this.styleIdByName.get(n); if (id) return id; }
        return null;
    }

    /**
     * pPr + rPr a new paragraph of `kind` should get, from a template paragraph (cloned, with
     * section breaks, numbering and bookmarks stripped), else from the style, else body text.
     */
    formatFor(kind: Kind, near?: El): { pPr: El | null; rPr: El | null } {
        const doc = this.parts.get(DOC);
        const tpl = this.findTemplate(kind, near);
        let pPr: El | null = null, rPr: El | null = null;
        if (tpl) {
            const src = child(tpl, 'w:pPr');
            pPr = src ? src.cloneNode(true) : null;
            rPr = this.baseRPr(tpl);
        } else {
            const body = kind === 'p' ? null : this.findTemplate('p', near);
            rPr = body ? this.baseRPr(body) : null;
            const sid = this.styleIdForKind(kind);
            pPr = mkEl(doc, 'w:pPr');
            if (sid) ensureProp(pPr, 'pStyle').setAttributeNS(NS.w, 'w:val', sid);
            else if (body && child(body, 'w:pPr')) pPr = child(body, 'w:pPr').cloneNode(true);
            if (rPr && headingLevel(kind) > 0) {
                // No heading of this level exists: body font, bold, larger.
                ensureProp(rPr, 'b'); ensureProp(rPr, 'bCs');
                const sz = Math.max(24, 36 - 4 * (headingLevel(kind) - 1));
                for (const n of ['sz', 'szCs']) ensureProp(rPr, n).setAttributeNS(NS.w, 'w:val', String(sz));
            }
            if (!sid && rPr && kind === 'quote') { ensureProp(rPr, 'i'); ensureProp(rPr, 'iCs'); }
        }
        if (pPr) {
            removeProp(pPr, 'sectPr');
            removeProp(pPr, 'pPrChange');
            if (kind !== 'ul' && kind !== 'ol') removeProp(pPr, 'numPr');
            if (headingLevel(kind) === 0) removeProp(pPr, 'outlineLvl');
        }
        if (rPr) { removeProp(rPr, 'rStyle'); removeProp(rPr, 'vanish'); removeProp(rPr, 'rPrChange'); }
        return { pPr, rPr };
    }

    // ── New content ─────────────────────────────────────────────────────────────────────────

    newParaId(): string { this.ensureIndex(); return mintParaId(this.usedIds); }

    /** A paragraph element with fresh paraId, the given pPr and runs (text with the donor rPr). */
    makeParagraph(pPr: El | null, runs: { text: string; rPr: El | null; bold?: boolean; italic?: boolean; url?: string }[]): El {
        const doc = this.parts.get(DOC);
        const p = mkEl(doc, 'w:p');
        setParaId(p, this.newParaId());
        if (pPr) p.appendChild(pPr.cloneNode(true));
        for (const r of runs) {
            const run = mkEl(doc, 'w:r');
            const rPr = r.rPr ? r.rPr.cloneNode(true) : (r.bold || r.italic || r.url ? mkEl(doc, 'w:rPr') : null);
            if (rPr) {
                if (r.bold) { ensureProp(rPr, 'b'); ensureProp(rPr, 'bCs'); }
                if (r.italic) { ensureProp(rPr, 'i'); ensureProp(rPr, 'iCs'); }
                if (r.url) {
                    ensureProp(rPr, 'color').setAttributeNS(NS.w, 'w:val', '0563C1');
                    ensureProp(rPr, 'u').setAttributeNS(NS.w, 'w:val', 'single');
                }
                if (rPr.firstChild) run.appendChild(rPr);
            }
            const t = mkEl(doc, 'w:t');
            t.appendChild(doc.createTextNode(r.text));
            t.setAttribute('xml:space', 'preserve');
            run.appendChild(t);
            if (r.url) {
                const h = mkEl(doc, 'w:hyperlink', { 'r:id': this.addHyperlinkRel(r.url) });
                h.appendChild(run);
                p.appendChild(h);
            } else p.appendChild(run);
        }
        return p;
    }

    private addHyperlinkRel(url: string): string {
        const rels = this.parts.get('word/_rels/document.xml.rels');
        if (!rels) throw new DraftError('no-rels', 'document relationships are missing');
        const root = rels.documentElement;
        const ids = new Set(descendants(rels, 'Relationship').map(r => r.getAttribute('Id')));
        let n = ids.size + 1;
        while (ids.has(`rId${n}`)) n++;
        const rel = rels.createElementNS(NS.rel, 'Relationship');
        rel.setAttribute('Id', `rId${n}`);
        rel.setAttribute('Type', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink');
        rel.setAttribute('Target', url);
        rel.setAttribute('TargetMode', 'External');
        root.appendChild(rel);
        return `rId${n}`;
    }

    // ── Numbering ───────────────────────────────────────────────────────────────────────────

    private ensureNumberingPart(): El {
        let nb = this.parts.get('word/numbering.xml');
        if (nb) return nb;
        nb = parseXml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="${NS.w}"/>`);
        this.parts.set('word/numbering.xml', nb);
        const rels = this.parts.get('word/_rels/document.xml.rels');
        if (rels) {
            const rel = rels.createElementNS(NS.rel, 'Relationship');
            rel.setAttribute('Id', 'rIdNumbering1');
            rel.setAttribute('Type', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering');
            rel.setAttribute('Target', 'numbering.xml');
            rels.documentElement.appendChild(rel);
        }
        const ct = this.parts.get('[Content_Types].xml');
        if (ct) {
            const o = ct.createElementNS('http://schemas.openxmlformats.org/package/2006/content-types', 'Override');
            o.setAttribute('PartName', '/word/numbering.xml');
            o.setAttribute('ContentType', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml');
            ct.documentElement.appendChild(o);
        }
        return nb;
    }

    private abstractFor(kind: 'ul' | 'ol'): string {
        const nb = this.ensureNumberingPart();
        for (const a of descendants(nb, 'w:abstractNum')) {
            const lvl0 = kids(a, 'w:lvl').find(l => wAttr(l, 'ilvl') === '0');
            const fmt = wAttr(child(lvl0, 'w:numFmt'), 'val');
            if (fmt && (fmt === 'bullet') === (kind === 'ul')) return wAttr(a, 'abstractNumId')!;
        }
        // Create one: 9 levels.
        const ids = descendants(nb, 'w:abstractNum').map(a => Number(wAttr(a, 'abstractNumId')));
        const id = String((ids.length ? Math.max(...ids) : 0) + 1);
        const bullets = ['•', '◦', '▪'];
        const lvls = Array.from({ length: 9 }, (_, i) => kind === 'ul'
            ? `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${bullets[i % 3]}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`
            : `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${['decimal', 'lowerLetter', 'lowerRoman'][i % 3]}"/><w:lvlText w:val="%${i + 1}."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`).join('');
        const frag = parseXml(`<w:abstractNum xmlns:w="${NS.w}" w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${lvls}</w:abstractNum>`).documentElement;
        const node = nb.importNode(frag, true);
        const firstNum = descendants(nb, 'w:num')[0];
        nb.documentElement.insertBefore(node, firstNum ?? null);
        return id;
    }

    /** A new w:num for `kind`; `restart` makes numbering start at 1. */
    newNum(kind: 'ul' | 'ol', restart: boolean): string {
        const abs = this.abstractFor(kind);
        const nb = this.parts.get('word/numbering.xml');
        const ids = descendants(nb, 'w:num').map(n => Number(wAttr(n, 'numId')));
        const id = String((ids.length ? Math.max(...ids) : 0) + 1);
        const num = mkEl(nb, 'w:num', { 'w:numId': id });
        num.appendChild(mkEl(nb, 'w:abstractNumId', { 'w:val': abs }));
        if (restart) {
            const o = mkEl(nb, 'w:lvlOverride', { 'w:ilvl': '0' });
            o.appendChild(mkEl(nb, 'w:startOverride', { 'w:val': '1' }));
            num.appendChild(o);
        }
        const cleanup = child(nb.documentElement, 'w:numIdMacAtCleanup');
        nb.documentElement.insertBefore(num, cleanup ?? null);
        this.loadNumbering();
        return id;
    }

    setNumPr(pPr: El, numId: string, level: number): void {
        const numPr = ensureProp(pPr, 'numPr');
        while (numPr.firstChild) numPr.removeChild(numPr.firstChild);
        numPr.appendChild(mkEl(pPr.ownerDocument, 'w:ilvl', { 'w:val': String(level) }));
        numPr.appendChild(mkEl(pPr.ownerDocument, 'w:numId', { 'w:val': numId }));
    }

    // ── Touch tracking ──────────────────────────────────────────────────────────────────────

    /** Record that `el` (a paragraph or block) is about to change. Call BEFORE mutating. */
    touch(el: El): void {
        const mainDoc = this.parts.get(DOC);
        if (el.ownerDocument !== mainDoc) {
            this.touched.add(el);
            const id = this.idOf(el);
            if (id) this.touchedOldIds.add(id);
            return;
        }
        if (el.nodeName === 'w:p' && el.parentNode && headingLevel(this.kindOf(el)) > 0) this.tocDirty = true;
        const top = this.topOf(el);
        this.touched.add(top);
        const id = this.topIdIn(top);
        if (id) this.touchedOldIds.add(id);
    }

    markDeleted(top: El): void {
        const id = this.topId(top);
        if (id && this.baseCanon.has(id)) this.deletedIds.add(id);
    }

    // ── TOC (static, as our builder writes it: paragraphs linking to heading bookmarks) ───

    private bookmarkLevels(): Map<string, number> {
        const out = new Map<string, number>();
        for (const p of descendants(this.body, 'w:p')) {
            const lvl = headingLevel(this.kindOf(p));
            if (!lvl) continue;
            for (const b of kids(p, 'w:bookmarkStart')) out.set(b.getAttribute('w:name'), lvl);
        }
        return out;
    }

    tocEntries(): El[] {
        return kids(this.body, 'w:p').filter(p => this.depthOf(p) === 0 && this.isTocEntry(p));
    }

    private captureToc(): void {
        const levels = this.bookmarkLevels();
        for (const e of this.tocEntries()) {
            const a = descendants(e, 'w:hyperlink').map(h => h.getAttribute('w:anchor')).find(Boolean);
            const lvl = a ? levels.get(a) : undefined;
            if (!lvl) continue;
            if (!this.tocTemplates.has(lvl)) this.tocTemplates.set(lvl, e.cloneNode(true));
            this.tocLevels = Math.max(this.tocLevels, lvl);
        }
    }

    private nextBookmarkId(): number {
        const ids = descendants(this.body, 'w:bookmarkStart').map(b => Number(b.getAttribute('w:id'))).filter(n => !isNaN(n));
        return (ids.length ? Math.max(...ids) : 0) + 1;
    }

    /** Rebuild static TOC entries from the current headings. No-op without a static TOC. */
    refreshToc(): void {
        if (!this.tocDirty || this.tocTemplates.size === 0) return;
        const old = this.tocEntries();
        if (old.length === 0) return; // the TOC itself was deleted
        const heads = descendants(this.body, 'w:p')
            .map(p => ({ p, lvl: headingLevel(this.kindOf(p)) }))
            .filter(h => h.lvl > 0 && h.lvl <= this.tocLevels);
        const names = new Set(descendants(this.body, 'w:bookmarkStart').map(b => b.getAttribute('w:name')));
        let bmId = this.nextBookmarkId();
        let k = 0;
        const entries: El[] = [];
        heads.forEach((h, i) => {
            let name = kids(h.p, 'w:bookmarkStart').map(b => b.getAttribute('w:name')).find(n => /^heading_/.test(n) || /^_Toc/.test(n));
            if (!name) {
                while (names.has(`heading_${k}`)) k++;
                name = `heading_${k}`;
                names.add(name);
                const doc = h.p.ownerDocument;
                const bs = mkEl(doc, 'w:bookmarkStart', { 'w:id': String(bmId), 'w:name': name });
                const be = mkEl(doc, 'w:bookmarkEnd', { 'w:id': String(bmId) });
                bmId++;
                const pPr = child(h.p, 'w:pPr');
                if (pPr) { insertAfter(pPr, bs); insertAfter(bs, be); } else { h.p.insertBefore(be, h.p.firstChild); h.p.insertBefore(bs, be); }
                this.touch(h.p);
            }
            const tpl = this.tocTemplates.get(h.lvl) ?? [...this.tocTemplates.values()][0];
            const e = tpl.cloneNode(true);
            const oldAnchor = descendants(e, 'w:hyperlink').map(x => x.getAttribute('w:anchor')).find(Boolean);
            for (const x of descendants(e, 'w:hyperlink')) if (x.getAttribute('w:anchor')) x.setAttributeNS(NS.w, 'w:anchor', name);
            if (oldAnchor) for (const it of descendants(e, 'w:instrText')) {
                it.textContent = (it.textContent ?? '').split(oldAnchor).join(name);
            }
            const title = paraText(h.p, this.depthOf(h.p)).text.replace(/\s+/g, ' ').trim();
            const pt = paraText(e);
            const firstTab = pt.pieces.find(x => x.kind === 'tab')?.start ?? Infinity;
            const textPieces = pt.pieces.filter(x => x.kind === 'text' && !x.field && x.start < firstTab);
            textPieces.forEach((x, j) => {
                while (x.el.firstChild) x.el.removeChild(x.el.firstChild);
                x.el.appendChild(e.ownerDocument.createTextNode(j === 0 ? title : ''));
            });
            setParaId(e, old[i] ? paraIdOf(old[i]) ?? this.newParaId() : this.newParaId());
            entries.push(e);
        });
        const anchor = old[0];
        for (const e of entries) { anchor.parentNode.insertBefore(e, anchor); this.touched.add(e); this.tocIds.add(paraIdOf(e)!); }
        for (const o of old) { const id = paraIdOf(o); if (id) this.tocIds.add(id); }
        for (const o of old) { this.touched.add(o); remove(o); }
        this.markIndexDirty();
    }

    // ── Cleanup ─────────────────────────────────────────────────────────────────────────────

    /** Remove bookmark halves whose partner is gone (deleted blocks). */
    private pruneOrphanBookmarks(): void {
        const starts = new Map<string, El>(), ends = new Map<string, El>();
        for (const b of descendants(this.body, 'w:bookmarkStart')) starts.set(b.getAttribute('w:id'), b);
        for (const b of descendants(this.body, 'w:bookmarkEnd')) ends.set(b.getAttribute('w:id'), b);
        for (const [id, b] of starts) if (!ends.has(id)) { this.touch(b); remove(b); }
        for (const [id, b] of ends) if (!starts.has(id)) { this.touch(b); remove(b); }
    }

    /** The body must keep a paragraph before its final sectPr. */
    private ensureBodyParagraph(): void {
        if (kids(this.body, 'w:p').length || kids(this.body, 'w:tbl').length) return;
        const p = mkEl(this.parts.get(DOC), 'w:p');
        setParaId(p, this.newParaId());
        const sect = child(this.body, 'w:sectPr');
        this.body.insertBefore(p, sect ?? null);
        this.touched.add(p);
    }

    // ── Commit ──────────────────────────────────────────────────────────────────────────────

    get changed(): boolean { return this.touched.size > 0 || this.deletedIds.size > 0; }

    /**
     * Serialize, normalize through the engine, verify untouched blocks. Returns the new bytes
     * and the ids that changed. Throws DraftError('verify-failed') if anything the edit did not
     * touch came out different (a harness bug: the caller must not store the result).
     */
    async commit(): Promise<{ docx: Buffer; changedIds: string[]; createdIds: string[]; deletedIds: string[] }> {
        this.refreshToc();
        this.pruneOrphanBookmarks();
        this.ensureBodyParagraph();
        this.markIndexDirty();

        // Ids of touched top-level blocks as they are now (before the engine sees them).
        const touchedIds = new Set<string>(this.touchedOldIds);
        const mainDoc = this.parts.get(DOC);
        for (const el of this.touched) {
            // Header/footer paragraphs by their positional id; body blocks (also removed ones) by top id.
            const id = el.ownerDocument !== mainDoc ? this.idOf(el) : this.topIdIn(el);
            if (id) touchedIds.add(id);
        }
        for (const [n, x] of this.parts) this.zip.file(n, serializeXml(x));
        const raw = (await this.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })) as Buffer;
        const docx = normalizeDocx(raw);

        // Verify: every block not touched is canonically identical to the original.
        const out = await JSZip.loadAsync(docx);
        const outDoc = parseXml(await out.file(DOC)!.async('string'));
        const outBody = outDoc.getElementsByTagName('w:body').item(0);
        const problems: string[] = [];
        const seenIds = new Set<string>();
        for (const el of kids(outBody)) {
            if (el.nodeName === 'w:sectPr') continue;
            const id = this.topIdIn(el);
            if (!id) continue;
            seenIds.add(id);
            if (touchedIds.has(id)) continue;
            const base = this.baseCanon.get(id);
            if (base === undefined) { problems.push(`unexpected new block ${id}`); continue; }
            if (canonNode(el) !== base) problems.push(`block ${id} changed but was not edited`);
        }
        for (const id of this.baseCanon.keys()) {
            if (!seenIds.has(id) && !this.deletedIds.has(id) && !touchedIds.has(id)) problems.push(`block ${id} disappeared`);
        }
        // Untouched blocks also keep their order (content checks alone would miss a silent move).
        const untouched = (ids: Iterable<string>) => [...ids].filter(id => !touchedIds.has(id) && this.baseCanon.has(id) && seenIds.has(id));
        const before = untouched(this.baseCanon.keys());
        const after = untouched(seenIds);
        const at = before.findIndex((id, i) => after[i] !== id);
        if (at >= 0) problems.push(`block order changed at ${before[at]} but no move was recorded`);
        for (const [n, base] of this.basePartCanon) {
            const touchedHere = [...this.touched].some(el => el.ownerDocument === this.parts.get(n));
            if (touchedHere) continue;
            const f = out.file(n);
            if (f && canonNode(parseXml(await f.async('string')).documentElement) !== base) problems.push(`${n} changed but was not edited`);
        }
        if (problems.length) throw new DraftError('verify-failed', `verification failed: ${problems.slice(0, 5).join('; ')}`);

        const changedIds = [...touchedIds].filter(id => !this.createdIds.has(id) && !this.tocIds.has(id) && (seenIds.has(id) || /^[HF]\d/.test(id)));
        const createdIds = [...this.createdIds].filter(id => !this.tocIds.has(id) && (seenIds.has(id) || this.hasPara(id)));
        return { docx, changedIds, createdIds, deletedIds: [...this.deletedIds] };
    }

    private topIdIn(el: El): string | null {
        if (el.nodeName === 'w:p') return paraIdOf(el);
        const first = descendants(el, 'w:p').map(paraIdOf).find(Boolean);
        return first ? (el.nodeName === 'w:tbl' ? 'T' : 'S') + first : null;
    }
}
