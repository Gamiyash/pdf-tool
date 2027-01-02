/**
 * ContextManager — the one builder of what an AI call receives (docs/CONTEXT_PLAN.md §3.1).
 *
 *   [system instruction]   static per purpose, passed in by the caller, returned unchanged (cache prefix)
 *   user: [CONVERSATION BRIEF] (structured summary, omitted when empty) + [DOCUMENT STATE] (from the DB)
 *   the recent window: every message after the summary watermark, verbatim, with document events
 *         newer than the watermark interleaved by time as "[DOCUMENT EVENT] …" user text
 *   the new user message (if given)
 *
 * Consecutive same-role contents are merged so roles alternate and the first is 'user'.
 * build() is read-only: compaction only runs from afterChatCall(), after the reply.
 */
import type { Content } from '@google/genai';
import { Types } from 'mongoose';
import { loggerUtil } from '../utils/logger.util';
import { ConversationRepository } from '../repositories/conversation.repository';
import { DocumentVersionRepository } from '../repositories/document-version.repository';
import type { IConversation } from '../models/conversation.model';
import { estimateTokens, messageTokens } from './tokens';
import { emptyMemory, renderSummary } from './summary';
import { memoryStore } from './memory.store';
import { compactor } from './compactor';
import { headingOutline } from './doc-outline';
import {
    BuiltContext, ContextPurpose, ContextStats, ConversationMemory, DocEvent, DocEventKind,
    WindowMessage, getContextLimits,
} from './types';

export const BRIEF_TAG = '[CONVERSATION BRIEF]';
export const STATE_TAG = '[DOCUMENT STATE]';
export const EVENT_TAG = '[DOCUMENT EVENT]';
export const NOTE_TAG = '[NOTE]';

const KIND_LABEL: Record<DocEventKind, string> = {
    create: 'created',
    ai_edit: 'AI edit',
    user_edit: 'user edit',
    restore: 'restored',
};

const time = (d: unknown): number => {
    const t = new Date(d as any).getTime();
    return Number.isFinite(t) ? t : 0;
};

/** "v5 · AI edit · Shortened the conclusion · changed 4 blocks" */
export const docEventLine = (ev: DocEvent): string => {
    const parts = [`v${ev.version}`, KIND_LABEL[ev.kind] ?? ev.kind, (ev.text ?? '').replace(/\s+/g, ' ').trim()];
    if (typeof ev.changed === 'number') parts.push(`changed ${ev.changed} block${ev.changed === 1 ? '' : 's'}`);
    return parts.filter(Boolean).join(' · ');
};

/** Seconds-resolution creation time of the watermark message (from its ObjectId); null = no watermark. */
const watermarkTime = (watermark: string | null): number | null => {
    if (!watermark) return null;
    try {
        return new Types.ObjectId(watermark).getTimestamp().getTime();
    } catch {
        return null;
    }
};

/** Heading lines from a legacy embedded DocumentStructure (no stored docx row yet). */
const legacyOutline = (structure: any, max = 40): string[] => {
    const out: string[] = [];
    const walk = (sections: any[] | undefined) => {
        for (const s of sections ?? []) {
            if (out.length >= max) return;
            const level = Number(s?.level);
            const text = typeof s?.content === 'string' ? s.content.replace(/\s+/g, ' ').trim() : '';
            if (s?.type === 'heading' && level >= 1 && level <= 3 && text) out.push(`${'#'.repeat(level)} ${text}`);
            if (Array.isArray(s?.sections)) walk(s.sections);
        }
    };
    walk(structure?.sections);
    return out;
};

type Item =
    | { kind: 'msg'; at: number; role: 'user' | 'model'; text: string; tokens: number }
    | { kind: 'event'; at: number; role: 'user'; text: string; tokens: number };

/** Append text as a part, merging into the previous content when the role is the same. */
const push = (contents: Content[], role: 'user' | 'model', text: string): void => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts!.push({ text });
    else contents.push({ role, parts: [{ text }] });
};

export class ContextManager {
    private conversationRepo = new ConversationRepository();
    private versionRepo = new DocumentVersionRepository();

