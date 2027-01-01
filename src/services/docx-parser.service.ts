import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import { DocumentSection, DocumentStructure, TableRowData, TableCellData } from '../types/document.types';
import { loggerUtil } from '../utils/logger.util';

type DomElement = any;

export interface OrphanBlock {
    /** The text content of the orphan paragraphs */
    lines: string[];
    /** UUID of the section immediately BEFORE this orphan in the document, or null if at the very top */
    beforeSectionId: string | null;
    /** UUID of the section immediately AFTER this orphan in the document, or null if at the very bottom */
    afterSectionId: string | null;
}

export interface ParsedBlock {
    type: DocumentSection['type'];
    content: string;
    textRuns?: any[];
    parasRuns?: any[][];
    rows?: TableRowData[];
    level?: number;
    secId?: string | null;
    pageBreakBefore?: boolean;
    items?: string[];
    itemRuns?: any[][];
}

/**
 * Result of parsing a DOCX buffer.
 * Contains extracted section-level and document-level changes.
 */
export interface ParsedDocxResult {
    /** Map of section UUID → partial section data extracted from XML */
    sections: Map<string, Partial<DocumentSection>>;
    /** Ordered list of section UUIDs as they appear in the document (for detecting reorders) */
    sectionOrder: string[];
    /** Any new orphan text found OUTSIDE our bookmarks (user added new content outside any section) */
    orphanContent: string[];
    /** Structured orphan blocks with before/after neighbor section IDs for positional insertion */
    orphanBlocks: OrphanBlock[];
    /** All document blocks extracted in linear top-to-bottom order (for heading-anchored alignment) */
    blocks: ParsedBlock[];
    /** Document-level fields if changed by user */
    documentLevel: {
        margins?: DocumentStructure['margins'];
        pageSize?: DocumentStructure['pageSize'];
        headerLeft?: string;
        headerLeftRuns?: any[];
        headerCenter?: string;
        headerCenterRuns?: any[];
        headerRight?: string;
        headerRightRuns?: any[];
        footerLeft?: string;
        footerLeftRuns?: any[];
        footerCenter?: string;
        footerCenterRuns?: any[];
        footerRight?: string;
        footerRightRuns?: any[];
    };
}

/**
 * Helper to determine if an XML attribute string represents a truthy formatting value.
 */
const isTruthyAttr = (val: string | null | undefined): boolean => {
    if (val === null || val === undefined) return false;
    return val !== '0' && val !== 'false' && val !== 'off' && val !== 'none';
};

/**
 * Extract text runs from a <w:p> Element, preserving inline formatting and line breaks (<w:br>).
 */
