/** summary.ts — empty memory, rendering, anchored merge, legacy migration. */
import { emptyMemory, renderSummary, applyChanges, fromLegacy } from '../../src/context/summary';
import { estimateTokens } from '../../src/context/tokens';
import { SECTION_KEYS, type ConversationMemory } from '../../src/context/types';

const base = (): ConversationMemory =>
    applyChanges(emptyMemory(), {
        add: {
            goal: ['Write a market report for Acme'],
            preferences: ['Formal tone', 'Use APA 7'],
            decisions: ['Five sections'],
            openItems: ['Ask for budget'],
            facts: ['Client is Acme', 'Budget 40k'],
        },
    }, 'm1');

describe('emptyMemory', () => {
    it('has all sections empty, null watermark, counters at start', () => {
        const m = emptyMemory();
        expect(m.schemaVersion).toBe(1);
        for (const k of SECTION_KEYS) {
            expect(m.sections[k]).toEqual([]);
            expect(m.nextId[k]).toBe(1);
        }
        expect(m.watermark).toBeNull();
        expect(m.summarizedCount).toBe(0);
        expect(m.tokens).toBe(0);
        expect(m.updatedAt).toBeInstanceOf(Date);
    });
    it('returns independent objects', () => {
        const a = emptyMemory();
        a.sections.goal.push({ id: 'g1', text: 'x' });
        expect(emptyMemory().sections.goal).toEqual([]);
    });
});

describe('renderSummary', () => {
    it('is "" when all sections are empty', () => {
        expect(renderSummary(emptyMemory().sections)).toBe('');
    });
    it('renders sections in fixed order with fixed headings, omitting empty ones', () => {
        const m = applyChanges(emptyMemory(), { add: { facts: ['F one'], goal: ['G one'] } });
        expect(renderSummary(m.sections)).toBe('## Goal\n- [g1] G one\n\n## Facts\n- [f1] F one');
    });
    it('is deterministic and uses all five headings', () => {
        const m = base();
        const r = renderSummary(m.sections);
        expect(r).toBe(renderSummary(JSON.parse(JSON.stringify(m.sections))));
        const order = ['## Goal', '## Preferences', '## Decisions', '## Open items', '## Facts'].map(h => r.indexOf(h));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(r).toContain('- [p2] Use APA 7');
    });
});

