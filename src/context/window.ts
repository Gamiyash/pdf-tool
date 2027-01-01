/**
 * Which oldest messages to fold into the summary (docs/CONTEXT_PLAN.md §3.3): token trigger with
 * hysteresis (HIGH → LOW), never the newest MIN_RECENT, overflow cap on message count.
 */
import type { ContextLimits, ConversationMemory, WindowMessage } from './types';
import { calibrate, messageTokens } from './tokens';

/**
 * Oldest-first span to fold into the summary. Returns [] unless calibrated window tokens > limits.WINDOW_HIGH
 * (or the window has more than WINDOW_MAX_MESSAGES). Otherwise takes oldest messages until the remaining
 * window (calibrated) <= WINDOW_LOW, but never touches the newest MIN_RECENT messages. Prefers a cut where
 * the remaining window starts with a user message (span ends after an assistant message).
 */
export const selectSpan = (window: WindowMessage[], memory: ConversationMemory | null, limits: ContextLimits): WindowMessage[] => {
    const n = window.length;
    if (n === 0) return [];
    const sizes = window.map(messageTokens);
    const rawTotal = sizes.reduce((a, b) => a + b, 0);
    const excess = Math.max(0, n - limits.WINDOW_MAX_MESSAGES);
    const overHigh = calibrate(rawTotal, memory) > limits.WINDOW_HIGH;
    if (!overHigh && excess === 0) return [];

    const maxFold = Math.max(0, n - Math.max(0, limits.MIN_RECENT));
    if (maxFold === 0) return [];

    // Smallest cut that brings the remaining window to <= LOW (token trigger) / removes the excess.
    let cut = excess;
    if (overHigh) {
        let remaining = rawTotal;
        let k = 0;
        while (k < maxFold && calibrate(remaining, memory) > limits.WINDOW_LOW) remaining -= sizes[k++];
        cut = Math.max(cut, k);
    }
    cut = Math.min(cut, maxFold);
    if (cut === 0) return [];

    // Boundary: the remaining window should not start with an assistant message.
    const good = (k: number) => k >= n || window[k].role !== 'assistant';
    if (!good(cut)) {
        const minCut = Math.max(1, excess);
        let up = -1;
        for (let k = cut + 1; k <= maxFold; k++) if (good(k)) { up = k; break; }
        let down = -1;
        for (let k = cut - 1; k >= minCut; k--) if (good(k)) { down = k; break; }
        if (up >= 0 && (down < 0 || up - cut <= cut - down)) cut = up;
        else if (down >= 0) cut = down;
    }
    return window.slice(0, cut);
};
