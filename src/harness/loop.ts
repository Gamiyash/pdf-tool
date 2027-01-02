/**
 * The edit loop: first message (brief + block view + task) → model calls tools → … → doc_finish
 * → commit (engine normalize + verification). Limits end a run; a run that ends without a
 * verified commit leaves the stored document untouched (the caller stores nothing).
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { Content, Part } from '@google/genai';
import { Draft, DraftError } from './draft';
import { documentView } from './view';
import { ToolRunner, TOOL_DECLARATIONS } from './tools';
import { EDIT_SYSTEM_PROMPT } from './prompt';
import { ModelClient, Thinking, Usage } from './model';
import { Op } from './ops';

export interface HarnessLimits {
    MAX_STEPS: number;
    MAX_TOOL_CALLS: number;
    MAX_OPS: number;
    MAX_INPUT_TOKENS: number;
    WALL_MS: number;
    STEP_TIMEOUT_MS: number;
    /** Same error this many times in a row → stop. */
    REPEAT_ERRORS: number;
}

export const HARNESS_LIMITS: HarnessLimits = {
    MAX_STEPS: 12, MAX_TOOL_CALLS: 40, MAX_OPS: 300, MAX_INPUT_TOKENS: 250_000, WALL_MS: 180_000, STEP_TIMEOUT_MS: 90_000, REPEAT_ERRORS: 3,
};