describe('applyChanges', () => {
    it('adds with ids from nextId and the section prefix, sets from and tokens', () => {
        const m = base();
        expect(m.sections.preferences).toEqual([
            { id: 'p1', text: 'Formal tone', from: 'm1' },
            { id: 'p2', text: 'Use APA 7', from: 'm1' },
        ]);
        expect(m.sections.openItems[0].id).toBe('o1');
        expect(m.nextId).toEqual({ goal: 2, preferences: 3, decisions: 2, openItems: 2, facts: 3 });
        expect(m.tokens).toBe(estimateTokens(renderSummary(m.sections)));
        expect(m.tokens).toBeGreaterThan(0);
    });

    it('does not mutate the input memory', () => {
        const m = base();
        const snap = JSON.parse(JSON.stringify(m));
        applyChanges(m, { add: { facts: ['New'] }, update: [{ id: 'f1', text: 'X' }], remove: ['p1'] });
        expect(JSON.parse(JSON.stringify(m))).toEqual(snap);
    });

    it('applies remove, then update, then add', () => {
        const m = base();
        const out = applyChanges(m, {
            remove: ['o1', 'f2'],
            update: [{ id: 'f2', text: 'should be ignored: removed first' }, { id: 'p1', text: 'Formal tone, short sentences' }],
            add: { openItems: ['Ask for deadline'] },
        }, 'm9');
        expect(out.sections.openItems).toEqual([{ id: 'o2', text: 'Ask for deadline', from: 'm9' }]);
        expect(out.sections.facts.map(i => i.id)).toEqual(['f1']);
        expect(out.sections.preferences[0]).toEqual({ id: 'p1', text: 'Formal tone, short sentences', from: 'm9' });
    });

    it('ignores unknown remove ids and unknown sections', () => {
        const m = base();
        const out = applyChanges(m, { remove: ['zz9', 'g99'], add: { bogus: ['x'] } as any });
        expect(out.sections).toEqual(m.sections);
    });

    it('an update to an id that does not exist is kept as an add (section by prefix, else facts) — never dropped', () => {
        const m = base();
        const out = applyChanges(m, {
            update: [
                { id: 'f9', text: 'Budget: 45k EUR (changed from 40k)' },   // imagined id, facts prefix
                { id: 'p7', text: 'Short sentences' },                      // preferences prefix
                { id: 'nope', text: 'Client: Acme' },                       // unknown prefix → facts
                { id: 'o3', text: 'o3' },                                   // id-only placeholder → dropped
            ],
            remove: ['p7'],                                                  // removed in the same change set wins
        }, 'm9');
        expect(out.sections.facts.slice(-2).map(i => i.text)).toEqual(['Budget: 45k EUR (changed from 40k)', 'Client: Acme']);
        expect(out.sections.preferences.map(i => i.text)).toEqual(m.sections.preferences.map(i => i.text));
        expect(out.sections.openItems).toEqual(m.sections.openItems);
    });

    it('item text: a copied id prefix is stripped, id-only placeholders are rejected', () => {
        const out = applyChanges(emptyMemory(), { add: { goal: ['g1: Create a newsletter', '[g2] Quarterly issue'], openItems: ['o1', '[p5]', 'Confirm the printer'] } });
        expect(out.sections.goal.map(i => i.text)).toEqual(['Create a newsletter', 'Quarterly issue']);
        expect(out.sections.openItems.map(i => i.text)).toEqual(['Confirm the printer']);
    });

    it('keeps untouched items with identical content (no drift)', () => {
        const m = base();
        const out = applyChanges(m, { update: [{ id: 'd1', text: 'Six sections' }], add: { facts: ['Deadline May'] } }, 'm5');
        for (const k of SECTION_KEYS) {
            for (const item of m.sections[k]) {
                if (item.id === 'd1') continue;
                expect(out.sections[k].find(i => i.id === item.id)).toEqual(item);
            }
        }
    });

    it('trims, drops empty, caps at 500 chars', () => {
        const out = applyChanges(emptyMemory(), { add: { facts: ['   padded  ', '', '   ', 'y'.repeat(800)] } });
        expect(out.sections.facts.map(i => i.text)).toEqual(['padded', 'y'.repeat(500)]);
        const upd = applyChanges(out, { update: [{ id: 'f1', text: '  ' + 'z'.repeat(600) }] });
        expect(upd.sections.facts[0].text).toBe('z'.repeat(500));
    });

    it('an update with empty text keeps the old item', () => {
        const m = base();
        const out = applyChanges(m, { update: [{ id: 'f1', text: '   ' }] });
        expect(out.sections.facts[0]).toEqual(m.sections.facts[0]);
    });

    it('dedupes added items against the same section (normalized) and within the call', () => {
        const m = base();
        const out = applyChanges(m, {
            add: {
                facts: ['client  is ACME', 'Budget 40k.', 'New fact', 'new   FACT'],
                decisions: ['Client is Acme'], // other section: allowed
            },
        });
        expect(out.sections.facts.map(i => i.text)).toEqual(['Client is Acme', 'Budget 40k', 'New fact']);
        expect(out.sections.decisions.map(i => i.text)).toEqual(['Five sections', 'Client is Acme']);
    });

    it('never reuses ids across calls, even after removal', () => {
        let m = applyChanges(emptyMemory(), { add: { facts: ['a', 'b'] } });
        m = applyChanges(m, { remove: ['f1', 'f2'] });
        m = applyChanges(m, { add: { facts: ['c'] } });
        expect(m.sections.facts).toEqual([{ id: 'f3', text: 'c' }]);
        // A memory whose nextId is behind its items (corrupt / hand-edited) still never collides
        const broken: ConversationMemory = { ...m, nextId: { ...m.nextId, facts: 1 } };
        const out = applyChanges(broken, { add: { facts: ['d'] } });
        expect(out.sections.facts.map(i => i.id)).toEqual(['f3', 'f4']);
    });

    it('does not move the watermark or summarizedCount', () => {
        const m = { ...base(), watermark: 'abc', summarizedCount: 7 };
        const out = applyChanges(m, { add: { facts: ['x'] } }, 'zzz');
        expect(out.watermark).toBe('abc');
        expect(out.summarizedCount).toBe(7);
    });

    it('tolerates malformed change objects from the model', () => {
        const m = base();
        const out = applyChanges(m, { add: { facts: [42, null, 'ok'] }, update: [null, { id: 3 }], remove: [5] } as any);
        expect(out.sections.facts.map(i => i.text)).toEqual(['Client is Acme', 'Budget 40k', 'ok']);
    });
});

describe('fromLegacy', () => {
    it('turns each non-empty bullet/line into a facts item', () => {
        const legacy = '- User wants a report\n* Topic: climate\n\n• Budget 40k\n   plain line  \n-   \n';
        const m = fromLegacy(legacy, 'w123', 12);
        expect(m.sections.facts.map(i => i.text)).toEqual(['User wants a report', 'Topic: climate', 'Budget 40k', 'plain line']);
        expect(m.sections.facts.map(i => i.id)).toEqual(['f1', 'f2', 'f3', 'f4']);
        expect(m.watermark).toBe('w123');
        expect(m.summarizedCount).toBe(12);
        expect(m.nextId.facts).toBe(5);
        expect(m.tokens).toBe(estimateTokens(renderSummary(m.sections)));
        for (const k of SECTION_KEYS) if (k !== 'facts') expect(m.sections[k]).toEqual([]);
    });
    it('handles empty legacy text and CRLF', () => {
        expect(fromLegacy('', null, 0).sections.facts).toEqual([]);
        expect(fromLegacy('- a\r\n- b', null, 2).sections.facts.map(i => i.text)).toEqual(['a', 'b']);
    });
});
