/**
 * TEMPORARY AI-edit bridge (plan §5 "Interim AI edit"): turns the stored head docx into the
 * JSON the AI edit prompt expects today. Parsed fresh from the docx on every AI edit, so the
 * AI always sees the user's latest saved edits. No reconcile with any older JSON.
 * Removed when the AI harness replaces the bridge.
 */
import { randomUUID } from 'crypto';
import { extractSectionsFromDocx } from './docx-parser.service';
import type { DocumentSection, DocumentStructure } from '../types/document.types';

/** Metadata the docx does not carry in a form we parse (title, fileName, theme). */
export type StructureMeta = Partial<Omit<DocumentStructure, 'sections'>>;

export const structureFromDocx = async (docx: Buffer, meta: StructureMeta = {}): Promise<DocumentStructure> => {
    const parsed = await extractSectionsFromDocx(docx);
    const seen = new Set<string>();

    const sections: DocumentSection[] = parsed.blocks.map(b => {
        const id = b.secId && !seen.has(b.secId) ? b.secId : randomUUID();
        seen.add(id);
        const s: DocumentSection = { id, type: b.type, content: b.content };
        if (b.textRuns?.length) s.textRuns = b.textRuns;
        if (b.parasRuns && b.parasRuns.length > 1) s.parasRuns = b.parasRuns;
        if (b.rows?.length) s.rows = b.rows;
        if (b.level !== undefined) s.level = b.level;
        if (b.pageBreakBefore !== undefined) s.pageBreakBefore = b.pageBreakBefore;
        if (b.items?.length) s.items = b.items;
        if (b.itemRuns?.length) s.itemRuns = b.itemRuns;
        return s;
    });

    const dl = parsed.documentLevel;
    const headerFooter: DocumentStructure['headerFooter'] = { ...(meta.headerFooter || {}) };
    const hfKeys = ['headerLeft', 'headerCenter', 'headerRight', 'footerLeft', 'footerCenter', 'footerRight'] as const;
    for (const k of hfKeys) {
        if (dl[k] !== undefined) headerFooter[k] = dl[k];
        const runs = dl[`${k}Runs` as const];
        if (runs !== undefined) (headerFooter as any)[`${k}Runs`] = runs;
    }

    return {
        ...meta,
        title: meta.title || 'Document',
        fileName: meta.fileName || 'document.docx',
        sections,
        ...(dl.margins && { margins: dl.margins }),
        ...(dl.pageSize && { pageSize: dl.pageSize }),
        ...(Object.keys(headerFooter).length > 0 && { headerFooter }),
    };
};
