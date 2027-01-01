/** compactor.ts — REAL local MongoDB + scripted (mocked) Gemini. */
jest.mock('../../src/config/gemini.config', () => ({ generateContent: jest.fn() }));

import mongoose, { Types } from 'mongoose';
import { generateContent } from '../../src/config/gemini.config';
import Conversation from '../../src/models/conversation.model';
import Message from '../../src/models/message.model';
import { Compactor } from '../../src/context/compactor';
import { MemoryStore } from '../../src/context/memory.store';
import { applyChanges, emptyMemory } from '../../src/context/summary';
import { messageTokens } from '../../src/context/tokens';
import type { ConversationMemory } from '../../src/context/types';

const gen = generateContent as jest.MockedFunction<typeof generateContent>;
const DB = `pdf-tools-test-core-compactor-${process.pid}`;
const store = new MemoryStore();
const T0 = new Date('2026-01-01T00:00:00Z').getTime();
const reply = (obj: unknown) => ({ text: typeof obj === 'string' ? obj : JSON.stringify(obj), usageMetadata: {} }) as any;
const promptOf = (callIdx: number): string => (gen.mock.calls[callIdx][0] as any).contents[0].parts[0].text;
const configOf = (callIdx: number): any => (gen.mock.calls[callIdx][0] as any).config;

beforeAll(async () => { await mongoose.connect(`mongodb://localhost:27017/${DB}`); });
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(() => {
    gen.mockReset();
    process.env.CONTEXT_WINDOW_HIGH = '200';
    process.env.CONTEXT_WINDOW_LOW = '100';
    process.env.CONTEXT_MIN_RECENT = '4';
    process.env.CONTEXT_SUMMARY_MAX = '100000';
    process.env.CONTEXT_COMPACT_REPAIR = '0'; // scripted sequences below; repair has its own tests
});
afterEach(() => { for (const k of Object.keys(process.env)) if (k.startsWith('CONTEXT_')) delete process.env[k]; });

const newConv = async (extra: Record<string, unknown> = {}) => {
    const c = await Conversation.create({ userId: 'u1', title: 't' });
    if (Object.keys(extra).length) await Conversation.collection.updateOne({ _id: c._id }, { $set: extra });
    return String(c._id);
};
/** Message i: 30 tokens (104 ASCII chars incl. the label). Pairs share createdAt to exercise the _id tie-break. */
const body = (i: number) => `msg ${i} `.padEnd(104, 'x');
let msgCounter = 0;
const addMsgs = async (cid: string, from: number, count: number) => {
    const docs = Array.from({ length: count }, (_, k) => {
        const i = from + k;
        return {
            _id: new Types.ObjectId(), conversationId: new Types.ObjectId(cid),
            role: i % 2 === 0 ? 'user' : 'assistant', content: body(i),
            createdAt: new Date(T0 + Math.floor(i / 2) * 1000), intent: null, metadata: {}, seq: msgCounter++,
        };
    });
    await Message.collection.insertMany(docs);
    return docs;
};
const allMsgs = async (cid: string) => Message.find({ conversationId: cid }).sort({ createdAt: 1, _id: 1 }).lean();
const rawMemory = async (cid: string) => (await Conversation.collection.findOne({ _id: new Types.ObjectId(cid) }))?.memory;

