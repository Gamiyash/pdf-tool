/**
 * ContextManager.build / afterChatCall / recordDocEvent / renderAsText and headingOutline.
 * The memory core (tokens, summary, memory.store, compactor) and the repositories are mocked.
 */
import { Types } from 'mongoose';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildDocx } from '../helpers/roundtrip';
import { normalizeDocx } from '../../src/services/docx-engine.service';
import type { ConversationMemory, DocEvent, WindowMessage, MemorySections } from '../../src/context/types';

const emptySections = (): MemorySections => ({ goal: [], preferences: [], decisions: [], openItems: [], facts: [] });
const mkMemory = (over: Partial<ConversationMemory> = {}): ConversationMemory => ({
    schemaVersion: 1, sections: emptySections(), watermark: null, summarizedCount: 0,
    nextId: { goal: 1, preferences: 1, decisions: 1, openItems: 1, facts: 1 }, tokens: 0, updatedAt: new Date(), ...over,
});

const state: {
    loaded: { memory: ConversationMemory; docEvents: DocEvent[] } | null;
    window: WindowMessage[];
    conv: any;
    row: any;
} = { loaded: null, window: [], conv: null, row: null };

const store = {
    load: jest.fn(async () => state.loaded),
    getWindow: jest.fn(async () => state.window),
    setLastCall: jest.fn(async () => undefined),
    appendDocEvent: jest.fn(async () => undefined),
};
const compactorMock = { maybeCompact: jest.fn(async () => 'skipped'), waitIdle: jest.fn(async () => undefined) };
const convRepo = { findById: jest.fn(async () => state.conv) };
const versionRepo = { getVersion: jest.fn(async () => state.row) };

jest.mock('../../src/context/tokens', () => ({
    estimateTokens: (t: string) => Math.ceil((t ?? '').length / 4),
    messageTokens: (m: any) => Math.ceil((m.content ?? '').length / 4) + 4,
    calibrate: (e: number) => e,
}), { virtual: true });
jest.mock('../../src/context/summary', () => ({
    emptyMemory: () => mkMemoryForMock(),
    renderSummary: (s: any) => Object.entries(s).filter(([, v]: any) => v.length)
        .map(([k, v]: any) => `${k}:\n${v.map((i: any) => `- [${i.id}] ${i.text}`).join('\n')}`).join('\n'),
}), { virtual: true });
jest.mock('../../src/context/memory.store', () => ({ memoryStore: store }), { virtual: true });
jest.mock('../../src/context/compactor', () => ({ compactor: compactorMock }), { virtual: true });
jest.mock('../../src/repositories/conversation.repository', () => ({ ConversationRepository: jest.fn(() => convRepo) }));
jest.mock('../../src/repositories/document-version.repository', () => ({
    ...jest.requireActual('../../src/repositories/document-version.repository'),
    DocumentVersionRepository: jest.fn(() => versionRepo),
}));

// hoisted jest.mock factories cannot close over consts defined later; use a function declaration
function mkMemoryForMock(): ConversationMemory {
    return {
        schemaVersion: 1, sections: { goal: [], preferences: [], decisions: [], openItems: [], facts: [] }, watermark: null,
        summarizedCount: 0, nextId: { goal: 1, preferences: 1, decisions: 1, openItems: 1, facts: 1 }, tokens: 0, updatedAt: new Date(),
    };
}

import { ContextManager, contextManager, BRIEF_TAG, STATE_TAG, EVENT_TAG } from '../../src/context/context-manager';
import { headingOutline, outlineFromXml, clearOutlineMemo, outlineMemoSize } from '../../src/context/doc-outline';
import { loggerUtil } from '../../src/utils/logger.util';

const CID = '6b33d59fa7672ba936d5e30b';
const SYS = 'STATIC SYSTEM PROMPT';
const T0 = Date.UTC(2026, 11, 30, 10, 0, 0);
const at = (sec: number) => new Date(T0 + sec * 1000);
let n = 0;
const msg = (role: 'user' | 'assistant', content: string, sec: number): WindowMessage => ({
    _id: Types.ObjectId.createFromTime(Math.floor(at(sec).getTime() / 1000)), role, content, createdAt: at(sec),
});
const ev = (version: number, kind: DocEvent['kind'], text: string, sec: number, changed?: number): DocEvent => ({
    at: at(sec), version, author: kind === 'user_edit' ? 'user' : 'ai', kind, text, ...(changed !== undefined ? { changed } : {}),
});
const texts = (c: any) => c.parts.map((p: any) => p.text);
const allText = (contents: any[]) => contents.flatMap(texts).join('\n');
const build = (newUserMessage?: string, purpose: any = 'chat') => contextManager.build(CID, purpose, { systemInstruction: SYS, newUserMessage });

