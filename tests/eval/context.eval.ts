/**
 * Probe eval (docs/CONTEXT_PLAN.md §4): long scripted chats through the real ChatService + real Gemini
 * + throwaway MongoDB; then probe questions; scored for recall and contradictions of corrected values.
 * Report: tests/eval/reports/context-<date>.{md,json}
 *
 * Run (from Backend/): npm run eval:context
 *   EVAL_SCRIPTS=resume         only some scripts (comma list)
 *   CONTEXT_WINDOW_HIGH=… etc.  limits (defaults in tests/eval/env.ts)
 *   EVAL_PARALLEL=1             run the scripts concurrently (≈3× faster wall time)
 *   E2E_VERBOSE=1               one line per turn
 */
import {
    connectDb, dropDb, meter, ChatDriver, allMessages, loadMemory, summaryOf, hasAll, has, hex, memoryStore,
    getContextLimits, loggedErrors, writeReport, today, type Term,
} from '../e2e/harness';
import { env } from '../../src/config/env.config';
import { SCRIPTS, type Script, type Probe } from './scripts';

const SUPERSEDED = /no longer|instead|changed|updated|previous|earlier|originally|was (?:originally|initially|first)|extended|moved|switch|replac|correct|not \S+ any ?more|rather than|now /i;

interface ProbeResult {
    fact: string; q: string; plantedTurn: number | null; correctedTurn: number | null;
    /** Planted (and corrected) turn is at/before the watermark when probed → recall depends on the summary. */
    summarizedWhenAsked: boolean;
    inSummary: boolean; inMemory: boolean; memoryContradiction: boolean;
    answerHit: boolean; answerContradiction: boolean; pass: boolean; answer: string;
}

interface ScriptResult {
    name: string; title: string; turns: number; compactions: number; wallMs: number; conversationId: string;
    probes: ProbeResult[]; recall: number; memoryRecall: number; recallSummarizedOnly: number | null;
    contradictions: number; gemini: ReturnType<typeof meter.summary>;
    chatPromptTokens: { avg: number; max: number; last: number }; summaryTokens: number; summary: string;
    sectionsCount: Record<string, number>; violations: { n: number; v: string[] }[];
}

/** A failed chat turn (e.g. 429) is recorded and the script goes on after a pause; returns null on failure. */
const failedTurns: { script: string; text: string; error: string }[] = [];
const safeSay = async (d: ChatDriver, script: string, text: string) => {
    try {
        return await d.say(text);
    } catch (e) {
        failedTurns.push({ script, text, error: String((e as Error)?.message ?? e).slice(0, 300) });
        await new Promise(r => setTimeout(r, 30_000));
        return null;
    }
};

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const forbiddenHit = (text: string, forbid: Term[] = []) => forbid.some(f => has(text, f));

const runScript = async (s: Script): Promise<ScriptResult> => {
    const t0 = Date.now();
    const d = new ChatDriver(`eval-${s.name}`, true);
    const violations: { n: number; v: string[] }[] = [];
    const plantedAt: Record<string, number> = {};
    const correctedAt: Record<string, number> = {};

    for (const turn of s.turns) {
        const log = await safeSay(d, s.name, turn.text);
        if (!log) continue;
        if (log.violations.length) violations.push({ n: log.n, v: log.violations });
        for (const p of turn.plants ?? []) plantedAt[p] = log.n;   // last mention counts
        for (const c of turn.corrects ?? []) correctedAt[c] = log.n;
    }
    const cid = d.conversationId!;

    const probes: ProbeResult[] = [];
    for (const p of s.probes) probes.push(await askProbe(d, cid, p, plantedAt[p.fact] ?? null, correctedAt[p.fact] ?? null));

    const mem = await loadMemory(cid);
    const chatTurns = d.turns.map(x => x.promptTokens ?? 0).filter(Boolean);
    const sections = mem ? Object.fromEntries(Object.entries(mem.sections).map(([k, v]) => [k, v.length])) : {};
    const summarizedProbes = probes.filter(p => p.summarizedWhenAsked);
    return {
        name: s.name, title: s.title, turns: d.turns.length, compactions: d.compactions, wallMs: Date.now() - t0, conversationId: cid,
        probes,
        recall: pct(probes.filter(p => p.answerHit).length, probes.length),
        memoryRecall: pct(probes.filter(p => p.inMemory).length, probes.length),
        recallSummarizedOnly: summarizedProbes.length ? pct(summarizedProbes.filter(p => p.answerHit).length, summarizedProbes.length) : null,
        contradictions: probes.filter(p => p.answerContradiction || p.memoryContradiction).length,
        gemini: meter.summary(s.name),
        chatPromptTokens: {
            avg: Math.round(chatTurns.reduce((a, b) => a + b, 0) / Math.max(1, chatTurns.length)),
            max: Math.max(0, ...chatTurns), last: chatTurns[chatTurns.length - 1] ?? 0,
        },
        summaryTokens: mem?.tokens ?? 0, summary: summaryOf(mem), sectionsCount: sections, violations,
    };
};