/** Limits with env overrides HARNESS_<NAME> (read on every call, like the context limits). */
export const getHarnessLimits = (over: Partial<HarnessLimits> = {}): HarnessLimits => {
    const out = { ...HARNESS_LIMITS };
    for (const k of Object.keys(out) as (keyof HarnessLimits)[]) {
        const v = Number(process.env[`HARNESS_${k}`]);
        if (process.env[`HARNESS_${k}`] !== undefined && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return { ...out, ...over };
};

export interface EditInput {
    docx: Buffer;
    version: number;
    task: string;
    brief?: string;
    model: ModelClient;
    limits?: Partial<HarnessLimits>;
    thinking?: Thinking;
    /** Write a JSONL trace of the run here (one file per run). */
    traceDir?: string;
}

export interface TraceStep {
    step: number; ms: number; usage: Usage;
    calls: { name: string; ok: boolean; error?: string; argsChars: number; resultChars: number }[];
}

export interface EditResult {
    status: 'committed' | 'no-change' | 'aborted';
    summary: string;
    reason?: string;
    docx?: Buffer;
    changedIds: string[];
    createdIds: string[];
    deletedIds: string[];
    ops: Op[];
    steps: number;
    toolCalls: number;
    usage: Usage;
    view: { mode: string; tokens: number; blocks: number };
    model: string;
    runId: string;
    ms: number;
    trace: TraceStep[];
}

const text = (t: string): Part => ({ text: t });

const pickThinking = (task: string, viewMode: string): Thinking => {
    const env = process.env.HARNESS_THINKING as Thinking | undefined;
    if (env && ['minimal', 'low', 'medium', 'high'].includes(env)) return env;
    return viewMode === 'full' && task.length < 600 ? 'low' : 'medium';
};

export const runEdit = async (input: EditInput): Promise<EditResult> => {
    const t0 = Date.now();
    const limits = getHarnessLimits(input.limits);
    const runId = randomUUID();
    const usage: Usage = { input: 0, output: 0, thoughts: 0, cached: 0 };
    const trace: TraceStep[] = [];
    let steps = 0, toolCalls = 0;
    const base = { changedIds: [], createdIds: [], deletedIds: [], ops: [] as Op[], model: input.model.name, runId };

    let draft: Draft;
    try { draft = await Draft.open(input.docx); }
    catch (e) {
        return { ...base, status: 'aborted', reason: 'invalid-docx', summary: (e as Error).message, steps, toolCalls, usage, view: { mode: 'none', tokens: 0, blocks: 0 }, ms: Date.now() - t0, trace };
    }
    const view = documentView(draft, input.version);
    const thinking = input.thinking ?? pickThinking(input.task, view.mode);
    const runner = new ToolRunner(draft, limits.MAX_OPS);

    const first = [
        ...(input.brief?.trim() ? [`[CONVERSATION BRIEF]\n${input.brief.trim()}`] : []),
        `[DOCUMENT]\n${view.text}`,
        `[TASK]\n${input.task.trim()}`,
    ].join('\n\n');
    const contents: Content[] = [{ role: 'user', parts: [text(first)] }];

    const writeTrace = (r: EditResult) => {
        if (!input.traceDir) return;
        try {
            fs.mkdirSync(input.traceDir, { recursive: true });
            const lines = [
                JSON.stringify({ runId, model: r.model, status: r.status, reason: r.reason, summary: r.summary, task: input.task, view: r.view, steps: r.steps, toolCalls: r.toolCalls, usage: r.usage, ms: r.ms, changed: r.changedIds.length, created: r.createdIds.length, deleted: r.deletedIds.length }),
                ...trace.map(s => JSON.stringify(s)),
                ...contents.slice(1).map(c => JSON.stringify({ role: c.role, parts: (c.parts ?? []).map(p => p.functionCall ? { call: p.functionCall.name, args: p.functionCall.args } : p.functionResponse ? { result: p.functionResponse.name, response: p.functionResponse.response } : p.text ? { text: p.text.slice(0, 2000) } : {}) })),
            ];
            fs.writeFileSync(path.join(input.traceDir, `${runId}.jsonl`), lines.join('\n') + '\n');
        } catch { /* tracing never breaks an edit */ }
    };

    const end = (r: Omit<EditResult, 'steps' | 'toolCalls' | 'usage' | 'view' | 'model' | 'runId' | 'ms' | 'trace'>): EditResult => {
        const res: EditResult = { ...r, steps, toolCalls, usage, view: { mode: view.mode, tokens: view.tokens, blocks: view.blocks }, model: input.model.name, runId, ms: Date.now() - t0, trace };
        writeTrace(res);
        return res;
    };
    const abort = (reason: string, summary: string) => end({ ...base, status: 'aborted', reason, summary, ops: runner.applied });

    let finish: string | null = null;
    let nudged = false;
    let lastError: string | undefined;
    let repeats = 0;

    while (finish === null) {
        if (steps >= limits.MAX_STEPS) return abort('step-limit', `stopped after ${steps} steps without finishing`);
        if (Date.now() - t0 > limits.WALL_MS) return abort('time-limit', `stopped after ${Math.round((Date.now() - t0) / 1000)} s`);
        if (usage.input > limits.MAX_INPUT_TOKENS) return abort('token-limit', `stopped after ${usage.input} input tokens`);
        steps++;
        const lastStep = steps === limits.MAX_STEPS;
        if (lastStep) contents.push({ role: 'user', parts: [text('Step limit reached. Call doc_finish now; the summary must say what was done and what is still missing.')] });

        const ts = Date.now();
        let turn;
        try {
            turn = await input.model.generate({ system: EDIT_SYSTEM_PROMPT, contents, tools: TOOL_DECLARATIONS, thinking, timeoutMs: limits.STEP_TIMEOUT_MS, ...(lastStep ? { only: ['doc_finish'] } : {}) });
        } catch (e) {
            return abort('model-error', `the AI service failed: ${(e as Error).message.slice(0, 300)}`);
        }
        for (const k of Object.keys(usage) as (keyof Usage)[]) usage[k] += turn.usage[k];
        contents.push(turn.content);
        const stepTrace: TraceStep = { step: steps, ms: Date.now() - ts, usage: turn.usage, calls: [] };
        trace.push(stepTrace);

        if (!turn.calls.length) {
            if (nudged) return abort('no-tool-call', 'the AI answered without using the tools');
            nudged = true;
            contents.push({ role: 'user', parts: [text('Use the tools to edit the document, then call doc_finish.')] });
            continue;
        }

        const parts: Part[] = [];
        let failedThisTurn = 0;
        let pendingFinish: { id?: string; summary: string } | null = null;
        for (const call of turn.calls) {
            toolCalls++;
            if (toolCalls > limits.MAX_TOOL_CALLS) return abort('tool-limit', `stopped after ${limits.MAX_TOOL_CALLS} tool calls`);
            if (call.name === 'doc_finish') {
                const o = runner.run(call);
                if (o.finish !== undefined) { pendingFinish = { id: call.id, summary: o.finish }; continue; }
                parts.push({ functionResponse: { id: call.id, name: call.name, response: o.response } });
                stepTrace.calls.push({ name: call.name, ok: false, error: o.error, argsChars: JSON.stringify(call.args).length, resultChars: JSON.stringify(o.response).length });
                continue;
            }
            const o = runner.run(call);
            failedThisTurn += o.failedOps ?? (o.error ? 1 : 0);
            parts.push({ functionResponse: { id: call.id, name: call.name, response: o.response } });
            stepTrace.calls.push({ name: call.name, ok: !o.error && !o.failedOps, error: o.error, argsChars: JSON.stringify(call.args).length, resultChars: JSON.stringify(o.response).length });
            if (o.error) {
                repeats = o.error === lastError ? repeats + 1 : 1;
                lastError = o.error;
                if (repeats >= limits.REPEAT_ERRORS) return abort('repeated-error', `the same error repeated ${repeats} times: ${o.error}`);
            } else if (!o.failedOps) { repeats = 0; lastError = undefined; }
        }
        if (pendingFinish) {
            if (failedThisTurn && !lastStep) {
                parts.push({ functionResponse: { id: pendingFinish.id, name: 'doc_finish', response: { error: 'some operations in this turn failed; fix them (or leave them out), then call doc_finish again' } } });
                stepTrace.calls.push({ name: 'doc_finish', ok: false, error: 'finish-with-failures', argsChars: 0, resultChars: 0 });
            } else {
                parts.push({ functionResponse: { id: pendingFinish.id, name: 'doc_finish', response: { output: 'ok' } } });
                stepTrace.calls.push({ name: 'doc_finish', ok: true, argsChars: pendingFinish.summary.length, resultChars: 2 });
                finish = pendingFinish.summary;
            }
        }
        contents.push({ role: 'user', parts });
    }

    if (!draft.changed) return end({ ...base, status: 'no-change', summary: finish, ops: runner.applied });
    try {
        const c = await draft.commit();
        return end({ status: 'committed', summary: finish, docx: c.docx, changedIds: c.changedIds, createdIds: c.createdIds, deletedIds: c.deletedIds, ops: runner.applied });
    } catch (e) {
        if (e instanceof DraftError) return abort(e.code, e.message);
        return abort('commit-error', (e as Error).message);
    }
};