describe('Compactor.maybeCompact', () => {
    it('skipped: window below WINDOW_HIGH → no AI call, nothing written', async () => {
        const cid = await newConv();
        await addMsgs(cid, 0, 6); // 180 tokens
        const c = new Compactor(store);
        expect(await c.maybeCompact(cid)).toBe('skipped');
        expect(gen).not.toHaveBeenCalled();
        expect(await rawMemory(cid)).toBeNull();
    });

    it('skipped: missing conversation', async () => {
        expect(await new Compactor(store).maybeCompact(String(new Types.ObjectId()))).toBe('skipped');
    });

    it('compacted: one call with the span, anchored merge, watermark moves to the last span message', async () => {
        const cid = await newConv();
        const msgs = await addMsgs(cid, 0, 12); // 360 tokens > 200
        gen.mockResolvedValueOnce(reply({ add: { goal: ['Market report for Acme'], facts: ['Budget 40k'] } }));
        const c = new Compactor(store);
        expect(await c.maybeCompact(cid)).toBe('compacted');
        expect(gen).toHaveBeenCalledTimes(1);
        const cfg = configOf(0);
        expect(cfg.temperature).toBeUndefined();          // Gemini 3: default temperature (no looping)
        expect(cfg.maxOutputTokens).toBe(4096);           // runaway output is cut off
        expect(gen.mock.calls[0][1]).toEqual({ tier: 'light', timeoutMs: 60000 });
        expect(cfg.responseMimeType).toBe('application/json');
        expect(cfg.responseSchema).toBeDefined();
        expect(typeof cfg.systemInstruction).toBe('string');
        expect(cfg.systemInstruction).toMatch(/openItems/);
        const p = promptOf(0);
        expect(p).toContain(`[USER]: ${body(0)}`);
        expect(p).toContain(`[ASSISTANT]: ${body(7)}`);
        expect(p).not.toContain('msg 8 ');
        const m = (await store.load(cid))!.memory;
        expect(m.watermark).toBe(String(msgs[7]._id));
        expect(m.summarizedCount).toBe(8);
        expect(m.sections.goal).toEqual([{ id: 'g1', text: 'Market report for Acme', from: String(msgs[7]._id) }]);
        expect(m.sections.facts[0].text).toBe('Budget 40k');
        expect((await store.getWindow(cid, m.watermark)).map(x => x.content)).toEqual([8, 9, 10, 11].map(body));

        // second compaction sees the current rendered summary and updates by id
        await addMsgs(cid, 12, 8);
        gen.mockResolvedValueOnce(reply({ update: [{ id: 'f1', text: 'Budget 45k (corrected)' }], add: { openItems: ['Confirm deadline'] } }));
        expect(await c.maybeCompact(cid)).toBe('compacted');
        expect(promptOf(1)).toContain('- [f1] Budget 40k');
        expect(promptOf(1)).toContain('- [g1] Market report for Acme');
        expect(promptOf(1)).not.toContain(`[USER]: ${body(6)}`); // already summarized
        const m2 = (await store.load(cid))!.memory;
        expect(m2.sections.facts.map(i => i.text)).toEqual(['Budget 45k (corrected)']);
        expect(m2.sections.goal).toEqual(m.sections.goal); // untouched → identical
        expect(m2.summarizedCount).toBeGreaterThan(8);
    });

    it.each([
        ['not json at all'],
        ['["an", "array"]'],
    ])('failed: model output that is not a JSON object (%s) → nothing written', async (text) => {
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply(text));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('failed');
        expect(await rawMemory(cid)).toBeNull();
    });

    it('failed: empty model text → nothing written', async () => {
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce({ text: undefined } as any);
        expect(await new Compactor(store).maybeCompact(cid)).toBe('failed');
        expect(await rawMemory(cid)).toBeNull();
    });

    it('accepts JSON wrapped in a code fence and an empty change set (watermark still moves)', async () => {
        const cid = await newConv();
        const msgs = await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply('```json\n{}\n```'));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        expect((await store.load(cid))!.memory.watermark).toBe(String(msgs[7]._id));
    });

    it('failed: the AI call throws → old memory kept, window unchanged', async () => {
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        const before = applyChanges(emptyMemory(), { add: { facts: ['keep me'] } });
        expect(await store.casMemory(cid, null, before)).toBe(true);
        gen.mockRejectedValueOnce(new Error('503 high demand'));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('failed');
        const m = (await store.load(cid))!.memory;
        expect(m.watermark).toBeNull();
        expect(m.sections.facts.map(i => i.text)).toEqual(['keep me']);
        expect((await store.getWindow(cid, null)).length).toBe(12);
    });

    it('busy: a concurrent call for the same conversation returns immediately; waitIdle waits', async () => {
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        let release!: (v: any) => void;
        gen.mockImplementationOnce(() => new Promise(r => { release = r; }));
        const c = new Compactor(store);
        const first = c.maybeCompact(cid);
        expect(await c.maybeCompact(cid)).toBe('busy');
        let idle = false;
        const idleP = c.waitIdle(cid).then(() => { idle = true; });
        // wait until the AI call is in flight
        for (let i = 0; i < 100 && !release; i++) await new Promise(r => setTimeout(r, 10));
        expect(idle).toBe(false);
        release(reply({ add: { facts: ['x'] } }));
        expect(await first).toBe('compacted');
        await idleP;
        expect(idle).toBe(true);
        expect(gen).toHaveBeenCalledTimes(1);
        // other conversations are not blocked by it
        await c.waitIdle(String(new Types.ObjectId()));
    });

    it('busy: CAS lost to another writer → their memory stays', async () => {
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        const theirs: ConversationMemory = { ...applyChanges(emptyMemory(), { add: { facts: ['theirs'] } }), watermark: 'other-writer', summarizedCount: 2 };
        gen.mockImplementationOnce(async () => {
            await store.casMemory(cid, null, theirs);
            return reply({ add: { facts: ['mine'] } });
        });
        expect(await new Compactor(store).maybeCompact(cid)).toBe('busy');
        const m = (await store.load(cid))!.memory;
        expect(m.watermark).toBe('other-writer');
        expect(m.sections.facts.map(i => i.text)).toEqual(['theirs']);
    });

    it('two Compactor instances racing: exactly one wins, no message lost', async () => {
        const cid = await newConv();
        const msgs = await addMsgs(cid, 0, 12);
        gen.mockImplementation(async () => { await new Promise(r => setTimeout(r, 20)); return reply({ add: { facts: ['f'] } }); });
        const results = await Promise.all([new Compactor(store).maybeCompact(cid), new Compactor(store).maybeCompact(cid)]);
        expect(results.sort()).toEqual(['busy', 'compacted']);
        const m = (await store.load(cid))!.memory;
        expect(m.watermark).toBe(String(msgs[7]._id));
        expect(m.summarizedCount).toBe(8);
    });

    it('consolidate: summary above SUMMARY_MAX → second call replaces sections, surviving ids kept, merged get new ids', async () => {
        process.env.CONTEXT_SUMMARY_MAX = '30';
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply({
            add: {
                facts: ['Client is Acme Corporation based in Berlin', 'Acme is in Berlin', 'Budget is 40k euros', 'Deadline is end of May'],
                preferences: ['Formal tone throughout the whole document'],
            },
        }));
        gen.mockResolvedValueOnce(reply({
            goal: [],
            preferences: [{ id: 'p1', text: 'Formal tone' }],
            decisions: [],
            openItems: [],
            facts: [
                { id: '', text: 'Client: Acme, Berlin' },          // merged f1+f2 → new id
                { id: 'f3', text: 'Budget 40k EUR' },                // survives → keeps id
                { id: 'f4', text: 'Deadline end of May' },
                { id: 'f3', text: 'duplicate id reuse attempt' },    // id already used → new id
                { id: 'zz', text: 'bogus id' },                      // unknown id → new id
            ],
        }));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        expect(gen).toHaveBeenCalledTimes(2);
        expect(configOf(1).responseSchema).toBeDefined();
        expect(promptOf(1)).toContain('[f1] Client is Acme Corporation based in Berlin');
        const m = (await store.load(cid))!.memory;
        expect(m.sections.preferences).toEqual([expect.objectContaining({ id: 'p1', text: 'Formal tone' })]);
        expect(m.sections.facts.map(i => [i.id, i.text])).toEqual([
            ['f5', 'Client: Acme, Berlin'], ['f3', 'Budget 40k EUR'], ['f4', 'Deadline end of May'],
            ['f6', 'duplicate id reuse attempt'], ['f7', 'bogus id'],
        ]);
        expect(m.nextId.facts).toBe(8);
        expect(m.summarizedCount).toBe(8);
    });

    it('consolidate failure keeps the merged (unconsolidated) result — compaction still progresses', async () => {
        process.env.CONTEXT_SUMMARY_MAX = '5';
        const cid = await newConv();
        const msgs = await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['A long fact that is over the tiny budget'] } }));
        gen.mockResolvedValueOnce(reply('garbage'));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        const m = (await store.load(cid))!.memory;
        expect(m.watermark).toBe(String(msgs[7]._id));
        expect(m.sections.facts.map(i => i.text)).toEqual(['A long fact that is over the tiny budget']);
    });

    it('consolidate that would drop everything is rejected', async () => {
        process.env.CONTEXT_SUMMARY_MAX = '5';
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['Keep this fact please'] } }));
        gen.mockResolvedValueOnce(reply({ goal: [], preferences: [], decisions: [], openItems: [], facts: [] }));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        expect((await store.load(cid))!.memory.sections.facts.map(i => i.text)).toEqual(['Keep this fact please']);
    });

    it('works on a migrated legacy conversation (continues after the legacy watermark)', async () => {
        const cid = await newConv({ compactedMemory: '- legacy fact', compactedMessageCount: 2 });
        const msgs = await addMsgs(cid, 0, 14);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['new fact'] } }));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        expect(promptOf(0)).toContain('[f1] legacy fact');
        expect(promptOf(0)).not.toContain(`[USER]: ${body(0)}`);
        expect(promptOf(0)).toContain(`[USER]: ${body(2)}`);
        const m = (await store.load(cid))!.memory;
        expect(m.sections.facts.map(i => i.text)).toEqual(['legacy fact', 'new fact']);
        expect(m.summarizedCount).toBe(2 + (msgs.length - 2 - 4));
    });
});

