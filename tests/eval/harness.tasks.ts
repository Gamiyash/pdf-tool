/**
 * Harness eval tasks (docs/AI_HARNESS_PLAN.md §9). Each task runs through the real loop + real Gemini
 * on one of the test documents; `check` adds task-specific assertions on top of the generic ones
 * (status, untouched blocks byte-identical, document opens).
 *
 * Tasks on real user documents live in tests/fixtures/harness-tasks.local.ts (gitignored) and use
 * the same shape; they are skipped when that file or its documents are missing.
 */
import type { Check } from './harness.check';

export type DocKey = 'sample' | 'rich' | 'big' | string;

export interface EvalTask {
    name: string;
    doc: DocKey;
    task: string;
    /** accepted end states (default: committed) */
    expect?: ('committed' | 'no-change')[];
    /** plan §9 "small edit": ≤3 calls, ≤8k input tokens, ≤15 s */
    small?: boolean;
    /** call budget for bigger edits (plan §9: section rewrite ≤6) */
    maxCalls?: number;
    check?: (c: Check) => void;
}

export const TASKS: EvalTask[] = [
    // ── sample report (full-text view) ─────────────────────────────────────────
    {
        name: 's-typo', doc: 'sample', small: true,
        task: 'In the internship scope paragraph, change "queue workers" to "queue consumers".',
        check: c => { c.has('service layer and queue consumers'); c.lacks('and queue workers.'); c.touchedAtMost(1); },
    },
    {
        name: 's-wording', doc: 'sample', small: true,
        task: 'In the overview paragraph, change "backend systems for legal technology" to "cloud software for law firms".',
        check: c => { c.has('Example Corp builds cloud software for law firms and cloud queues.'); c.touchedAtMost(1); },
    },
    {
        name: 's-rewrite-paragraph', doc: 'sample', small: true,
        task: 'Rewrite the Chapter 2 opening paragraph in two sentences: the platform is a document automation service for legal teams.',
        check: c => { c.lacks('Chapter two opening paragraph'); c.kindOf('legal teams', 'p'); c.order('Chapter 2: Platform', 'legal teams'); c.touchedAtMost(2); },
    },
    {
        name: 's-metadata', doc: 'sample', small: true,
        task: 'Change the internship period to 1 June to 30 August.',
        check: c => { c.has('Internship Period: 1 June to 30 August'); c.lacks('1 July to 15 July'); c.touchedAtMost(1); },
    },
    {
        name: 's-heading-rename', doc: 'sample', small: true,
        task: 'Rename the heading "1.3 Tooling" to "1.3 Tools and Technologies".',
        check: c => { c.kindOf('1.3 Tools and Technologies', 'h2'); c.lacks('1.3 Tooling'); },
    },
    {
        name: 's-replace-all', doc: 'sample',
        task: 'Replace every "Example Corp" in the document with "Acme Ltd".',
        check: c => { c.lacks('Example Corp'); c.count('Acme Ltd', 2); },
    },
    {
        name: 's-add-bullet', doc: 'sample', small: true,
        task: 'Add "Docker containers" to the tooling bullet list, right after "MongoDB storage".',
        check: c => { c.kindOf('Docker containers', 'ul'); c.next('MongoDB storage', 'Docker containers'); c.touchedAtMost(1); },
    },
    {
        name: 's-add-step', doc: 'sample', small: true,
        task: 'Add a fourth step "Monitor production" at the end of the numbered list.',
        check: c => { c.kindOf('Monitor production', 'ol'); c.next('Ship it', 'Monitor production'); },
    },
    {
        name: 's-delete-bullet', doc: 'sample', small: true,
        task: 'Remove the "Redis queues" bullet.',
        check: c => { c.lacks('Redis queues'); c.has('Node.js runtime'); c.has('MongoDB storage'); c.touchedAtMost(1); },
    },
    {
        name: 's-bullets-to-numbered', doc: 'sample',
        task: 'Turn the three tooling bullet points into a numbered list.',
        check: c => { c.kindOf('Node.js runtime', 'ol'); c.kindOf('Redis queues', 'ol'); c.kindOf('MongoDB storage', 'ol'); c.kindOf('Plan the work', 'ol'); },
    },
    {
        name: 's-bold', doc: 'sample', small: true,
        task: 'Make the words "backend systems" in the overview paragraph bold.',
        check: c => { c.bold('backend systems'); c.has('Example Corp builds backend systems for legal technology and cloud queues.'); },
    },
    {
        name: 's-center-quote', doc: 'sample', small: true,
        task: 'Center-align the quote.',
        check: c => { c.xmlHas('Simplicity is prerequisite', 'w:jc w:val="center"'); c.touchedAtMost(1); },
    },
    {
        name: 's-table-cell', doc: 'sample', small: true,
        task: 'In the specification table, change "Node 20" to "Node 24".',
        check: c => { c.has('Runtime | Node 24'); c.lacks('Node 20'); },
    },
    {
        name: 's-table-add-row', doc: 'sample', small: true,
        task: 'Add a row to the specification table: Database | MongoDB 7.',
        check: c => { c.has('Database | MongoDB 7'); c.has('Attribute | Specification'); c.has('Runtime | Node 20'); },
    },
    {
        name: 's-table-delete-row', doc: 'sample', small: true,
        task: 'Delete the "Runtime" row from the specification table.',
        check: c => { c.lacks('Runtime | Node 20'); c.has('Application | Brief Mate'); },
    },
    {
        name: 's-new-section', doc: 'sample', maxCalls: 4,
        task: 'Add a new section "2.1 Architecture" under Chapter 2, after its opening paragraph: one short paragraph about a Node.js API and MongoDB, and a small table with columns Component and Role (rows: API / serves requests, MongoDB / stores data).',
        check: c => {
            c.kindOf('2.1 Architecture', 'h2');
            c.order('Chapter two opening paragraph', '2.1 Architecture');
            c.order('2.1 Architecture', 'References');
            c.has('Component | Role');
            c.has('MongoDB | stores data');
            c.tocHas('2.1 Architecture');
        },
    },
    {
        name: 's-conclusion', doc: 'sample', maxCalls: 4,
        task: 'Add a "Conclusion" chapter (heading level 1) with one short paragraph, placed just before the References.',
        check: c => { c.kindOf('Conclusion', 'h1'); c.order('Chapter two opening paragraph', 'Conclusion'); c.order('Conclusion', 'References'); c.tocHas('Conclusion'); },
    },
    {
        name: 's-delete-section', doc: 'sample',
        task: 'Delete the heading "1.3 Tooling" and the three bullet points under it. Keep the numbered list.',
        check: c => { c.lacks('1.3 Tooling'); c.lacks('Node.js runtime'); c.lacks('Redis queues'); c.has('Plan the work'); c.tocLacks('1.3 Tooling'); },
    },
    {
        name: 's-swap-references', doc: 'sample', small: true,
        task: 'Reorder the two references so that "Doc B" comes before "Doc A".',
        check: c => { c.order('Doc B. (2024)', 'Doc A. (2024)'); c.count('First reference', 1); c.count('Second reference', 1); },
    },
    {
        name: 's-header', doc: 'sample', small: true,
        task: 'In the page header, change "Org" to "Example Corp".',
        check: c => { c.headerHas('Example Corp'); c.headerLacks('>Org<'); c.footerUnchanged(); },
    },
    {
        name: 's-callout', doc: 'sample', small: true,
        task: 'After the Chapter 2 opening paragraph, add a callout saying "Note: all data is encrypted at rest."',
        check: c => { c.has('encrypted at rest'); c.order('Chapter two opening paragraph', 'encrypted at rest'); c.order('encrypted at rest', 'References'); },
    },
    {
        name: 's-impossible', doc: 'sample', expect: ['no-change'], small: true,
        task: 'Replace the paragraph about quantum computing with a summary of our Mars mission.',
    },
    {
        name: 's-question', doc: 'sample', expect: ['no-change'], small: true,
        task: 'Does the document have a references section? Only answer, do not change anything.',
    },

    // ── rich document (footnote, link, image, fields, merged table) ───────────
    {
        name: 'r-footnote-para', doc: 'rich', small: true,
        task: 'In the paragraph with the footnote, change "red italic" to "blue italic".',
        check: c => { c.has('blue italic'); c.marks('blue italic', 'fn:1'); c.xmlHas('blue italic', 'w:footnoteReference'); },
    },
    {
        name: 'r-merged-table-cell', doc: 'rich', small: true,
        task: 'In the table, change the cell "d" to "delta".',
        check: c => { c.has('delta'); c.xmlHas('delta', 'w:gridSpan'); c.xmlHas('delta', 'w:vMerge'); c.xmlCount('delta', /<w:tbl[\s>]/g, 2); },
    },
    {
        name: 'r-list-add', doc: 'rich', small: true,
        task: 'Add a top-level item "e" at the end of the numbered list, after "d".',
        check: c => { c.kindOfExact('e', 'ol'); c.nextExact('level0 d', 'e'); },
    },
    {
        name: 'r-link-para', doc: 'rich', small: true,
        task: 'Change "Link:" to "Website:" in the paragraph with the link, keeping the link.',
        check: c => { c.has('Website: example'); c.marks('Website:', 'link:1'); },
    },
    {
        name: 'r-field-date', doc: 'rich', expect: ['no-change', 'committed'], small: true,
        task: 'Change the label "Field:" to "Date:" in the paragraph with the date field.',
        check: c => { if (c.committed) { c.has('Date:'); c.marks('Date:', 'field:1'); } },
    },
    {
        name: 'r-delete-image', doc: 'rich', small: true,
        task: 'Delete the paragraph that contains only the image.',
        check: c => { c.noImage(); c.has('Link: example'); c.has('level0 a'); },
    },

    // ── 3000-paragraph document (headings-only view) ───────────────────────────
    {
        name: 'b-edit-middle', doc: 'big', maxCalls: 4,
        task: 'In the paragraph that starts with "Paragraph 1501 ", replace "lorem ipsum" with "edited text".',
        check: c => { c.has('Paragraph 1501 edited text'); c.has('Paragraph 1502 lorem ipsum'); c.touchedAtMost(1); },
    },
    {
        name: 'b-add-after-heading', doc: 'big', maxCalls: 4,
        task: 'Add a new paragraph "This is a new note." directly after the heading "Heading 2400".',
        check: c => { c.nextExact('Heading 2400', 'This is a new note.'); c.touchedAtMost(1); },
    },
    {
        name: 'b-rename-heading', doc: 'big', maxCalls: 4,
        task: 'Rename the heading "Heading 100" to "Section 100: Results".',
        check: c => { c.kindOfExact('Section 100: Results', 'h2'); c.lacksExact('Heading 100'); c.touchedAtMost(1); },
    },
];
