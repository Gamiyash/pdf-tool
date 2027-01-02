/**
 * Harness eval (docs/AI_HARNESS_PLAN.md §9): edit tasks through the real loop + real Gemini on test
 * documents, scored automatically. No database: runEdit works on bytes.
 * Report: tests/eval/reports/harness-<date>.{md,json}
 *
 * Run (from Backend/): npm run eval:harness
 *   EVAL_TASKS=s-typo,b-      only tasks whose name starts with one of these (comma list)
 *   EVAL_REPEAT=3             run every task n times (stability)
 *   EVAL_CONCURRENCY=2        tasks in flight at once (default 1: free-tier per-minute quotas)
 *   HARNESS_THINKING=low      override the loop's thinking level
 * Real-document tasks: tests/fixtures/harness-tasks.local.ts (gitignored), exporting
 *   LOCAL_DOCS: Record<name, path relative to Backend/> and LOCAL_TASKS: EvalTask[].
 * Their summaries are left out of the report (they quote user documents).
 */
import fs from 'fs';
import path from 'path';
import { runEdit, type EditResult } from '../../src/harness/loop';
import { GeminiModel } from '../../src/harness/model';
import { normalizeDocx } from '../../src/services/docx-engine.service';
import { DocumentService } from '../../src/services/document.service';
import { makeSampleStructure } from '../helpers/sampleDoc';
import { buildRichDocx, buildBigDocx } from '../helpers/richDoc';
import { TASKS, type EvalTask } from './harness.tasks';
import { Check, integrityProblems } from './harness.check';

const ROOT = path.join(__dirname, '..', '..');
const LOCAL_FILE = path.join(ROOT, 'tests', 'fixtures', 'harness-tasks.local.ts');
const REPORT_DIR = path.join(__dirname, 'reports');
const SMALL = { calls: 3, input: 8000, ms: 15000 };

interface RunResult {
    name: string; doc: string; local: boolean; rep: number; small: boolean;
    pass: boolean; statusOk: boolean; integrityOk: boolean; checksOk: boolean; budgetOk: boolean | null;
    status: string; reason?: string; calls: number; steps: number; input: number; output: number; thoughts: number; ms: number;
    view: string; failures: string[]; summary: string; ops: number; error?: string;
}

const loadLocal = (): { docs: Record<string, string>; tasks: EvalTask[] } => {
    if (!fs.existsSync(LOCAL_FILE)) return { docs: {}, tasks: [] };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const m = require(LOCAL_FILE) as { LOCAL_DOCS?: Record<string, string>; LOCAL_TASKS?: EvalTask[] };
    const docs = Object.fromEntries(Object.entries(m.LOCAL_DOCS ?? {}).filter(([, p]) => fs.existsSync(path.join(ROOT, p))));
    return { docs, tasks: (m.LOCAL_TASKS ?? []).filter(t => docs[t.doc]) };
};

const docCache = new Map<string, Promise<Buffer>>();
const getDoc = (key: string, local: Record<string, string>): Promise<Buffer> => {
    if (!docCache.has(key)) {
        const make = async (): Promise<Buffer> => {
            if (key === 'sample') return normalizeDocx(await new DocumentService().buildDocx(makeSampleStructure()));
            if (key === 'rich') return normalizeDocx(await buildRichDocx());
            if (key === 'big') return normalizeDocx(await buildBigDocx(3000));
            return fs.readFileSync(path.join(ROOT, local[key]));
        };
        docCache.set(key, make());
    }
    return docCache.get(key)!;
};

const runOne = async (t: EvalTask, rep: number, local: Record<string, string>): Promise<RunResult> => {
    const isLocal = !!local[t.doc];
    const base = { name: t.name, doc: t.doc, local: isLocal, rep, small: !!t.small };
    let r: EditResult;
    const docx = await getDoc(t.doc, local);
    try {
        // A per-minute quota hit (429) is infrastructure, not a harness result: wait and run again.
        for (let attempt = 0; ; attempt++) {
            r = await runEdit({ docx, version: 1, task: t.task, model: new GeminiModel('main'), traceDir: path.join(ROOT, 'logs', 'harness', 'eval') });
            const quota = r.status === 'aborted' && r.reason === 'model-error' && /\b429\b|quota|RESOURCE_EXHAUSTED/i.test(r.summary);
            if (!quota || attempt >= 4) break;
            // eslint-disable-next-line no-console
            console.log(`quota hit on ${t.name}, waiting 65 s (attempt ${attempt + 1})`);
            await new Promise(res => setTimeout(res, 65_000));
        }
    } catch (e) {
        const error = String((e as Error)?.message ?? e).slice(0, 300);
        return { ...base, pass: false, statusOk: false, integrityOk: true, checksOk: false, budgetOk: null, status: 'error', calls: 0, steps: 0, input: 0, output: 0, thoughts: 0, ms: 0, view: '', failures: [error], summary: '', ops: 0, error };
    }
    const expect = t.expect ?? ['committed'];
    const statusOk = (expect as string[]).includes(r.status);
    const integrity = await integrityProblems(docx, r);
    const c = await Check.build(docx, r);
    if (statusOk && t.check) {
        try { t.check(c); } catch (e) { c.failures.push(`check threw: ${(e as Error).message}`); }
    }
    const failures = [
        ...(statusOk ? [] : [`status ${r.status}${r.reason ? ` (${r.reason})` : ''}, want ${expect.join('|')}`]),
        ...integrity.map(p => `integrity: ${p}`),
        ...c.failures,
        ...(/\b(?=[0-9A-F]*\d)(?=[0-9A-F]*[A-F])[0-9A-F]{8}\b/.test(r.summary) ? [`summary shows a block id: "${r.summary.slice(0, 120)}"`] : []),
    ];
    let budgetOk: boolean | null = null;
    if (r.status === 'aborted') budgetOk = null;
    else if (t.small) budgetOk = r.toolCalls <= SMALL.calls && r.usage.input <= SMALL.input && r.ms <= SMALL.ms;
    else if (t.maxCalls) budgetOk = r.toolCalls <= t.maxCalls;
    return {
        ...base,
        pass: statusOk && integrity.length === 0 && c.failures.length === 0,
        statusOk, integrityOk: integrity.length === 0, checksOk: c.failures.length === 0, budgetOk,
        status: r.status, reason: r.reason, calls: r.toolCalls, steps: r.steps,
        input: r.usage.input, output: r.usage.output, thoughts: r.usage.thoughts, ms: r.ms,
        view: `${r.view.mode}/${r.view.tokens}t`, failures, summary: r.summary, ops: r.ops.length,
    };
};