let sampleDocx: Buffer;
beforeAll(async () => { sampleDocx = normalizeDocx(await buildDocx(makeSampleStructure())); });

beforeEach(() => {
    jest.clearAllMocks();
    state.loaded = null; state.window = []; state.conv = null; state.row = null; n = 0;
    store.getWindow.mockImplementation(async () => state.window);
    compactorMock.maybeCompact.mockImplementation(async () => 'skipped');
    clearOutlineMemo();
});

const withDoc = (version = 1, structure: any = makeSampleStructure()) => {
    state.conv = { _id: CID, document: { currentVersion: version, versions: [{ version, structure, fileName: structure.fileName, prompt: 'p', createdAt: new Date() }] } };
};

describe('build: content order and roles', () => {
    it('empty conversation: one user content holding only the document state, then the new message as a second part', async () => {
        const ctx = await build('Hello');
        expect(ctx.contents).toHaveLength(1);
        expect(ctx.contents[0].role).toBe('user');
        const [first, second] = texts(ctx.contents[0]);
        expect(first.startsWith(STATE_TAG)).toBe(true);
        expect(first).toContain('No document has been generated yet');
        expect(first).not.toContain(BRIEF_TAG);                         // empty summary → block omitted
        expect(second).toBe('Hello');
        expect(ctx.stats).toMatchObject({ purpose: 'chat', summaryTokens: 0, windowMessages: 0, windowTokens: 0, watermark: null });
    });

    it('brief + state first, then every window message verbatim, then the new message; roles alternate, first is user', async () => {
        const sections = emptySections();
        sections.goal.push({ id: 'g1', text: 'Write an internship report' });
        sections.facts.push({ id: 'f1', text: 'Client is Acme' });
        const wm = Types.ObjectId.createFromTime(Math.floor(at(-100).getTime() / 1000)).toHexString();
        state.loaded = { memory: mkMemory({ sections, watermark: wm, summarizedCount: 10 }), docEvents: [] };
        state.window = [msg('user', 'u1', 1), msg('assistant', 'a1', 2), msg('user', 'u2', 3), msg('assistant', 'a2', 4)];

        const ctx = await build('u3');
        expect(store.getWindow).toHaveBeenCalledWith(CID, wm, 'newest');
        expect(ctx.contents.map(c => c.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
        const head = texts(ctx.contents[0]);
        expect(head[0].startsWith(BRIEF_TAG)).toBe(true);
        expect(head[0]).toContain('Client is Acme');
        expect(head[0].indexOf(BRIEF_TAG)).toBeLessThan(head[0].indexOf(STATE_TAG));
        expect(head[1]).toBe('u1');                                     // merged into the first user content
        expect(texts(ctx.contents[1])).toEqual(['a1']);
        expect(texts(ctx.contents[4])).toEqual(['u3']);
        expect(ctx.stats.windowMessages).toBe(4);
        expect(ctx.stats.summaryTokens).toBeGreaterThan(0);
        expect(ctx.stats.watermark).toBe(wm);
    });

    it('window starting with an assistant message still starts with user (the context block)', async () => {
        state.window = [msg('assistant', 'a0', 1), msg('user', 'u1', 2)];
        const ctx = await build();
        expect(ctx.contents.map(c => c.role)).toEqual(['user', 'model', 'user']);
    });

    it('consecutive same-role messages are merged into one content with several parts', async () => {
        state.window = [msg('user', 'u1', 1), msg('user', 'u1b', 2), msg('assistant', 'a1', 3), msg('assistant', 'a1b', 4)];
        const ctx = await build('u2');
        expect(ctx.contents.map(c => c.role)).toEqual(['user', 'model', 'user']);
        expect(texts(ctx.contents[0]).slice(1)).toEqual(['u1', 'u1b']);
        expect(texts(ctx.contents[1])).toEqual(['a1', 'a1b']);
        for (let i = 1; i < ctx.contents.length; i++) expect(ctx.contents[i].role).not.toBe(ctx.contents[i - 1].role);
    });

    it('never injects fake model turns', async () => {
        state.window = [msg('user', 'u1', 1)];
        const sections = emptySections(); sections.goal.push({ id: 'g1', text: 'x' });
        state.loaded = { memory: mkMemory({ sections }), docEvents: [] };
        withDoc();
        const ctx = await build('u2');
        expect(allText(ctx.contents)).not.toMatch(/Understood/i);
        expect(ctx.contents.filter(c => c.role === 'model')).toHaveLength(0);
    });

    it('empty / whitespace messages are skipped', async () => {
        state.window = [msg('user', 'u1', 1), msg('assistant', '   ', 2), msg('user', 'u2', 3)];
        const ctx = await build();
        expect(ctx.contents).toHaveLength(1);
        expect(texts(ctx.contents[0]).slice(1)).toEqual(['u1', 'u2']);
        expect(ctx.stats.windowMessages).toBe(2);
    });

    it('systemInstruction is returned unchanged, whatever the data', async () => {
        withDoc();
        state.window = [msg('user', 'u1', 1)];
        state.loaded = { memory: mkMemory(), docEvents: [ev(1, 'create', 'Created', 0)] };
        const ctx = await build('x');
        expect(ctx.systemInstruction).toBe(SYS);
        const ctx2 = await contextManager.build(CID, 'edit', { systemInstruction: SYS });
        expect(ctx2.systemInstruction).toBe(SYS);
        expect(ctx2.stats.purpose).toBe('edit');
    });

    it('stats: totalEstimate = system + summary + state + window + new message (uncalibrated estimates)', async () => {
        state.window = [msg('user', 'abcd'.repeat(10), 1)];
        const ctx = await build('abcd'.repeat(5));
        const s = ctx.stats;
        expect(s.windowTokens).toBe(10 + 4);
        expect(s.totalEstimate).toBe(Math.ceil(SYS.length / 4) + s.summaryTokens + s.docStateTokens + s.windowTokens + 5);
    });

    it('build is read-only: no compaction, no writes', async () => {
        state.window = [msg('user', 'u1', 1)];
        await build('x');
        expect(compactorMock.maybeCompact).not.toHaveBeenCalled();
        expect(store.setLastCall).not.toHaveBeenCalled();
        expect(store.appendDocEvent).not.toHaveBeenCalled();
    });
});

describe('build: overflow cap', () => {
    afterEach(() => { delete process.env.CONTEXT_WINDOW_MAX_MESSAGES; });

    it('more than WINDOW_MAX_MESSAGES → keeps the newest, logs a warning', async () => {
        process.env.CONTEXT_WINDOW_MAX_MESSAGES = '4';
        state.window = Array.from({ length: 5 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `m${i}`, i + 1));
        state.loaded = { memory: mkMemory(), docEvents: [ev(1, 'create', 'old event', 0), ev(1, 'ai_edit', 'new event', 3)] };
        const ctx = await build();
        const all = allText(ctx.contents);
        expect(all).not.toContain('m0');
        for (const k of ['m1', 'm2', 'm3', 'm4']) expect(all).toContain(k);
        expect(ctx.stats.windowMessages).toBe(4);
        expect(loggerUtil.warn).toHaveBeenCalledWith(expect.stringContaining('WINDOW_MAX_MESSAGES'), expect.anything());
        // event older than the first kept message is not interleaved (it is still in the state block)
        expect(ctx.contents.flatMap(texts).filter((t: string) => t.startsWith(EVENT_TAG))).toEqual([`${EVENT_TAG} v1 · AI edit · new event`]);
    });

    it('exactly WINDOW_MAX_MESSAGES → nothing dropped, no warning', async () => {
        process.env.CONTEXT_WINDOW_MAX_MESSAGES = '4';
        state.window = Array.from({ length: 4 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `m${i}`, i + 1));
        const ctx = await build();
        expect(ctx.stats.windowMessages).toBe(4);
        expect(loggerUtil.warn).not.toHaveBeenCalled();
    });
});

describe('build: document state', () => {
    it('no document → says so', async () => {
        state.conv = { _id: CID, document: null };
        const ctx = await build('x');
        expect(texts(ctx.contents[0])[0]).toBe(`${STATE_TAG}\nNo document has been generated yet for this conversation.`);
        expect(versionRepo.getVersion).not.toHaveBeenCalled();
    });

    it('conversation missing entirely → treated as no document', async () => {
        state.conv = null;
        const ctx = await build('x');
        expect(texts(ctx.contents[0])[0]).toContain('No document has been generated yet');
    });

    it('document → version, file name, title and the outline from the CURRENT version\'s stored docx', async () => {
        withDoc(3);
        state.row = { version: 3, docx: sampleDocx, headRevision: 2 };
        const ctx = await build('x');
        expect(versionRepo.getVersion).toHaveBeenCalledWith(CID, 3);
        const s = texts(ctx.contents[0])[0];
        expect(s).toContain('A document exists: current version v3, file "sample.docx", title "Sample Report".');
        expect(s).toContain('# Chapter 1: Introduction');
        expect(s).toContain('## 1.1 Overview of the Organization');
        expect(s).toContain('# Chapter 2: Platform');
        expect(s.indexOf('# Chapter 1')).toBeLessThan(s.indexOf('# Chapter 2'));
    });

    it('outline follows the stored bytes (user edits), not the embedded JSON', async () => {
        const edited = makeSampleStructure();
        (edited.sections.find(s => s.content === 'Chapter 2: Platform') as any).content = 'Chapter 2: Renamed By User';
        withDoc(1);                                                      // embedded JSON still says "Platform"
        state.row = { version: 1, docx: normalizeDocx(await buildDocx(edited)), headRevision: 1 };
        const s = texts((await build()).contents[0])[0];
        expect(s).toContain('# Chapter 2: Renamed By User');
        expect(s).not.toContain('Chapter 2: Platform');
    });

    it('legacy conversation (no stored row yet) → headings from the embedded structure', async () => {
        withDoc(1);
        state.row = null;
        const s = texts((await build()).contents[0])[0];
        expect(s).toContain('# Chapter 1: Introduction');
        expect(s).toContain('### Left Column Heading');                 // nested section headings too
    });

    it('a failing version read does not break the build', async () => {
        withDoc(1);
        versionRepo.getVersion.mockRejectedValueOnce(new Error('db down'));
        const s = texts((await build()).contents[0])[0];
        expect(s).toContain('A document exists: current version v1');
    });

    it('last DOC_EVENTS_IN_STATE events in the state block, oldest first', async () => {
        withDoc(7);
        const events = Array.from({ length: 7 }, (_, i) => ev(i + 1, i === 0 ? 'create' : 'ai_edit', `change ${i + 1}`, i, i === 0 ? undefined : i));
        const wm = Types.ObjectId.createFromTime(Math.floor(at(100).getTime() / 1000)).toHexString();   // all events before the watermark
        state.loaded = { memory: mkMemory({ watermark: wm }), docEvents: events };
        const s = texts((await build()).contents[0])[0];
        expect(s).toContain('Earlier document events (oldest first):');
        expect(s).not.toContain('change 2 ');
        expect(s).not.toContain('v2 ·');
        expect(s).toContain('v3 · AI edit · change 3 · changed 2 blocks');
        expect(s).toContain('v7 · AI edit · change 7 · changed 6 blocks');
        expect(s.indexOf('v3 ·')).toBeLessThan(s.indexOf('v7 ·'));
    });
});

describe('build: document events in the window', () => {
    it('events newer than the watermark are interleaved by time as user-role [DOCUMENT EVENT] text', async () => {
        const wm = Types.ObjectId.createFromTime(Math.floor(at(0).getTime() / 1000)).toHexString();
        state.loaded = {
            memory: mkMemory({ watermark: wm }),
            docEvents: [ev(1, 'create', 'before watermark', -50), ev(2, 'ai_edit', 'AI edit: shorten intro', 25, 3), ev(2, 'user_edit', 'User edited the document in the editor', 45)],
        };
        state.window = [msg('user', 'u1', 10), msg('assistant', 'a1', 20), msg('user', 'u2', 30), msg('assistant', 'a2', 40)];
        const ctx = await build('u3');
        expect(ctx.contents.map(c => c.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
        expect(texts(ctx.contents[2])).toEqual([`${EVENT_TAG} v2 · AI edit · AI edit: shorten intro · changed 3 blocks`, 'u2']);
        expect(texts(ctx.contents[4])).toEqual([`${EVENT_TAG} v2 · user edit · User edited the document in the editor`, 'u3']);
        const windowText = ctx.contents.slice(1).flatMap(texts).join('\n');
        expect(windowText).not.toContain('before watermark');
        expect(texts(ctx.contents[0])[0]).toContain('v1 · created · before watermark');   // still in state
    });

    it('no watermark → every event is in the window; a tie puts the message first', async () => {
        state.loaded = { memory: mkMemory(), docEvents: [ev(1, 'create', 'Created "R" (5 sections)', 20)] };
        state.window = [msg('user', 'u1', 10), msg('assistant', 'a1', 20)];
        const ctx = await build();
        expect(ctx.contents.map(c => c.role)).toEqual(['user', 'model', 'user']);
        expect(texts(ctx.contents[2])).toEqual([`${EVENT_TAG} v1 · created · Created "R" (5 sections)`]);
    });
});

describe('renderAsText', () => {
    it('context blocks raw, messages labelled, in order', async () => {
        state.loaded = { memory: mkMemory(), docEvents: [ev(1, 'create', 'Created', 15)] };
        state.window = [msg('user', 'make a report', 10), msg('assistant', 'ok, outline…', 12)];
        const text = contextManager.renderAsText(await build('now edit it'));
        expect(text.startsWith(STATE_TAG)).toBe(true);
        const order = [STATE_TAG, '[USER]: make a report', '[ASSISTANT]: ok, outline…', `${EVENT_TAG} v1 · created · Created`, '[USER]: now edit it'];
        let pos = -1;
        for (const o of order) { const i = text.indexOf(o); expect(i).toBeGreaterThan(pos); pos = i; }
    });
});

describe('afterChatCall', () => {
    const stats = { purpose: 'chat' as const, summaryTokens: 10, docStateTokens: 20, windowTokens: 300, windowMessages: 6, totalEstimate: 900, watermark: null };

    it('stores lastCall calibration and triggers compaction', async () => {
        await contextManager.afterChatCall(CID, stats, { promptTokenCount: 1234 });
        expect(store.setLastCall).toHaveBeenCalledWith(CID, { promptTokens: 1234, totalEstimate: 900, windowEstimate: 300, at: expect.any(Date) });
        await new Promise(r => setImmediate(r));
        expect(compactorMock.maybeCompact).toHaveBeenCalledWith(CID);
    });

    it('resolves before a never-resolving maybeCompact (compaction is not awaited)', async () => {
        compactorMock.maybeCompact.mockImplementation(() => new Promise(() => undefined) as any);
        const r = await Promise.race([
            contextManager.afterChatCall(CID, stats, { promptTokenCount: 5 }).then(() => 'resolved'),
            new Promise(res => setTimeout(() => res('timeout'), 500)),
        ]);
        expect(r).toBe('resolved');
        await new Promise(r2 => setImmediate(r2));
        expect(compactorMock.maybeCompact).toHaveBeenCalled();
    });

    it('no usage → no calibration write, compaction still triggered', async () => {
        await contextManager.afterChatCall(CID, stats, undefined);
        expect(store.setLastCall).not.toHaveBeenCalled();
        await new Promise(r => setImmediate(r));
        expect(compactorMock.maybeCompact).toHaveBeenCalled();
    });

    it('swallows errors from setLastCall, a rejecting maybeCompact and a throwing maybeCompact', async () => {
        store.setLastCall.mockRejectedValueOnce(new Error('db'));
        compactorMock.maybeCompact.mockRejectedValueOnce(new Error('ai'));
        await expect(contextManager.afterChatCall(CID, stats, { promptTokenCount: 5 })).resolves.toBeUndefined();
        compactorMock.maybeCompact.mockImplementationOnce(() => { throw new Error('sync'); });
        await expect(contextManager.afterChatCall(CID, stats, { promptTokenCount: 5 })).resolves.toBeUndefined();
        await new Promise(r => setImmediate(r));
        expect(loggerUtil.error).toHaveBeenCalledTimes(3);
    });
});

describe('recordDocEvent', () => {
    it('appends with a timestamp', async () => {
        await contextManager.recordDocEvent(CID, { version: 2, author: 'ai', kind: 'ai_edit', text: 'AI edit: x', changed: 1 });
        expect(store.appendDocEvent).toHaveBeenCalledWith(CID, { version: 2, author: 'ai', kind: 'ai_edit', text: 'AI edit: x', changed: 1, at: expect.any(Date) });
    });

    it('keeps a given timestamp', async () => {
        const when = new Date(T0);
        await contextManager.recordDocEvent(CID, { version: 1, author: 'user', kind: 'user_edit', text: 't', at: when });
        expect((store.appendDocEvent.mock.calls[0] as any)[1].at).toBe(when);
    });

    it('swallows errors', async () => {
        store.appendDocEvent.mockRejectedValueOnce(new Error('db'));
        await expect(contextManager.recordDocEvent(CID, { version: 1, author: 'ai', kind: 'create', text: 't' })).resolves.toBeUndefined();
        expect(loggerUtil.error).toHaveBeenCalled();
    });

    it('is a ContextManager instance', () => expect(contextManager).toBeInstanceOf(ContextManager));
});

describe('headingOutline', () => {
    it('real docx → heading lines with level prefixes', async () => {
        const lines = await headingOutline(sampleDocx);
        expect(lines).toEqual(expect.arrayContaining(['# Chapter 1: Introduction', '## 1.1 Overview of the Organization', '## 1.2 Internship Scope', '## 1.3 Tooling', '# Chapter 2: Platform']));
        expect(lines.every(l => /^#{1,3} \S/.test(l))).toBe(true);
        expect(lines.some(l => l.includes('Example Corp builds'))).toBe(false);   // body text excluded
    });

    it('garbage, empty and non-docx zip bytes → []', async () => {
        expect(await headingOutline(Buffer.from('not a zip at all'))).toEqual([]);
        expect(await headingOutline(Buffer.alloc(0))).toEqual([]);
        expect(await headingOutline(undefined as any)).toEqual([]);
        const JSZip = (await import('jszip')).default;
        const z = new JSZip(); z.file('hello.txt', 'x');
        expect(await headingOutline(await z.generateAsync({ type: 'nodebuffer' }))).toEqual([]);
    });

    it('memo hit: same bytes are parsed once and callers get a copy', async () => {
        const JSZip = (await import('jszip')).default;
        const spy = jest.spyOn(JSZip, 'loadAsync');
        const a = await headingOutline(sampleDocx);
        const b = await headingOutline(Buffer.from(sampleDocx));
        expect(spy).toHaveBeenCalledTimes(1);
        expect(b).toEqual(a);
        a.push('mutated');
        expect(await headingOutline(sampleDocx)).not.toContain('mutated');
        expect(outlineMemoSize()).toBe(1);
        spy.mockRestore();
    });

    it('xml: style id variants, entities, max 40 lines, levels > 3 ignored', () => {
        const p = (style: string, text: string) => `<w:p w14:paraId="1"><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
        const xml = p('Heading1', 'A &amp; B') + p('heading 2', 'Two') + p('heading3', 'Three') + p('Heading4', 'Four') + p('Normal', 'Body') + '<w:p><w:r><w:t>plain</w:t></w:r></w:p>';
        expect(outlineFromXml(xml)).toEqual(['# A & B', '## Two', '### Three']);
        const many = Array.from({ length: 60 }, (_, i) => p('Heading2', `H${i}`)).join('');
        expect(outlineFromXml(many)).toHaveLength(40);
    });
});

describe('fixes 2027-01-01: no duplicate events, capped-window note, outline from styles.xml', () => {
    it('an event is shown ONCE: before the watermark → state block; after it → window only', async () => {
        withDoc(3);
        const wm = Types.ObjectId.createFromTime(Math.floor(at(20).getTime() / 1000)).toHexString();
        state.loaded = { memory: mkMemory({ watermark: wm }), docEvents: [ev(1, 'create', 'OLD-EVENT', 10), ev(2, 'ai_edit', 'NEW-EVENT', 30, 1)] };
        state.window = [msg('user', 'u1', 25), msg('assistant', 'a1', 26), msg('user', 'u2', 35)];
        const all = JSON.stringify((await build()).contents);
        expect(all.match(/OLD-EVENT/g)).toHaveLength(1);
        expect(all.match(/NEW-EVENT/g)).toHaveLength(1);
        const head = texts((await build()).contents[0])[0];
        expect(head).toContain('OLD-EVENT');
        expect(head).not.toContain('NEW-EVENT');
    });

    it('a capped window says so ([NOTE]) instead of silently hiding older messages', async () => {
        process.env.CONTEXT_WINDOW_MAX_MESSAGES = '3';
        try {
            state.loaded = { memory: mkMemory(), docEvents: [] };
            state.window = [1, 2, 3, 4].map(i => msg(i % 2 ? 'user' : 'assistant', `m${i}`, i));
            const all = JSON.stringify((await build()).contents);
            expect(all).toContain('[NOTE]');
            expect(all).not.toContain('"m1"');
            expect(all).toContain('m4');
        } finally {
            delete process.env.CONTEXT_WINDOW_MAX_MESSAGES;
        }
        state.window = [msg('user', 'only', 1)];
        expect(JSON.stringify((await build()).contents)).not.toContain('[NOTE]');
    });

    it('outline: localized heading ids via style names, Title, custom styles via outlineLvl / basedOn', async () => {
        const { styleLevelsFromXml } = await import('../../src/context/doc-outline');
        const styles = `<w:styles>
          <w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style>
          <w:style w:type="paragraph" w:styleId="Titel"><w:name w:val="Title"/></w:style>
          <w:style w:type="paragraph" w:styleId="MyChapter"><w:name w:val="My Chapter"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
          <w:style w:type="paragraph" w:styleId="MyChapterRed"><w:name w:val="Red"/><w:basedOn w:val="MyChapter"/></w:style>
          <w:style w:type="character" w:styleId="Heading1Char"><w:name w:val="heading 1 Char"/></w:style>
          <w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
        </w:styles>`;
        const lv = styleLevelsFromXml(styles);
        expect([...lv.entries()].sort()).toEqual([['MyChapter', 2], ['MyChapterRed', 2], ['Titel', 0], ['berschrift1', 1]]);
        const p = (style: string, t: string) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`;
        const doc = `<w:body>${p('Titel', 'Annual Report')}${p('berschrift1', 'Einleitung')}${p('MyChapterRed', 'Part A')}${p('Normal', 'body')}${p('Heading3', 'Plain id')}</w:body>`;
        expect(outlineFromXml(doc, lv)).toEqual(['Title: Annual Report', '# Einleitung', '## Part A', '### Plain id']);
    });
});

describe('gemini.config: Gemini 3 default temperature, tiers, timeout', () => {
    it('drops temperature for gemini-3+, keeps it for 2.x; light tier falls back to main; timeout → abortSignal', async () => {
        await jest.isolateModulesAsync(async () => {
            const calls: any[] = [];
            jest.doMock('@google/genai', () => ({
                ...jest.requireActual('@google/genai'),
                GoogleGenAI: jest.fn(() => ({ models: { generateContent: jest.fn(async (p: any) => { calls.push(p); return { text: 'ok' }; }) } })),
            }));
            process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-key';
            const envMod = await import('../../src/config/env.config');
            const g = await import('../../src/config/gemini.config');
            expect(g.usesDefaultTemperature('gemini-3.5-flash-lite')).toBe(true);
            expect(g.usesDefaultTemperature('gemini-2.5-flash')).toBe(false);
            const main = (envMod as any).env.GEMINI_MODEL || 'gemini-2.5-flash';
            delete process.env.GEMINI_MODEL_LIGHT;
            expect(g.geminiModelName('light')).toBe(main);
            process.env.GEMINI_MODEL_LIGHT = 'gemini-3.5-flash-lite';
            expect(g.geminiModelName('light')).toBe('gemini-3.5-flash-lite');
            await g.generateContent({ contents: 'x', config: { temperature: 0.2, maxOutputTokens: 10 } }, { tier: 'light', timeoutMs: 5000 });
            expect(calls[0].model).toBe('gemini-3.5-flash-lite');
            expect(calls[0].config.temperature).toBeUndefined();
            expect(calls[0].config.maxOutputTokens).toBe(10);
            expect(calls[0].config.abortSignal).toBeDefined();
            process.env.GEMINI_MODEL_LIGHT = 'gemini-2.5-flash';
            await g.generateContent({ contents: 'x', config: { temperature: 0.2 } }, { tier: 'light' });
            expect(calls[1].config.temperature).toBe(0.2);
            expect(calls[1].config.abortSignal).toBeUndefined();
            delete process.env.GEMINI_MODEL_LIGHT;
        });
    });
});
