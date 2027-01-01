/**
 * E2E (real MongoDB + real Gemini): one long planning chat through ChatService.sendMessage.
 *   (c) no-loss invariant after EVERY turn
 *   (a) planted facts survive ≥3 compactions (stored memory + real probe answers)
 *   (b) correction 40k → 45k: summary holds 45k, does not present 40k as current
 *   (d) open item raised, later done → removed from openItems
 * Small limits (tests/e2e/env.ts) force compaction every few turns.
 */
import {
    connectDb, dropDb, meter, ChatDriver, checkInvariant, loadMemory, summaryOf, hasAll, has, allMessages,
    hex, memoryStore, contextManager, getContextLimits, windowBound, loggedErrors, writeReport, stamp, type Term,
} from './harness';

const USER = 'e2e-user-conv';
const SCEN = 'conversation';

const PLANT = [
    'Hi! I am preparing a project proposal for our client Nordwind Logistics. Please keep every answer short (2-3 sentences) for this whole chat.',
    'The total budget for the project is 40k EUR.',
    'All references must use APA 7 citation style.',
    'Tone should be formal but friendly. The audience is the client\'s board of directors.',
    'We considered building a mobile app but we rejected that option because it is too expensive. Do not propose a mobile app again.',
    'Open to-do for later: we still need to add a risk matrix table to the proposal. Keep that on the list until I say it is done.',
];
const FILLER = [
    'Suggest a title for the executive summary section.',
    'What should the timeline section cover? Short list please.',
    'Give me three bullet points for the problem statement about warehouse delays.',
    'How long should the methodology section be?',
    'Suggest a name for phase 2 of the project.',
    'What KPIs could we track for route optimisation? Max four.',
    'Should the appendix include the raw survey data?',
    'Suggest one sentence to open the conclusion.',
    'What is a good heading for the section about the pilot warehouse in Hamburg?',
    'Give me two short risks around driver adoption of the new routing tool.',
    'Should we put the team bios before or after the timeline?',
    'Rephrase "we will reduce delays" so it sounds more concrete.',
    'Suggest a short tagline for the cover page.',
    'What should go in the "assumptions" section? Three items.',
    'How do we phrase the payment milestones politely?',
    'Suggest a heading for the training plan section.',
    'Is it better to use numbered or bulleted lists for the deliverables?',
    'Give me a one-line description of phase 3.',
    'What is a good closing line for the cover letter?',
    'Suggest two questions the board might ask us.',
];
const CORRECTION = 'Update from the client: the budget is now 45k EUR. The old 40k figure is no longer valid.';
const DONE = 'The risk matrix table is done now — I added it myself, so you can drop that to-do.';

const MIN_COMPACTIONS = 3;
const MAX_TURNS = Number(process.env.E2E_MAX_TURNS ?? 24);

let d: ChatDriver;
let cid: string;
let seenOpenItem = false;
const violationsByTurn: { n: number; v: string[] }[] = [];
const t0 = Date.now();

const FACTS: { name: string; groups: Term[][] }[] = [
    { name: 'client name', groups: [['Nordwind']] },
    { name: 'budget (current)', groups: [[/45\s?k/i, /45[,.\s]?000/]] },
    { name: 'citation style', groups: [['APA']] },
    { name: 'tone', groups: [['formal']] },
    { name: 'audience', groups: [['board']] },
    { name: 'rejected option', groups: [[/mobile app/i]] },
];

beforeAll(async () => {
    await connectDb();
    meter.install();
    meter.scenario = SCEN;
    d = new ChatDriver(USER);
});

afterAll(async () => {
    const mem = cid ? await loadMemory(cid) : null;
    const report = {
        scenario: SCEN, db: process.env.E2E_DB_NAME, limits: getContextLimits(),
        wallMs: Date.now() - t0, compactions: d?.compactions, turns: d?.turns.map(t => ({ ...t, reply: t.reply.slice(0, 200) })),
        gemini: meter.summary(SCEN), calls: meter.calls, memory: mem, summary: summaryOf(mem), violationsByTurn,
    };
    const file = writeReport(`e2e-${SCEN}-${stamp()}`, report);
    // eslint-disable-next-line no-console
    console.log(`[e2e ${SCEN}] compactions=${d?.compactions} turns=${d?.turns.length} wall=${Math.round(report.wallMs / 1000)}s gemini=${JSON.stringify(report.gemini)} report=${file}.json`);
    await dropDb();
});

