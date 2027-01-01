/** memory.store.ts against the REAL local MongoDB (throwaway database, dropped in afterAll). */
import mongoose, { Types } from 'mongoose';
import Conversation from '../../src/models/conversation.model';
import Message from '../../src/models/message.model';
import { MemoryStore } from '../../src/context/memory.store';
import { applyChanges, emptyMemory } from '../../src/context/summary';
import type { ConversationMemory, DocEvent } from '../../src/context/types';

const DB = `pdf-tools-test-core-store-${process.pid}`;
const store = new MemoryStore();
const T0 = new Date('2026-01-01T00:00:00Z').getTime();

beforeAll(async () => { await mongoose.connect(`mongodb://localhost:27017/${DB}`); });
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
afterEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith('CONTEXT_')) delete process.env[k];
});

const newConv = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const c = await Conversation.create({ userId: 'u1', title: 't' });
    if (Object.keys(extra).length) await Conversation.collection.updateOne({ _id: c._id }, { $set: extra });
    return String(c._id);
};
/** Insert messages with controlled createdAt (ms offsets) and optional explicit _ids. */
const addMsgs = async (cid: string, specs: { t: number; role?: 'user' | 'assistant'; content?: string; _id?: Types.ObjectId }[]) => {
    const docs = specs.map((s, i) => ({
        _id: s._id ?? new Types.ObjectId(),
        conversationId: new Types.ObjectId(cid),
        role: s.role ?? (i % 2 === 0 ? 'user' : 'assistant'),
        content: s.content ?? `msg ${i}`,
        createdAt: new Date(T0 + s.t),
        intent: null,
        metadata: {},
    }));
    await Message.collection.insertMany(docs);
    return docs;
};
const seq = (n: number) => Array.from({ length: n }, (_, i) => ({ t: i * 1000, content: `msg ${i}` }));
const rawMemory = async (cid: string) => (await Conversation.collection.findOne({ _id: new Types.ObjectId(cid) }))?.memory;

describe('MemoryStore.load', () => {
    it('returns null for a missing or invalid conversation id', async () => {
        expect(await store.load(String(new Types.ObjectId()))).toBeNull();
        expect(await store.load('not-an-id')).toBeNull();
    });

    it('no memory, no legacy → emptyMemory, not persisted', async () => {
        const cid = await newConv();
        const r = await store.load(cid);
        expect(r!.memory).toMatchObject({ watermark: null, summarizedCount: 0, tokens: 0 });
        expect(r!.memory.sections.facts).toEqual([]);
        expect(r!.docEvents).toEqual([]);
        expect(await rawMemory(cid)).toBeNull();
    });

    it('conversation created before the new fields existed (no memory / docEvents keys)', async () => {
        const _id = new Types.ObjectId();
        await Conversation.collection.insertOne({ _id, userId: 'u', title: 'old', messageCount: 0 });
        const r = await store.load(String(_id));
        expect(r!.memory.watermark).toBeNull();
        expect(r!.docEvents).toEqual([]);
    });

    it('returns stored memory', async () => {
        const cid = await newConv();
        const m = { ...applyChanges(emptyMemory(), { add: { goal: ['Report'] } }), watermark: 'abc', summarizedCount: 4 };
        expect(await store.casMemory(cid, null, m)).toBe(true);
        const r = await store.load(cid);
        expect(r!.memory.sections.goal).toEqual([{ id: 'g1', text: 'Report' }]);
        expect(r!.memory.watermark).toBe('abc');
        expect(r!.memory.summarizedCount).toBe(4);
        expect(r!.memory.updatedAt).toBeInstanceOf(Date);
    });

    it('migrates a legacy summary once: facts + watermark at message compactedMessageCount-1', async () => {
        const cid = await newConv({ compactedMemory: '- User wants a report\n- Budget 40k', compactedMessageCount: 3 });
        const msgs = await addMsgs(cid, seq(5));
        const r = await store.load(cid);
        expect(r!.memory.sections.facts.map(i => i.text)).toEqual(['User wants a report', 'Budget 40k']);
        expect(r!.memory.watermark).toBe(String(msgs[2]._id));
        expect(r!.memory.summarizedCount).toBe(3);
        expect((await rawMemory(cid)).watermark).toBe(String(msgs[2]._id));
        // the window continues exactly after the migrated part
        const w = await store.getWindow(cid, r!.memory.watermark);
        expect(w.map(m => m.content)).toEqual(['msg 3', 'msg 4']);
        // second load reads the persisted memory (same ids/updatedAt), no re-migration
        const r2 = await store.load(cid);
        expect(r2!.memory.sections).toEqual(r!.memory.sections);
        expect(r2!.memory.updatedAt.getTime()).toBe(r!.memory.updatedAt.getTime());
    });

    it('legacy count beyond the messages → watermark at the last message; count 0 → watermark null', async () => {
        const a = await newConv({ compactedMemory: 'fact', compactedMessageCount: 9 });
        const msgs = await addMsgs(a, seq(4));
        const ra = await store.load(a);
        expect(ra!.memory.watermark).toBe(String(msgs[3]._id));
        expect(ra!.memory.summarizedCount).toBe(4);
        const b = await newConv({ compactedMemory: 'fact', compactedMessageCount: 0 });
        await addMsgs(b, seq(2));
        const rb = await store.load(b);
        expect(rb!.memory.watermark).toBeNull();
        expect(rb!.memory.sections.facts.map(i => i.text)).toEqual(['fact']);
    });

    it('an empty legacy summary is not migrated (its messages stay in the window, nothing lost)', async () => {
        const cid = await newConv({ compactedMemory: '   ', compactedMessageCount: 3 });
        await addMsgs(cid, seq(4));
        const r = await store.load(cid);
        expect(r!.memory.watermark).toBeNull();
        expect((await store.getWindow(cid, null)).length).toBe(4);
    });

    it('migrates even when setLastCall already created a pristine memory', async () => {
        const cid = await newConv({ compactedMemory: '- legacy fact', compactedMessageCount: 2 });
        const msgs = await addMsgs(cid, seq(3));
        await store.setLastCall(cid, { promptTokens: 100, totalEstimate: 80, windowEstimate: 50, at: new Date() });
        const r = await store.load(cid);
        expect(r!.memory.sections.facts.map(i => i.text)).toEqual(['legacy fact']);
        expect(r!.memory.watermark).toBe(String(msgs[1]._id));
        expect(r!.memory.lastCall!.promptTokens).toBe(100);
    });
});

