/**
 * Shared helpers for the e2e suite and the probe eval: throwaway DB, a meter around every real Gemini
 * call, the no-loss invariant, a chat-turn driver and report writing. No mocks of the AI or the DB.
 */
import fs from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import { getGeminiClient } from '../../src/config/gemini.config';
import Message from '../../src/models/message.model';
import { memoryStore } from '../../src/context/memory.store';
import { compactor } from '../../src/context/compactor';
import { renderSummary } from '../../src/context/summary';
import { contextManager } from '../../src/context/context-manager';
import { getContextLimits, type ConversationMemory } from '../../src/context/types';
import { ChatService } from '../../src/services/chat.service';
import { calibrate, messageTokens } from '../../src/context/tokens';
import { loggerUtil } from '../../src/utils/logger.util';

export const REPORT_DIR = path.join(__dirname, '..', 'eval', 'reports');

// ── DB ───────────────────────────────────────────────────────────────────────
export const connectDb = async (): Promise<string> => {
    const uri = process.env.MONGODB_URI!;
    const name = process.env.E2E_DB_NAME!;
    if (!/^pdf-tools-(e2e|eval)-/.test(name) || !uri.endsWith(`/${name}`)) throw new Error(`Refusing to use DB ${uri}`);
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    return name;
};

export const dropDb = async (): Promise<void> => {
    const name = mongoose.connection.name;
    try {
        if (mongoose.connection.readyState === 1 && /^pdf-tools-(e2e|eval)-/.test(name) && process.env.E2E_KEEP_DB !== '1') {
            await mongoose.connection.dropDatabase();
        }
    } finally {
        await mongoose.disconnect().catch(() => undefined);
    }
};

// ── Gemini meter (wraps the one shared client; calls stay real) ────────────
export interface CallRec {
    scenario: string; tag: string; ms: number; ok: boolean; error?: string;
    /** Raw model output of compaction/consolidate calls (evidence for memory-quality findings). */
    output_text?: string;
    prompt?: number; output?: number; cached?: number; thoughts?: number; total?: number;
}

const tagOf = (params: any): string => {
    const sys = typeof params?.config?.systemInstruction === 'string'
        ? params.config.systemInstruction
        : JSON.stringify(params?.config?.systemInstruction ?? '');
    if (/Document Generation Assistant/i.test(sys)) return 'chat';
    if (/synthes/i.test(sys)) return 'synthesis';
    if (/FULL new summary|grown too long/i.test(sys)) return 'consolidate';
    if (/long-term memory|compact|summar/i.test(sys)) return 'compaction';
    const text = JSON.stringify(params?.contents ?? '').slice(0, 20000);
    if (/USER EDIT INSTRUCTION|CURRENT DOCUMENT STRUCTURE/i.test(text)) return 'doc_edit';
    return 'doc_create';
};

const scenarioCtx = new AsyncLocalStorage<string>();

/** Free-tier keys have a per-minute request limit: space call STARTS at least E2E_MIN_CALL_GAP_MS apart (default 4.5 s ≈ 13 RPM). */
const MIN_GAP = Number(process.env.E2E_MIN_CALL_GAP_MS ?? 4500);
let nextSlot = 0;
const pace = async (): Promise<void> => {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + MIN_GAP;
    if (at > now) await new Promise(r => setTimeout(r, at - now));
};

