/**
 * Checks for the harness eval: the generic integrity check (every block the edit did not report is
 * byte-identical after canonicalisation, computed independently of Draft.commit) and the helpers
 * the per-task checks use.
 */
import JSZip from 'jszip';
import { Draft } from '../../src/harness/draft';
import { viewBlocks, type ViewBlock } from '../../src/harness/view';
import { canonNode } from '../../src/harness/canon';
import { descendants, kids, serializeXml, parseXml, type El } from '../../src/harness/xml';
import type { EditResult } from '../../src/harness/loop';

const partsMatching = async (docx: Buffer, re: RegExp): Promise<Record<string, string>> => {
    const zip = await JSZip.loadAsync(docx);
    const out: Record<string, string> = {};
    for (const n of Object.keys(zip.files).filter(n => re.test(n)).sort()) out[n] = await zip.file(n)!.async('string');
    return out;
};

const topCanon = (d: Draft): Map<string, string> => {
    const m = new Map<string, string>();
    for (const el of kids(d.body)) {
        if (el.nodeName === 'w:sectPr') continue;
        const id = d.topId(el);
        if (id) m.set(id, canonNode(el));
    }
    return m;
};

/**
 * Independent G1 check: blocks not reported as changed / created / deleted (and not TOC entries,
 * which the harness refreshes itself) must be identical; none may vanish without being reported.
 */
export const integrityProblems = async (before: Buffer, r: EditResult): Promise<string[]> => {
    if (r.status !== 'committed') return r.docx ? ['a non-committed result carries a document'] : [];
    if (!r.docx) return ['committed without a document'];
    const a = await Draft.open(before);
    const b = await Draft.open(r.docx);
    const reported = new Set([...r.changedIds, ...r.createdIds, ...r.deletedIds]);
    const toc = new Set([...viewBlocks(a), ...viewBlocks(b)].filter(x => x.kind === 'toc').map(x => x.id));
    const ca = topCanon(a);
    const cb = topCanon(b);
    const problems: string[] = [];
    for (const [id, canon] of ca) {
        if (reported.has(id) || toc.has(id)) continue;
        if (!cb.has(id)) problems.push(`${id} vanished (not reported deleted)`);
        else if (cb.get(id) !== canon) problems.push(`${id} changed (not reported)`);
    }
    for (const id of cb.keys()) if (!ca.has(id) && !reported.has(id) && !toc.has(id)) problems.push(`${id} appeared (not reported created)`);
    for (const id of r.deletedIds) if (cb.has(id)) problems.push(`${id} reported deleted but still there`);
    // unreported blocks keep their relative order
    const keep = (m: Map<string, string>) => [...m.keys()].filter(id => !reported.has(id) && !toc.has(id) && ca.has(id) && cb.has(id));
    const oa = keep(ca), ob = keep(cb);
    const at = oa.findIndex((id, i) => ob[i] !== id);
    if (at >= 0) problems.push(`order changed at ${oa[at]} (not reported)`);
    return problems;
};

const isOn = (el: El | undefined): boolean => !!el && !['0', 'false', 'off'].includes(el.getAttribute('w:val') ?? '');

export class Check {
    readonly failures: string[] = [];
    private blocks: ViewBlock[] = [];
    private toc: ViewBlock[] = [];
    private headers: Record<string, string> = {};
    private footersBefore: Record<string, string> = {};
    private footersAfter: Record<string, string> = {};
    private docXml = '';

    private constructor(readonly r: EditResult) {}

    static async build(before: Buffer, r: EditResult): Promise<Check> {
        const c = new Check(r);
        const after = r.docx ?? before;
        const d = await Draft.open(after);
        const all = viewBlocks(d);
        c.blocks = all.filter(b => b.kind !== 'toc');
        c.toc = all.filter(b => b.kind === 'toc');
        c.headers = await partsMatching(after, /^word\/header\d*\.xml$/);
        c.footersBefore = await partsMatching(before, /^word\/footer\d*\.xml$/);
        c.footersAfter = await partsMatching(after, /^word\/footer\d*\.xml$/);
        c.docXml = (await partsMatching(after, /^word\/document\.xml$/))['word/document.xml'] ?? '';
        return c;
    }

    get committed(): boolean { return this.r.status === 'committed'; }

    private fail(msg: string): void { this.failures.push(msg); }
    private idx(s: string, exact = false): number { return this.blocks.findIndex(b => (exact ? b.text.trim() === s : b.text.includes(s))); }
    private block(s: string, exact = false): ViewBlock | undefined { const i = this.idx(s, exact); return i < 0 ? undefined : this.blocks[i]; }

    has(s: string): void { if (this.idx(s) < 0) this.fail(`missing "${s}"`); }
    lacks(s: string): void { const b = this.block(s); if (b) this.fail(`still has "${s}" (${b.id})`); }
    lacksExact(s: string): void { const b = this.block(s, true); if (b) this.fail(`still has block "${s}" (${b.id})`); }