const pool = async <T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> => {
    const out: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
    return out;
};

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };

const report = (runs: RunResult[], model: string) => {
    const budgeted = runs.filter(r => r.budgetOk !== null);
    const small = runs.filter(r => r.small);
    const stats = {
        model, date: new Date().toISOString(), runs: runs.length,
        passRate: pct(runs.filter(r => r.pass).length, runs.length),
        integrityRate: pct(runs.filter(r => r.integrityOk).length, runs.length),
        budgetRate: pct(budgeted.filter(r => r.budgetOk).length, budgeted.length),
        smallBudgetRate: pct(small.filter(r => r.budgetOk).length, small.length),
        msP50: quantile(runs.map(r => r.ms), 0.5), msP95: quantile(runs.map(r => r.ms), 0.95),
        callsAvg: Math.round((runs.reduce((a, r) => a + r.calls, 0) / Math.max(1, runs.length)) * 10) / 10,
        inputTotal: runs.reduce((a, r) => a + r.input, 0), outputTotal: runs.reduce((a, r) => a + r.output + r.thoughts, 0),
    };
    const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const lines = [
        `# Harness eval — ${stats.date.slice(0, 10)} (${model})`, '',
        `Pass **${stats.passRate}%** (${runs.filter(r => r.pass).length}/${runs.length}) · integrity ${stats.integrityRate}% · budgets ${stats.budgetRate}% (small edits ${stats.smallBudgetRate}%)`,
        `Latency p50 ${(stats.msP50 / 1000).toFixed(1)} s, p95 ${(stats.msP95 / 1000).toFixed(1)} s · avg ${stats.callsAvg} calls · tokens in ${stats.inputTotal}, out+thinking ${stats.outputTotal}`, '',
        '| task | doc | pass | status | calls | in tok | s | budget | failures / summary |',
        '|---|---|---|---|---|---|---|---|---|',
        ...runs.map(r => {
            // Local (real-user) documents: their text stays out of the files; the console has it.
            const detail = r.local
                ? (r.failures.length ? `${r.failures.length} failure(s), see console` : '')
                : (r.failures.length ? r.failures.join('; ') : r.summary);
            return `| ${r.name}${r.rep ? ` #${r.rep + 1}` : ''} | ${r.local ? 'local' : r.doc} | ${r.pass ? '✅' : '❌'} | ${r.status} | ${r.calls} | ${r.input} | ${(r.ms / 1000).toFixed(1)} | ${r.budgetOk === null ? '' : r.budgetOk ? 'ok' : 'over'} | ${esc(detail).slice(0, 220)} |`;
        }),
    ];
    const redacted = runs.map(r => (r.local ? { ...r, summary: '', failures: r.failures.map(() => '(local)') } : r));
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const base = path.join(REPORT_DIR, `harness-${stats.date.slice(0, 10)}`);
    fs.writeFileSync(`${base}.json`, JSON.stringify({ stats, runs: redacted }, null, 2));
    fs.writeFileSync(`${base}.md`, `${lines.join('\n')}\n`);
    return { stats, lines, base };
};

describe('harness eval (real Gemini)', () => {
    it('runs the edit tasks and meets the plan targets', async () => {
        const local = loadLocal();
        const filter = (process.env.EVAL_TASKS ?? '').split(',').map(s => s.trim()).filter(Boolean);
        const tasks = [...TASKS, ...local.tasks].filter(t => !filter.length || filter.some(f => t.name.startsWith(f)));
        const repeat = Math.max(1, Number(process.env.EVAL_REPEAT ?? 1));
        const jobs = tasks.flatMap(t => Array.from({ length: repeat }, (_, rep) => ({ t, rep })));
        const concurrency = Math.max(1, Number(process.env.EVAL_CONCURRENCY ?? 1));

        const runs = await pool(jobs, concurrency, async ({ t, rep }) => {
            const r = await runOne(t, rep, local.docs);
            // eslint-disable-next-line no-console
            console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name}${repeat > 1 ? ` #${rep + 1}` : ''} · ${r.status} · ${r.calls} calls · ${r.input} in · ${(r.ms / 1000).toFixed(1)} s${r.budgetOk === false ? ' · OVER BUDGET' : ''}${r.failures.length ? `\n   ${r.failures.join('\n   ')}` : ''}`);
            return r;
        });
        const { stats, lines, base } = report(runs, new GeminiModel('main').name);
        // eslint-disable-next-line no-console
        console.log(`${lines.slice(0, 4).join('\n')}\nreport: ${base}.md`);

        expect(stats.integrityRate).toBe(100);
        expect(stats.passRate).toBeGreaterThanOrEqual(90);
    });
});
