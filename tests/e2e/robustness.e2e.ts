/**
 * E2E robustness, real MongoDB + real Gemini:
 *   (f) legacy migration: old compactedMemory string + compactedMessageCount → memory on first load; nothing lost
 *   (g) concurrent compaction: two maybeCompact at once → one 'compacted', one 'busy'; messages intact
 *   (h) Gemini failure during compaction → 'failed', memory unchanged, chat still works, next compaction succeeds
 */
import mongoose, { Types } from 'mongoose';
import {
    connectDb, dropDb, meter, ChatDriver, checkInvariant, memoryStore, compactor, contextManager, summaryOf,
    seedConversation, seedMessages, allMessages, hex, contentsText, getContextLimits, windowBound, stableMemory, loggedErrors, writeReport, stamp,
} from './harness';
import { env } from '../../src/config/env.config';

const USER = 'e2e-user-robust';
const t0 = Date.now();
const results: Record<string, unknown> = {};

/** A realistic planning chat, long enough (≈150 tokens/message) to exceed the small WINDOW_HIGH. */
const planningChat = (topic: string, n: number) => {
    const out: { role: 'user' | 'assistant'; content: string }[] = [];
    const asks = [
        `For the ${topic} we should open with a short welcome from the head teacher, Mrs. Abernathy, and keep it under 120 words.`,
        `Next, the ${topic} needs a section on the spring sports day on May 17, including the relay results and a thank-you to the parent volunteers.`,
        `Add a short piece about the new library corner; the books were donated by the local bakery Crumb & Co., please mention them by name.`,
        `The lunch menu change starts in June: vegetarian option every Wednesday. Put it in a small highlighted box.`,
        `For the photos section, only use pictures where parents signed the consent form, and add captions in a friendly tone.`,
        `Remind families that the parent-teacher evening is on June 5 from 16:00 to 19:00 in the main hall.`,
        `The year 6 trip to the science museum needs a paragraph with the cost (18 GBP) and the payment deadline.`,
        `End with a short note about the summer reading challenge and the prize for the class that reads the most books.`,
    ];
    for (let i = 0; i < n; i++) {
        const a = asks[i % asks.length];
        out.push({ role: 'user', content: `${a} Also keep in mind the overall layout: two columns, school colours green and white, and a friendly but clear voice for parents. (note ${i + 1})` });
        out.push({ role: 'assistant', content: `Understood. I will plan that part of the ${topic}: ${a.toLowerCase()} I suggest a heading, two or three short sentences, and, where it helps, a bullet list so parents can scan it quickly. It fits the two-column green and white layout we agreed on, and I will keep the voice friendly and clear. Shall I also draft a one-line teaser for the front page? (reply ${i + 1})` });
    }
    return out;
};

beforeAll(async () => {
    await connectDb();
    meter.install();
});

afterAll(async () => {
    const report = { scenario: 'robustness', wallMs: Date.now() - t0, gemini: meter.summary(), calls: meter.calls, byScenario: { f: meter.summary('legacy'), g: meter.summary('concurrent'), h: meter.summary('failure') }, results };
    const file = writeReport(`e2e-robustness-${stamp()}`, report);
    // eslint-disable-next-line no-console
    console.log(`[e2e robustness] wall=${Math.round(report.wallMs / 1000)}s gemini=${JSON.stringify(report.byScenario)} report=${file}.json`);
    if (loggedErrors().length) console.log(`[e2e robustness] logged warn/error:\n${loggedErrors().slice(0, 30).join('\n')}`);
    await dropDb();
});

