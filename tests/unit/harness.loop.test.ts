/**
 * Harness loop with a scripted FakeModel: no network, deterministic.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runEdit } from '../../src/harness/loop';
import { FakeModel, ToolCall } from '../../src/harness/model';
import { Draft } from '../../src/harness/draft';
import { viewBlocks } from '../../src/harness/view';
import { TOOL_DECLARATIONS } from '../../src/harness/tools';
import { EDIT_SYSTEM_PROMPT } from '../../src/harness/prompt';
import { normalizeDocx } from '../../src/services/docx-engine.service';
import { buildDocx } from '../helpers/roundtrip';
import { makeSampleStructure } from '../helpers/sampleDoc';

let sample: Buffer;
let ids: { body: string; h2: string };
beforeAll(async () => {
    sample = normalizeDocx(await buildDocx(makeSampleStructure()));
    const d = await Draft.open(sample);
    const bs = viewBlocks(d);
    ids = { body: bs.find(b => b.text.startsWith('Example Corp builds'))!.id, h2: bs.find(b => b.kind === 'h2')!.id };
});

const apply = (...ops: unknown[]): ToolCall => ({ name: 'doc_apply', args: { ops } });
const finish = (summary = 'Done.'): ToolCall => ({ name: 'doc_finish', args: { summary } });
const responsesOf = (contents: any[]) => contents.filter(c => c.role === 'user').flatMap(c => c.parts ?? []).filter((p: any) => p.functionResponse).map((p: any) => p.functionResponse);
const run = (script: ConstructorParameters<typeof FakeModel>[0], extra: Partial<Parameters<typeof runEdit>[0]> = {}) => {
    const model = new FakeModel(script);
    return { model, res: runEdit({ docx: sample, version: 2, task: 'Change "backend systems" to "cloud platforms".', model, ...extra }) };
};

describe('harness loop', () => {
    it('apply + finish in one turn → committed in 1 model call; only the target block changed', async () => {
        const { model, res } = run(() => [apply({ op: 'replaceText', id: ids.body, find: 'backend systems', replace: 'cloud platforms' }), finish('Changed the wording.')]);
        const r = await res;
        expect(r.status).toBe('committed');
        expect(r.summary).toBe('Changed the wording.');
        expect(r.changedIds).toEqual([ids.body]);
        expect(r.steps).toBe(1);
        expect(model.requests).toHaveLength(1);
        expect(r.docx!.length).toBeGreaterThan(1000);
        expect(r.ops).toEqual([{ op: 'replaceText', id: ids.body, find: 'backend systems', replace: 'cloud platforms' }]);
    });

    it('first message: static system + 6 tools; brief, document, task in that order', async () => {
        const { model, res } = run(() => [finish('Nothing to do.')], { brief: '## Preferences\n- [p1] Formal tone' });
        await res;
        const req = model.requests[0];
        expect(req.system).toBe(EDIT_SYSTEM_PROMPT);
        expect(req.tools.map(t => t.name)).toEqual(['doc_read', 'doc_outline', 'doc_search', 'doc_table', 'doc_apply', 'doc_finish']);
        expect(req.tools).toBe(TOOL_DECLARATIONS);
        const first = (req.contents[0].parts![0] as any).text as string;
        expect(first.indexOf('[CONVERSATION BRIEF]')).toBe(0);
        expect(first.indexOf('[DOCUMENT]')).toBeGreaterThan(first.indexOf('Formal tone'));
        expect(first.indexOf('[TASK]')).toBeGreaterThan(first.indexOf('[DOCUMENT]'));
        expect(first).toContain(`${ids.body} p Example Corp builds`);
        expect(req.thinking).toBe('low');
    });

    it('a failed op returns error + hint; the model fixes it next turn', async () => {
        const { model, res } = run(step => step === 1
            ? [apply({ op: 'replaceText', id: ids.body, find: 'Backend Systems', replace: 'x' })]
            : [apply({ op: 'replaceText', id: ids.body, find: 'backend systems', replace: 'cloud platforms' }), finish()]);
        const r = await res;
        expect(r.status).toBe('committed');
        expect(r.steps).toBe(2);
        const out = responsesOf(model.requests[1].contents)[0].response.output as string;
        expect(out).toMatch(/op 1 FAILED \[find-not-found\].*hint: the block has it with different case/);
    });

    it('the model content is appended unchanged (thought signatures kept)', async () => {
        const { model, res } = run(step => step === 1 ? [{ name: 'doc_read', args: { ids: [ids.body] } }] : [finish()]);
        await res;
        const modelTurn = model.requests[1].contents[1];
        expect(modelTurn.role).toBe('model');
        expect((modelTurn.parts![0] as any).thoughtSignature).toBe('sig');
        expect((modelTurn.parts![0] as any).functionCall.name).toBe('doc_read');
    });

    it('parallel reads in one turn get answers in order with matching ids', async () => {
        const { model, res } = run(step => step === 1
            ? [{ name: 'doc_read', args: { ids: [ids.h2] } }, { name: 'doc_search', args: { text: 'brief mate' } }]
            : [finish()]);
        await res;
        const rs = responsesOf(model.requests[1].contents);
        expect(rs.map((r: any) => r.name)).toEqual(['doc_read', 'doc_search']);
        expect(rs.map((r: any) => r.id)).toEqual(['call_1_0', 'call_1_1']);
        expect(rs[1].response.output).toMatch(/cell Brief Mate/);
    });

    it('finish in the same turn as a failing op is refused; next turn finishes', async () => {
        const { model, res } = run(step => step === 1
            ? [apply({ op: 'replaceText', id: ids.body, find: 'nope', replace: 'x' }), finish()]
            : [finish('Could not find it.')]);
        const r = await res;
        expect(r.steps).toBe(2);
        const rs = responsesOf(model.requests[1].contents);
        expect(rs.find((x: any) => x.name === 'doc_finish').response.error).toMatch(/failed/);
        expect(r.status).toBe('no-change');
        expect(r.summary).toBe('Could not find it.');
        expect(r.docx).toBeUndefined();
    });

    it('step limit: the last step may only call doc_finish; earlier edits are committed', async () => {
        const { model, res } = run((step, _c, req) => req.only ? [finish('Partly done.')] : step === 1
            ? [apply({ op: 'replaceText', id: ids.body, find: 'backend systems', replace: 'cloud platforms' })]
            : [{ name: 'doc_read', args: { ids: [ids.body] } }], { limits: { MAX_STEPS: 3 } });
        const r = await res;
        expect(model.requests[2].only).toEqual(['doc_finish']);
        expect(r.status).toBe('committed');
        expect(r.summary).toBe('Partly done.');
    });

    it('a model that never finishes is stopped; nothing is committed', async () => {
        const { res } = run(() => [{ name: 'doc_read', args: { ids: [ids.body] } }], { limits: { MAX_STEPS: 2 } });
        const r = await res;
        expect(r.status).toBe('aborted');
        expect(r.reason).toBe('step-limit');
        expect(r.docx).toBeUndefined();
    });

    it('the same error three times in a row stops the run', async () => {
        const { res } = run(() => [apply({ op: 'setText', id: 'BADBAD00', text: 'x' })]);
        const r = await res;
        expect(r.status).toBe('aborted');
        expect(r.reason).toBe('repeated-error');
        expect(r.steps).toBe(3);
    });

    it('a failing model call aborts with the document unchanged', async () => {
        const { res } = run(() => new Error('503 overloaded'));
        const r = await res;
        expect(r).toMatchObject({ status: 'aborted', reason: 'model-error' });
        expect(r.docx).toBeUndefined();
    });

    it('answering without tools twice aborts', async () => {
        const { res } = run(() => []);
        const r = await res;
        expect(r).toMatchObject({ status: 'aborted', reason: 'no-tool-call', steps: 2 });
    });

    it('a verification failure at commit aborts (never returns bytes)', async () => {
        const spy = jest.spyOn(Draft.prototype, 'commit').mockRejectedValueOnce(Object.assign(new (require('../../src/harness/draft').DraftError)('verify-failed', 'verification failed: block X changed but was not edited')));
        const { res } = run(() => [apply({ op: 'replaceText', id: ids.body, find: 'backend systems', replace: 'cloud platforms' }), finish()]);
        const r = await res;
        spy.mockRestore();
        expect(r).toMatchObject({ status: 'aborted', reason: 'verify-failed' });
        expect(r.docx).toBeUndefined();
    });

    it('invalid op arguments come back as readable errors', async () => {
        const { model, res } = run(step => step === 1 ? [apply({ op: 'insert', blocks: [{ type: 'paragraph', text: 'x' }] })] : [finish()]);
        await res;
        expect(responsesOf(model.requests[1].contents)[0].response.output).toMatch(/FAILED \[bad-anchor\]: give exactly one of afterId or beforeId/);
    });

    it('writes a JSONL trace when asked', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-'));
        const { res } = run(() => [apply({ op: 'replaceText', id: ids.body, find: 'backend systems', replace: 'cloud platforms' }), finish()], { traceDir: dir });
        const r = await res;
        const lines = fs.readFileSync(path.join(dir, `${r.runId}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
        expect(lines[0]).toMatchObject({ runId: r.runId, status: 'committed', steps: 1 });
        expect(lines.some(l => l.parts?.[0]?.call === 'doc_apply')).toBe(true);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe('forgiving op arguments', () => {
    it('replaceText with `text` = words in the block → used as find', async () => {
        const { res } = run(() => [apply({ op: 'replaceText', id: ids.body, text: 'backend systems', replace: 'cloud platforms' }), finish()]);
        const r = await res;
        expect(r.status).toBe('committed');
        expect(r.ops[0]).toMatchObject({ op: 'replaceText', find: 'backend systems' });
    });
    it('replaceText with `text` = the complete new block text → run as setText', async () => {
        const { res } = run(() => [apply({ op: 'replaceText', id: ids.body, text: 'Example Corp builds cloud platforms for legal technology and cloud queues.', replace: 'cloud platforms' }), finish()]);
        const r = await res;
        expect(r.status).toBe('committed');
        expect(r.ops[0]).toMatchObject({ op: 'setText', id: ids.body });
    });
    it('a one-item ids on a single-id op, and id on a multi-id op, are accepted', async () => {
        const { res } = run(() => [apply({ op: 'setText', ids: [ids.body], text: 'Short.' }, { op: 'format', id: ids.body, font: { bold: true } }), finish()]);
        const r = await res;
        expect(r.status).toBe('committed');
        expect(r.ops.map(o => o.op)).toEqual(['setText', 'format']);
    });
    it('keyed ops (the declared schema) run; an item with two op keys becomes two ops', async () => {
        const { res } = run(() => [apply(
            { replaceText: { id: ids.body, find: 'backend systems', replace: 'cloud platforms' } },
            { format: { ids: [ids.body], font: { italic: true } }, setKind: { ids: [ids.body], kind: 'quote' } },
        ), finish()]);
        const r = await res;
        expect(r.status).toBe('committed');
        expect(r.ops.map(o => o.op)).toEqual(['replaceText', 'format', 'setKind']);
    });
    it('the declared op schema is keyed, with per-op required fields', () => {
        const apply = TOOL_DECLARATIONS.find(t => t.name === 'doc_apply')!;
        const item = (apply.parametersJsonSchema as any).properties.ops.items;
        expect(item.properties.replaceText.required).toEqual(['id', 'find', 'replace']);
        expect(item.properties.setText.required).toEqual(['id', 'text']);
        expect(item.properties.replaceText.properties.text).toBeUndefined();
    });
});