describe('MemoryStore.getWindow', () => {
    it('null watermark → all messages of this conversation, oldest first', async () => {
        const cid = await newConv();
        const other = await newConv();
        await addMsgs(other, seq(3));
        // inserted out of order on purpose
        await addMsgs(cid, [{ t: 3000, content: 'c' }, { t: 1000, content: 'a' }, { t: 2000, content: 'b' }]);
        const w = await store.getWindow(cid, null);
        expect(w.map(m => m.content)).toEqual(['a', 'b', 'c']);
        expect(w[0]).toHaveProperty('_id');
        expect(w[0].createdAt).toBeInstanceOf(Date);
        expect(typeof (w[0] as any).save).toBe('undefined'); // lean
    });

    it('orders equal createdAt by _id and starts strictly after the watermark', async () => {
        const cid = await newConv();
        const ids = [0, 1, 2, 3].map(i => new Types.ObjectId(`65a0000000000000000000a${i}`));
        // same createdAt for four messages, inserted in reverse _id order
        await addMsgs(cid, [
            { t: 0, content: 'first', _id: new Types.ObjectId('65a0000000000000000000ff') },
            { t: 5000, content: 'd', _id: ids[3] },
            { t: 5000, content: 'c', _id: ids[2] },
            { t: 5000, content: 'b', _id: ids[1] },
            { t: 5000, content: 'a', _id: ids[0] },
            { t: 9000, content: 'last', _id: new Types.ObjectId('65a000000000000000000001') },
        ]);
        expect((await store.getWindow(cid, null)).map(m => m.content)).toEqual(['first', 'a', 'b', 'c', 'd', 'last']);
        expect((await store.getWindow(cid, String(ids[1]))).map(m => m.content)).toEqual(['c', 'd', 'last']);
        expect((await store.getWindow(cid, '65a0000000000000000000ff')).map(m => m.content)).toEqual(['a', 'b', 'c', 'd', 'last']);
        expect(await store.getWindow(cid, '65a000000000000000000001')).toEqual([]);
    });

    it('is capped at WINDOW_MAX_MESSAGES + 1 (env override read per call)', async () => {
        const cid = await newConv();
        await addMsgs(cid, seq(10));
        process.env.CONTEXT_WINDOW_MAX_MESSAGES = '5';
        const w = await store.getWindow(cid, null);
        expect(w.map(m => m.content)).toEqual(['msg 0', 'msg 1', 'msg 2', 'msg 3', 'msg 4', 'msg 5']);
        delete process.env.CONTEXT_WINDOW_MAX_MESSAGES;
        expect((await store.getWindow(cid, null)).length).toBe(10);
    });

    it("on overflow, end='newest' returns the newest messages (oldest first); 'oldest' the oldest", async () => {
        const cid = await newConv();
        const msgs = await addMsgs(cid, seq(10));
        process.env.CONTEXT_WINDOW_MAX_MESSAGES = '3';
        try {
            expect((await store.getWindow(cid, null, 'newest')).map(m => m.content)).toEqual(['msg 6', 'msg 7', 'msg 8', 'msg 9']);
            expect((await store.getWindow(cid, null, 'oldest')).map(m => m.content)).toEqual(['msg 0', 'msg 1', 'msg 2', 'msg 3']);
            // after a watermark, still strictly after it
            expect((await store.getWindow(cid, String(msgs[7]._id), 'newest')).map(m => m.content)).toEqual(['msg 8', 'msg 9']);
        } finally {
            delete process.env.CONTEXT_WINDOW_MAX_MESSAGES;
        }
    });

    it('a watermark whose message no longer exists falls back to _id order', async () => {
        const cid = await newConv();
        const msgs = await addMsgs(cid, seq(4));
        const ghost = new Types.ObjectId(); // newer than all inserted ids
        expect(await store.getWindow(cid, String(ghost))).toEqual([]);
        await Message.collection.deleteOne({ _id: msgs[1]._id });
        expect((await store.getWindow(cid, String(msgs[1]._id))).map(m => m.content)).toEqual(['msg 2', 'msg 3']);
    });
});