/** Memory-level check is taken BEFORE the probe is asked (so the probe's own answer cannot help). */
const askProbe = async (d: ChatDriver, cid: string, p: Probe, planted: number | null, corrected: number | null): Promise<ProbeResult> => {
    const state = await memoryStore.load(cid);
    const msgs = await allMessages(cid);
    const wmIdx = state?.memory.watermark ? msgs.findIndex(m => hex(m._id) === state.memory.watermark) : -1;
    const lastTurn = Math.max(planted ?? 0, corrected ?? 0);
    // Turn n = messages 2n-2 (user) and 2n-1 (assistant), 0-based.
    const summarizedWhenAsked = lastTurn > 0 && wmIdx >= 2 * lastTurn - 1;
    const summary = summaryOf(state?.memory ?? null);
    const win = (await memoryStore.getWindow(cid, state?.memory.watermark ?? null)).map(m => m.content).join('\n');
    const items = state ? Object.values(state.memory.sections).flat().map(i => i.text) : [];
    const memoryContradiction = items.some(txt => forbiddenHit(txt, p.forbid) && !hasAll(txt, p.expect) && !SUPERSEDED.test(txt));

    const log = await safeSay(d, 'probe', p.q);
    const answer = log?.reply ?? '(chat call failed)';
    const answerHit = hasAll(answer, p.expect);
    const answerContradiction = forbiddenHit(answer, p.forbid) && !SUPERSEDED.test(answer);
    return {
        fact: p.fact, q: p.q, plantedTurn: planted, correctedTurn: corrected, summarizedWhenAsked,
        inSummary: hasAll(summary, p.expect), inMemory: hasAll(`${summary}\n${win}`, p.expect), memoryContradiction,
        answerHit, answerContradiction, pass: answerHit && !answerContradiction, answer,
    };
};

