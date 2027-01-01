/**
 * Cheap heading outline of a stored docx, for the [DOCUMENT STATE] block (docs/CONTEXT_PLAN.md §3.1).
 * Reads word/document.xml only (no engine), memoized by the sha256 of the bytes.
 */
import { createHash } from 'crypto';
import JSZip from 'jszip';

export const OUTLINE_MAX_LINES = 40;
const HEADING_MAX_CHARS = 160;
const MEMO_MAX = 50;

const memo = new Map<string, string[]>();

/** 0 = document title, 1-3 = heading level. */
export type StyleLevels = Map<string, number>;

/** Heading level from a style id or name ("Heading1", "heading 2"), 0 for "Title", else null. */
const levelOf = (styleId: string): number | null => {
    const id = styleId.trim();
    if (/^title$/i.test(id)) return 0;
    const m = /^heading\s?([1-3])$/i.exec(id);
    return m ? Number(m[1]) : null;
};

/**
 * Paragraph style id → level from word/styles.xml: by style name ("heading 1", "Title" — Word keeps the
 * English name even when the id is localized, e.g. "berschrift1") or by w:outlineLvl 0-2; one level of
 * w:basedOn inheritance. Exported for tests.
 */
export const styleLevelsFromXml = (xml: string): StyleLevels => {
    const direct = new Map<string, number>();
    const based = new Map<string, string>();
    for (const m of xml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
        const attrs = m[1];
        if (!/w:type="paragraph"/.test(attrs)) continue;
        const id = /w:styleId="([^"]*)"/.exec(attrs)?.[1];
        if (!id) continue;
        const body = m[2];
        const name = /<w:name\b[^>]*w:val="([^"]*)"/.exec(body)?.[1] ?? '';
        const outline = /<w:outlineLvl\b[^>]*w:val="(\d+)"/.exec(body)?.[1];
        let level = levelOf(name) ?? levelOf(id);
        if (level === null && outline !== undefined && Number(outline) <= 2) level = Number(outline) + 1;
        if (level !== null) direct.set(id, level);
        const parent = /<w:basedOn\b[^>]*w:val="([^"]*)"/.exec(body)?.[1];
        if (parent) based.set(id, parent);
    }
    for (const [id, parent] of based) if (!direct.has(id) && direct.has(parent)) direct.set(id, direct.get(parent)!);
    return direct;
};

const decode = (s: string): string =>
    s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&amp;/g, '&');

/** Exported for tests. */
export const outlineFromXml = (xml: string, styles: StyleLevels = new Map()): string[] => {
    const out: string[] = [];
    // Split at paragraph ends; the paragraph is the part after its last opening tag (tolerates nesting).
    for (const chunk of xml.split('</w:p>')) {
        if (out.length >= OUTLINE_MAX_LINES) break;
        const start = Math.max(chunk.lastIndexOf('<w:p>'), chunk.lastIndexOf('<w:p '));
        if (start < 0) continue;
        const p = chunk.slice(start);
        const style = /<w:pStyle\b[^>]*\bw:val="([^"]*)"/.exec(p);
        if (!style) continue;
        const level = styles.get(style[1]) ?? levelOf(style[1]);
        if (level === null || level === undefined) continue;
        const text = decode([...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(m => m[1]).join(''))
            .replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const clipped = text.length > HEADING_MAX_CHARS ? `${text.slice(0, HEADING_MAX_CHARS - 1)}…` : text;
        out.push(level === 0 ? `Title: ${clipped}` : `${'#'.repeat(level)} ${clipped}`);
    }
    return out;
};

/** Heading paragraphs (Heading1-3) as "# ", "## ", "### " lines, at most 40. Never throws ([] on bad input). */
export const headingOutline = async (docx: Buffer): Promise<string[]> => {
    try {
        if (!Buffer.isBuffer(docx) || docx.length === 0) return [];
        const key = createHash('sha256').update(docx).digest('hex');
        const hit = memo.get(key);
        if (hit) {
            memo.delete(key);          // refresh recency
            memo.set(key, hit);
            return [...hit];
        }
        const zip = await JSZip.loadAsync(docx);
        const file = zip.file('word/document.xml');
        const stylesFile = zip.file('word/styles.xml');
        const styles = stylesFile ? styleLevelsFromXml(await stylesFile.async('string')) : new Map<string, number>();
        const lines = file ? outlineFromXml(await file.async('string'), styles) : [];
        memo.set(key, lines);
        while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string);
        return [...lines];
    } catch {
        return [];
    }
};

/** Test hook. */
export const outlineMemoSize = (): number => memo.size;
export const clearOutlineMemo = (): void => memo.clear();