const extractRunsFromElement = (p: DomElement): { text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string; font?: string; fontSize?: number }[] => {
    const runs: { text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string; font?: string; fontSize?: number }[] = [];
    if (!p || !p.childNodes) return runs;

    // B15: runs can sit inside inline wrappers (links, smart tags, tracked insertions, simple
    // fields, inline content controls). Walk into them instead of skipping their text.
    const INLINE_WRAPPERS = new Set(['w:hyperlink', 'w:smartTag', 'w:ins', 'w:fldSimple', 'w:sdt', 'w:sdtContent', 'w:customXml']);
    const nodes: DomElement[] = [];
    const collect = (parent: DomElement) => {
        for (let i = 0; i < (parent.childNodes?.length || 0); i++) {
            const n = parent.childNodes.item(i) as DomElement;
            if (!n || n.nodeType !== 1) continue;
            if (INLINE_WRAPPERS.has(n.nodeName)) collect(n); else nodes.push(n);
        }
    };
    collect(p);

    for (const node of nodes) {
        if (node.nodeName === 'w:br' || node.nodeName === 'w:cr') {
            runs.push({ text: '\n' });
            continue;
        }

        if (node.nodeName === 'w:r') {
            let text = '';
            for (let j = 0; j < (node.childNodes?.length || 0); j++) {
                const child = node.childNodes.item(j) as DomElement;
                if (!child || child.nodeType !== 1) continue;
                if (child.nodeName === 'w:t') {
                    text += child.textContent ?? '';
                } else if (child.nodeName === 'w:br' || child.nodeName === 'w:cr') {
                    text += '\n';
                } else if (child.nodeName === 'w:tab') {
                    text += '\t';
                }
            }
            if (!text) continue;

            const rPr = node.getElementsByTagName('w:rPr')[0] as DomElement | undefined;
            let bold: boolean | undefined = undefined;
            let italic: boolean | undefined = undefined;
            let underline: boolean | undefined = undefined;
            let color: string | undefined = undefined;
            let font: string | undefined = undefined;
            let fontSize: number | undefined = undefined;

            if (rPr) {
                const b = rPr.getElementsByTagName('w:b')[0] as DomElement | undefined;
                if (b) bold = isTruthyAttr(b.getAttribute('w:val') ?? '1');

                const it = rPr.getElementsByTagName('w:i')[0] as DomElement | undefined;
                if (it) italic = isTruthyAttr(it.getAttribute('w:val') ?? '1');

                const u = rPr.getElementsByTagName('w:u')[0] as DomElement | undefined;
                if (u) underline = isTruthyAttr(u.getAttribute('w:val') ?? 'single');

                const c = rPr.getElementsByTagName('w:color')[0] as DomElement | undefined;
                if (c) color = c.getAttribute('w:val') || undefined;

                const f = rPr.getElementsByTagName('w:rFonts')[0] as DomElement | undefined;
                if (f) font = f.getAttribute('w:ascii') || f.getAttribute('w:hAnsi') || undefined;

                const sz = rPr.getElementsByTagName('w:sz')[0] as DomElement | undefined;
                if (sz) {
                    const parsed = parseInt(sz.getAttribute('w:val') || '0', 10);
                    if (parsed > 0) fontSize = parsed;
                }
            }

            runs.push({
                text,
                // B19: keep an explicit "not bold" (<w:b w:val="0"/>) so a heading style cannot make it bold
                bold,
                italic: italic || undefined,
                underline: underline || undefined,
                color,
                font,
                fontSize,
            });
        }
    }

    return runs;
};

/**
 * Check if a paragraph has pageBreakBefore or a page break run.
 */
const hasPageBreak = (p: DomElement): boolean => {
    const pPr = p.getElementsByTagName('w:pPr')[0] as DomElement | undefined;
    if (pPr) {
        const pb = pPr.getElementsByTagName('w:pageBreakBefore')[0] as DomElement | undefined;
        if (pb && isTruthyAttr(pb.getAttribute('w:val') ?? '1')) return true;
    }
    const brs = p.getElementsByTagName('w:br');
    for (let i = 0; i < brs.length; i++) {
        const br = brs.item(i) as DomElement;
        if (br && br.getAttribute('w:type') === 'page') return true;
    }
    return false;
};

interface DocumentBlock {
    type: 'p' | 'tbl';
    node: DomElement;
    secId: string | null;
}

/**
 * Recursively unwrap blocks from a container element (such as w:body or w:sdtContent),
 * preserving exact top-to-bottom document order and propagating sec_ tags from <w:sdtPr>.
 */
const getBodyBlocks = (node: DomElement, inheritedSecId: string | null = null): DocumentBlock[] => {
    const blocks: DocumentBlock[] = [];
    if (!node || !node.childNodes) return blocks;

    for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes.item(i) as DomElement;
        if (!child || child.nodeType !== 1) continue;

        const name = child.nodeName;

        if (name === 'w:sdt') {
            let sdtSecId: string | null = null;
            const tags = child.getElementsByTagName('w:tag');
            for (let t = 0; t < tags.length; t++) {
                const val = tags.item(t)?.getAttribute('w:val');
                if (val && val.startsWith('sec_')) {
                    sdtSecId = val.replace('sec_', '');
                    break;
                }
            }
            if (!sdtSecId) {
                const aliases = child.getElementsByTagName('w:alias');
                for (let a = 0; a < aliases.length; a++) {
                    const val = aliases.item(a)?.getAttribute('w:val');
                    if (val && val.startsWith('sec_')) {
                        sdtSecId = val.replace('sec_', '');
                        break;
                    }
                }
            }

            const contentNode = child.getElementsByTagName('w:sdtContent')[0] as DomElement | undefined;
            if (contentNode) {
                blocks.push(...getBodyBlocks(contentNode, sdtSecId || inheritedSecId));
            }
        } else if (name === 'w:p') {
            let pSecId = inheritedSecId;
            const bms = child.getElementsByTagName('w:bookmarkStart');
            for (let b = 0; b < bms.length; b++) {
                const bmName = bms.item(b)?.getAttribute('w:name');
                if (bmName && bmName.startsWith('sec_')) {
                    pSecId = bmName.replace('sec_', '');
                    break;
                }
            }
            blocks.push({ type: 'p', node: child, secId: pSecId });
        } else if (name === 'w:tbl') {
            let tblSecId = inheritedSecId;
            const bms = child.getElementsByTagName('w:bookmarkStart');
            for (let b = 0; b < bms.length; b++) {
                const bmName = bms.item(b)?.getAttribute('w:name');
                if (bmName && bmName.startsWith('sec_')) {
                    tblSecId = bmName.replace('sec_', '');
                    break;
                }
            }
            blocks.push({ type: 'tbl', node: child, secId: tblSecId });
        }
    }

    return blocks;
};

