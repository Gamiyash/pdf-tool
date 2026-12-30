/**
 * Canonical comparison of DOCX packages: what "unchanged" means for this project.
 * Ignored: attribute order, namespace declarations, XML declaration, whitespace between tags,
 * xml:space, w14:paraId / w14:textId (minted by the editor), mc:Ignorable.
 */
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';

const IGNORED_ATTRS = new Set(['xml:space', 'w14:paraId', 'w14:textId', 'mc:Ignorable']);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const canonNode = (node: any): string => {
    if (node.nodeType === 3) {
        const keep = node.parentNode?.nodeName === 'w:t' || node.parentNode?.nodeName === 'w:instrText';
        return !keep && node.nodeValue.trim() === '' ? '' : esc(node.nodeValue);
    }
    if (node.nodeType !== 1) return '';
    const attrs: string[] = [];
    for (let i = 0; i < node.attributes.length; i++) {
        const a = node.attributes[i];
        if (a.name.startsWith('xmlns') || IGNORED_ATTRS.has(a.name)) continue;
        attrs.push(`${a.name}="${a.value}"`);
    }
    attrs.sort();
    let kids = '';
    for (let c = node.firstChild; c; c = c.nextSibling) kids += canonNode(c);
    return `<${node.nodeName}${attrs.length ? ' ' + attrs.join(' ') : ''}>${kids}</${node.nodeName}>`;
};

export const canonXml = (xml: string): string => canonNode(new DOMParser().parseFromString(xml, 'text/xml').documentElement);

export interface Pkg { xml: Record<string, string>; bin: Record<string, Buffer> }

export const readPkg = async (buf: Buffer): Promise<Pkg> => {
    const z = await JSZip.loadAsync(buf);
    const out: Pkg = { xml: {}, bin: {} };
    for (const name of Object.keys(z.files)) {
        const f = z.files[name];
        if (f.dir) continue;
        if (/\.(xml|rels)$/.test(name)) out.xml[name] = await f.async('string');
        else out.bin[name] = await f.async('nodebuffer');
    }
    return out;
};

/** Names of parts that differ canonically (XML) or byte-wise (binary), plus added/removed parts. */
export const diffPackages = async (a: Buffer, b: Buffer): Promise<string[]> => {
    const A = await readPkg(a), B = await readPkg(b);
    const diffs: string[] = [];
    const names = new Set([...Object.keys(A.xml), ...Object.keys(B.xml), ...Object.keys(A.bin), ...Object.keys(B.bin)]);
    for (const n of names) {
        if (n in A.xml || n in B.xml) {
            if (!(n in A.xml) || !(n in B.xml)) diffs.push(`${n} (${n in A.xml ? 'removed' : 'added'})`);
            else if (canonXml(A.xml[n]) !== canonXml(B.xml[n])) diffs.push(n);
        } else if (!(n in A.bin) || !(n in B.bin)) diffs.push(`${n} (${n in A.bin ? 'removed' : 'added'})`);
        else if (!A.bin[n].equals(B.bin[n])) diffs.push(n);
    }
    return diffs.sort();
};

/** Top-level body blocks (w:p, w:tbl, w:sdt, w:sectPr) of word/document.xml, each canonicalized. */
export const bodyBlocks = async (buf: Buffer): Promise<string[]> => {
    const xml = (await readPkg(buf)).xml['word/document.xml'];
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const body = doc.getElementsByTagName('w:body')[0];
    const out: string[] = [];
    for (let c: any = body.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) out.push(canonNode(c));
    return out;
};

/** Blocks of `b` that are not in `a` (changed or new) and the number of `a` blocks gone. */
export const blockDelta = async (a: Buffer, b: Buffer): Promise<{ changed: string[]; gone: number }> => {
    const A = await bodyBlocks(a), B = await bodyBlocks(b);
    const pool = new Map<string, number>();
    A.forEach(x => pool.set(x, (pool.get(x) ?? 0) + 1));
    const changed = B.filter(x => {
        const n = pool.get(x) ?? 0;
        if (n) { pool.set(x, n - 1); return false; }
        return true;
    });
    const gone = [...pool.values()].reduce((s, n) => s + n, 0);
    return { changed, gone };
};

/** `w:t` elements whose text starts/ends with whitespace but lack xml:space="preserve". */
export const spaceLoss = (xml: string): number => {
    const ts = new DOMParser().parseFromString(xml, 'text/xml').getElementsByTagName('w:t');
    let bad = 0;
    for (let i = 0; i < ts.length; i++) {
        const t = ts[i] as any;
        if (/^\s|\s$/.test(t.textContent ?? '') && t.getAttribute('xml:space') !== 'preserve') bad++;
    }
    return bad;
};

export const paraIds = (xml: string): string[] => [...xml.matchAll(/w14:paraId="([^"]+)"/g)].map(m => m[1]);
