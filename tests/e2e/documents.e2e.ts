/**
 * E2E (e) document events, real MongoDB + real Gemini + real repositories:
 *   chat → DocumentController.generate (create) → chat → generate (edit, bridge) → saveUserEdits (changed bytes)
 *   → docEvents = create, ai_edit, user_edit → build('chat') shows them in [DOCUMENT STATE]
 *   → a real chat question about the last change gets an answer consistent with the events.
 */
import JSZip from 'jszip';
import {
    connectDb, dropDb, meter, ChatDriver, checkInvariant, memoryStore, contextManager, contentsText,
    callHandler, allMessages, loggedErrors, writeReport, stamp,
} from './harness';
import { DocumentController } from '../../src/controllers/document.controller';
import { DocumentVersionRepository } from '../../src/repositories/document-version.repository';
import { ConversationRepository } from '../../src/repositories/conversation.repository';

const USER = 'e2e-user-docs';
const SCEN = 'documents';
const MARK = 'ZebraQuokka';   // unique word the "user" types into the document

let d: ChatDriver;
let cid: string;
const controller = new DocumentController();
const versions = new DocumentVersionRepository();
const convs = new ConversationRepository();
const t0 = Date.now();
const notes: Record<string, unknown> = {};

const kinds = async () => ((await memoryStore.load(cid))?.docEvents ?? []).map(e => e.kind);

beforeAll(async () => {
    await connectDb();
    meter.install();
    meter.scenario = SCEN;
    d = new ChatDriver(USER);
});

afterAll(async () => {
    const state = cid ? await memoryStore.load(cid) : null;
    const report = { scenario: SCEN, wallMs: Date.now() - t0, gemini: meter.summary(SCEN), calls: meter.calls, docEvents: state?.docEvents, notes, turns: d.turns };
    const file = writeReport(`e2e-${SCEN}-${stamp()}`, report);
    // eslint-disable-next-line no-console
    console.log(`[e2e ${SCEN}] wall=${Math.round(report.wallMs / 1000)}s gemini=${JSON.stringify(report.gemini)} events=${JSON.stringify(state?.docEvents)} report=${file}.json`);
    await dropDb();
});

describe('e2e: document events (real controller, real Gemini)', () => {
    it('create through DocumentController.generate records a create event', async () => {
        const t = await d.say('I need a very short one-page memo titled "Office Recycling" with exactly two short sections: "Why" and "How". One short paragraph each. Please generate the document now.');
        cid = d.conversationId!;
        notes.createIntent = t.intent;
        const asst = (await allMessages(cid)).filter(m => m.role === 'assistant').pop()!;
        const out = await callHandler(controller.generate, {
            userId: USER, body: { conversationId: cid, intent: 'create', messageId: String(asst._id) },
        });
        expect(out.status).toBe(200);
        expect(out.body!.length).toBeGreaterThan(1000);
        expect(out.headers['x-doc-version']).toBe('1');
        expect(await kinds()).toEqual(['create']);
    });

    it('a bridge AI edit records an ai_edit event', async () => {
        const t = await d.say('Please edit the document: shorten the "How" section to a single sentence.');
        notes.editIntent = t.intent;
        const out = await callHandler(controller.generate, { userId: USER, body: { conversationId: cid, intent: 'edit' } });
        expect(out.status).toBe(200);
        expect(out.headers['x-doc-version']).toBe('2');
        expect(await kinds()).toEqual(['create', 'ai_edit']);
    });

    it('saveUserEdits with changed bytes records a user_edit event (unchanged bytes do not)', async () => {
        const conv = await convs.findById(cid);
        const v = conv!.document!.currentVersion;
        const row = await versions.getVersion(cid, v);
        const zip = await JSZip.loadAsync(row!.docx);
        const xml = await zip.file('word/document.xml')!.async('string');
        let replaced = false;
        const edited = xml.replace(/(<w:t(?:\s[^>]*)?>)([^<]{3,})(<\/w:t>)/, (_m, a, txt, b) => { replaced = true; return `${a}${txt} ${MARK}${b}`; });
        expect(replaced).toBe(true);
        zip.file('word/document.xml', edited);
        const bytes = await zip.generateAsync({ type: 'nodebuffer' });

        // Same bytes as stored → changed:false, no event.
        const same = await callHandler(controller.saveUserEdits, {
            userId: USER, params: { conversationId: cid }, query: { baseVersion: String(v), baseRevision: String(row!.headRevision) }, body: row!.docx,
        });
        expect(same.json).toMatchObject({ success: true, changed: false });
        expect(await kinds()).toEqual(['create', 'ai_edit']);

        const out = await callHandler(controller.saveUserEdits, {
            userId: USER, params: { conversationId: cid }, query: { baseVersion: String(v), baseRevision: String(row!.headRevision) }, body: bytes,
        });
        expect(out.json).toMatchObject({ success: true, version: v, changed: true });
        expect(await kinds()).toEqual(['create', 'ai_edit', 'user_edit']);

        // A second save shortly after on the same version is coalesced into the same user_edit (USER_EDIT_COALESCE_MS).
        zip.file('word/document.xml', edited.replace(MARK, `${MARK}2`));
        const bytes2 = await zip.generateAsync({ type: 'nodebuffer' });
        const out2 = await callHandler(controller.saveUserEdits, {
            userId: USER, params: { conversationId: cid }, query: { baseVersion: String(v), baseRevision: String(out.json.revision) }, body: bytes2,
        });
        expect(out2.json).toMatchObject({ success: true, changed: true });
        expect(await kinds()).toEqual(['create', 'ai_edit', 'user_edit']);

        const evs = (await memoryStore.load(cid))!.docEvents;
        expect(evs.map(e => [e.version, e.author])).toEqual([[1, 'ai'], [2, 'ai'], [2, 'user']]);
        expect(evs.every(e => typeof e.text === 'string' && e.text.length > 0)).toBe(true);
    });

    it("build('chat') shows the events in [DOCUMENT STATE]", async () => {
        const built = await contextManager.build(cid, 'chat', { systemInstruction: 'E2E-SYS', newUserMessage: 'hello' });
        const text = contentsText(built.contents);
        notes.docState = text.slice(text.indexOf('[DOCUMENT STATE]'), text.indexOf('[DOCUMENT STATE]') + 1500);
        expect(text).toContain('[DOCUMENT STATE]');
        expect(text).toMatch(/v2|version 2/i);
        expect(text).toMatch(/user/i);
        expect(text).toMatch(/Why/);          // outline of the stored docx
        expect(built.stats.docStateTokens).toBeGreaterThan(0);
        expect(contentsText([built.contents[built.contents.length - 1]])).toContain('hello');
        // roles alternate
        const roles = built.contents.map(c => c.role);
        expect(roles.every((r, i) => i === 0 || r !== roles[i - 1])).toBe(true);
    });

    it('a real chat question about the last change is answered from the events', async () => {
        const t = await d.say('What was the most recent change to the document, and who made it — you or me?');
        notes.lastChangeAnswer = t.reply;
        // eslint-disable-next-line no-console
        console.log(`[e2e ${SCEN}] last-change answer: ${t.reply}`);
        expect(t.reply).toMatch(/\byou\b|\buser\b|\byour\b|manual/i);
        expect(t.reply).toMatch(/edit|change|saved|modif|updat/i);
        expect(t.intent).toBe('chatting');
        expect((await checkInvariant(cid)).violations).toEqual([]);
        if (loggedErrors().length) console.log(`[e2e ${SCEN}] logged warn/error:\n${loggedErrors().slice(0, 20).join('\n')}`);
    });
});
