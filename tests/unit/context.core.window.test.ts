/** window.ts — which span to fold into the summary. */
import { selectSpan } from '../../src/context/window';
import { messageTokens } from '../../src/context/tokens';
import { emptyMemory } from '../../src/context/summary';
import { CONTEXT_LIMITS, type ContextLimits, type WindowMessage, type ConversationMemory } from '../../src/context/types';

const limits = (o: Partial<ContextLimits> = {}): ContextLimits => ({ ...CONTEXT_LIMITS, WINDOW_HIGH: 1000, WINDOW_LOW: 500, MIN_RECENT: 4, ...o });
/** n alternating user/assistant messages, each exactly `tok` tokens (content tok-4 tokens of ASCII). */
const conv = (n: number, tok = 100, firstRole: 'user' | 'assistant' = 'user'): WindowMessage[] =>
    Array.from({ length: n }, (_, i) => ({
        _id: `m${i}`,
        role: (i % 2 === 0) === (firstRole === 'user') ? 'user' : 'assistant',
        content: 'x'.repeat((tok - 4) * 4),
        createdAt: new Date(1_700_000_000_000 + i * 1000),
    }));
const total = (w: WindowMessage[]) => w.reduce((s, m) => s + messageTokens(m), 0);

describe('selectSpan', () => {
    it('sanity: test messages have the intended size', () => {
        expect(messageTokens(conv(1)[0])).toBe(100);
    });

    it('returns [] when the window is at or below WINDOW_HIGH', () => {
        expect(selectSpan([], null, limits())).toEqual([]);
        expect(selectSpan(conv(10), null, limits())).toEqual([]); // exactly 1000
    });

    it('folds the oldest messages until the window is <= WINDOW_LOW (hysteresis)', () => {
        const w = conv(12); // 1200 > 1000
        const span = selectSpan(w, null, limits());
        expect(span).toEqual(w.slice(0, 8)); // 1200 - 800 = 400 <= 500; 7 would leave 500 but ends on user → extend to 8
        expect(total(w.slice(span.length))).toBeLessThanOrEqual(500);
    });

    it('is oldest-first and a prefix of the window', () => {
        const w = conv(30);
        const span = selectSpan(w, null, limits());
        expect(span).toEqual(w.slice(0, span.length));
    });

    it('never touches the newest MIN_RECENT messages', () => {
        const w = conv(8, 300); // 2400; to reach 500 would need folding 7
        const span = selectSpan(w, null, limits({ MIN_RECENT: 4 }));
        expect(span.length).toBe(4);
        expect(selectSpan(conv(4, 1000), null, limits({ MIN_RECENT: 4 }))).toEqual([]);
        expect(selectSpan(conv(6, 1000), null, limits({ MIN_RECENT: 6 }))).toEqual([]);
    });

    it('prefers a span that ends after an assistant message (remaining starts with user)', () => {
        const w = conv(12);
        for (const lim of [limits(), limits({ WINDOW_LOW: 400 }), limits({ WINDOW_LOW: 300 })]) {
            const span = selectSpan(w, null, lim);
            expect(span.length).toBeGreaterThan(0);
            expect(span[span.length - 1].role).toBe('assistant');
            expect(w[span.length].role).toBe('user');
        }
    });

    it('shrinks the span when extending would touch MIN_RECENT', () => {
        // 9 msgs, MIN_RECENT 4 → max fold 5 (ends on user m4). Shrink to 4 so remaining starts with user.
        const w = conv(9, 300);
        const span = selectSpan(w, null, limits({ MIN_RECENT: 4 }));
        expect(span.length).toBe(4);
        expect(w[4].role).toBe('user');
    });

    it('accepts a user-first remainder when no better boundary exists', () => {
        // all user messages: any cut is fine
        const w = conv(12).map(m => ({ ...m, role: 'user' as const }));
        expect(selectSpan(w, null, limits()).length).toBe(7);
        // all assistant: unavoidable
        const a = conv(12).map(m => ({ ...m, role: 'assistant' as const }));
        expect(selectSpan(a, null, limits()).length).toBe(7);
    });

    it('uses calibrated tokens (lastCall ratio) for the trigger and target', () => {
        const w = conv(8); // raw 800 < 1000
        expect(selectSpan(w, null, limits({ MIN_RECENT: 2 }))).toEqual([]);
        const mem: ConversationMemory = { ...emptyMemory(), lastCall: { promptTokens: 2000, totalEstimate: 1000, windowEstimate: 900, at: new Date() } };
        const span = selectSpan(w, mem, limits({ MIN_RECENT: 2 })); // calibrated 1600 > 1000; fold to <= 500 → remaining raw <= 250
        expect(span.length).toBe(6);
        expect(total(w.slice(6)) * 2).toBeLessThanOrEqual(500);
        // a ratio below 1 can keep a raw-over-HIGH window untouched
        const low: ConversationMemory = { ...emptyMemory(), lastCall: { promptTokens: 500, totalEstimate: 1000, windowEstimate: 900, at: new Date() } };
        expect(selectSpan(conv(12), low, limits())).toEqual([]); // 1200 * 0.5 = 600
    });

    it('folds at least the excess when the window has more than WINDOW_MAX_MESSAGES', () => {
        const w = conv(13, 10); // tiny tokens, far below HIGH
        const span = selectSpan(w, null, limits({ WINDOW_MAX_MESSAGES: 10, MIN_RECENT: 2 }));
        expect(span.length).toBeGreaterThanOrEqual(3);
        expect(span[span.length - 1].role).toBe('assistant'); // 3 ends on user (m2) → 4
        expect(span.length).toBe(4);
        // exactly at the cap: nothing to do
        expect(selectSpan(conv(10, 10), null, limits({ WINDOW_MAX_MESSAGES: 10, MIN_RECENT: 2 }))).toEqual([]);
    });

    it('a single huge message older than MIN_RECENT is folded alone', () => {
        const w = conv(5, 10);
        w[0] = { ...w[0], content: 'x'.repeat(20_000) }; // 5004 tokens
        const span = selectSpan(w, null, limits({ MIN_RECENT: 2 }));
        expect(span[0]).toBe(w[0]);
        expect(span.length).toBe(2); // m0 (user) + m1 (assistant)
    });

    it('does not mutate the window', () => {
        const w = conv(12);
        const copy = [...w];
        selectSpan(w, null, limits());
        expect(w).toEqual(copy);
    });
});
