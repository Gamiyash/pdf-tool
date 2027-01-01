/**
 * Background compaction (docs/CONTEXT_PLAN.md §3.2–3.3): fold the oldest part of the window into the
 * structured summary with ONE model call that returns only changes; code applies them (anchored merge).
 * Then code VERIFIES the fold: concrete specifics of the folded user messages (numbers, money, dates,
 * names) that the summary lost go to ONE repair call. Document events of the folded time range are
 * added by code (no model involved).
 *
 * Safety: single-flight per conversation in this process + compare-and-set on the watermark in the DB.
 * A failure of the main call writes nothing → the old summary and the full window stay (nothing lost,
 * next run retries; repeated failures back off).
 */
import { Type, type Schema } from '@google/genai';
import { generateContent } from '../config/gemini.config';
import { loggerUtil } from '../utils/logger.util';
import {
    SECTION_KEYS, SECTION_PREFIX, getContextLimits,
    type ConversationMemory, type DocEvent, type MemoryChanges, type MemoryItem, type MemorySections, type SectionKey, type WindowMessage,
} from './types';
import { MemoryStore, memoryStore } from './memory.store';
import { applyChanges, cleanText, normalizeText, renderSummary } from './summary';
import { missingTerms, salientTerms } from './salient';
import { estimateTokens } from './tokens';
import { selectSpan } from './window';

export type CompactResult = 'skipped' | 'compacted' | 'failed' | 'busy';

const SECTION_GUIDE = `Sections (ids in brackets; the prefix letter shows the section):
- goal (g…): what the user is making and why (document type, topic, audience, purpose).
- preferences (p…): tone, style, fonts, length, formatting, language, "always/never" rules.
- decisions (d…): agreed structure and choices, and options the user rejected — WITH the reason when one was given.
- openItems (o…): things asked for but not done yet, questions waiting for an answer.
- facts (f…): every concrete specific: numbers, amounts of money with currency, dates and deadlines, durations,
  names of people (with their role), organisations, places, titles, references, citation styles, versions.`;

const CHANGES_INSTRUCTION = `You maintain the long-term memory of a document-writing assistant's conversation with a user.
You get the CURRENT SUMMARY and the OLDEST MESSAGES that are about to leave the assistant's view forever.
Anything you do not record is lost. Return ONLY the changes needed so the summary keeps everything that matters later.

${SECTION_GUIDE}

Rules:
1. Go through EVERY user message. Every number, amount, currency, date, deadline, duration, person or organisation
   name, role, place, title, reference or citation style the user gives MUST end up in the summary (usually facts),
   written with its meaning: "Budget: 45,000 EUR", "Supervisor: Prof. Lindqvist", "Deadline: 28 March 2027".
2. A correction or change of mind UPDATES the existing item (same id, full new text: "Budget: 45,000 EUR (changed
   from 40k)"). Never keep the old value as current, never add a second contradicting item.
3. A rejected option is a decision that keeps its reason: "Rejected: resident survey — ethics approval takes too long".
4. When an open item is done or answered, REMOVE its id from openItems (and record the outcome if it matters).
5. "update" and "remove" may only use ids that appear in CURRENT SUMMARY. New information always goes to "add".
6. Item text is plain text: never start it with an id, never use an id as the text.
7. Never repeat unchanged items. Never invent anything. No greetings, filler or meta talk.
8. One item per fact, short and specific (max ~40 words), in the language of the conversation.
9. Assistant messages matter only for what the user accepted, rejected or still has to answer.
Return {"add":{…},"update":[…],"remove":[…]} — use empty arrays when there is nothing for a part.

Example — CURRENT SUMMARY has "- [f1] Budget: 40k EUR"; the user wrote "Make it 45k instead, and my co-author is Dr. Rao.":
{"add":{"goal":[],"preferences":[],"decisions":[],"openItems":[],"facts":["Co-author: Dr. Rao"]},"update":[{"id":"f1","text":"Budget: 45k EUR (changed from 40k)"}],"remove":[]}`;

const REPAIR_INSTRUCTION = `You check the long-term memory of a document-writing assistant after an update.
You get the SUMMARY, the MESSAGES that were just folded into it, and SPECIFICS from those messages that the summary
does not mention. For each specific that still matters, return changes that record it with its meaning
(usually an "add" to facts, or an "update" of the related item). Skip a specific when it was later corrected or
superseded in the messages, is only small talk, or is already covered in other words.
"update" and "remove" may only use ids that appear in SUMMARY. Never invent anything.
Return {"add":{…},"update":[…],"remove":[…]} with empty arrays when nothing needs to change.`;

