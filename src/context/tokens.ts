/**
 * Token estimates for the context manager (docs/CONTEXT_PLAN.md §3.3).
 *
 * Deterministic and cheap: ASCII ≈ 4 chars per token, every non-ASCII code point = 1 token
 * (CJK, emoji, accented text tokenize far worse than English). The real count comes back from
 * Gemini (`promptTokenCount`) and is used to calibrate these estimates via memory.lastCall.
 */
import type { ConversationMemory, WindowMessage } from './types';

/** Per-message overhead (role marker, turn separators). */
const MESSAGE_OVERHEAD = 4;
const RATIO_MIN = 0.5;
const RATIO_MAX = 3;

export const estimateTokens = (text: string): number => {
    if (!text) return 0;
    let ascii = 0;
    let other = 0;
    for (const ch of text) {
        if (ch.codePointAt(0)! < 128) ascii++;
        else other++;
    }
    return Math.max(1, Math.ceil(ascii / 4) + other);
};

export const messageTokens = (m: WindowMessage): number => estimateTokens(m.content ?? '') + MESSAGE_OVERHEAD;

/** Scale an estimate by memory.lastCall (promptTokens / totalEstimate), ratio clamped to [0.5, 3]; no lastCall → estimate unchanged. */
export const calibrate = (estimate: number, memory: ConversationMemory | null): number => {
    const lc = memory?.lastCall;
    if (!lc) return estimate;
    const { promptTokens, totalEstimate } = lc;
    if (!Number.isFinite(promptTokens) || !Number.isFinite(totalEstimate) || promptTokens <= 0 || totalEstimate <= 0) return estimate;
    const ratio = Math.min(RATIO_MAX, Math.max(RATIO_MIN, promptTokens / totalEstimate));
    return Math.round(estimate * ratio);
};
