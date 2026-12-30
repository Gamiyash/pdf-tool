import { randomUUID } from 'crypto';
import type { DocumentSection, DocumentStructure } from '../../src/types/document.types';

const id = () => randomUUID();
const para = (content: string, extra: Partial<DocumentSection> = {}): DocumentSection => ({ id: id(), type: 'paragraph', content, ...extra });
const heading = (content: string, level: number, extra: Partial<DocumentSection> = {}): DocumentSection => ({ id: id(), type: 'heading', level, content, ...extra });

/** Clean synthetic document covering all 12 section types. Stable text so tests can address blocks by prefix. */
export const makeSampleStructure = (): DocumentStructure => ({
    title: 'Sample Report',
    fileName: 'sample.docx',
    theme: { headingColor: '202A44', subHeadingColor: '7663A6', accentColor: 'EAE6F4', textColor: '333333', fontFamily: 'Calibri' },
    headerFooter: { headerLeft: 'Sample Header', headerRight: 'Org', footerLeft: 'Dept', footerRight: 'Page' },
    sections: [
        para('Student Author: Ada Lovelace', { alignment: 'center', textRuns: [{ text: 'Student Author: Ada Lovelace', bold: true }] }),
        para('Role: Engineer Intern', { alignment: 'center' }),
        para('Host Organization: Example Corp', { alignment: 'center' }),
        para('Internship Period: 1 July to 15 July', { alignment: 'center' }),
        { id: id(), type: 'table_of_contents', tocTitle: 'Table of Contents', content: 'Table of Contents', pageBreakBefore: true },
        heading('Chapter 1: Introduction', 1, { pageBreakBefore: true }),
        heading('1.1 Overview of the Organization', 2),
        para('Example Corp builds backend systems for legal technology and cloud queues.', { alignment: 'justified' }),
        heading('1.2 Internship Scope', 2),
        para('The internship focused on the backend service layer and queue workers.', { alignment: 'justified' }),
        heading('1.3 Tooling', 2),
        { id: id(), type: 'bullet_list', items: ['Node.js runtime', 'Redis queues', 'MongoDB storage'] },
        { id: id(), type: 'numbered_list', items: ['Plan the work', 'Build the feature', 'Ship it'] },
        { id: id(), type: 'table', columnWidths: [3000, 6000], rows: [
            { isHeader: true, cells: [{ text: 'Attribute', bold: true, shading: 'EAE6F4' }, { text: 'Specification', bold: true, shading: 'EAE6F4' }] },
            { cells: [{ text: 'Application' }, { text: 'Brief Mate' }] },
            { cells: [{ text: 'Runtime' }, { text: 'Node 20' }] },
        ] },
        { id: id(), type: 'blockquote', content: 'Simplicity is prerequisite for reliability.' },
        { id: id(), type: 'callout', content: 'Note: queue workers must be idempotent.', backgroundColor: 'FFF4CE', borderColor: 'E0A800' },
        { id: id(), type: 'horizontal_rule' },
        { id: id(), type: 'section_block', backgroundColor: 'F3F3F3', sections: [para('Inside a section block paragraph.')] },
        { id: id(), type: 'two_column', columnGap: 720, sections: [heading('Left Column Heading', 3), para('Left column body text goes here.')] },
        heading('Chapter 2: Platform', 1, { pageBreakBefore: true }),
        para('Chapter two opening paragraph with enough words to look like body text.', { alignment: 'justified' }),
        { id: id(), type: 'references', content: 'References', items: ['Doc A. (2024). First reference.', 'Doc B. (2024). Second reference.'] },
    ],
});