const CONSOLIDATE_INSTRUCTION = `You compress the long-term memory of a document-writing assistant's conversation. It has grown too long.
Return the FULL new summary: every section with all its items.

${SECTION_GUIDE}

Rules:
- Merge duplicate or overlapping items within a section and shorten wording.
- Keep every distinct goal, preference, decision, open item and fact; never drop a number, amount, date, name, reason or rule.
- An item that survives (possibly reworded) keeps its id. An item created by merging several items gets id "".
- Never invent anything. Never move items between sections unless clearly misfiled.`;

const strArray: Schema = { type: Type.ARRAY, items: { type: Type.STRING } };
const CHANGES_SCHEMA: Schema = {
    type: Type.OBJECT,
    properties: {
        add: {
            type: Type.OBJECT,
            properties: Object.fromEntries(SECTION_KEYS.map(k => [k, strArray])),
            required: [...SECTION_KEYS],
        },
        update: {
            type: Type.ARRAY,
            items: { type: Type.OBJECT, properties: { id: { type: Type.STRING }, text: { type: Type.STRING } }, required: ['id', 'text'] },
        },
        remove: strArray,
    },
    required: ['add', 'update', 'remove'],
};
const itemArray: Schema = {
    type: Type.ARRAY,
    items: { type: Type.OBJECT, properties: { id: { type: Type.STRING }, text: { type: Type.STRING } }, required: ['id', 'text'] },
};
const SECTIONS_SCHEMA: Schema = {
    type: Type.OBJECT,
    properties: Object.fromEntries(SECTION_KEYS.map(k => [k, itemArray])),
    required: [...SECTION_KEYS],
};