export const meter = {
    calls: [] as CallRec[],
    scenario: 'setup',
    /** Attribute every Gemini call made inside fn (incl. background compaction it triggers) to scenario. */
    run<T>(scenario: string, fn: () => Promise<T>): Promise<T> { return scenarioCtx.run(scenario, fn); },
    installed: false,
    install(): void {
        if (this.installed) return;
        const models: any = getGeminiClient().models;
        const orig = models.generateContent.bind(models);
        models.generateContent = async (params: any) => {
            const rec: CallRec = { scenario: scenarioCtx.getStore() ?? this.scenario, tag: tagOf(params), ms: 0, ok: false };
            await pace();
            const t0 = Date.now();
            try {
                const res = await orig(params);
                const u = res?.usageMetadata ?? {};
                Object.assign(rec, {
                    ok: true, prompt: u.promptTokenCount, output: u.candidatesTokenCount,
                    cached: u.cachedContentTokenCount, thoughts: u.thoughtsTokenCount, total: u.totalTokenCount,
                });
                if (rec.tag === 'compaction' || rec.tag === 'consolidate') rec.output_text = String(res?.text ?? '').slice(0, 4000);
                return res;
            } catch (e) {
                rec.error = String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 900);
                throw e;
            } finally {
                rec.ms = Date.now() - t0;
                this.calls.push(rec);
            }
        };
        this.installed = true;
    },
    summary(scenario?: string) {
        const cs = this.calls.filter(c => !scenario || c.scenario === scenario);
        const byTag: Record<string, number> = {};
        for (const c of cs) byTag[c.tag] = (byTag[c.tag] ?? 0) + 1;
        const sum = (k: keyof CallRec) => cs.reduce((s, c) => s + (Number(c[k]) || 0), 0);
        return {
            calls: cs.length, failed: cs.filter(c => !c.ok).length, byTag,
            promptTokens: sum('prompt'), outputTokens: sum('output'), cachedTokens: sum('cached'),
            thoughtTokens: sum('thoughts'), totalTokens: sum('total'), geminiMs: sum('ms'),
        };
    },
};

// ── Conversation state ────────────────────────────────────────────────────────
export const hex = (id: unknown): string => (id as any)?.toHexString?.() ?? String(id);

export const allMessages = async (cid: string) =>
    Message.find({ conversationId: new Types.ObjectId(cid) }).sort({ createdAt: 1, _id: 1 }).lean().exec();

export const loadMemory = async (cid: string): Promise<ConversationMemory | null> =>
    (await memoryStore.load(cid))?.memory ?? null;

export const summaryOf = (m: ConversationMemory | null): string => (m ? renderSummary(m.sections) : '');

export const contentsText = (contents: any[]): string =>
    contents.map(c => (c.parts ?? []).map((p: any) => p.text ?? '').join('\n')).join('\n');

export interface InvariantResult {
    total: number; summarized: number; window: number; watermark: string | null; violations: string[];
}

/**
 * No-loss invariant: every stored message is at/before the watermark or in getWindow (exactly once, in
 * order); summarizedCount matches the watermark position; the window never drops below MIN_RECENT once
 * there are that many messages; build('chat') carries every window message verbatim (M1 regression).
 */
export const checkInvariant = async (cid: string, opts: { minRecent?: boolean } = {}): Promise<InvariantResult> => {
    const v: string[] = [];
    const msgs = await allMessages(cid);
    const ids = msgs.map(m => hex(m._id));
    const state = await memoryStore.load(cid);
    const wm = state?.memory.watermark ?? null;
    const idx = wm ? ids.indexOf(wm) : -1;
    if (wm && idx < 0) v.push(`watermark ${wm} is not a message of this conversation`);
    const expected = ids.slice(idx + 1);
    const win = (await memoryStore.getWindow(cid, wm)).map(m => hex(m._id));

    const winSet = new Set(win);
    const missing = expected.filter(id => !winSet.has(id));
    const extra = win.filter(id => !expected.includes(id));
    if (missing.length) v.push(`LOST: ${missing.length} message(s) after the watermark missing from the window: ${missing.join(',')}`);
    if (extra.length) v.push(`window holds ${extra.length} message(s) at/before the watermark: ${extra.join(',')}`);
    if (win.length !== winSet.size) v.push('window contains duplicates');
    if (!missing.length && !extra.length && win.join() !== expected.join()) v.push('window order differs from (createdAt,_id) order');

    if (state && state.memory.summarizedCount !== idx + 1) v.push(`summarizedCount ${state.memory.summarizedCount} != watermark position ${idx + 1}`);
    const { MIN_RECENT } = getContextLimits();
    if (opts.minRecent !== false && ids.length >= MIN_RECENT && win.length < MIN_RECENT) v.push(`window ${win.length} < MIN_RECENT ${MIN_RECENT}`);

    const built = await contextManager.build(cid, 'chat', { systemInstruction: 'E2E-SYS' });
    const text = contentsText(built.contents);
    const byId = new Map(msgs.map(m => [hex(m._id), m]));
    const notSent = expected.filter(id => !text.includes(String(byId.get(id)!.content).trim()));
    if (notSent.length) v.push(`M1: ${notSent.length} window message(s) not sent verbatim by build('chat'): ${notSent.join(',')}`);
    if (built.stats.windowMessages !== win.length) v.push(`stats.windowMessages ${built.stats.windowMessages} != window ${win.length}`);

    return { total: ids.length, summarized: idx + 1, window: win.length, watermark: wm, violations: v };
};

