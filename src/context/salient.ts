/**
 * Deterministic detector for concrete specifics in user messages (numbers, money, dates, names,
 * acronyms). The compactor uses it to VERIFY that a fold kept them: anything the summary lost is
 * sent to one repair call. Heuristic by design: a false alarm costs one extra small call, a miss
 * falls back to the prompt rules.
 */

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec';
const UNIT = '(?:k|m|bn|%|percent|eur|euros?|usd|dollars?|inr|rupees?|gbp|pounds?|lakhs?|crores?|hours?|hrs?|days?|weeks?|months?|years?|pages?|words?|hectares?|km|kg|mb|gb)\\b';

const PATTERNS: RegExp[] = [
    // money / numbers with a unit or currency: €40k, 45,000 EUR, 12.5%, 40k, 3 weeks
    new RegExp(`(?:[$€£₹]\\s?)\\d[\\d.,]*\\s?(?:k|m|bn)?\\b|\\b\\d[\\d.,]*\\s?${UNIT}`, 'gi'),
    // dates: 14 March, March 14, 14/03/2027, 2027-03-14
    new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTHS})\\b|\\b(?:${MONTHS})\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\b\\d{1,4}[/-]\\d{1,2}[/-]\\d{1,4}\\b`, 'gi'),
    // years and plain multi-digit numbers (budgets without unit, counts, versions)
    /\b(?:19|20)\d{2}\b|\b\d{2,}(?:[.,]\d+)*\b/g,
    // titled names: Prof. Lindqvist, Dr Smith, Mrs. Abernathy
    /\b(?:Prof|Dr|Mr|Mrs|Ms|Mx|Sir|Dame)\.?\s+[A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+)?/gu,
    // company-like names: Crumb & Co., Acme Ltd, Zephyr Labs
    /\b[A-Z][\p{L}'-]+(?:\s+(?:&|and)\s+[A-Z][\p{L}'-]*\.?|\s+(?:Ltd|Inc|LLC|GmbH|Labs|Co\.?|Corp|Group|Energy|University|Institute|Foundation))\b\.?/gu,
    // acronyms: APA, IEEE, ISO
    /\b[A-Z]{2,6}\b(?:\s?\d+)?/g,
];

/** Capitalised word(s) that do not start a sentence: "the client is Acme Energy" → "Acme Energy". */
const MID_SENTENCE_NAME = /(?<=[\p{Ll},;:]\s)[A-Z][\p{Ll}'-]+(?:\s+[A-Z][\p{Ll}'-]+)*/gu;

const STOP = new Set([
    'I', 'OK', 'AI', 'PDF', 'DOCX', 'TOC', 'FAQ', 'URL', 'PS', 'TL', 'DR',
    'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
    'English', 'Word', 'Google', 'Microsoft', 'Gemini', 'Please', 'Thanks', 'Thank', 'Yes', 'No',
]);

const norm = (s: string): string => s.toLowerCase().replace(/[\s,.'’]+/g, '');

/** Distinct specifics in the text, in order of appearance, max `max`. */
export const salientTerms = (text: string, max = 20): string[] => {
    const found: { term: string; at: number }[] = [];
    for (const re of [...PATTERNS, MID_SENTENCE_NAME]) {
        re.lastIndex = 0;
        for (const m of text.matchAll(re)) {
            const term = m[0].trim().replace(/[.,;:]+$/, '');
            if (!term || STOP.has(term)) continue;
            if (/^\d+$/.test(term) && Number(term) < 10) continue;
            found.push({ term, at: m.index ?? 0 });
        }
    }
    found.sort((a, b) => a.at - b.at);
    const out: string[] = [];
    const keys: string[] = [];
    for (const { term } of found) {
        const k = norm(term);
        // skip terms contained in a longer one already kept ("Lindqvist" inside "Prof. Lindqvist") and vice versa
        if (keys.some(x => x.includes(k))) continue;
        const inside = keys.findIndex(x => k.includes(x));
        if (inside >= 0) { keys[inside] = k; out[inside] = term; continue; }
        keys.push(k);
        out.push(term);
        if (out.length >= max) break;
    }
    return out;
};

/** Terms not present in `haystack` (case/space/punctuation-insensitive). */
export const missingTerms = (terms: string[], haystack: string): string[] => {
    const h = norm(haystack);
    return terms.filter(t => !h.includes(norm(t)));
};
