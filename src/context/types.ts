/**
 * Context manager — shared contract (docs/CONTEXT_PLAN.md).
 *
 * Module ownership (one owner per file):
 *   tokens.ts, summary.ts, window.ts, memory.store.ts, compactor.ts  → memory core
 *   context-manager.ts + wiring in chat / synthesis / document controller → integration
 *   tests/e2e/**, tests/eval/**                                           → e2e
 */
import type { Content } from '@google/genai';

export type ContextPurpose = 'chat' | 'edit' | 'create';

export const SECTION_KEYS = ['goal', 'preferences', 'decisions', 'openItems', 'facts'] as const;
export type SectionKey = typeof SECTION_KEYS[number];

/** Id prefix per section: g1, p1, d1, o1, f1 … (never reused within a conversation). */
export const SECTION_PREFIX: Record<SectionKey, string> = {
    goal: 'g', preferences: 'p', decisions: 'd', openItems: 'o', facts: 'f',
};

export interface MemoryItem {
    id: string;
    text: string;
    /** _id (hex) of the newest message of the span this item came from. */
    from?: string;
}

export type MemorySections = Record<SectionKey, MemoryItem[]>;

/** Stored on the conversation as `memory`. */
export interface ConversationMemory {
    schemaVersion: 1;
    sections: MemorySections;
    /** _id (hex) of the last message covered by the summary; null = nothing summarized yet. */
    watermark: string | null;
    /** Number of messages covered by the summary. */
    summarizedCount: number;
    /** Next numeric suffix per section prefix, so ids are never reused. */
    nextId: Record<SectionKey, number>;
    /** Estimated tokens of the rendered summary. */
    tokens: number;
    /** Real promptTokenCount of the last chat call, and our estimates for that same call (calibration). */
    lastCall?: { promptTokens: number; totalEstimate: number; windowEstimate: number; at: Date };
    /** ISO time of the newest document event already folded into the summary. */
    eventsUntil?: string;
    /** A consolidate pass was rejected at this summary size: do not retry until the summary grows ~20 % past it. */
    consolidateFloor?: number;
    updatedAt: Date;
}

/** Changes returned by the compaction model; applied by code (anchored merge). */
export interface MemoryChanges {
    add?: Partial<Record<SectionKey, string[]>>;
    update?: { id: string; text: string }[];
    remove?: string[];
}

export type DocEventKind = 'create' | 'ai_edit' | 'user_edit' | 'restore';

/** Stored on the conversation as `docEvents` (newest last, capped at DOC_EVENTS_KEEP). */
export interface DocEvent {
    at: Date;
    version: number;
    author: 'ai' | 'user';
    kind: DocEventKind;
    text: string;
    /** Number of changed blocks/sections when known. */
    changed?: number;
    /** user_edit only: time of the newest save merged into this event (`at` stays the first save). */
    lastAt?: Date;
}

/** Minimal message shape the context code needs (IMessage satisfies it). */
export interface WindowMessage {
    _id: unknown;
    role: 'user' | 'assistant';
    content: string;
    createdAt: Date;
}

export interface ContextStats {
    purpose: ContextPurpose;
    summaryTokens: number;
    docStateTokens: number;
    windowTokens: number;
    windowMessages: number;
    totalEstimate: number;
    watermark: string | null;
}

export interface BuiltContext {
    /** Static per purpose (cacheable prefix). */
    systemInstruction: string;
    /** brief + document state, then the window, then the new user message (if given). Roles alternate. */
    contents: Content[];
    stats: ContextStats;
}

export const CONTEXT_LIMITS = {
    /** Compact when the recent window is larger than this (tokens). */
    WINDOW_HIGH: 16_000,
    /** Compact the oldest messages until the window is at most this (tokens). */
    WINDOW_LOW: 8_000,
    /** Never compact the newest N messages. */
    MIN_RECENT: 6,
    /** Rendered summary above this → consolidate pass. */
    SUMMARY_MAX: 3_000,
    /** Per-call time limit for the compaction / consolidate / repair model calls (ms). */
    COMPACT_TIMEOUT_MS: 60_000,
    /** After 2+ consecutive failed compactions, wait this long × 2^(failures-2) (max 30 min) before trying again. */
    COMPACT_BACKOFF_MS: 30_000,
    /** 1 = after a fold, verify that specifics (numbers, money, dates, names) survived; lost ones → one repair call. 0 = off. */
    COMPACT_REPAIR: 1,
    /** Max messages read for one window (safety cap; a window above this is compacted). */
    WINDOW_MAX_MESSAGES: 400,
    DOC_EVENTS_KEEP: 50,
    DOC_EVENTS_IN_STATE: 5,
    /** A user_edit event within this time of the previous user_edit on the same version is merged into it. */
    USER_EDIT_COALESCE_MS: 10 * 60 * 1000,
} as const;

export type ContextLimits = { -readonly [K in keyof typeof CONTEXT_LIMITS]: number };

/**
 * Limits in effect. Each can be overridden by env `CONTEXT_<NAME>` (e.g. CONTEXT_WINDOW_HIGH=1500),
 * read on every call, so tests / e2e can force compaction with short conversations.
 */
export const getContextLimits = (): ContextLimits => {
    const out = { ...CONTEXT_LIMITS } as ContextLimits;
    for (const k of Object.keys(out) as (keyof ContextLimits)[]) {
        const v = process.env[`CONTEXT_${k}`];
        if (v !== undefined && /^\d+$/.test(v)) out[k] = Number(v);
    }
    return out;
};
