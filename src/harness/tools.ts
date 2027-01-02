/**
 * The six tools the model edits with, and their handlers. Read tools never change the draft;
 * doc_apply runs ops (each fully or not at all); doc_finish ends the run. Responses are compact
 * text; errors say how to fix the call.
 */
import { FunctionDeclaration } from '@google/genai';
import { z } from 'zod';
import { Draft, DraftError } from './draft';
import { OpSchema, Op, OP_NAMES, applyOp, cleanOpArgs, zodMessage, opErrorMessage } from './ops';
import { readBlocks, outlineRange, searchBlocks, readTable } from './view';
import { ToolCall } from './model';

const str = (description: string) => ({ type: 'string', description });

const BLOCK_SCHEMA = {
    type: 'object',
    properties: {
        type: { type: 'string', enum: ['heading', 'paragraph', 'bullet', 'numbered', 'quote', 'callout', 'table'] },
        text: str('heading / paragraph / quote / callout text. Inline **bold**, *italic*, [label](https://url).'),
        level: { type: 'integer', description: 'heading level 1-3' },
        items: { type: 'array', description: 'bullet / numbered items', items: { type: 'object', properties: { text: { type: 'string' }, level: { type: 'integer', description: 'nesting 0-8, default 0' } }, required: ['text'] } },
        rows: { type: 'array', description: 'table rows; first row is the header', items: { type: 'array', items: { type: 'string' } } },
    },
    required: ['type'],
};

const ids = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const obj = (properties: Record<string, unknown>, required: string[], description?: string) =>
    ({ type: 'object', ...(description ? { description } : {}), properties, required });

/**
 * One op = an object with ONE key naming it, e.g. {"replaceText": {"id", "find", "replace"}}.
 * Each op has its own fields and required list, so constrained decoding enforces them (a flat
 * schema offering every field to every op made small models mix fields up). Flat {op, …} items
 * are still accepted by the runner.
 */
const OP_ITEM_SCHEMA = obj({
    replaceText: obj({
        id: str('block id; "*" = every block of the document'),
        find: str('the exact words inside the block to change, copied from the view'),
        replace: str('the new words ("" removes them)'),
        all: { type: 'boolean', description: 'every occurrence in the block' },
    }, ['id', 'find', 'replace'], 'change words inside one block'),
    setText: obj({
        id: str('block id (a table cell: its cell id)'),
        text: str('the complete new text of the block'),
    }, ['id', 'text'], 'rewrite one block completely'),
    insert: obj({
        afterId: str('place after this block'),
        beforeId: str('place before this block (instead of afterId)'),
        blocks: { type: 'array', items: BLOCK_SCHEMA, description: 'new blocks in order' },
    }, ['blocks'], 'add new blocks'),
    delete: obj({ ids: ids('blocks to remove (a table by its T id)') }, ['ids'], 'remove blocks'),
    setKind: obj({
        ids: ids('blocks to change'),
        kind: { type: 'string', enum: ['h1', 'h2', 'h3', 'paragraph', 'quote', 'callout', 'bullet', 'numbered'] },
    }, ['ids', 'kind'], 'turn blocks into another kind'),
    format: obj({
        ids: ids('blocks to format'),
        find: str('only these words inside the blocks (optional)'),
        font: obj({
            bold: { type: 'boolean' }, italic: { type: 'boolean' }, underline: { type: 'boolean' }, strike: { type: 'boolean' },
            color: str('hex like 1F3864'), size: { type: 'number', description: 'points' }, font: str('font name'),
            highlight: { type: 'string', enum: ['yellow', 'green', 'cyan', 'magenta', 'lightGray', 'none'] },
        }, [], 'character formatting'),
        paragraph: obj({
            align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
            spaceBefore: { type: 'number', description: 'points' }, spaceAfter: { type: 'number', description: 'points' },
            lineSpacing: { type: 'number', description: 'multiple, e.g. 1.15' },
            indentLeft: { type: 'number', description: 'points' }, indentFirstLine: { type: 'number', description: 'points' },
        }, [], 'paragraph formatting (whole blocks)'),
    }, ['ids'], 'formatting'),
    move: obj({
        ids: ids('top-level blocks to move, in order'),
        afterId: str('place after this block'),
        beforeId: str('place before this block (instead of afterId)'),
    }, ['ids'], 'reorder blocks'),
    addRow: obj({
        tableId: str('table id (T…)'),
        afterRow: { type: 'integer', description: 'insert after this row number (default: last)' },
        cells: { type: 'array', items: { type: 'string' }, description: 'cell texts' },
    }, ['tableId', 'cells'], 'add a table row'),
    deleteRow: obj({
        tableId: str('table id (T…)'),
        row: { type: 'integer', description: 'row number (r0 = first)' },
    }, ['tableId', 'row'], 'remove a table row'),
}, [], 'exactly one key: the op name');