describe('Compactor — long scripted conversation: no message is ever lost', () => {
    it('60 turns, compaction after every turn, some AI failures: covered ∪ window = all messages, in order', async () => {
        const cid = await newConv();
        const HIGH = 200, MIN_RECENT = 4;
        let call = 0;
        // Scripted model: one fact per user message it is shown; fails every 4th call.
        gen.mockImplementation(async (req: any) => {
            call++;
            if (call % 4 === 0) throw new Error('simulated outage');
            const text: string = req.contents[0].parts[0].text;
            const users = [...text.matchAll(/\[USER\]: msg (\d+) /g)].map(m => `user said ${m[1]}`);
            return reply({ add: { facts: users } });
        });
        const c = new Compactor(store);
        const results: string[] = [];
        for (let turn = 0; turn < 60; turn++) {
            await addMsgs(cid, turn * 2, 2);
            results.push(await c.maybeCompact(cid));
            await c.waitIdle(cid);

            const all = await allMsgs(cid);
            const m = (await store.load(cid))!.memory;
            const window = await store.getWindow(cid, m.watermark);
            const wIdx = m.watermark ? all.findIndex(x => String(x._id) === m.watermark) : -1;
            expect(m.watermark === null || wIdx >= 0).toBe(true);
            const covered = all.slice(0, wIdx + 1);
            // every message is either covered by the watermark or in the window, exactly once, in order
            expect(covered.length).toBe(m.summarizedCount);
            expect([...covered, ...window].map(x => String(x._id))).toEqual(all.map(x => String(x._id)));
            // after a successful turn the window is within budget, and never below MIN_RECENT
            const wt = window.reduce((s, x) => s + messageTokens(x), 0);
            if (results[turn] === 'compacted') expect(wt).toBeLessThanOrEqual(HIGH);
            expect(window.length).toBeGreaterThanOrEqual(Math.min(MIN_RECENT, all.length));
            // every summarized user message left a fact behind (anchored merge never drops)
            const facts = new Set(m.sections.facts.map(f => f.text));
            for (const x of covered) if (x.role === 'user') expect(facts.has(`user said ${/msg (\d+)/.exec(x.content)![1]}`)).toBe(true);
            // ids unique
            const ids = m.sections.facts.map(f => f.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
        expect(results.filter(r => r === 'compacted').length).toBeGreaterThanOrEqual(10);
        expect(results.filter(r => r === 'failed').length).toBeGreaterThanOrEqual(2);
        // final: window within budget once a compaction succeeds again
        gen.mockImplementation(async () => reply({}));
        await c.maybeCompact(cid);
        const m = (await store.load(cid))!.memory;
        const w = await store.getWindow(cid, m.watermark);
        expect(w.reduce((s, x) => s + messageTokens(x), 0)).toBeLessThanOrEqual(HIGH);
    });
});

describe('Compactor — fixes 2027-01-01', () => {
    /** User messages with real specifics (no numbered filler), assistant replies short. */
    const addTalk = async (cid: string, texts: string[], startSec = 0) => {
        const docs = texts.map((content, i) => ({
            _id: new Types.ObjectId(), conversationId: new Types.ObjectId(cid),
            role: i % 2 === 0 ? 'user' : 'assistant', content: content.padEnd(104, ' '),
            createdAt: new Date(T0 + (startSec + i) * 1000), intent: null, metadata: {},
        }));
        await Message.collection.insertMany(docs);
        return docs;
    };
    const TALK = [
        'The budget is 40k EUR and my supervisor is Prof. Lindqvist.', 'Noted.',
        'The deadline is 28 March 2027.', 'OK.',
        'Use APA 7 for references.', 'Sure.',
        'Tone should be formal.', 'Understood.',
        'Filler one', 'ok', 'Filler two', 'ok',
    ];

    it('lenient parse: malformed entries are dropped, valid ones kept (one bad item does not waste the fold)', async () => {
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['Budget 40k', 7, null], goal: 'not-an-array' }, update: [{ id: 'x' }, 5], remove: [1, 'zz'] }));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        const m = (await store.load(cid))!.memory;
        expect(m.sections.facts.map(i => i.text)).toEqual(['Budget 40k']);
        expect(m.sections.goal).toEqual([]);
    });

    it('repair: specifics the fold lost go to ONE repair call; its changes are applied', async () => {
        process.env.CONTEXT_COMPACT_REPAIR = '1';
        const cid = await newConv();
        await addTalk(cid, TALK);
        gen.mockResolvedValueOnce(reply({ add: { preferences: ['Formal tone'], facts: ['Citation style: APA 7'] } }));   // lost budget, supervisor, deadline
        gen.mockResolvedValueOnce(reply({ add: { facts: ['Budget: 40k EUR', 'Supervisor: Prof. Lindqvist', 'Deadline: 28 March 2027'] }, update: [], remove: [] }));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        expect(gen).toHaveBeenCalledTimes(2);
        const repairPrompt = promptOf(1);
        expect(repairPrompt).toMatch(/SPECIFICS NOT IN THE SUMMARY:[\s\S]*40k[\s\S]*Prof\. Lindqvist[\s\S]*28 March/);
        expect(repairPrompt).not.toMatch(/SPECIFICS NOT IN THE SUMMARY:[\s\S]*- APA 7/);   // already kept
        const facts = (await store.load(cid))!.memory.sections.facts.map(i => i.text);
        expect(facts).toEqual(expect.arrayContaining(['Budget: 40k EUR', 'Supervisor: Prof. Lindqvist', 'Deadline: 28 March 2027', 'Citation style: APA 7']));
    });

    it('repair: not called when the fold kept every specific', async () => {
        process.env.CONTEXT_COMPACT_REPAIR = '1';
        const cid = await newConv();
        await addTalk(cid, TALK);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['Budget 40k EUR', 'Supervisor Prof. Lindqvist', 'Deadline 28 March 2027', 'APA 7'] } }));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        expect(gen).toHaveBeenCalledTimes(1);
    });

    it('repair failure keeps the fold (compacted, watermark moves)', async () => {
        process.env.CONTEXT_COMPACT_REPAIR = '1';
        const cid = await newConv();
        await addTalk(cid, TALK);
        gen.mockResolvedValueOnce(reply({ add: { preferences: ['Formal tone'] } }));
        gen.mockRejectedValueOnce(new Error('429'));
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        const m = (await store.load(cid))!.memory;
        expect(m.sections.preferences.map(i => i.text)).toEqual(['Formal tone']);
        expect(m.watermark).not.toBeNull();
    });

    it('document events of the folded range are added to facts by code, each once (eventsUntil)', async () => {
        const cid = await newConv();
        const msgs = await addMsgs(cid, 0, 12);
        const at = (ms: number) => new Date(T0 + ms);
        await Conversation.collection.updateOne({ _id: new Types.ObjectId(cid) }, { $set: { docEvents: [
            { at: at(500), version: 1, author: 'ai', kind: 'create', text: 'Created "Report" (9 sections)' },
            { at: at(2500), version: 2, author: 'ai', kind: 'ai_edit', text: 'Removed the budget table', changed: 1 },
            { at: at(60_000), version: 3, author: 'user', kind: 'user_edit', text: 'User edited the document in the editor' }, // after the span
        ] } });
        gen.mockResolvedValue(reply({}));
        const c = new Compactor(store);
        expect(await c.maybeCompact(cid)).toBe('compacted');
        let m = (await store.load(cid))!.memory;
        expect(m.sections.facts.map(i => i.text)).toEqual(['Document v1 created: Created "Report" (9 sections)', 'Document v2 AI edit: Removed the budget table']);
        expect(m.eventsUntil).toBe(at(2500).toISOString());
        // next fold covers the rest: the v3 event (after the span end) is folded then, v1/v2 are not repeated
        await addMsgs(cid, 12, 200);
        expect(await c.maybeCompact(cid)).toBe('compacted');
        m = (await store.load(cid))!.memory;
        expect(m.sections.facts.map(i => i.text)).toEqual([
            'Document v1 created: Created "Report" (9 sections)', 'Document v2 AI edit: Removed the budget table',
            'Document v3 user edit: User edited the document in the editor',
        ]);
        expect(msgs.length).toBe(12);
    });

    it('backoff: after 2 consecutive failures the next attempt waits (skipped, no AI call); success resets', async () => {
        process.env.CONTEXT_COMPACT_BACKOFF_MS = '60000';
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        const c = new Compactor(store);
        gen.mockResolvedValueOnce(reply('bad')).mockResolvedValueOnce(reply('bad'));
        expect(await c.maybeCompact(cid)).toBe('failed');
        expect(await c.maybeCompact(cid)).toBe('failed');          // first failure retries right away
        expect(await c.maybeCompact(cid)).toBe('skipped');         // second failure → wait 60 s
        expect(gen).toHaveBeenCalledTimes(2);
        process.env.CONTEXT_COMPACT_BACKOFF_MS = '0';
        // the stored retry time is in the past once the wait ends; simulate by a fresh wait of 0
        (c as any).failures.set(cid, { count: 2, retryAt: Date.now() - 1 });
        gen.mockResolvedValueOnce(reply({ add: { facts: ['ok'] } }));
        expect(await c.maybeCompact(cid)).toBe('compacted');
        expect((c as any).failures.has(cid)).toBe(false);
    });

    it('consolidate: a rejected attempt sets a floor; no retry until the summary grows 20 % past it', async () => {
        process.env.CONTEXT_SUMMARY_MAX = '5';
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        const c = new Compactor(store);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['A fact that is over the tiny budget'] } }));
        gen.mockResolvedValueOnce(reply('garbage'));                                 // consolidate rejected
        expect(await c.maybeCompact(cid)).toBe('compacted');
        const m = (await store.load(cid))!.memory;
        expect(m.consolidateFloor).toBe(m.tokens);
        await addMsgs(cid, 12, 8);
        gen.mockResolvedValueOnce(reply({}));                                        // no growth → no consolidate call
        expect(await c.maybeCompact(cid)).toBe('compacted');
        expect(gen).toHaveBeenCalledTimes(3);
    });

    it('consolidate: rejected when it drops a number/date; allowed to shorten names', async () => {
        process.env.CONTEXT_SUMMARY_MAX = '20';
        const cid = await newConv();
        await addMsgs(cid, 0, 12);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['Client is Acme Corporation based in Berlin', 'Budget is 45,000 EUR', 'Deadline 28 March 2027'] } }));
        gen.mockResolvedValueOnce(reply({ goal: [], preferences: [], decisions: [], openItems: [], facts: [{ id: '', text: 'Client Acme, budget 45,000 EUR' }] })); // lost the date
        expect(await new Compactor(store).maybeCompact(cid)).toBe('compacted');
        let m = (await store.load(cid))!.memory;
        expect(m.sections.facts).toHaveLength(3);                                   // rejected → kept
        const cid2 = await newConv();
        await addMsgs(cid2, 0, 12);
        gen.mockResolvedValueOnce(reply({ add: { facts: ['Client is Acme Corporation based in Berlin', 'Budget is 45,000 EUR', 'Deadline 28 March 2027'] } }));
        gen.mockResolvedValueOnce(reply({ goal: [], preferences: [], decisions: [], openItems: [], facts: [{ id: '', text: 'Acme, Berlin; 45,000 EUR; due 28 March 2027' }] }));
        expect(await new Compactor(store).maybeCompact(cid2)).toBe('compacted');
        m = (await store.load(cid2))!.memory;
        expect(m.sections.facts.map(i => i.text)).toEqual(['Acme, Berlin; 45,000 EUR; due 28 March 2027']);
    });
});