describe('MemoryStore.casMemory', () => {
    const mem = (wm: string | null, fact: string): ConversationMemory =>
        ({ ...applyChanges(emptyMemory(), { add: { facts: [fact] } }), watermark: wm });

    it('writes only when the stored watermark equals the expected one', async () => {
        const cid = await newConv();
        expect(await store.casMemory(cid, 'w0', mem('w1', 'x'))).toBe(false); // stored is null
        expect(await store.casMemory(cid, null, mem('w1', 'a'))).toBe(true);
        expect(await store.casMemory(cid, null, mem('w2', 'b'))).toBe(false); // lost: stored is w1
        expect(await store.casMemory(cid, 'w1', mem('w2', 'c'))).toBe(true);
        const r = await store.load(cid);
        expect(r!.memory.watermark).toBe('w2');
        expect(r!.memory.sections.facts[0].text).toBe('c');
    });

    it('returns false for a missing conversation', async () => {
        expect(await store.casMemory(String(new Types.ObjectId()), null, mem('w', 'x'))).toBe(false);
    });

    it('stores text literally (no $-field interpretation)', async () => {
        const cid = await newConv();
        const m = mem('w1', '$memory.watermark costs $100 {"$set":1}');
        expect(await store.casMemory(cid, null, m)).toBe(true);
        expect((await store.load(cid))!.memory.sections.facts[0].text).toBe('$memory.watermark costs $100 {"$set":1}');
    });

    it('keeps a newer stored lastCall instead of the stale one in `next`', async () => {
        const cid = await newConv();
        const loaded = (await store.load(cid))!.memory;
        await store.setLastCall(cid, { promptTokens: 777, totalEstimate: 700, windowEstimate: 600, at: new Date() });
        expect(await store.casMemory(cid, loaded.watermark, mem('w1', 'a'))).toBe(true);
        const r = (await store.load(cid))!.memory;
        expect(r.lastCall!.promptTokens).toBe(777);
        expect(r.sections.facts[0].text).toBe('a');
    });
});

describe('MemoryStore.setLastCall', () => {
    it('creates an empty memory with lastCall when none exists', async () => {
        const cid = await newConv();
        const at = new Date('2026-05-05T10:00:00Z');
        await store.setLastCall(cid, { promptTokens: 1200, totalEstimate: 1000, windowEstimate: 800, at });
        const raw = await rawMemory(cid);
        expect(raw.watermark).toBeNull();
        expect(raw.lastCall).toEqual({ promptTokens: 1200, totalEstimate: 1000, windowEstimate: 800, at });
        expect(raw.sections.goal).toEqual([]);
    });

    it('never clobbers sections/watermark (also under concurrency with a compaction write)', async () => {
        const cid = await newConv();
        const m: ConversationMemory = { ...applyChanges(emptyMemory(), { add: { goal: ['G'], facts: ['F'] } }), watermark: 'w1', summarizedCount: 3 };
        await Promise.all([
            store.casMemory(cid, null, m),
            store.setLastCall(cid, { promptTokens: 5, totalEstimate: 5, windowEstimate: 5, at: new Date() }),
        ]);
        await store.setLastCall(cid, { promptTokens: 9, totalEstimate: 6, windowEstimate: 5, at: new Date() });
        const r = (await store.load(cid))!.memory;
        expect(r.watermark).toBe('w1');
        expect(r.summarizedCount).toBe(3);
        expect(r.sections.goal.map(i => i.text)).toEqual(['G']);
        expect(r.lastCall!.promptTokens).toBe(9);
    });

    it('is a no-op for a missing conversation', async () => {
        await expect(store.setLastCall(String(new Types.ObjectId()), { promptTokens: 1, totalEstimate: 1, windowEstimate: 1, at: new Date() })).resolves.toBeUndefined();
    });
});