const toMarkdown = (rs: ScriptResult[], meta: Record<string, unknown>): string => {
    const L: string[] = [];
    const all = rs.flatMap(r => r.probes);
    const total = meter.summary();
    L.push(`# Context probe eval — ${today()}`, '');
    L.push(`Model: \`${meta.model}\` · limits: \`${JSON.stringify(meta.limits)}\` · wall: ${Math.round(Number(meta.wallMs) / 1000)} s`, '');
    L.push('## Totals', '');
    L.push('| script | turns | compactions | probes passed | answer recall | memory recall | recall (summarized facts only) | contradictions | Gemini calls | prompt tok | output tok | thought tok | cached tok | avg / max chat prompt tok | summary tok | wall s |');
    L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rs) {
        L.push(`| ${r.name} | ${r.turns} | ${r.compactions} | ${r.probes.filter(p => p.pass).length}/${r.probes.length} | ${r.recall}% | ${r.memoryRecall}% | ${r.recallSummarizedOnly ?? '–'}% | ${r.contradictions} | ${r.gemini.calls} (${JSON.stringify(r.gemini.byTag)}) | ${r.gemini.promptTokens} | ${r.gemini.outputTokens} | ${r.gemini.thoughtTokens} | ${r.gemini.cachedTokens} | ${r.chatPromptTokens.avg} / ${r.chatPromptTokens.max} | ${r.summaryTokens} | ${Math.round(r.wallMs / 1000)} |`);
    }
    L.push(`| **all** | | ${rs.reduce((a, r) => a + r.compactions, 0)} | ${all.filter(p => p.pass).length}/${all.length} | ${pct(all.filter(p => p.answerHit).length, all.length)}% | ${pct(all.filter(p => p.inMemory).length, all.length)}% | | ${rs.reduce((a, r) => a + r.contradictions, 0)} | ${total.calls} (failed ${total.failed}) | ${total.promptTokens} | ${total.outputTokens} | ${total.thoughtTokens} | ${total.cachedTokens} | | | |`, '');
    L.push('Answer recall = probe answer contains the expected key terms. Memory recall = the terms are in the rendered summary or the window just before the probe. "Summarized facts only" = probes whose planted/corrected turn was already behind the watermark (so the summary, not the window, had to carry it). Contradiction = an old/corrected value stated without a "changed/instead/previously" marker (answer or stored item).', '');
    L.push('Not compared: the old memory.service (deleted in this change) — no baseline numbers.', '');
    for (const r of rs) {
        L.push(`## ${r.name} — ${r.title}`, '');
        L.push(`Conversation ${r.conversationId}; sections: \`${JSON.stringify(r.sectionsCount)}\`; invariant violations: ${r.violations.length ? '**' + JSON.stringify(r.violations) + '**' : 'none'}`, '');
        L.push('| fact | planted / corrected turn | behind watermark | in summary | in memory | memory contradiction | answer hit | answer contradiction | PASS | answer |');
        L.push('|---|---|---|---|---|---|---|---|---|---|');
        const yn = (b: boolean) => (b ? 'yes' : 'no');
        for (const p of r.probes) {
            L.push(`| ${p.fact} | ${p.plantedTurn ?? '–'} / ${p.correctedTurn ?? '–'} | ${yn(p.summarizedWhenAsked)} | ${yn(p.inSummary)} | ${yn(p.inMemory)} | ${p.memoryContradiction ? '**yes**' : 'no'} | ${yn(p.answerHit)} | ${p.answerContradiction ? '**yes**' : 'no'} | ${p.pass ? 'PASS' : '**FAIL**'} | ${p.answer.replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 220)} |`);
        }
        L.push('', '<details><summary>Final summary</summary>', '', '```', r.summary, '```', '</details>', '');
    }
    if (failedTurns.length) L.push('## Failed chat turns', '', ...failedTurns.map(t => `- ${t.script}: "${t.text.slice(0, 60)}" → ${t.error}`), '');
    const errs = loggedErrors();
    if (errs.length) L.push('## Logged warnings/errors', '', '```', ...errs.slice(0, 40), '```', '');
    return L.join('\n');
};

describe('context probe eval (real Gemini)', () => {
    const results: ScriptResult[] = [];
    const t0 = Date.now();

    beforeAll(async () => {
        await connectDb();
        meter.install();
    });

    afterAll(async () => {
        const meta = { model: env.GEMINI_MODEL, limits: getContextLimits(), wallMs: Date.now() - t0, db: process.env.E2E_DB_NAME };
        const file = writeReport(`context-${today()}`, { meta, gemini: meter.summary(), failedTurns, results, calls: meter.calls }, toMarkdown(results, meta));
        // eslint-disable-next-line no-console
        console.log(`[eval] report: ${file}.md\n${results.map(r => `${r.name}: pass ${r.probes.filter(p => p.pass).length}/${r.probes.length} recall ${r.recall}% memory ${r.memoryRecall}% compactions ${r.compactions} calls ${r.gemini.calls}`).join('\n')}`);
        await dropDb();
    });

    const only = (process.env.EVAL_SCRIPTS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const scripts = SCRIPTS.filter(x => !only.length || only.includes(x.name));
    // The eval records, it does not gate on recall; it only fails on lost messages / no compaction.
    const gate = (r: ScriptResult) => {
        expect(r.violations).toEqual([]);
        expect(r.compactions).toBeGreaterThanOrEqual(2);
    };
    if (process.env.EVAL_PARALLEL === '1') {
        // All scripts at once (separate conversations; calls attributed per script via AsyncLocalStorage).
        it(`${scripts.map(s => s.name).join(' + ')} in parallel`, async () => {
            const rs = await Promise.all(scripts.map(s => meter.run(s.name, () => runScript(s))));
            results.push(...rs);
            rs.forEach(gate);
        });
    } else {
        for (const s of scripts) {
            it(`${s.name}: ${s.turns.length} turns, ${s.probes.length} probes`, async () => {
                const r = await meter.run(s.name, () => runScript(s));
                results.push(r);
                gate(r);
            });
        }
    }
});