describe('(f) legacy migration', () => {
    beforeAll(() => { meter.scenario = 'legacy'; });

    it('old compactedMemory + compactedMessageCount → memory; watermark = last compacted message; nothing lost', async () => {
        const legacy = '- User is writing a grant proposal for the client Zephyr Labs.\n- Budget is 12k USD.\n- Use Chicago citation style.\n- User approved a 5-section outline.';
        const cid = await seedConversation(USER, { compactedMemory: legacy, compactedMessageCount: 4, messageCount: 8 });
        const msgs = await seedMessages(cid, [
            { role: 'user', content: 'Hi, grant proposal for Zephyr Labs please.' },
            { role: 'assistant', content: 'Sure, what is the budget?' },
            { role: 'user', content: 'Budget 12k USD, Chicago style.' },
            { role: 'assistant', content: 'Noted. Here is a 5-section outline.' },
            { role: 'user', content: 'Looks good. Can we add a timeline section after methods?' },
            { role: 'assistant', content: 'Yes, I added a Timeline section after Methods.' },
            { role: 'user', content: 'Also the PI is Dr. Hana Ito.' },
            { role: 'assistant', content: 'Got it, Dr. Hana Ito is the principal investigator.' },
        ]);
        const state = await memoryStore.load(cid);
        expect(state).not.toBeNull();
        const mem = state!.memory;
        expect(mem.schemaVersion).toBe(1);
        expect(mem.watermark).toBe(hex(msgs[3]._id));
        expect(mem.summarizedCount).toBe(4);
        const summary = summaryOf(mem);
        expect(summary).toMatch(/Zephyr Labs/);
        expect(summary).toMatch(/12k USD/);
        expect(summary).toMatch(/Chicago/);
        const win = await memoryStore.getWindow(cid, mem.watermark);
        expect(win.map(m => hex(m._id))).toEqual(msgs.slice(4).map(m => hex(m._id)));
        expect((await checkInvariant(cid)).violations).toEqual([]);
        // Migration is idempotent: a second load gives the same memory.
        const again = (await memoryStore.load(cid))!.memory;
        expect({ ...again, updatedAt: null }).toEqual({ ...mem, updatedAt: null });
        // Persisted on the conversation (raw document), old fields untouched (restorable).
        const raw: any = await mongoose.connection.collection('conversations').findOne({ _id: new Types.ObjectId(cid) });
        results.legacyPersisted = !!raw.memory;
        expect(raw.compactedMemory).toBe(legacy);

        // The migrated conversation still works end to end with the real chat.
        const d = new ChatDriver(USER);
        d.conversationId = cid;
        const t = await d.say('Remind me: who is the client and which citation style do we use?');
        results.legacyAnswer = t.reply;
        expect(t.reply).toMatch(/Zephyr/i);
        expect(t.reply).toMatch(/Chicago/i);
        expect(t.violations).toEqual([]);
    });

    it('compactedMessageCount larger than the stored messages → no crash, nothing lost', async () => {
        const cid = await seedConversation(USER, { compactedMemory: '- Topic: bike-sharing report.', compactedMessageCount: 10 });
        const msgs = await seedMessages(cid, planningChat('report', 2));
        const state = await memoryStore.load(cid);
        expect(state).not.toBeNull();
        // The legacy count says everything is summarized: watermark = last message, empty window. MIN_RECENT is a
        // compaction rule and is not applied to migrated legacy state (observation recorded in results).
        const inv = await checkInvariant(cid, { minRecent: false });
        results.legacyPastEnd = { watermark: inv.watermark, summarized: inv.summarized, window: inv.window, messages: msgs.length };
        expect(inv.violations).toEqual([]);
        expect(inv.summarized + inv.window).toBe(msgs.length);
        expect(summaryOf(state!.memory)).toMatch(/bike-sharing/);
    });

    it('no legacy summary (count 0, memory null) → watermark null, every message in the window', async () => {
        const cid = await seedConversation(USER, { compactedMemory: null, compactedMessageCount: 0 });
        const msgs = await seedMessages(cid, planningChat('flyer', 2));
        const state = await memoryStore.load(cid);
        const wm = state?.memory.watermark ?? null;
        expect(wm).toBeNull();
        expect((await memoryStore.getWindow(cid, null)).length).toBe(msgs.length);
        expect((await checkInvariant(cid)).violations).toEqual([]);
    });

    it('legacy count with an EMPTY summary string: the counted messages are not dropped silently', async () => {
        // The old code could leave compactedMessageCount > 0 with compactedMemory ''/null only by a bug;
        // either the messages stay in the window, or the summary covers them — never neither.
        const cid = await seedConversation(USER, { compactedMemory: '', compactedMessageCount: 2 });
        await seedMessages(cid, planningChat('poster', 2));
        const state = await memoryStore.load(cid);
        const inv = await checkInvariant(cid);
        results.emptyLegacy = { watermark: state?.memory.watermark ?? null, summarized: inv.summarized, summary: summaryOf(state?.memory ?? null) };
        expect(inv.violations).toEqual([]);
        if (inv.summarized > 0) expect(summaryOf(state!.memory).trim().length).toBeGreaterThan(0);
    });
});