describe('MemoryStore.appendDocEvent', () => {
    const ev = (o: Partial<DocEvent>): DocEvent => ({ at: new Date(T0), version: 1, author: 'user', kind: 'user_edit', text: 'user edits saved', ...o });
    const events = async (cid: string) => (await store.load(cid))!.docEvents;

    it('appends events newest last', async () => {
        const cid = await newConv();
        await store.appendDocEvent(cid, ev({ kind: 'create', author: 'ai', text: 'created', changed: 7 }));
        await store.appendDocEvent(cid, ev({ kind: 'ai_edit', author: 'ai', version: 2, text: 'shortened', at: new Date(T0 + 1) }));
        const e = await events(cid);
        expect(e.map(x => x.text)).toEqual(['created', 'shortened']);
        expect(e[0]).toEqual({ at: new Date(T0), version: 1, author: 'ai', kind: 'create', text: 'created', changed: 7 });
    });

    it('coalesces a user_edit on the same version within the window', async () => {
        const cid = await newConv();
        process.env.CONTEXT_USER_EDIT_COALESCE_MS = '60000';
        await store.appendDocEvent(cid, ev({ text: 'edit 1', changed: 2 }));
        await store.appendDocEvent(cid, ev({ text: 'edit 2', at: new Date(T0 + 30_000) }));
        await store.appendDocEvent(cid, ev({ text: 'edit 3', at: new Date(T0 + 60_000) }));
        let e = await events(cid);
        expect(e).toHaveLength(1);
        // the event keeps the FIRST save's time (its place in the timeline); the newest save is lastAt
        expect(e[0]).toMatchObject({ text: 'edit 3', at: new Date(T0), lastAt: new Date(T0 + 60_000), version: 1, kind: 'user_edit' });
        // beyond the window → new event
        await store.appendDocEvent(cid, ev({ text: 'later', at: new Date(T0 + 200_000) }));
        // other version → new event
        await store.appendDocEvent(cid, ev({ text: 'v2', version: 2, at: new Date(T0 + 200_001) }));
        // ai_edit is never coalesced, and a user_edit after an ai_edit is new
        await store.appendDocEvent(cid, ev({ text: 'ai', kind: 'ai_edit', author: 'ai', version: 2, at: new Date(T0 + 200_002) }));
        await store.appendDocEvent(cid, ev({ text: 'after ai', version: 2, at: new Date(T0 + 200_003) }));
        e = await events(cid);
        expect(e.map(x => x.text)).toEqual(['edit 3', 'later', 'v2', 'ai', 'after ai']);
    });

    it('keeps only the newest DOC_EVENTS_KEEP', async () => {
        const cid = await newConv();
        process.env.CONTEXT_DOC_EVENTS_KEEP = '3';
        for (let i = 0; i < 6; i++) await store.appendDocEvent(cid, ev({ kind: 'ai_edit', author: 'ai', version: i, text: `e${i}`, at: new Date(T0 + i) }));
        expect((await events(cid)).map(x => x.text)).toEqual(['e3', 'e4', 'e5']);
    });

    it('is atomic under concurrent appends (no lost events)', async () => {
        const cid = await newConv();
        await Promise.all(Array.from({ length: 12 }, (_, i) =>
            store.appendDocEvent(cid, ev({ kind: 'ai_edit', author: 'ai', version: i, text: `c${i}`, at: new Date(T0 + i) }))));
        const e = await events(cid);
        expect(e).toHaveLength(12);
        expect(new Set(e.map(x => x.text)).size).toBe(12);
    });

    it('is a no-op for a missing conversation', async () => {
        await expect(store.appendDocEvent(String(new Types.ObjectId()), ev({}))).resolves.toBeUndefined();
    });
});

describe('MemoryStore.appendDocEvent — one editing session = one event', () => {
    const ev = (o: Partial<DocEvent>): DocEvent => ({ at: new Date(T0), version: 1, author: 'user', kind: 'user_edit', text: 'User edited the document in the editor', ...o });
    it('saves every 50 s for 3 minutes (longer than the 60 s window) stay ONE event: gap measured from the last save', async () => {
        const cid = await newConv();
        process.env.CONTEXT_USER_EDIT_COALESCE_MS = '60000';
        try {
            for (let t = 0; t <= 180_000; t += 50_000) await store.appendDocEvent(cid, ev({ at: new Date(T0 + t) }));
            const e = (await store.load(cid))!.docEvents;
            expect(e).toHaveLength(1);
            expect(e[0].at).toEqual(new Date(T0));
            expect(e[0].lastAt).toEqual(new Date(T0 + 150_000));
        } finally {
            delete process.env.CONTEXT_USER_EDIT_COALESCE_MS;
        }
    });
});