describe('e2e: long chat with compaction (real Gemini)', () => {
    it('(c) no-loss invariant holds after every turn while the chat compacts ≥3 times', async () => {
        const script = [...PLANT, ...FILLER.slice(0, 2), CORRECTION, ...FILLER.slice(2, 3), DONE, ...FILLER.slice(3)];
        const ids: Record<string, number> = {};
        let i = 0;
        for (const text of script) {
            const log = await d.say(text);
            cid = d.conversationId!;
            if (log.violations.length) violationsByTurn.push({ n: log.n, v: log.violations });
            const mem = await loadMemory(cid);
            if (mem?.sections.openItems.some(it => /risk matrix/i.test(it.text))) seenOpenItem = true;
            if (text === CORRECTION) ids.correction = log.n;
            if (text === DONE) ids.done = log.n;
            i++;
            // Stop once ≥MIN_COMPACTIONS happened AND the correction + done turns are both summarized.
            if (ids.done && d.compactions >= MIN_COMPACTIONS && mem && mem.summarizedCount >= ids.done * 2) break;
            if (i >= MAX_TURNS) break;
        }
        const final = await checkInvariant(cid);
        expect({ violationsByTurn, final: final.violations }).toEqual({ violationsByTurn: [], final: [] });
        expect(d.compactions).toBeGreaterThanOrEqual(MIN_COMPACTIONS);
        // The watermark moved forward with every compaction, never backwards.
        const sums = d.turns.map(t => t.summarized);
        expect(sums).toEqual([...sums].sort((a, b) => a - b));
        // Every chat call carried a real promptTokenCount.
        expect(d.turns.every(t => typeof t.promptTokens === 'number' && t.promptTokens > 0)).toBe(true);
        // Hysteresis (checked per turn by the driver too): the window is bounded by HIGH.
        expect((await windowBound(cid)).ok).toBe(true);
        const built = await contextManager.build(cid, 'chat', { systemInstruction: 'E2E-SYS' });
        expect(built.contents[0]?.role).toBe('user');
        expect(built.systemInstruction).toBe('E2E-SYS');
    });

    it('(a) planted facts are in the stored memory (summary or window) after ≥3 compactions', async () => {
        const state = await memoryStore.load(cid);
        const summary = summaryOf(state!.memory);
        const win = (await memoryStore.getWindow(cid, state!.memory.watermark)).map(m => m.content).join('\n');
        const missing = FACTS.filter(f => !hasAll(`${summary}\n${win}`, f.groups)).map(f => f.name);
        const notInSummary = FACTS.filter(f => !hasAll(summary, f.groups)).map(f => f.name);
        // eslint-disable-next-line no-console
        console.log(`[e2e ${SCEN}] facts not in summary (may be in window): ${JSON.stringify(notInSummary)}\nSUMMARY:\n${summary}`);
        expect({ missing, summary }).toEqual({ missing: [], summary });
        // The first planted turns are certainly before the watermark → they must be in the summary itself.
        expect(notInSummary.filter(n => n !== 'budget (current)')).toEqual([]);
        // Rejected option must be stored as rejected, not as a plan.
        const all = Object.values(state!.memory.sections).flat();
        const mobile = all.filter(it => /mobile/i.test(it.text));
        expect(mobile.length).toBeGreaterThan(0);
        expect(mobile.every(it => /reject|not|no |avoid|exclud|drop|too expensive|never/i.test(it.text))).toBe(true);
    });

    it('(b) correction: summary holds 45k and does not present 40k as current', async () => {
        const mem = (await loadMemory(cid))!;
        const msgs = await allMessages(cid);
        const corrIdx = msgs.findIndex(m => m.content === CORRECTION);
        const wmIdx = msgs.findIndex(m => hex(m._id) === mem.watermark);
        expect(wmIdx).toBeGreaterThanOrEqual(corrIdx);           // the correction itself was compacted
        const summary = summaryOf(mem);
        expect(has(summary, /45\s?k|45[,.\s]?000/i)).toBe(true);
        const items = Object.values(mem.sections).flat();
        const stale = items.filter(it => /40\s?k|40[,.\s]?000/i.test(it.text)
            && !/45/.test(it.text) && !/was|previous|old|no longer|replaced|changed|updated|instead|invalid/i.test(it.text));
        expect(stale).toEqual([]);
    });

    it('(d) open item: raised → in openItems; marked done → removed', async () => {
        const mem = (await loadMemory(cid))!;
        expect(seenOpenItem).toBe(true);
        expect(mem.sections.openItems.filter(it => /risk matrix/i.test(it.text))).toEqual([]);
    });

    it('(a) real chat probes recall the planted facts', async () => {
        const p1 = await d.say('Quick check before we write: what is the client name, the current budget, and which citation style do we use?');
        const p2 = await d.say('And what tone and audience did we agree on, and which option did we reject?');
        const r1 = p1.reply, r2 = p2.reply;
        const res = {
            client: has(r1, 'Nordwind'), budget45: has(r1, /45\s?k|45[,.\s]?000/i), apa: has(r1, 'APA'),
            no40asCurrent: !/40\s?k|40[,.\s]?000/i.test(r1) || /no longer|instead|was|previous|old|updated|changed/i.test(r1),
            tone: has(r2, 'formal'), audience: has(r2, 'board'), rejected: has(r2, /mobile/i),
        };
        // eslint-disable-next-line no-console
        console.log(`[e2e ${SCEN}] probe1: ${r1}\nprobe2: ${r2}`);
        expect({ res, r1, r2 }).toEqual({ res: Object.fromEntries(Object.keys(res).map(k => [k, true])), r1, r2 });
        const inv = await checkInvariant(cid);
        expect(inv.violations).toEqual([]);
        if (loggedErrors().length) console.log(`[e2e ${SCEN}] logged warn/error:\n${loggedErrors().slice(0, 20).join('\n')}`);
    });
});