/**
 * Extract text and runs from header/footer XML files.
 */
const extractHeaderFooterBlocks = async (zip: JSZip, path: string): Promise<{ text: string; runs?: any[] }[]> => {
    try {
        const xmlStr = await zip.file(path)?.async('string');
        if (!xmlStr) return [];

        const dom = new DOMParser().parseFromString(xmlStr, 'text/xml');
        const root = dom.documentElement;
        if (!root) return [];

        let targetContainers: DomElement[] = [];

        // Check for table layout
        const tbl = root.getElementsByTagName('w:tbl')[0] as DomElement | undefined;
        if (tbl) {
            const tr = tbl.getElementsByTagName('w:tr')[0] as DomElement | undefined;
            if (tr) {
                const tcs = tr.getElementsByTagName('w:tc');
                for (let i = 0; i < tcs.length; i++) {
                    const tc = tcs.item(i) as DomElement;
                    if (tc) targetContainers.push(tc);
                }
            }
        } else {
            const ps = root.getElementsByTagName('w:p');
            for (let i = 0; i < ps.length; i++) {
                const p = ps.item(i) as DomElement;
                if (p) targetContainers.push(p);
            }
        }

        return targetContainers.map(container => {
            const pElements = container.nodeName === 'w:p' ? [container] : Array.from(container.getElementsByTagName('w:p'));
            const allRuns = pElements.flatMap((p: any) => extractRunsFromElement(p));
            const text = allRuns.map(r => r.text).join('\n');
            const hasFormatting = allRuns.some(r => r.bold || r.italic || r.underline || r.color || r.font !== undefined || r.fontSize !== undefined);
            const runs = (allRuns.length > 1 || hasFormatting) ? allRuns : undefined;
            return { text, runs };
        });
    } catch {
        return [];
    }
};

/**
 * Main entry point: parse a DOCX buffer and extract all user-editable content
 * in exact sequential document order using a single W3C DOM traversal.
 */
