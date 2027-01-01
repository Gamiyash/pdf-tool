/**
 * Structured conversation summary (docs/CONTEXT_PLAN.md §3.2): fixed sections, stable item ids,
 * anchored merge. Pure functions only — no I/O.
 */
import { SECTION_KEYS, SECTION_PREFIX, type ConversationMemory, type MemoryChanges, type MemoryItem, type MemorySections, type SectionKey } from './types';
import { estimateTokens } from './tokens';

export const MAX_ITEM_CHARS = 500;

const HEADINGS: Record<SectionKey, string> = {
    goal: 'Goal', preferences: 'Preferences', decisions: 'Decisions', openItems: 'Open items', facts: 'Facts',
};

const emptySections = (): MemorySections =>
    Object.fromEntries(SECTION_KEYS.map(k => [k, [] as MemoryItem[]])) as unknown as MemorySections;

export const emptyMemory = (): ConversationMemory => ({
    schemaVersion: 1,
    sections: emptySections(),
    watermark: null,
    summarizedCount: 0,
    nextId: Object.fromEntries(SECTION_KEYS.map(k => [k, 1])) as Record<SectionKey, number>,
    tokens: 0,
    updatedAt: new Date(),
});

export const renderSummary = (sections: MemorySections): string =>
    SECTION_KEYS
        .filter(k => (sections?.[k]?.length ?? 0) > 0)
        .map(k => `## ${HEADINGS[k]}\n${sections[k].map(i => `- [${i.id}] ${i.text}`).join('\n')}`)
        .join('\n\n');

/** A text that is only an item id ("o1", "[p5]"): the model returned a placeholder. */
const ID_ONLY = /^\[?\s*[gpdof]\d+\s*\]?[.:]?$/i;
/** A leading id the model copied into the text ("[g1] …", "g1: …", "d2 - …"). */
const ID_PREFIX = /^(?:\[\s*[gpdof]\d+\s*\]|[gpdof]\d+\s*[:\-–—])\s*/i;

/** Trim, strip a copied id prefix, reject id-only placeholders, cap length (code-point safe). '' when unusable. */
export const cleanText = (t: unknown): string => {
    if (typeof t !== 'string') return '';
    let s = t.trim();
    if (ID_ONLY.test(s)) return '';
    while (ID_PREFIX.test(s)) s = s.replace(ID_PREFIX, '').trim();
    if (ID_ONLY.test(s)) return '';
    const cps = Array.from(s);
    return cps.length > MAX_ITEM_CHARS ? cps.slice(0, MAX_ITEM_CHARS).join('').trim() : s;
};

/** Key used to detect duplicate items: case, whitespace and trailing punctuation ignored. */
export const normalizeText = (t: string): string => t.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!?;:,]+$/u, '').trim();

/** Section whose prefix an id uses ("f3" → facts), or undefined. */
const sectionForId = (id: string): SectionKey | undefined => {
    const p = /^([a-z])\d+$/i.exec(id.trim())?.[1]?.toLowerCase();
    return SECTION_KEYS.find(k => SECTION_PREFIX[k] === p);
};

const idNumber = (id: string, prefix: string): number => {
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(id);
    return m ? Number(m[1]) : 0;
};

/** Next free id number per section: never below the stored counter nor at/below an existing id. */
const safeNextIds = (memory: ConversationMemory): Record<SectionKey, number> => {
    const out = {} as Record<SectionKey, number>;
    for (const k of SECTION_KEYS) {
        const stored = Number(memory.nextId?.[k]);
        let n = Number.isFinite(stored) && stored >= 1 ? Math.floor(stored) : 1;
        for (const item of memory.sections?.[k] ?? []) n = Math.max(n, idNumber(item.id, SECTION_PREFIX[k]) + 1);
        out[k] = n;
    }
    return out;
};

/**
 * Make a stored/legacy memory object safe to use (missing sections/counters filled in).
 * Returns a new object; items are shallow-copied.
 */