/** Window size as the compactor sees it (calibrated by memory.lastCall) vs HIGH; ok when ≤ HIGH or only MIN_RECENT left. */
export const windowBound = async (cid: string) => {
    const state = await memoryStore.load(cid);
    const win = await memoryStore.getWindow(cid, state?.memory.watermark ?? null);
    const raw = win.reduce((n, m) => n + messageTokens(m), 0);
    const calibrated = calibrate(raw, state?.memory ?? null);
    const { WINDOW_HIGH, WINDOW_LOW, MIN_RECENT } = getContextLimits();
    return { raw, calibrated, messages: win.length, high: WINDOW_HIGH, low: WINDOW_LOW, ok: calibrated <= WINDOW_HIGH || win.length <= MIN_RECENT };
};

/** Memory without its volatile timestamp (emptyMemory() stamps a fresh updatedAt on every load). */
export const stableMemory = (m: ConversationMemory | null | undefined) => {
    if (!m) return null;
    const { updatedAt: _u, ...rest } = m;
    return JSON.parse(JSON.stringify(rest));
};

// ── Chat driver ───────────────────────────────────────────────────────────────
export interface TurnLog {
    n: number; user: string; reply: string; intent: string; ms: number;
    promptTokens?: number; compacted: boolean; summarized: number; window: number; summaryTokens?: number;
    violations: string[];
    bound?: Awaited<ReturnType<typeof windowBound>>;
}

export class ChatDriver {
    readonly chat = new ChatService();
    conversationId?: string;
    turns: TurnLog[] = [];
    compactions = 0;
    private lastSummary?: string;
    constructor(readonly userId: string, readonly checkEveryTurn = true) {}

    async say(text: string): Promise<TurnLog> {
        const before = this.conversationId ? (await loadMemory(this.conversationId))?.summarizedCount ?? 0 : 0;
        const t0 = Date.now();
        const r: any = await this.chat.sendMessage(this.userId, text, this.conversationId);
        this.conversationId = r.conversationId;
        await compactor.waitIdle(r.conversationId);
        const ms = Date.now() - t0;
        const mem = await loadMemory(r.conversationId);
        const after = mem?.summarizedCount ?? 0;
        const compacted = after > before;
        if (compacted) this.compactions++;
        const asst = (await allMessages(r.conversationId)).filter(m => m.role === 'assistant').pop();
        const inv = this.checkEveryTurn ? await checkInvariant(r.conversationId) : { window: -1, violations: [] as string[] };
        const bound = this.checkEveryTurn ? await windowBound(r.conversationId) : undefined;
        if (bound && !bound.ok) inv.violations.push(`window ${bound.calibrated} calibrated tokens > HIGH ${bound.high} with ${bound.messages} messages after the turn`);
        // Stable prefix: without a compaction the summary must be byte-identical to the previous turn's.
        const summaryNow = summaryOf(mem);
        if (!compacted && this.lastSummary !== undefined && summaryNow !== this.lastSummary) inv.violations.push('summary changed without a compaction');
        this.lastSummary = summaryNow;
        const log: TurnLog = {
            n: this.turns.length + 1, user: text, reply: r.reply, intent: r.intent, ms,
            promptTokens: (asst as any)?.metadata?.promptTokens, compacted, summarized: after,
            window: inv.window, summaryTokens: mem?.tokens, violations: inv.violations, bound,
        };
        this.turns.push(log);
        if (process.env.E2E_VERBOSE === '1') {
            // eslint-disable-next-line no-console
            console.log(`#${log.n} ${compacted ? '[C]' : '   '} sum=${after} win=${log.window} pt=${log.promptTokens} ${ms}ms | ${text.slice(0, 50)} → ${String(r.reply).slice(0, 80)}`);
        }
        return log;
    }
}