/**
 * Keyed items ({"replaceText": {...}}) → flat ops ({op: 'replaceText', ...}). An item with several
 * op keys becomes several ops, in order. Flat items pass through.
 */
export const expandOpItems = (items: unknown[]): unknown[] =>
    items.flatMap(item => {
        if (!item || typeof item !== 'object' || typeof (item as { op?: unknown }).op === 'string') return [item];
        const keyed = Object.entries(item as Record<string, unknown>).filter(([k, v]) => OP_NAMES.includes(k as Op['op']) && v && typeof v === 'object' && !Array.isArray(v));
        return keyed.length ? keyed.map(([k, v]) => ({ op: k, ...(v as object) })) : [item];
    });

export const TOOL_DECLARATIONS: FunctionDeclaration[] = [
    {
        name: 'doc_read',
        description: 'Full text of blocks by id. For a heading id with section=true: the whole section under that heading.',
        parametersJsonSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, description: 'block ids, max 40' }, section: { type: 'boolean' } }, required: ['ids'] },
    },
    {
        name: 'doc_outline',
        description: 'Preview lines (id, kind, first words) for a range of blocks. Use it to explore a large document.',
        parametersJsonSchema: { type: 'object', properties: { fromId: { type: 'string' }, toId: { type: 'string' } } },
    },
    {
        name: 'doc_search',
        description: 'Find blocks containing text (case-insensitive; also table cells, headers, footers), or list all blocks of one kind.',
        parametersJsonSchema: { type: 'object', properties: { text: { type: 'string' }, kind: { type: 'string', enum: ['h1', 'h2', 'h3', 'p', 'ul', 'ol', 'quote', 'callout', 'ref', 'cell', 'header', 'footer'] }, regex: { type: 'boolean' } } },
    },
    {
        name: 'doc_table',
        description: 'A table as a grid of [cellId] text with row numbers r0, r1, … Edit a cell with setText on its cell id.',
        parametersJsonSchema: { type: 'object', properties: { id: { type: 'string', description: 'table id (T…)' } }, required: ['id'] },
    },
    {
        name: 'doc_apply',
        description: [
            'Apply edit operations in order. Each op applies fully or fails with an error and a hint; the other ops still apply.',
            'Each op is an object with one key, the op name: {"replaceText": {"id": "…", "find": "…", "replace": "…"}}.',
            'replaceText {id, find, replace, all?}: change words inside one block (find = exact text). id "*" = the whole document.',
            'setText {id, text}: the complete new text of one block (rewrite). Unchanged words keep their formatting. Blank lines add paragraphs after it.',
            'insert {afterId | beforeId, blocks}: new blocks; they take the formatting of similar blocks in the document.',
            'delete {ids}: remove blocks (a table by its T id). To remove a section, list its heading and every block under it.',
            'setKind {ids, kind}: turn blocks into h1/h2/h3/paragraph/quote/callout/bullet/numbered.',
            'format {ids, find?, font?, paragraph?}: formatting; with find only those words.',
            'move {ids, afterId | beforeId}: reorder top-level blocks.',
            'addRow {tableId, afterRow?, cells} / deleteRow {tableId, row}: table rows (row numbers from doc_table).',
        ].join('\n'),
        parametersJsonSchema: { type: 'object', properties: { ops: { type: 'array', items: OP_ITEM_SCHEMA, description: 'max 50' } }, required: ['ops'] },
    },
    {
        name: 'doc_finish',
        description: 'End the edit. Call it once everything the task asks is applied (it may be in the same turn as the last doc_apply), or when the task cannot be done. summary: 1-2 sentences for the user, in their language: what changed, or why nothing changed (no block ids).',
        parametersJsonSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    },
];

export const TOOL_NAMES = TOOL_DECLARATIONS.map(t => t.name!);

const ReadArgs = z.object({ ids: z.array(z.string()).min(1).max(40), section: z.boolean().optional() });
const OutlineArgs = z.object({ fromId: z.string().optional(), toId: z.string().optional() });
const SearchArgs = z.object({ text: z.string().optional(), kind: z.string().optional(), regex: z.boolean().optional() }).refine(a => a.text || a.kind, 'give text or kind');
const TableArgs = z.object({ id: z.string().min(1) });
const ApplyArgs = z.object({ ops: z.array(z.unknown()).min(1).max(50) });
const FinishArgs = z.object({ summary: z.string().min(1).max(2000) });

export interface ToolOutcome {
    response: Record<string, unknown>;
    /** Error signature (for repeated-error detection); undefined on success. */
    error?: string;
    finish?: string;
    applied?: Op[];
    failedOps?: number;
}

