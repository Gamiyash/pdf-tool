/**
 * chat.service and prompt-synthesis.service on the ContextManager (gemini, repositories and the manager mocked).
 */
const built = {
    systemInstruction: 'SYS-FROM-BUILD',
    contents: [
        { role: 'user', parts: [{ text: '[DOCUMENT STATE]\nNo document has been generated yet for this conversation.' }, { text: 'earlier user' }] },
        { role: 'model', parts: [{ text: 'earlier reply' }] },
        { role: 'user', parts: [{ text: 'new message' }] },
    ],
    stats: { purpose: 'chat', summaryTokens: 0, docStateTokens: 12, windowTokens: 40, windowMessages: 2, totalEstimate: 900, watermark: null },
};
const calls: string[] = [];
const cm = {
    build: jest.fn(async (..._a: any[]) => { calls.push('build'); return JSON.parse(JSON.stringify(built)); }),
    afterChatCall: jest.fn(async (..._a: any[]) => { calls.push('afterChatCall'); }),
    renderAsText: jest.fn((..._a: any[]) => 'RENDERED CONTEXT'),
    recordDocEvent: jest.fn(async () => undefined),
};
const gemini = { generateContent: jest.fn(), geminiModelName: jest.fn(() => 'test-model') };
const convRepo = {
    findByIdAndUser: jest.fn(async () => ({ _id: { toString: () => 'c1' }, title: 'T' })),
    create: jest.fn(async () => ({ _id: { toString: () => 'c-new' } })),
    incrementMessageCountBy: jest.fn(async () => undefined),
    getLatestDocumentVersion: jest.fn(),
};
let msgN = 0;
const msgRepo = { create: jest.fn(async (d: any) => { calls.push(`create:${d.role}`); const id = `m${++msgN}`; return { _id: { toString: () => id } }; }) };

jest.mock('../../src/context/context-manager', () => ({ contextManager: cm }));
jest.mock('../../src/config/gemini.config', () => gemini);
jest.mock('../../src/repositories/conversation.repository', () => ({ ConversationRepository: jest.fn(() => convRepo) }));
jest.mock('../../src/repositories/message.repository', () => ({ MessageRepository: jest.fn(() => msgRepo) }));

import fs from 'fs';
import path from 'path';
import { ChatService } from '../../src/services/chat.service';
import { PromptSynthesisService } from '../../src/services/prompt-synthesis.service';

const usage = { promptTokenCount: 1500, candidatesTokenCount: 30, totalTokenCount: 1530 };

beforeEach(() => {
    jest.clearAllMocks();
    calls.length = 0; msgN = 0;
    gemini.generateContent.mockImplementation(async () => { calls.push('generate'); return { text: '{"reply":"Sure.","intent":"chatting"}', usageMetadata: usage }; });
});

