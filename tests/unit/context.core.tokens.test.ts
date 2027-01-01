/** tokens.ts — estimates and calibration. */
import { estimateTokens, messageTokens, calibrate } from '../../src/context/tokens';
import { emptyMemory } from '../../src/context/summary';
import type { ConversationMemory } from '../../src/context/types';

const withLastCall = (promptTokens: number, totalEstimate: number): ConversationMemory => ({
    ...emptyMemory(),
    lastCall: { promptTokens, totalEstimate, windowEstimate: totalEstimate, at: new Date() },
});

describe('estimateTokens', () => {
    it('is deterministic and ~chars/4 for ASCII', () => {
        const t = 'hello world, this is a test sentence.'; // 37 chars
        expect(estimateTokens(t)).toBe(estimateTokens(t));
        expect(estimateTokens(t)).toBe(Math.ceil(37 / 4));
        expect(estimateTokens('x'.repeat(4000))).toBe(1000);
    });
    it('is 0 only for empty text, never 0 otherwise', () => {
        expect(estimateTokens('')).toBe(0);
        expect(estimateTokens('a')).toBe(1);
        expect(estimateTokens(' ')).toBe(1);
    });
    it('weighs non-ASCII characters more (1 token each, code points)', () => {
        expect(estimateTokens('日本語')).toBe(3);
        expect(estimateTokens('😀😀')).toBe(2); // surrogate pairs count once
        expect(estimateTokens('abcd日本')).toBe(1 + 2);
        // Same char count: non-ASCII text estimates far higher than ASCII
        expect(estimateTokens('ééééééééé')).toBeGreaterThan(estimateTokens('eeeeeeeee'));
    });
});

describe('messageTokens', () => {
    it('is estimateTokens(content) + 4', () => {
        const m = { _id: 'x', role: 'user' as const, content: 'x'.repeat(40), createdAt: new Date() };
        expect(messageTokens(m)).toBe(14);
        expect(messageTokens({ ...m, content: '' })).toBe(4);
    });
});

describe('calibrate', () => {
    it('returns the estimate unchanged without memory or lastCall', () => {
        expect(calibrate(1000, null)).toBe(1000);
        expect(calibrate(1000, emptyMemory())).toBe(1000);
    });
    it('scales by promptTokens / totalEstimate', () => {
        expect(calibrate(1000, withLastCall(1500, 1000))).toBe(1500);
        expect(calibrate(1000, withLastCall(800, 1000))).toBe(800);
    });
    it('clamps the ratio to [0.5, 3]', () => {
        expect(calibrate(1000, withLastCall(10_000, 1000))).toBe(3000);
        expect(calibrate(1000, withLastCall(10, 1000))).toBe(500);
    });
    it('ignores a degenerate lastCall (zero / invalid estimates)', () => {
        expect(calibrate(1000, withLastCall(500, 0))).toBe(1000);
        expect(calibrate(1000, withLastCall(NaN, 1000))).toBe(1000);
        expect(calibrate(1000, withLastCall(0, 1000))).toBe(1000);
    });
});