describe('(g) concurrent compaction', () => {
    beforeAll(() => { meter.scenario = 'concurrent'; });

    it('two maybeCompact at once → one compacted, one busy; messages intact; then skipped', async () => {
        const cid = await seedConversation(USER);
        const seeded = await seedMessages(cid, planningChat('school newsletter', 10));   // 20 messages
        const before = (await allMessages(cid)).length;
        const r = await Promise.all([compactor.maybeCompact(cid), compactor.maybeCompact(cid)]);
        await compactor.waitIdle(cid);
        results.concurrent = r;
        expect([...r].sort()).toEqual(['busy', 'compacted']);
        expect((await allMessages(cid)).length).toBe(before);
        const inv = await checkInvariant(cid);
        expect(inv.violations).toEqual([]);
        expect(inv.summarized).toBeGreaterThan(0);
        expect(inv.window).toBeLessThan(seeded.length);
        const mem = (await memoryStore.load(cid))!.memory;
        expect(summaryOf(mem)).toMatch(/newsletter/i);
        expect(summaryOf(mem)).toMatch(/Abernathy|Crumb|May 17|June 5/i);
        // Hysteresis: after compacting, the window is at most LOW (or MIN_RECENT messages).
        const b = await windowBound(cid);
        results.afterCompact = b;
        // remaining window ≤ LOW, allowing one message of slack for the user-first boundary rule
        expect(b.calibrated <= b.low + 400 || b.messages <= getContextLimits().MIN_RECENT).toBe(true);
        // Nothing left to do now.
        expect(await compactor.maybeCompact(cid)).toBe('skipped');
        // Ids are never reused across sections.
        const ids = Object.values(mem.sections).flat().map(i => i.id);
        expect(new Set(ids).size).toBe(ids.length);
    });
});

describe('(h) Gemini failure during compaction', () => {
    beforeAll(() => { meter.scenario = 'failure'; });

    it("bad model → 'failed', memory + messages unchanged; chat still works; next compaction succeeds", async () => {
        const cid = await seedConversation(USER);
        await seedMessages(cid, planningChat('newsletter', 10));
        const before = await memoryStore.load(cid);
        const msgsBefore = (await allMessages(cid)).map(m => hex(m._id));
        const model = env.GEMINI_MODEL;
        let r: string;
        try {
            env.GEMINI_MODEL = 'gemini-model-that-does-not-exist-e2e';
            r = await compactor.maybeCompact(cid);
            await compactor.waitIdle(cid);
        } finally {
            env.GEMINI_MODEL = model;
        }
        results.failure = r;
        expect(r).toBe('failed');
        const after = await memoryStore.load(cid);
        expect(stableMemory(after?.memory)).toEqual(stableMemory(before?.memory));
        expect((await allMessages(cid)).map(m => hex(m._id))).toEqual(msgsBefore);
        expect((await checkInvariant(cid)).violations).toEqual([]);
        expect(meter.calls.some(c => c.scenario === 'failure' && !c.ok)).toBe(true);

        // Chat still works (full window is sent), and the background compaction after it now succeeds.
        const d = new ChatDriver(USER);
        d.conversationId = cid;
        const t = await d.say('Who writes the welcome message, and when is the parent-teacher evening?');
        results.failureChat = t.reply;
        expect(t.reply).toMatch(/Abernathy/i);
        expect(t.reply).toMatch(/June 5|5 June|5th/i);
        expect(t.compacted).toBe(true);
        expect(t.violations).toEqual([]);
        const built = await contextManager.build(cid, 'chat', { systemInstruction: 'E2E-SYS' });
        expect(contentsText(built.contents)).toMatch(/Abernathy/);
    });
});