/** Output caps: a change set is small; a runaway generation (seen: 64k tokens / 292 s) is cut off. */
const CHANGES_MAX_OUTPUT = 4096;
const CONSOLIDATE_MAX_OUTPUT = 8192;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Parse model JSON (tolerates a ```json fence). null on anything that is not a JSON object. */
const parseJson = (text: string | undefined): Record<string, unknown> | null => {
    if (!text) return null;
    const s = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
        const v = JSON.parse(s);
        return isObj(v) ? v : null;
    } catch {
        return null;
    }
};

/**
 * Lenient shape check of a MemoryChanges object: malformed entries are dropped, the rest is kept
 * (one bad item must not throw away a whole fold). null only when the output is not a JSON object.
 */
export const parseChanges = (text: string | undefined): MemoryChanges | null => {
    const v = parseJson(text);
    if (!v) return null;
    const out: MemoryChanges = {};
    if (isObj(v.add)) {
        const add: Partial<Record<SectionKey, string[]>> = {};
        for (const k of SECTION_KEYS) {
            const a = v.add[k];
            if (!Array.isArray(a)) continue;
            const texts = a.filter((x): x is string => typeof x === 'string');
            if (texts.length) add[k] = texts;
        }
        out.add = add;
    }
    if (Array.isArray(v.update)) {
        out.update = v.update
            .filter((u): u is Record<string, unknown> => isObj(u) && typeof u.id === 'string' && typeof u.text === 'string')
            .map(u => ({ id: u.id as string, text: u.text as string }));
    }
    if (Array.isArray(v.remove)) out.remove = v.remove.filter((x): x is string => typeof x === 'string');
    return out;
};

const transcript = (span: WindowMessage[]): string =>
    span.map(m => `[${m.role === 'user' ? 'USER' : 'ASSISTANT'}]: ${m.content}`).join('\n\n');

const countItems = (s: MemorySections): number => SECTION_KEYS.reduce((n, k) => n + s[k].length, 0);
const countChanges = (c: MemoryChanges): number =>
    Object.values(c.add ?? {}).reduce((n, a) => n + (a?.length ?? 0), 0) + (c.update?.length ?? 0) + (c.remove?.length ?? 0);

const EVENT_LABEL: Record<DocEvent['kind'], string> = { create: 'created', ai_edit: 'AI edit', user_edit: 'user edit', restore: 'restored' };

/** Document events that happened up to the end of the folded span and are not in the summary yet. */
const eventsToFold = (events: DocEvent[], memory: ConversationMemory, span: WindowMessage[]): DocEvent[] => {
    const until = new Date(span[span.length - 1].createdAt).getTime();
    const after = memory.eventsUntil ? new Date(memory.eventsUntil).getTime() : -Infinity;
    return events.filter(e => {
        const t = new Date(e.at).getTime();
        return t > after && t <= until;
    });
};

/**
 * Replace the sections with a consolidated version. An id survives only if it existed in the same
 * section and is not used twice; everything else gets a fresh id. null = reject (keep the input).
 */
const applyConsolidation = (memory: ConversationMemory, raw: Record<string, unknown>, fromId: string): ConversationMemory | null => {
    const sections = {} as MemorySections;
    const nextId = { ...memory.nextId };
    for (const k of SECTION_KEYS) {
        const items = raw[k];
        if (items !== undefined && !Array.isArray(items)) return null;
        const old = new Map(memory.sections[k].map(i => [i.id, i]));
        const used = new Set<string>();
        const seen = new Set<string>();
        sections[k] = [];
        for (const it of (items ?? []) as unknown[]) {
            if (!isObj(it)) continue;
            const text = cleanText(it.text);
            if (!text) continue;
            const key = normalizeText(text);
            if (seen.has(key)) continue;
            seen.add(key);
            const id = typeof it.id === 'string' ? it.id : '';
            const prev = old.get(id);
            let item: MemoryItem;
            if (prev && !used.has(id)) {
                used.add(id);
                item = { ...prev, text };
            } else {
                item = { id: `${SECTION_PREFIX[k]}${nextId[k]++}`, text, from: fromId };
            }
            sections[k].push(item);
        }
    }
    if (countItems(memory.sections) > 0 && countItems(sections) === 0) return null;
    // A consolidation may shorten wording and names, but must keep every number, amount and date.
    const numeric = salientTerms(renderSummary(memory.sections), 200).filter(t => /\d/.test(t));
    if (missingTerms(numeric, renderSummary(sections)).length > 0) return null;
    const tokens = estimateTokens(renderSummary(sections));
    if (tokens >= memory.tokens) return null;
    return { ...memory, sections, nextId, tokens, updatedAt: new Date() };
};

export class Compactor {
    private readonly store: MemoryStore;
    private readonly running = new Map<string, Promise<CompactResult>>();
    /** Consecutive failures per conversation and the earliest time of the next attempt. */
    private readonly failures = new Map<string, { count: number; retryAt: number }>();

    constructor(store?: MemoryStore) {
        this.store = store ?? memoryStore;
    }

    /** Single-flight per conversation; see docs/CONTEXT_PLAN.md §3.3 and src/context/types.ts. */
    maybeCompact(conversationId: string): Promise<CompactResult> {
        if (this.running.has(conversationId)) return Promise.resolve('busy');
        const f = this.failures.get(conversationId);
        if (f && Date.now() < f.retryAt) return Promise.resolve('skipped');
        const p = this.run(conversationId)
            .catch((err): CompactResult => {
                loggerUtil.error('Context compaction failed — memory unchanged', err, { conversationId });
                return 'failed';
            })
            .then(r => { this.noteResult(conversationId, r); return r; })
            .finally(() => { this.running.delete(conversationId); });
        this.running.set(conversationId, p);
        return p;
    }

    /** Resolves when no compaction is running for this conversation. */
    async waitIdle(conversationId: string): Promise<void> {
        let p: Promise<CompactResult> | undefined;
        while ((p = this.running.get(conversationId))) await p.catch(() => undefined);
    }

    private noteResult(conversationId: string, r: CompactResult): void {
        if (r === 'compacted') { this.failures.delete(conversationId); return; }
        if (r !== 'failed') return;
        const count = (this.failures.get(conversationId)?.count ?? 0) + 1;
        const base = getContextLimits().COMPACT_BACKOFF_MS;
        // the first failure retries on the next turn; from the second on, wait base × 2^(n-2), max 30 min
        const wait = count < 2 ? 0 : Math.min(30 * 60_000, base * 2 ** (count - 2));
        this.failures.set(conversationId, { count, retryAt: Date.now() + wait });
        if (wait > 0) loggerUtil.warn('Context compaction backing off', { conversationId, failures: count, waitMs: wait });
    }

    private async callChanges(system: string, text: string, timeoutMs: number) {
        return generateContent({
            contents: [{ role: 'user', parts: [{ text }] }],
            config: {
                systemInstruction: system,
                responseMimeType: 'application/json',
                responseSchema: CHANGES_SCHEMA,
                maxOutputTokens: CHANGES_MAX_OUTPUT,
            },
        }, { tier: 'light', timeoutMs });
    }

    private async run(conversationId: string): Promise<CompactResult> {
        const limits = getContextLimits();
        const loaded = await this.store.load(conversationId);
        if (!loaded) return 'skipped';
        const memory = loaded.memory;
        const window = await this.store.getWindow(conversationId, memory.watermark);
        const span = selectSpan(window, memory, limits);
        if (span.length === 0) return 'skipped';
        const lastId = String(span[span.length - 1]._id);
        const started = Date.now();

        // 1. Main fold: one call returning only changes.
        const summaryText = renderSummary(memory.sections);
        const res = await this.callChanges(
            CHANGES_INSTRUCTION,
            `CURRENT SUMMARY:\n${summaryText || '(empty)'}\n\nOLDEST MESSAGES TO FOLD INTO THE SUMMARY (oldest first):\n${transcript(span)}`,
            limits.COMPACT_TIMEOUT_MS,
        );
        const changes = parseChanges(res.text);
        if (!changes) {
            loggerUtil.warn('Context compaction: invalid model output — memory unchanged', {
                conversationId, finishReason: res.candidates?.[0]?.finishReason, sample: String(res.text ?? '').slice(0, 300),
            });
            return 'failed';
        }
        let next: ConversationMemory = {
            ...applyChanges(memory, changes, lastId),
            watermark: lastId,
            summarizedCount: memory.summarizedCount + span.length,
        };

        // 2. Verify: specifics of the folded USER messages that the summary does not contain → one repair call.
        const terms = salientTerms(span.filter(m => m.role === 'user').map(m => m.content).join('\n'), 30);
        const lost = missingTerms(terms, renderSummary(next.sections));
        let repaired = 0;
        if (lost.length > 0 && limits.COMPACT_REPAIR === 1) {
            try {
                const r = await this.callChanges(
                    REPAIR_INSTRUCTION,
                    `SUMMARY:\n${renderSummary(next.sections) || '(empty)'}\n\nMESSAGES JUST FOLDED (oldest first):\n${transcript(span)}\n\nSPECIFICS NOT IN THE SUMMARY:\n${lost.map(t => `- ${t}`).join('\n')}`,
                    limits.COMPACT_TIMEOUT_MS,
                );
                const fix = parseChanges(r.text);
                if (fix) {
                    repaired = countChanges(fix);
                    next = { ...applyChanges(next, fix, lastId), watermark: lastId, summarizedCount: next.summarizedCount };
                }
            } catch (err) {
                // the fold itself succeeded; a failed repair must not throw it away
                loggerUtil.warn('Context compaction repair failed — keeping the fold', { conversationId, error: (err as Error).message });
            }
        }

        // 3. Document events of the folded range: recorded by code (no model).
        const events = eventsToFold(loaded.docEvents, memory, span);
        if (events.length > 0) {
            const lines = events.map(e => `Document v${e.version} ${EVENT_LABEL[e.kind] ?? e.kind}: ${e.text}`.slice(0, 240));
            next = { ...applyChanges(next, { add: { facts: lines } }, lastId), watermark: lastId, summarizedCount: next.summarizedCount };
            next.eventsUntil = new Date(Math.max(...events.map(e => new Date(e.at).getTime()))).toISOString();
        }

        // 4. Consolidate when too long (not again at the same size after a rejected attempt).
        let consolidated = false;
        const floor = next.consolidateFloor ?? 0;
        if (next.tokens > limits.SUMMARY_MAX && next.tokens > floor * 1.2) {
            const c = await this.consolidate(conversationId, next, lastId, limits.COMPACT_TIMEOUT_MS);
            if (c) {
                next = { ...c, consolidateFloor: undefined };
                consolidated = true;
            } else {
                next = { ...next, consolidateFloor: next.tokens };
            }
        }

        const ok = await this.store.casMemory(conversationId, memory.watermark, next);
        loggerUtil.info(ok ? 'Context compaction done' : 'Context compaction lost the race — memory unchanged', {
            conversationId,
            spanMessages: span.length,
            windowBefore: window.length,
            added: Object.values(changes.add ?? {}).reduce((n, a) => n + (a?.length ?? 0), 0),
            updated: changes.update?.length ?? 0,
            removed: changes.remove?.length ?? 0,
            lostSpecifics: lost.length,
            repaired,
            docEvents: events.length,
            summaryTokens: next.tokens,
            consolidated,
            summarizedCount: next.summarizedCount,
            promptTokens: res.usageMetadata?.promptTokenCount,
            ms: Date.now() - started,
        });
        return ok ? 'compacted' : 'busy';
    }

    /** One consolidate call. Any problem → null (the caller keeps the merged, unconsolidated memory). */
    private async consolidate(conversationId: string, memory: ConversationMemory, fromId: string, timeoutMs: number): Promise<ConversationMemory | null> {
        try {
            const res = await generateContent({
                contents: [{ role: 'user', parts: [{ text: `CURRENT SUMMARY (too long, ${memory.tokens} tokens):\n${renderSummary(memory.sections)}` }] }],
                config: {
                    systemInstruction: CONSOLIDATE_INSTRUCTION,
                    responseMimeType: 'application/json',
                    responseSchema: SECTIONS_SCHEMA,
                    maxOutputTokens: CONSOLIDATE_MAX_OUTPUT,
                },
            }, { tier: 'light', timeoutMs });
            const raw = parseJson(res.text);
            const out = raw ? applyConsolidation(memory, raw, fromId) : null;
            if (!out) loggerUtil.warn('Context consolidate rejected — keeping merged summary', { conversationId, tokens: memory.tokens });
            return out;
        } catch (err) {
            loggerUtil.error('Context consolidate failed — keeping merged summary', err, { conversationId });
            return null;
        }
    }
}

export const compactor = new Compactor();