const fail = (error: string, hint?: string, sig?: string): ToolOutcome => ({ response: hint ? { error, hint } : { error }, error: sig ?? error });

export class ToolRunner {
    readonly applied: Op[] = [];
    constructor(private readonly d: Draft, private readonly maxOps = 300) {}

    run(call: ToolCall): ToolOutcome {
        try {
            switch (call.name) {
                case 'doc_read': {
                    const a = ReadArgs.safeParse(call.args);
                    if (!a.success) return fail(`doc_read: ${zodMessage(a.error)}`);
                    return { response: { output: readBlocks(this.d, a.data.ids, a.data.section) } };
                }
                case 'doc_outline': {
                    const a = OutlineArgs.safeParse(call.args);
                    if (!a.success) return fail(`doc_outline: ${zodMessage(a.error)}`);
                    return { response: { output: outlineRange(this.d, a.data.fromId || undefined, a.data.toId || undefined) } };
                }
                case 'doc_search': {
                    const a = SearchArgs.safeParse(call.args);
                    if (!a.success) return fail(`doc_search: ${zodMessage(a.error)}`);
                    return { response: { output: searchBlocks(this.d, a.data.text || undefined, a.data.kind || undefined, a.data.regex) } };
                }
                case 'doc_table': {
                    const a = TableArgs.safeParse(call.args);
                    if (!a.success) return fail(`doc_table: ${zodMessage(a.error)}`);
                    return { response: { output: readTable(this.d, a.data.id) } };
                }
                case 'doc_apply': return this.apply(call.args);
                case 'doc_finish': {
                    const a = FinishArgs.safeParse(call.args);
                    if (!a.success) return fail(`doc_finish: ${zodMessage(a.error)}`);
                    return { response: { output: 'ok' }, finish: a.data.summary.trim() };
                }
                default:
                    return fail(`unknown tool ${call.name}`, `tools: ${TOOL_NAMES.join(', ')}`);
            }
        } catch (e) {
            if (e instanceof DraftError) return fail(e.message, e.hint, `${call.name}:${e.code}`);
            throw e;
        }
    }

    /**
     * replaceText sent with `text` instead of `find`: if the block contains that text it is the
     * text to find; otherwise the model gave the block's complete new text → run it as setText
     * (a word diff, so the outcome is what it meant and formatting is kept).
     */
    private resolveTextAlias(o: unknown): unknown {
        const a = o as Record<string, unknown>;
        if (!a || a.op !== 'replaceText' || a.find !== undefined || typeof a.text !== 'string' || typeof a.id !== 'string') return o;
        const { text, ...rest } = a;
        if (a.id !== '*' && this.d.hasPara(a.id) && !this.d.text(this.d.para(a.id).el).text.includes(text as string)) return { op: 'setText', id: a.id, text };
        return { ...rest, find: text };
    }

    private apply(args: unknown): ToolOutcome {
        const a = ApplyArgs.safeParse(args);
        if (!a.success) return fail(`doc_apply: ${zodMessage(a.error)}`, 'send { ops: [ { op: "...", ... } ] }');
        const lines: string[] = [];
        const applied: Op[] = [];
        let failed = 0;
        let sig: string | undefined;
        expandOpItems(a.data.ops).forEach((raw, i) => {
            const n = i + 1;
            if (this.applied.length + applied.length >= this.maxOps) { lines.push(`op ${n} SKIPPED: operation limit reached`); failed++; return; }
            const cleaned = this.resolveTextAlias(cleanOpArgs(raw));
            const parsed = OpSchema.safeParse(cleaned);
            if (!parsed.success) {
                failed++;
                const msg = opErrorMessage(parsed.error, cleaned);
                sig ??= `schema:${msg}`;
                lines.push(`op ${n} FAILED [invalid]: ${msg}`);
                return;
            }
            try {
                const r = applyOp(this.d, parsed.data);
                applied.push(parsed.data);
                lines.push(`op ${n} ok: ${r.note}${r.newIds?.length ? ` · new ids: ${r.newIds.join(', ')}` : ''}`);
            } catch (e) {
                if (!(e instanceof DraftError)) throw e;
                failed++;
                sig ??= `${parsed.data.op}:${e.code}:${e.message}`;
                lines.push(`op ${n} FAILED [${e.code}]: ${e.message}${e.hint ? ` — hint: ${e.hint}` : ''}`);
            }
        });
        this.applied.push(...applied);
        if (failed) lines.push(`${applied.length} applied, ${failed} failed. Fix the failed ops (only those) or leave them out.`);
        return { response: { output: lines.join('\n') }, applied, failedOps: failed, error: failed && !applied.length ? sig : undefined };
    }
}