    /**
     * Never compacts and never changes the summary. The only possible write is the one-time migration of a
     * legacy summary inside memoryStore.load (compare-and-set, safe to run concurrently).
     */
    async build(
        conversationId: string,
        purpose: ContextPurpose,
        opts: { systemInstruction: string; newUserMessage?: string },
    ): Promise<BuiltContext> {
        const limits = getContextLimits();
        const [loaded, conv] = await Promise.all([
            memoryStore.load(conversationId),
            this.conversationRepo.findById(conversationId),
        ]);
        const memory: ConversationMemory = loaded?.memory ?? emptyMemory();
        const docEvents: DocEvent[] = loaded?.docEvents ?? [];

        // ── window ────────────────────────────────────────────────────────────
        let window = await memoryStore.getWindow(conversationId, memory.watermark, 'newest');
        const capped = window.length > limits.WINDOW_MAX_MESSAGES;
        if (capped) {
            loggerUtil.warn('Context window above WINDOW_MAX_MESSAGES — compaction is lagging; keeping the newest', {
                conversationId, windowMessages: window.length, kept: limits.WINDOW_MAX_MESSAGES,
            });
            window = window.slice(-limits.WINDOW_MAX_MESSAGES);
        }
        window = window.filter(m => typeof m.content === 'string' && m.content.trim().length > 0);

        // ── brief + document state ────────────────────────────────────────────
        const summary = renderSummary(memory.sections).trim();
        const brief = summary ? `${BRIEF_TAG}\n${summary}` : '';
        const wmTime = watermarkTime(memory.watermark);
        // Events at/after this time are shown in the window, in sequence; the state block lists only older ones.
        const cappedFrom = capped && window.length ? time(window[0].createdAt) : -Infinity;
        const floor = Math.max(wmTime ?? -Infinity, cappedFrom);
        const state = await this.documentState(conversationId, conv, docEvents.filter(ev => time(ev.at) < floor), limits.DOC_EVENTS_IN_STATE);
        const head = [brief, state].filter(Boolean).join('\n\n');

        // ── interleave window messages and document events newer than the watermark ──
        const items: Item[] = window.map((m: WindowMessage) => ({
            kind: 'msg' as const,
            at: time(m.createdAt),
            role: m.role === 'assistant' ? 'model' as const : 'user' as const,
            text: m.content,
            tokens: messageTokens(m),
        }));
        for (const ev of docEvents) {
            const at = time(ev.at);
            if (at < floor) continue;
            const text = `${EVENT_TAG} ${docEventLine(ev)}`;
            items.push({ kind: 'event', at, role: 'user', text, tokens: estimateTokens(text) });
        }
        // Stable sort by time; on a tie a message comes before an event (the chat reply precedes the edit).
        const order = items.map((it, i) => ({ it, i }));
        order.sort((a, b) => a.it.at - b.it.at || (a.it.kind === b.it.kind ? a.i - b.i : a.it.kind === 'msg' ? -1 : 1));

        // ── contents ──────────────────────────────────────────────────────────
        const contents: Content[] = [];
        push(contents, 'user', head);
        if (capped) push(contents, 'user', `${NOTE_TAG} Older messages of this conversation are not shown here (the memory update is behind). Ask the user if something earlier is unclear.`);
        for (const { it } of order) push(contents, it.role, it.text);
        if (opts.newUserMessage !== undefined && opts.newUserMessage.length > 0) push(contents, 'user', opts.newUserMessage);

        const summaryTokens = brief ? estimateTokens(brief) : 0;
        const docStateTokens = estimateTokens(state);
        const windowTokens = items.reduce((n, it) => n + it.tokens, 0);
        const newTokens = opts.newUserMessage ? estimateTokens(opts.newUserMessage) : 0;
        const stats: ContextStats = {
            purpose,
            summaryTokens,
            docStateTokens,
            windowTokens,
            windowMessages: window.length,
            totalEstimate: estimateTokens(opts.systemInstruction) + summaryTokens + docStateTokens + windowTokens + newTokens,
            watermark: memory.watermark,
        };

        return { systemInstruction: opts.systemInstruction, contents, stats };
    }