    count(s: string, n: number): void {
        const got = this.blocks.reduce((k, b) => k + b.text.split(s).length - 1, 0);
        if (got !== n) this.fail(`"${s}" appears ${got}× (want ${n})`);
    }

    kindOf(s: string, kind: string, exact = false): void {
        const b = this.block(s, exact);
        if (!b) this.fail(`missing "${s}"`);
        else if (b.kind !== kind) this.fail(`"${s}" is ${b.kind} (want ${kind})`);
    }
    kindOfExact(s: string, kind: string): void { this.kindOf(s, kind, true); }

    order(a: string, b: string): void {
        const i = this.idx(a), j = this.idx(b);
        if (i < 0 || j < 0) this.fail(`order: missing "${i < 0 ? a : b}"`);
        else if (i >= j) this.fail(`"${a}" should come before "${b}"`);
    }

    next(a: string, b: string, exact = false): void {
        const i = this.idx(a, exact);
        if (i < 0) { this.fail(`missing "${a}"`); return; }
        const n = this.blocks[i + 1];
        const ok = n && (exact ? n.text.trim() === b : n.text.includes(b));
        if (!ok) this.fail(`block after "${a}" is "${n?.text.slice(0, 60) ?? '(none)'}" (want "${b}")`);
    }
    nextExact(a: string, b: string): void { this.next(a, b, true); }

    /** The blocks right after the one containing `a` start with these prefixes, in order, and have this kind. */
    followedBy(a: string, prefixes: string[], kind: string): void {
        const i = this.idx(a);
        if (i < 0) { this.fail(`missing "${a}"`); return; }
        prefixes.forEach((p, k) => {
            const b = this.blocks[i + 1 + k];
            if (!b || !b.text.trim().startsWith(p) || b.kind !== kind) this.fail(`block ${k + 1} after "${a.slice(0, 40)}" is ${b ? `${b.kind} "${b.text.slice(0, 40)}"` : "(none)"} (want ${kind} "${p}…")`);
        });
    }

    marks(s: string, m: string): void {
        const b = this.block(s);
        if (!b) this.fail(`missing "${s}"`);
        else if (!b.marks.includes(m)) this.fail(`"${s}" lost ${m} (marks:${b.marks || ' none'})`);
    }

    private xmlOf(s: string): string | undefined { const b = this.block(s); return b ? serializeXml(b.el) : undefined; }
    xmlHas(s: string, frag: string): void {
        const x = this.xmlOf(s);
        if (x === undefined) this.fail(`missing "${s}"`);
        else if (!x.includes(frag)) this.fail(`"${s}": XML lacks ${frag}`);
    }
    xmlCount(s: string, frag: RegExp, min: number): void {
        const x = this.xmlOf(s);
        if (x === undefined) { this.fail(`missing "${s}"`); return; }
        const n = (x.match(frag) ?? []).length;
        if (n < min) this.fail(`"${s}": ${frag} ×${n} (want ≥${min})`);
    }

    /** Every character of `s` is in a bold run of the block that contains it. */
    bold(s: string): void {
        const b = this.block(s);
        if (!b) { this.fail(`missing "${s}"`); return; }
        const boldText = descendants(b.el, 'w:r')
            .filter((r: El) => isOn(descendants(r, 'w:b')[0]))
            .map((r: El) => descendants(r, 'w:t').map((t: El) => t.textContent ?? '').join(''))
            .join('');
        if (!boldText.includes(s)) this.fail(`"${s}" is not bold (bold text: "${boldText.slice(0, 60)}")`);
    }

    touchedAtMost(n: number): void {
        const t = this.r.changedIds.length + this.r.createdIds.length + this.r.deletedIds.length;
        if (t > n) this.fail(`touched ${t} blocks (want ≤${n})`);
    }

    tocHas(s: string): void { if (!this.toc.some(b => b.text.includes(s))) this.fail(`TOC lacks "${s}"`); }
    tocLacks(s: string): void { if (this.toc.some(b => b.text.includes(s))) this.fail(`TOC still has "${s}"`); }

    headerHas(s: string): void { if (!Object.values(this.headers).some(x => x.includes(s))) this.fail(`header lacks "${s}"`); }
    headerLacks(s: string): void { if (Object.values(this.headers).some(x => x.includes(s))) this.fail(`header still has "${s}"`); }
    footerUnchanged(): void {
        for (const [n, x] of Object.entries(this.footersBefore)) {
            const y = this.footersAfter[n];
            if (y === undefined || canonNode(parseXml(x).documentElement) !== canonNode(parseXml(y).documentElement)) this.fail(`${n} changed`);
        }
    }

    noImage(): void { if (this.docXml.includes('<w:drawing')) this.fail('image still in the document'); }
}