describe('ChatService on the ContextManager', () => {
    it('builds with purpose chat + the new message, sends exactly those contents and the static system prompt', async () => {
        const out = await new ChatService().sendMessage('u1', 'new message', 'c1');
        expect(cm.build).toHaveBeenCalledWith('c1', 'chat', { systemInstruction: expect.any(String), newUserMessage: 'new message' });
        const sys = (cm.build.mock.calls[0] as any)[2].systemInstruction as string;
        expect(sys).toContain('[DOCUMENT STATE]');
        expect(sys).toContain('[CONVERSATION BRIEF]');
        expect(sys).toContain('[DOCUMENT EVENT]');
        expect(sys).toMatch(/never "create"/);
        const req = gemini.generateContent.mock.calls[0][0];
        expect(req.contents).toEqual(built.contents);
        expect(req.config.systemInstruction).toBe('SYS-FROM-BUILD');
        expect(req.config.responseMimeType).toBe('application/json');
        expect(out).toEqual({ reply: 'Sure.', intent: 'chatting', conversationId: 'c1', conversationTitle: 'T', assistantMessageId: 'm2' });
    });

    it('the system prompt is the same for every conversation (no dynamic data)', async () => {
        await new ChatService().sendMessage('u1', 'one', 'c1');
        await new ChatService().sendMessage('u1', 'two', undefined);
        const [a, b] = cm.build.mock.calls.map((c: any) => c[2].systemInstruction);
        expect(a).toBe(b);
    });

    it('build runs before the user message is saved (no duplicate); afterChatCall runs after the assistant message is saved', async () => {
        await new ChatService().sendMessage('u1', 'new message', 'c1');
        expect(calls.indexOf('build')).toBeLessThan(calls.indexOf('create:user'));
        expect(calls.indexOf('create:assistant')).toBeLessThan(calls.indexOf('afterChatCall'));
        expect(cm.afterChatCall).toHaveBeenCalledWith('c1', built.stats, usage);
    });

    it('user message is saved only after the reply exists, right before the assistant message (same order as createdAt)', async () => {
        gemini.generateContent.mockImplementationOnce(async () => { calls.push('gemini'); return { text: JSON.stringify({ reply: 'ok', intent: 'chatting' }), usageMetadata: usage }; });
        await new ChatService().sendMessage('u1', 'new message', 'c1');
        expect(calls.indexOf('gemini')).toBeLessThan(calls.indexOf('create:user'));
        expect(calls.indexOf('create:user')).toBeLessThan(calls.indexOf('create:assistant'));
    });

    it('a failed Gemini call leaves NO unanswered user message behind, and no compaction trigger', async () => {
        gemini.generateContent.mockRejectedValueOnce(new Error('429 quota'));
        await expect(new ChatService().sendMessage('u1', 'lost question', 'c1')).rejects.toThrow();
        expect(msgRepo.create).not.toHaveBeenCalled();
        expect(cm.afterChatCall).not.toHaveBeenCalled();
    });

    it('chat uses the light model tier with a time limit', async () => {
        await new ChatService().sendMessage('u1', 'hi', 'c1');
        expect(gemini.generateContent.mock.calls[0][1]).toEqual({ tier: 'light', timeoutMs: 90000 });
    });

    it('no fake "Understood" turns are added', async () => {
        await new ChatService().sendMessage('u1', 'new message', 'c1');
        expect(JSON.stringify(gemini.generateContent.mock.calls[0][0].contents)).not.toMatch(/Understood/);
    });

    it('assistant message keeps the usage metadata', async () => {
        await new ChatService().sendMessage('u1', 'hi', 'c1');
        expect(msgRepo.create).toHaveBeenCalledWith(expect.objectContaining({ role: 'assistant', intent: 'chatting', metadata: expect.objectContaining({ promptTokens: 1500 }) }));
    });

    it('a failed AI call does not call afterChatCall', async () => {
        gemini.generateContent.mockRejectedValueOnce(new Error('503'));
        await expect(new ChatService().sendMessage('u1', 'hi', 'c1')).rejects.toMatchObject({ statusCode: 500 });
        expect(cm.afterChatCall).not.toHaveBeenCalled();
    });
});

describe('PromptSynthesisService on the ContextManager', () => {
    beforeEach(() => gemini.generateContent.mockImplementation(async () => ({ text: '  Create an academic report.  ' })));

    it.each([['edit', 'edit'], ['create', 'create'], [undefined, 'create']])('intent %s → build purpose %s, read-only, rendered as one text', async (intent, purpose) => {
        const out = await new PromptSynthesisService().synthesizePrompt('c1', intent as any);
        expect(cm.build).toHaveBeenCalledWith('c1', purpose, { systemInstruction: expect.any(String) });
        expect(cm.renderAsText).toHaveBeenCalled();
        const req = gemini.generateContent.mock.calls[0][0];
        expect(req.contents).toEqual([{ role: 'user', parts: [{ text: 'RENDERED CONTEXT' }] }]);
        expect(req.config.systemInstruction).toBe('SYS-FROM-BUILD');
        expect(out).toBe('Create an academic report.');
        expect(cm.afterChatCall).not.toHaveBeenCalled();                // never triggers compaction
    });

    it('empty conversation → fallback without an AI call', async () => {
        cm.build.mockImplementationOnce(async () => ({ ...built, stats: { ...built.stats, windowMessages: 0, summaryTokens: 0 } }));
        const out = await new PromptSynthesisService().synthesizePrompt('c1', 'create');
        expect(out).toMatch(/Generate a professional document/);
        expect(gemini.generateContent).not.toHaveBeenCalled();
    });
});

describe('old memory service is gone', () => {
    it('memory.service.ts deleted and not referenced from src', () => {
        const src = path.join(__dirname, '../../src');
        expect(fs.existsSync(path.join(src, 'services/memory.service.ts'))).toBe(false);
        const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
        const offenders = walk(src).filter(f => f.endsWith('.ts') && /memory\.service|MemoryService/.test(fs.readFileSync(f, 'utf8')));
        expect(offenders).toEqual([]);
    });
});