    /** [DOCUMENT STATE] text: from the DB (current version row / legacy JSON + document events), never from the summary. */
    private async documentState(conversationId: string, conv: IConversation | null, events: DocEvent[], inState: number): Promise<string> {
        const lines: string[] = [STATE_TAG];
        const currentVersion = conv?.document?.currentVersion ?? 0;

        if (!conv || currentVersion < 1) {
            lines.push('No document has been generated yet for this conversation.');
        } else {
            const entry = conv.document?.versions?.find(v => v.version === currentVersion);
            let row: Awaited<ReturnType<DocumentVersionRepository['getVersion']>> = null;
            try {
                row = await this.versionRepo.getVersion(conversationId, currentVersion);
            } catch (e) {
                loggerUtil.warn('Context: reading the current version row failed', { conversationId, error: (e as Error).message });
            }
            const fileName = entry?.fileName || (row?.createJson as any)?.fileName;
            const title = (entry?.structure as any)?.title || (row?.createJson as any)?.title;

            let head = `A document exists: current version v${currentVersion}`;
            if (fileName) head += `, file "${fileName}"`;
            if (title) head += `, title "${title}"`;
            lines.push(`${head}.`);

            const outline = row ? await headingOutline(row.docx) : legacyOutline(entry?.structure);
            if (outline.length) {
                lines.push('Outline (headings of the current version):');
                lines.push(...outline);
            }
        }

        const recent = events.slice(-inState);
        if (recent.length) {
            lines.push('Earlier document events (oldest first):');
            lines.push(...recent.map(docEventLine));
        }
        return lines.join('\n');
    }

    /**
     * After a chat reply was produced: store lastCall calibration, then trigger compaction WITHOUT awaiting it.
     * Never throws.
     */
    async afterChatCall(conversationId: string, stats: ContextStats, usage: { promptTokenCount?: number } | undefined): Promise<void> {
        try {
            const promptTokens = usage?.promptTokenCount;
            if (typeof promptTokens === 'number' && promptTokens > 0) {
                await memoryStore.setLastCall(conversationId, {
                    promptTokens,
                    totalEstimate: stats.totalEstimate,
                    windowEstimate: stats.windowTokens,
                    at: new Date(),
                });
            }
        } catch (e) {
            loggerUtil.error('Context: storing lastCall failed', e as Error, { conversationId });
        }

        // Fire and forget: the reply must not wait for compaction.
        Promise.resolve()
            .then(() => compactor.maybeCompact(conversationId))
            .then(result => loggerUtil.info('Context compaction check', { conversationId, result }))
            .catch(e => loggerUtil.error('Context compaction failed', e as Error, { conversationId }));
    }

    /** Append a document event; never throws (logs on failure). */
    async recordDocEvent(conversationId: string, ev: Omit<DocEvent, 'at'> & { at?: Date }): Promise<void> {
        try {
            await memoryStore.appendDocEvent(conversationId, { ...ev, at: ev.at ?? new Date() });
        } catch (e) {
            loggerUtil.error('Context: recording a document event failed', e as Error, { conversationId, kind: ev.kind, version: ev.version });
        }
    }

    /**
     * The structured summary only (preferences, decisions, facts …), for consumers that get the
     * current request separately (the edit harness). Empty string when there is none. Never throws.
     */
    async briefText(conversationId: string): Promise<string> {
        try {
            const loaded = await memoryStore.load(conversationId);
            return renderSummary((loaded?.memory ?? emptyMemory()).sections).trim();
        } catch (e) {
            loggerUtil.warn('briefText failed; continuing without a brief', { conversationId, error: (e as Error).message });
            return '';
        }
    }

    /** Plain-text rendering of a built context (for models that take one text, e.g. prompt synthesis). */
    renderAsText(ctx: BuiltContext): string {
        const blocks: string[] = [];
        for (const c of ctx.contents) {
            for (const p of c.parts ?? []) {
                const text = p.text ?? '';
                if (!text) continue;
                if (c.role === 'user' && (text.startsWith(BRIEF_TAG) || text.startsWith(STATE_TAG) || text.startsWith(EVENT_TAG))) {
                    blocks.push(text);
                } else {
                    blocks.push(`[${c.role === 'model' ? 'ASSISTANT' : 'USER'}]: ${text}`);
                }
            }
        }
        return blocks.join('\n\n');
    }
}

export const contextManager = new ContextManager();