export const extractSectionsFromDocx = async (buffer: Buffer): Promise<ParsedDocxResult> => {
    const result: ParsedDocxResult = {
        sections: new Map(),
        sectionOrder: [],
        orphanContent: [],
        orphanBlocks: [],
        blocks: [],
        documentLevel: {},
    };

    // ── Step 1: Unzip ──────────────────────────────────────────────────────────
    const zip = await JSZip.loadAsync(buffer);

    // ── Step 2: Parse document.xml with DOMParser ──────────────────────────────
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (!docXml) throw new Error('Invalid DOCX: word/document.xml not found');

    const dom = new DOMParser().parseFromString(docXml, 'text/xml');
    const body = dom.getElementsByTagName('w:body')[0] as DomElement | undefined;
    if (!body) throw new Error('Invalid DOCX: w:body not found in document.xml');

    // ── Step 3: Extract page margins and page size from w:sectPr ───────────────
    const sectPr = body.getElementsByTagName('w:sectPr')[0] as DomElement | undefined;
    if (sectPr) {
        const pgMar = sectPr.getElementsByTagName('w:pgMar')[0] as DomElement | undefined;
        if (pgMar) {
            result.documentLevel.margins = {
                top: parseInt(pgMar.getAttribute('w:top') ?? '1440', 10),
                bottom: parseInt(pgMar.getAttribute('w:bottom') ?? '1440', 10),
                left: parseInt(pgMar.getAttribute('w:left') ?? '1440', 10),
                right: parseInt(pgMar.getAttribute('w:right') ?? '1440', 10),
            };
        }
        const pgSz = sectPr.getElementsByTagName('w:pgSz')[0] as DomElement | undefined;
        if (pgSz) {
            result.documentLevel.pageSize = {
                width: parseInt(pgSz.getAttribute('w:w') ?? '12240', 10),
                height: parseInt(pgSz.getAttribute('w:h') ?? '15840', 10),
            };
        }
    }

    // ── Step 3.5: Parse numbering.xml to differentiate bullet vs numbered lists ──
    const numIdFormatMap = new Map<string, 'bullet_list' | 'numbered_list'>();
    const numberingXml = await zip.file('word/numbering.xml')?.async('string');
    if (numberingXml) {
        try {
            const numDom = new DOMParser().parseFromString(numberingXml, 'text/xml');
            const abstractFmtMap = new Map<string, 'bullet_list' | 'numbered_list'>();
            const abstractNums = numDom.getElementsByTagName('w:abstractNum');
            for (let a = 0; a < abstractNums.length; a++) {
                const ab = abstractNums.item(a) as DomElement;
                const abId = ab?.getAttribute('w:abstractNumId');
                const lvl = ab?.getElementsByTagName('w:lvl')[0] as DomElement | undefined;
                const numFmt = lvl?.getElementsByTagName('w:numFmt')[0]?.getAttribute('w:val');
                if (abId) {
                    const isBullet = numFmt === 'bullet';
                    abstractFmtMap.set(abId, isBullet ? 'bullet_list' : 'numbered_list');
                }
            }
            const nums = numDom.getElementsByTagName('w:num');
            for (let n = 0; n < nums.length; n++) {
                const numEl = nums.item(n) as DomElement;
                const numId = numEl?.getAttribute('w:numId');
                const abRef = numEl?.getElementsByTagName('w:abstractNumId')[0]?.getAttribute('w:val');
                if (numId && abRef && abstractFmtMap.has(abRef)) {
                    numIdFormatMap.set(numId, abstractFmtMap.get(abRef)!);
                }
            }
        } catch {
            // Ignore numbering parsing error
        }
    }

    // ── Step 4: Extract blocks in exact top-to-bottom document order ───────────
    const blocks = getBodyBlocks(body);

    let currentId: string | null = null;
    let currentIsList = false;
    let currentListType: 'bullet_list' | 'numbered_list' = 'bullet_list';
    const currentParas: DomElement[] = [];
    let currentRows: string[][] = [];
    let currentHasPageBreak = false;
    let inTocBlock = false;

    // Orphan tracking
    let orphanParas: string[] = [];
    let orphanBeforeId: string | null = null;

    const flushOrphan = (afterId: string | null) => {
        const nonEmpty = orphanParas.filter(t => t.trim());
        if (nonEmpty.length > 0) {
            loggerUtil.info('[PARSER] Flushing orphan block', {
                lineCount: nonEmpty.length,
                beforeSectionId: orphanBeforeId,
                afterSectionId: afterId,
                preview: nonEmpty.map(t => t.substring(0, 80)),
            });
            result.orphanBlocks.push({
                lines: orphanParas,
                beforeSectionId: orphanBeforeId,
                afterSectionId: afterId,
            });
            result.orphanContent.push(...nonEmpty);
        }
        orphanParas = [];
    };

    const flushSection = () => {
        if (!currentId) return;

        const existing = result.sections.get(currentId) ?? {};
        const update: Partial<DocumentSection> = { ...existing };

        if (currentHasPageBreak) {
            update.pageBreakBefore = true;
        }

        if (currentParas.length > 0) {
            const runs = currentParas.flatMap(p => extractRunsFromElement(p));
            update.content = currentParas.map(p => {
                const r = extractRunsFromElement(p);
                return r.map(x => x.text).join('');
            }).join('\n');

            if (currentIsList) {
                update.type = currentListType;
                update.items = currentParas.map(p => {
                    const r = extractRunsFromElement(p);
                    return r.map(x => x.text).join('');
                });
                update.itemRuns = currentParas.map(p => extractRunsFromElement(p));
            }

            const hasFormatting = runs.some(r => r.bold || r.italic || r.underline || r.color || r.font !== undefined || r.fontSize !== undefined);
            update.textRuns = (runs.length > 1 || hasFormatting) ? runs : undefined;
            update.parasRuns = currentParas.map(p => extractRunsFromElement(p));
        }

        if (currentRows.length > 0) {
            update.rows = currentRows.map(row => ({
                isHeader: false,
                cells: row.map(cellText => ({ text: cellText }))
            }));
            if (!update.content) {
                update.content = currentRows.flatMap(r => r).join('\n');
            }
        }

        loggerUtil.info('[PARSER] Flushing section', {
            sectionId: currentId,
            paraCount: currentParas.length,
            rowCount: currentRows.length,
            contentPreview: (update.content || '').substring(0, 120),
            hasTextRuns: !!update.textRuns,
            hasPageBreak: currentHasPageBreak,
        });

        result.sections.set(currentId, update);
    };

    for (const block of blocks) {
        if (block.secId && block.secId !== currentId) {
            loggerUtil.info('[PARSER] Bookmark section switch', {
                fromSectionId: currentId,
                toSectionId: block.secId,
                nodeType: block.type,
            });

            flushOrphan(block.secId);
            orphanBeforeId = block.secId;

            flushSection();
            currentParas.length = 0;
            currentRows = [];
            currentId = block.secId;
            currentHasPageBreak = false;
            currentIsList = false;
            if (!result.sectionOrder.includes(block.secId)) {
                result.sectionOrder.push(block.secId);
            }
        }

        if (block.type === 'p') {
            const p = block.node;
            const pb = hasPageBreak(p);
            if (pb) {
                currentHasPageBreak = true;
            }

            const runs = extractRunsFromElement(p);
            const text = runs.map(r => r.text).join('');
            const cleanText = text.trim();

            // ── Table of Contents Detection & Folding ─────────────────────────────
            const bms = p.getElementsByTagName('w:bookmarkStart');
            let hasTocStart = false;
            let hasTocEnd = false;
            for (let b = 0; b < bms.length; b++) {
                const bmName = bms.item(b)?.getAttribute('w:name') || '';
                if (bmName === '_toc_block_start') hasTocStart = true;
                if (bmName === '_toc_block_end') hasTocEnd = true;
            }

            const isTocTitle = cleanText.toLowerCase() === 'table of contents' || hasTocStart;

            if (isTocTitle) {
                inTocBlock = true;
                result.blocks.push({
                    type: 'table_of_contents',
                    content: cleanText || 'Table of Contents',
                    pageBreakBefore: true,
                    secId: block.secId || null,
                });
                if (block.secId) {
                    result.sections.set(block.secId, {
                        id: block.secId,
                        content: cleanText || 'Table of Contents',
                        pageBreakBefore: true,
                    });
                }
                continue;
            }

            if (inTocBlock) {
                if (hasTocEnd) {
                    inTocBlock = false;
                    continue;
                }

                // Check if this paragraph is a TOC entry or empty gap
                const hasHyperlink = p.getElementsByTagName('w:hyperlink').length > 0;
                const hasTab = text.includes('\t');
                const isEmptyGap = runs.length === 0 || cleanText === '';

                const pPr = p.getElementsByTagName('w:pPr')[0] as DomElement | undefined;
                const pStyle = pPr?.getElementsByTagName('w:pStyle')[0]?.getAttribute('w:val') || '';
                const isHeading = /Heading\d|Title/i.test(pStyle);

                if (isHeading || (!hasHyperlink && !hasTab && !isEmptyGap)) {
                    inTocBlock = false;
                    // Exit TOC block and continue processing as normal paragraph/heading below
                } else {
                    // Suppress internal TOC entry from becoming an orphan body paragraph
                    continue;
                }
            }

            // Record into linear blocks list for heading-anchored reconciliation
            const pPr = p.getElementsByTagName('w:pPr')[0] as DomElement | undefined;
            const pStyle = pPr?.getElementsByTagName('w:pStyle')[0]?.getAttribute('w:val') || '';
            let hLevel: number | undefined = undefined;
            const hMatch = pStyle.match(/Heading(\d)/i);
            if (hMatch) {
                hLevel = parseInt(hMatch[1], 10);
            } else if (/Title/i.test(pStyle)) {
                hLevel = 1;
            }

            let blockType: DocumentSection['type'] = 'paragraph';
            const numPr = pPr?.getElementsByTagName('w:numPr')[0];
            if (hLevel !== undefined) {
                blockType = 'heading';
            } else if (numPr) {
                const numIdVal = numPr.getElementsByTagName('w:numId')[0]?.getAttribute('w:val');
                blockType = (numIdVal && numIdFormatMap.get(numIdVal)) || 'bullet_list';
            } else if (text.trim().toLowerCase() === 'references' || text.trim().toLowerCase().startsWith('references')) {
                blockType = 'references';
            }

            const isList = blockType === 'bullet_list' || blockType === 'numbered_list';
            if (block.secId && isList) {
                currentIsList = true;
                currentListType = blockType as 'bullet_list' | 'numbered_list';
            }

            const hasFmt = runs.some(r => r.bold || r.italic || r.underline || r.color || r.font !== undefined || r.fontSize !== undefined);

            // Contiguous list item aggregation for linear blocks list
            const lastBlock = result.blocks.length > 0 ? result.blocks[result.blocks.length - 1] : null;
            const canMergeWithLast = isList && lastBlock && lastBlock.type === blockType && (!block.secId || block.secId === lastBlock.secId);

            if (canMergeWithLast && lastBlock) {
                if (!lastBlock.items) {
                    lastBlock.items = [lastBlock.content];
                    lastBlock.itemRuns = lastBlock.textRuns ? [lastBlock.textRuns] : [];
                }
                lastBlock.items.push(text);
                if (runs.length > 0) {
                    if (!lastBlock.itemRuns) lastBlock.itemRuns = [];
                    lastBlock.itemRuns.push(runs);
                }
                lastBlock.content = lastBlock.items.join('\n');
            } else if (blockType === 'heading') {
                const headingCleanText = text.replace(/^[\r\n]+|[\r\n]+$/g, '').trim();
                // B20: trim only the heading's outer edges; keep spaces between runs and inner line
                // breaks (the builder renders `\n` as <w:br/>), otherwise runs glue ("here.1.3 Next").
                const headingCleanRuns = runs.map(r => ({ ...r }));
                while (headingCleanRuns.length && !headingCleanRuns[0].text.replace(/^\s+/, '')) headingCleanRuns.shift();
                while (headingCleanRuns.length && !headingCleanRuns[headingCleanRuns.length - 1].text.replace(/\s+$/, '')) headingCleanRuns.pop();
                if (headingCleanRuns.length) {
                    headingCleanRuns[0].text = headingCleanRuns[0].text.replace(/^\s+/, '');
                    const last = headingCleanRuns[headingCleanRuns.length - 1];
                    last.text = last.text.replace(/\s+$/, '');
                }

                result.blocks.push({
                    type: blockType,
                    content: headingCleanText,
                    textRuns: (headingCleanRuns.length > 1 || hasFmt) ? headingCleanRuns : undefined,
                    level: hLevel,
                    secId: block.secId || null,
                    pageBreakBefore: pb || undefined,
                });
            } else {
                result.blocks.push({
                    type: blockType,
                    content: text,
                    items: isList ? [text] : undefined,
                    itemRuns: isList && runs.length > 0 ? [runs] : undefined,
                    textRuns: (runs.length > 1 || hasFmt) ? runs : undefined,
                    level: hLevel,
                    secId: block.secId || null,
                    pageBreakBefore: pb || undefined,
                });
            }

            if (!block.secId) {
                // If this is a continuation bullet of the active list section, group it with the section!
                if (currentId && currentIsList && isList && blockType === currentListType) {
                    if (runs.length > 0) {
                        currentParas.push(p);
                    }
                    continue;
                }

                // This paragraph is completely outside any section tag -> genuine new content added by user
                if (currentId) {
                    flushSection();
                    currentParas.length = 0;
                    currentRows = [];
                    currentId = null;
                    currentHasPageBreak = false;
                    currentIsList = false;
                }
                if (runs.length > 0) {
                    orphanParas.push(runs.map(r => r.text).join(''));
                }
                continue;
            }

            if (currentId) {
                if (runs.length > 0) {
                    currentParas.push(p);
                }
            } else {
                if (runs.length > 0) {
                    orphanParas.push(runs.map(r => r.text).join(''));
                }
            }
        } else if (block.type === 'tbl') {
            const tbl = block.node;
            const trNodes = tbl.getElementsByTagName('w:tr');
            const tblRows: TableRowData[] = [];

            for (let r = 0; r < trNodes.length; r++) {
                const tr = trNodes.item(r) as DomElement;
                if (!tr) continue;

                const rowText: string[] = [];
                const tcNodes = tr.getElementsByTagName('w:tc');
                const cells: TableCellData[] = [];

                for (let c = 0; c < tcNodes.length; c++) {
                    const tc = tcNodes.item(c) as DomElement;
                    if (!tc) continue;

                    const cellParas = tc.getElementsByTagName('w:p');
                    const cellLines: string[] = [];
                    for (let pIdx = 0; pIdx < cellParas.length; pIdx++) {
                        const cp = cellParas.item(pIdx) as DomElement;
                        if (!cp) continue;
                        const runs = extractRunsFromElement(cp);
                        const t = runs.map(x => x.text).join('');
                        if (t) cellLines.push(t);
                    }
                    const cellContent = cellLines.join('\n');
                    rowText.push(cellContent);
                    cells.push({ text: cellContent });
                }
                if (currentId) {
                    currentRows.push(rowText);
                }
                tblRows.push({ isHeader: r === 0, cells });
            }

            result.blocks.push({
                type: 'table',
                content: tblRows.flatMap(row => (row.cells || []).map((c: any) => c.text)).join('\n'),
                rows: tblRows,
                secId: block.secId || null,
            });
        }
    }

    // Flush any trailing orphan paragraphs after the last section
    flushOrphan(null);
    flushSection(); // Flush last section

    // ── Diagnostic Summary ────────────────────────────────────────────────────
    loggerUtil.info('[PARSER] === PARSE COMPLETE SUMMARY ===', {
        totalSectionsFound: result.sections.size,
        sectionIds: [...result.sections.keys()],
        sectionOrder: result.sectionOrder,
        orphanBlockCount: result.orphanBlocks.length,
        orphanContentLines: result.orphanContent.length,
        sectionDetails: [...result.sections.entries()].map(([id, s]) => ({
            id,
            contentPreview: ((s as any).content || '').substring(0, 100),
            hasRows: !!((s as any).rows),
            hasTextRuns: !!((s as any).textRuns),
        })),
    });

    // ── Step 5: Extract header/footer text ─────────────────────────────────────
    const headerBlocks = await extractHeaderFooterBlocks(zip, 'word/header1.xml');
    if (headerBlocks.length > 0) {
        result.documentLevel.headerLeft = headerBlocks[0]?.text?.trim();
        result.documentLevel.headerLeftRuns = headerBlocks[0]?.runs;
        if (headerBlocks.length === 2) {
            result.documentLevel.headerCenter = undefined;
            result.documentLevel.headerCenterRuns = undefined;
            result.documentLevel.headerRight = headerBlocks[1]?.text?.trim();
            result.documentLevel.headerRightRuns = headerBlocks[1]?.runs;
        } else if (headerBlocks.length >= 3) {
            result.documentLevel.headerCenter = headerBlocks[1]?.text?.trim();
            result.documentLevel.headerCenterRuns = headerBlocks[1]?.runs;
            result.documentLevel.headerRight = headerBlocks[2]?.text?.trim();
            result.documentLevel.headerRightRuns = headerBlocks[2]?.runs;
        }
    }

    const footerBlocks = await extractHeaderFooterBlocks(zip, 'word/footer1.xml');
    if (footerBlocks.length > 0) {
        result.documentLevel.footerLeft = footerBlocks[0]?.text?.trim();
        result.documentLevel.footerLeftRuns = footerBlocks[0]?.runs;
        if (footerBlocks.length === 2) {
            result.documentLevel.footerCenter = undefined;
            result.documentLevel.footerCenterRuns = undefined;
            result.documentLevel.footerRight = footerBlocks[1]?.text?.trim();
            result.documentLevel.footerRightRuns = footerBlocks[1]?.runs;
        } else if (footerBlocks.length >= 3) {
            result.documentLevel.footerCenter = footerBlocks[1]?.text?.trim();
            result.documentLevel.footerCenterRuns = footerBlocks[1]?.runs;
            result.documentLevel.footerRight = footerBlocks[2]?.text?.trim();
            result.documentLevel.footerRightRuns = footerBlocks[2]?.runs;
        }
    }

    loggerUtil.info('DOCX parsed successfully', {
        sectionsFound: result.sections.size,
        sectionOrder: result.sectionOrder.length,
        orphanContent: result.orphanContent.length,
        hasMargins: !!result.documentLevel.margins,
    });

    return result;
};