export const normalizeMemory = (raw: Partial<ConversationMemory> | null | undefined): ConversationMemory => {
    const base = emptyMemory();
    if (!raw || typeof raw !== 'object') return base;
    const sections = emptySections();
    for (const k of SECTION_KEYS) {
        const items = (raw.sections as any)?.[k];
        if (Array.isArray(items)) {
            sections[k] = items
                .filter((i: any) => i && typeof i.id === 'string' && typeof i.text === 'string')
                .map((i: any) => (i.from !== undefined ? { id: i.id, text: i.text, from: String(i.from) } : { id: i.id, text: i.text }));
        }
    }
    const m: ConversationMemory = {
        ...base,
        ...raw,
        schemaVersion: 1,
        sections,
        watermark: raw.watermark ? String(raw.watermark) : null,
        summarizedCount: Number.isFinite(Number(raw.summarizedCount)) ? Number(raw.summarizedCount) : 0,
        updatedAt: raw.updatedAt ? new Date(raw.updatedAt) : base.updatedAt,
    } as ConversationMemory;
    m.nextId = safeNextIds({ ...m, nextId: (raw.nextId ?? {}) as Record<SectionKey, number> });
    m.tokens = estimateTokens(renderSummary(m.sections));
    return m;
};

/**
 * Pure anchored merge. Applies remove, then update, then add (new ids from nextId, prefix SECTION_PREFIX).
 * Unknown ids ignored. Trims text, drops empty, max 500 chars per item, drops an added item whose
 * normalized text equals an existing item in the same section. Untouched items keep identical object
 * content. Recomputes tokens. Does NOT move watermark.
 */
export const applyChanges = (memory: ConversationMemory, changes: MemoryChanges, fromId?: string): ConversationMemory => {
    const sections = emptySections();
    for (const k of SECTION_KEYS) sections[k] = (memory.sections?.[k] ?? []).map(i => ({ ...i }));
    const nextId = safeNextIds(memory);
    const c = (changes && typeof changes === 'object' ? changes : {}) as MemoryChanges;

    // 1. remove
    const removeIds = new Set((Array.isArray(c.remove) ? c.remove : []).filter((x): x is string => typeof x === 'string'));
    if (removeIds.size) for (const k of SECTION_KEYS) sections[k] = sections[k].filter(i => !removeIds.has(i.id));

    // 2. update (in place, keeps position and id). An update naming an id that does not exist carries
    //    real information (e.g. a correction the model filed under an id it imagined): it becomes an add
    //    to the section its prefix names (facts when the prefix is unknown), never silently dropped.
    const orphanAdds: Partial<Record<SectionKey, string[]>> = {};
    for (const u of Array.isArray(c.update) ? c.update : []) {
        if (!u || typeof u.id !== 'string') continue;
        const text = cleanText(u.text);
        if (!text) continue;
        let found = false;
        for (const k of SECTION_KEYS) {
            const idx = sections[k].findIndex(i => i.id === u.id);
            if (idx < 0) continue;
            sections[k][idx] = fromId !== undefined ? { id: u.id, text, from: fromId } : { ...sections[k][idx], text };
            found = true;
            break;
        }
        if (!found && !removeIds.has(u.id)) {
            const k = sectionForId(u.id) ?? 'facts';
            (orphanAdds[k] ??= []).push(text);
        }
    }

    // 3. add (the model's adds first, then orphaned updates)
    const add = c.add && typeof c.add === 'object' ? c.add : {};
    for (const k of SECTION_KEYS) {
        const given = (add as Record<string, unknown>)[k];
        const texts = [...(Array.isArray(given) ? given : []), ...(orphanAdds[k] ?? [])];
        if (texts.length === 0) continue;
        const seen = new Set(sections[k].map(i => normalizeText(i.text)));
        for (const t of texts) {
            const text = cleanText(t);
            if (!text) continue;
            const key = normalizeText(text);
            if (seen.has(key)) continue;
            seen.add(key);
            const item: MemoryItem = { id: `${SECTION_PREFIX[k]}${nextId[k]++}`, text };
            if (fromId !== undefined) item.from = fromId;
            sections[k].push(item);
        }
    }

    return {
        ...memory,
        sections,
        nextId,
        tokens: estimateTokens(renderSummary(sections)),
        updatedAt: new Date(),
    };
};

/** Legacy string summary → memory with one facts item per non-empty bullet/line of the old text (strip leading "-", "*", "•"). */
export const fromLegacy = (text: string, watermark: string | null, summarizedCount: number): ConversationMemory => {
    const lines = String(text ?? '')
        .split(/\r?\n/)
        .map(l => l.trim().replace(/^[-*•]+\s*/u, '').trim())
        .filter(Boolean);
    const start: ConversationMemory = { ...emptyMemory(), watermark, summarizedCount };
    return applyChanges(start, { add: { facts: lines } }, watermark ?? undefined);
};