// ── Matching / scoring ────────────────────────────────────────────────────────
export type Term = string | RegExp;
export const has = (text: string, t: Term): boolean =>
    typeof t === 'string' ? text.toLowerCase().includes(t.toLowerCase()) : t.test(text);
/** Every group must match; a group matches when any of its alternatives matches. */
export const hasAll = (text: string, groups: Term[][]): boolean => groups.every(g => g.some(t => has(text, t)));

/** Logger calls captured by tests/setup.ts's jest.fn mock, for diagnostics in failure messages. */
export const loggedErrors = (): string[] =>
    [...(loggerUtil.error as jest.Mock).mock.calls, ...(loggerUtil.warn as jest.Mock).mock.calls]
        .map(c => `${c[0]} ${c[1] instanceof Error ? c[1].message : JSON.stringify(c[1] ?? '').slice(0, 300)}`);

export const writeReport = (name: string, data: unknown, md?: string): string => {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const base = path.join(REPORT_DIR, name);
    fs.writeFileSync(`${base}.json`, JSON.stringify(data, null, 2));
    if (md) fs.writeFileSync(`${base}.md`, md);
    return base;
};

export const today = (): string => new Date().toISOString().slice(0, 10);
export const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

// ── Fake express req/res around a real controller handler ───────────────────
export interface Out { status: number; json?: any; body?: Buffer; headers: Record<string, string> }

export const callHandler = (handler: any, req: Record<string, any>): Promise<Out> =>
    new Promise((resolve, reject) => {
        const out: Out = { status: 200, headers: {} };
        const res = {
            status(c: number) { out.status = c; return this; },
            setHeader(k: string, v: string) { out.headers[k.toLowerCase()] = v; },
            json(j: any) { out.json = j; resolve(out); },
            send(b: Buffer) { out.body = b; resolve(out); },
        };
        handler({ query: {}, params: {}, body: {}, ...req }, res, (err: any) => reject(err ?? new Error('next() without error')));
    });

/** Insert raw messages directly (no AI), 1 s apart, oldest first. */
export const seedMessages = async (cid: string, items: { role: 'user' | 'assistant'; content: string }[], start = Date.now() - 3600_000) => {
    const docs = items.map((m, i) => ({
        _id: new Types.ObjectId(), conversationId: new Types.ObjectId(cid), role: m.role, content: m.content,
        intent: m.role === 'assistant' ? 'chatting' : null, metadata: {}, createdAt: new Date(start + i * 1000),
    }));
    await mongoose.connection.collection('messages').insertMany(docs as any[]);
    return docs;
};

export const seedConversation = async (userId: string, extra: Record<string, any> = {}): Promise<string> => {
    const _id = new Types.ObjectId();
    await mongoose.connection.collection('conversations').insertOne({
        _id, userId, title: 'seeded', status: 'active', lastMessageAt: new Date(), messageCount: 0,
        compactedMemory: null, compactedMessageCount: 0, document: null, createdAt: new Date(), updatedAt: new Date(), ...extra,
    } as any);
    return _id.toHexString();
};

export { compactor, memoryStore, contextManager, renderSummary, getContextLimits, calibrate, messageTokens };
