import {
    Document,
    Packer,
    Paragraph,
    TextRun,
    Table,
    TableRow,
    TableCell,
    HeadingLevel,
    AlignmentType,
    LevelFormat,
    BorderStyle,
    WidthType,
    ShadingType,
    Header,
    Footer,
    PageNumber,
    Bookmark,
    InternalHyperlink,
    TabStopType,
    ISectionOptions,
    SectionType as WordSectionType,
    LineRuleType,
} from 'docx';
import {
    DocumentStructure,
    DocumentSection,
    DocumentTheme,
    TextRunData,
    TableRowData,
} from '../types/document.types';
import { loggerUtil } from '../utils/logger.util';
import { AppError } from '../middleware/error.middleware';
import { postprocessDocx } from './docx-postprocess';

/**
 * Centralized font sizes (in half-points, where 2 hp = 1 pt).
 * These are hardcoded to match our rules — NEVER trust AI values for sizes.
 * Source of truth: doc_skills.md PRIORITY 3: FONT & TYPOGRAPHY
 */
const FONT_SIZES = {
    h1: 36,             // 18pt
    h2: 32,             // 16pt
    h3: 28,             // 14pt
    body: 22,           // 11pt
    list: 22,           // 11pt
    table: 22,          // 11pt
    caption: 20,        // 10pt
    coverTitle: 44,     // 22pt
    coverSubtitle: 32,  // 16pt
    headerFooter: 18,   // 9pt
    tocTitle: 36,       // 18pt (same as H1)
    tocEntry: 22,       // 11pt (same as body)
} as const;

/**
 * Default theme - professional dark blue (used when AI doesn't specify one)
 */
const DEFAULT_THEME: DocumentTheme = {
    headingColor: '1A1A2E',
    subHeadingColor: '16213E',
    accentColor: 'D5E8F0',
    textColor: '333333',
    fontFamily: 'Arial',
};

/**
 * Strip markdown bold/italic formatting from text
 * Safety net in case AI still uses ** or * despite being told not to
 */
/**
 * Normalize ANY value into a clean, readable string.
 * Handles all possible AI output shapes:
 *  - string   → strip markdown, return as-is
 *  - object   → extract .text, .content, or join all string values
 *  - array    → recursively normalize each element and join
 *  - number/boolean → convert to string
 *  - null/undefined → empty string
 */
/**
 * B16: strip only real markdown emphasis. A marker pair counts only when it wraps text at word
 * boundaries: opened after start/space/bracket, closed before end/space/punctuation, with no space
 * just inside. So `snake_case_names`, `*.ts`, `2 * 3 * 4` and `__init__` are kept verbatim.
 */
const EMPHASIS_BEFORE = '(^|[\\s(\\[{"\'])';
const EMPHASIS_AFTER = '(?=$|[\\s.,;:!?)\\]}"\'])';
const emphasis = (marker: string, inner: string) =>
    new RegExp(`${EMPHASIS_BEFORE}${marker}(${inner})${marker}${EMPHASIS_AFTER}`, 'g');
const RE_STRONG_STAR = emphasis('\\*\\*', '[^\\s*](?:[^*\\n]*?[^\\s*])?');
const RE_STRONG_UNDER = emphasis('__', '[^\\s_](?:[^_\\n]*?[^\\s_])?');
const RE_EM_STAR = emphasis('\\*', '[^\\s*](?:[^*\\n]*?[^\\s*])?');
const RE_EM_UNDER = emphasis('_', '[^\\s_](?:[^_\\n]*?[^\\s_])?');
const stripEmphasis = (text: string): string => {
    // `__name__` / `_name_` with a bare identifier inside is more likely code (dunder, private names)
    // than emphasis: keep it.
    const unlessIdentifier = (m: string, pre: string, inner: string) => (/^\w+$/.test(inner) ? m : pre + inner);
    return text
        .replace(RE_STRONG_STAR, '$1$2')
        .replace(RE_STRONG_UNDER, unlessIdentifier)
        .replace(RE_EM_STAR, '$1$2')
        .replace(RE_EM_UNDER, unlessIdentifier);
};

const normalizeText = (value: any): string => {
    if (value == null) return '';

    if (typeof value === 'string') {
        return stripEmphasis(value);
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }

    if (Array.isArray(value)) {
        return value.map(normalizeText).filter(Boolean).join(', ');
    }

    if (typeof value === 'object') {
        // Priority order for common AI field names
        for (const key of ['text', 'content', 'name', 'title', 'label', 'value', 'description', 'summary']) {
            if (typeof value[key] === 'string' && value[key].trim()) return normalizeText(value[key]);
        }
        // Join all string values with a separator
        const parts = Object.values(value).map(normalizeText).filter(Boolean);
        return parts.join(' — ');
    }

    return '';
};

// Backward-compatible alias
const stripMarkdown = normalizeText;

/**
 * Safely splits a string containing \n into an array of TextRuns with explicit breaks.
 * This prevents the DOCX engine from rendering lines on top of each other.
 */
function buildMultilineTextRuns(text: string, options: any): TextRun[] {
    const lines = text.split('\n');
    return lines.flatMap((line, index) => {
        const run = new TextRun({ ...options, text: line });
        if (index < lines.length - 1) {
            return [run, new TextRun({ break: 1 })];
        }
        return [run];
    });
}

/**
 * Splits an array of TextRunData into an array of paragraphs (each an array of TextRunData).
 * Preserves bold, italic, underline, color, font, fontSize across newline splits.
 * Enables proper <w:p> separation so justified alignment never stretches the last line of a line break.
 */
function splitRunsByNewlines(runs: TextRunData[]): TextRunData[][] {
    const result: TextRunData[][] = [];
    let currentPara: TextRunData[] = [];

    for (const run of runs) {
        if (!run.text || !run.text.includes('\n')) {
            currentPara.push(run);
        } else {
            const parts = run.text.split(/\r?\n/);
            for (let i = 0; i < parts.length; i++) {
                if (i > 0) {
                    result.push(currentPara);
                    currentPara = [];
                }
                const part = parts[i];
                if (part.length > 0) {
                    currentPara.push({ ...run, text: part });
                }
            }
        }
    }
    result.push(currentPara);
    return result;
}

/**
 * Document Service - Converts DocumentStructure JSON into DOCX buffer
 * Follows all critical rules from doc_skills.md
 * Supports dynamic theming based on AI response
 */
export class DocumentService {
    /** Per-build counter for numbered list references — reset on each buildDocx call */
    private numberedListCounter = 0;

    /**
     * Build a DOCX file from a DocumentStructure
     * Returns a Buffer ready to send as download
     */
    async buildDocx(structure: DocumentStructure): Promise<Buffer> {
        try {
            // Reset per-build counters
            this.numberedListCounter = 0;

            // Merge AI theme with defaults
            const theme: DocumentTheme = {
                ...DEFAULT_THEME,
                ...structure.theme,
            };

            loggerUtil.info('Building DOCX document', {
                title: structure.title,
                sectionCount: structure.sections.length,
                theme: theme,
            });

            // Flatten sections into Word-compatible sections (handling 2-column layouts)
            const wordSections = this.buildWordSections(structure.sections, theme, structure);

            const doc = new Document({
                // Style configuration - uses theme colors dynamically
                styles: {
                    default: {
                        document: {
                            run: {
                                font: theme.fontFamily || 'Arial',
                                size: FONT_SIZES.body,
                                color: theme.textColor || '333333',
                            },
                        },
                        // B32: the library always emits Heading1-6; override its Heading1-3 here instead of
                        // defining them a second time in paragraphStyles (that produced duplicate style ids).
                        heading1: {
                            run: { size: FONT_SIZES.h1, bold: true, font: theme.fontFamily || 'Arial', color: theme.headingColor },
                            paragraph: { spacing: { before: 400, after: 200 }, outlineLevel: 0 },
                        },
                        heading2: {
                            run: { size: FONT_SIZES.h2, bold: true, font: theme.fontFamily || 'Arial', color: theme.subHeadingColor },
                            paragraph: { spacing: { before: 300, after: 160 }, outlineLevel: 1 },
                        },
                        heading3: {
                            run: { size: FONT_SIZES.h3, bold: true, font: theme.fontFamily || 'Arial', color: theme.subHeadingColor },
                            paragraph: { spacing: { before: 240, after: 120 }, outlineLevel: 2 },
                        },
                    },
                    paragraphStyles: [
                        // B32: Normal must exist (the editor resets inserted paragraphs to it). Its look comes from
                        // docDefaults above; postprocess marks it w:default="1".
                        { id: 'Normal', name: 'Normal', quickFormat: true },
                        // Plan §6.2: block kinds are named by a paragraph style, not guessed from text. The look
                        // stays as direct formatting on the paragraphs for now (moving it into styles is deferred).
                        { id: 'Callout', name: 'Callout', basedOn: 'Normal', next: 'Normal', quickFormat: true },
                        { id: 'Quote', name: 'Quote', basedOn: 'Normal', next: 'Normal', quickFormat: true },
                        { id: 'References', name: 'References', basedOn: 'Normal', next: 'Normal', quickFormat: true },
                    ],
                },

                // Numbering configuration with themed bullets + unique per-list numbered definitions
                numbering: {
                    config: [
                        {
                            reference: 'bullets',
                            levels: [
                                {
                                    level: 0,
                                    format: LevelFormat.BULLET,
                                    text: '\u2022',
                                    alignment: AlignmentType.LEFT,
                                    style: {
                                        paragraph: {
                                            indent: { left: 720, hanging: 360 },
                                        },
                                        run: {
                                            color: theme.accentColor || '000000',
                                        }
                                    },
                                },
                                {
                                    level: 1,
                                    format: LevelFormat.BULLET,
                                    text: '\u25E6',
                                    alignment: AlignmentType.LEFT,
                                    style: {
                                        paragraph: {
                                            indent: { left: 1440, hanging: 360 },
                                        },
                                        run: {
                                            color: theme.accentColor || '000000',
                                        }
                                    },
                                },
                            ],
                        },
                        // Generate a unique numbering definition per numbered_list
                        // so each list's counter resets to 1 independently
                        ...this.generateNumberedListConfigs(structure.sections, theme),
                    ],
                },

                sections: wordSections,
            });

            const buffer = await postprocessDocx(await Packer.toBuffer(doc));

            loggerUtil.info('DOCX document built successfully (clean native Word, no SDT boxes)', {
                bufferSize: buffer.length,
                fileName: structure.fileName,
            });

            return buffer as Buffer;

        } catch (error) {
            loggerUtil.error('Failed to build DOCX document', error as Error);
            throw new AppError(500, 'Failed to build DOCX document');
        }
    }


    /**
     * Splits sections into grouped Word-compatible sections
     * Handles transitions between single-column and multi-column layouts
     */
    private buildWordSections(sections: DocumentSection[], theme: DocumentTheme, structure: DocumentStructure): ISectionOptions[] {
        const wordSections: ISectionOptions[] = [];
        let currentOneColBuffer: DocumentSection[] = [];

        // Pre-scan all headings (recursive scanning needed? No, usually headings are top level or we flatten)
        // For simplicity, we scan top-level for now. 
        // Note: nesting 2-col inside 1-col implies structure changes.
        // We need bookmark generation BEFORE splitting.
        const headingInfos = this.scanHeadings(sections);

        const flushOneColBuffer = () => {
            if (currentOneColBuffer.length > 0) {
                wordSections.push(this.createSectionOption(
                    this.buildSectionChildren(currentOneColBuffer, theme, headingInfos),
                    1,
                    structure
                ));
                currentOneColBuffer = [];
            }
        };

        for (const section of sections) {
            if (section.type === 'two_column' && section.sections) {
                flushOneColBuffer();

                // Create 2-column section
                // Recursively build children
                const colChildren = this.buildSectionChildren(section.sections, theme, headingInfos);
                wordSections.push(this.createSectionOption(
                    colChildren,
                    2,
                    structure,
                    section.columnGap || 720
                ));
            } else {
                currentOneColBuffer.push(section);
            }
        }
        flushOneColBuffer();

        return wordSections;
    }

    /**
     * Helper to render Header/Footer cells while respecting user-edited textRuns.
     */
    private buildHeaderFooterCellRuns(
        runs: TextRunData[] | undefined,
        fallbackText: string,
        theme: DocumentTheme | undefined,
        defaultSize: number,
        defaultColor: string,
        isBold: boolean
    ): TextRun[] {
        if (runs && runs.length > 0) {
            return runs.flatMap(run => buildMultilineTextRuns(run.text, {
                bold: run.bold ?? isBold,
                italics: run.italic || false,
                underline: run.underline ? {} : undefined,
                color: run.color || defaultColor,
                font: run.font || theme?.fontFamily || 'Arial',
                size: run.fontSize || defaultSize,
            }));
        }
        return buildMultilineTextRuns(fallbackText, {
            font: theme?.fontFamily || 'Arial',
            size: defaultSize,
            bold: isBold,
            color: defaultColor,
        });
    }

    /**
     * Create a Word Section configuration
     */
    private createSectionOption(children: (Paragraph | Table)[], colCount: number, structure: DocumentStructure, colSpace?: number): ISectionOptions {
        const hasHeaderCenter = !!structure.headerFooter?.headerCenter;
        const hasFooterCenter = !!structure.headerFooter?.footerCenter;

        return {
            properties: {
                type: WordSectionType.CONTINUOUS,
                column: {
                    count: colCount,
                    space: colSpace,
                },
                page: {
                    size: {
                        width: structure.pageSize?.width || 12240,
                        height: structure.pageSize?.height || 15840,
                    },
                    margin: {
                        top: structure.margins?.top || 1440,
                        right: structure.margins?.right || 1440,
                        bottom: structure.margins?.bottom || 1440,
                        left: structure.margins?.left || 1440,
                    },
                },
            },
            headers: {
                default: new Header({
                    children: [
                        new Table({
                            width: { size: 100, type: WidthType.PERCENTAGE },
                            borders: {
                                bottom: { style: BorderStyle.SINGLE, size: 6, color: structure.theme?.accentColor || 'CCCCCC' },
                                top: { style: BorderStyle.NONE },
                                left: { style: BorderStyle.NONE },
                                right: { style: BorderStyle.NONE },
                                insideVertical: { style: BorderStyle.NONE },
                                insideHorizontal: { style: BorderStyle.NONE },
                            },
                            rows: [
                                new TableRow({
                                    children: [
                                        // Left cell
                                        new TableCell({
                                            width: { size: hasHeaderCenter ? 33 : 50, type: WidthType.PERCENTAGE },
                                            borders: { bottom: { style: BorderStyle.NONE }, top: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
                                            children: [
                                                new Paragraph({
                                                    alignment: AlignmentType.LEFT,
                                                    children: this.buildHeaderFooterCellRuns(
                                                        structure.headerFooter?.headerLeftRuns,
                                                        structure.headerFooter?.headerLeft || structure.title,
                                                        structure.theme,
                                                        FONT_SIZES.caption,
                                                        structure.theme?.headingColor || '333333',
                                                        true
                                                    ),
                                                }),
                                            ],
                                        }),
                                        // Center cell (only when headerCenter is provided)
                                        ...(hasHeaderCenter ? [new TableCell({
                                            width: { size: 34, type: WidthType.PERCENTAGE },
                                            borders: { bottom: { style: BorderStyle.NONE }, top: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
                                            children: [
                                                new Paragraph({
                                                    alignment: AlignmentType.CENTER,
                                                    children: this.buildHeaderFooterCellRuns(
                                                        structure.headerFooter?.headerCenterRuns,
                                                        structure.headerFooter!.headerCenter!,
                                                        structure.theme,
                                                        FONT_SIZES.headerFooter,
                                                        structure.theme?.headingColor || '333333',
                                                        false
                                                    ),
                                                }),
                                            ],
                                        })] : []),
                                        // Right cell
                                        new TableCell({
                                            width: { size: hasHeaderCenter ? 33 : 50, type: WidthType.PERCENTAGE },
                                            borders: { bottom: { style: BorderStyle.NONE }, top: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
                                            children: [
                                                new Paragraph({
                                                    alignment: AlignmentType.RIGHT,
                                                    children: this.buildHeaderFooterCellRuns(
                                                        structure.headerFooter?.headerRightRuns,
                                                        structure.headerFooter?.headerRight || 'v1.0',
                                                        structure.theme,
                                                        FONT_SIZES.headerFooter,
                                                        '999999',
                                                        false
                                                    ),
                                                }),
                                            ],
                                        }),
                                    ],
                                }),
                            ],
                        }),
                        new Paragraph({ spacing: { after: 240 } }),
                    ],
                }),
            },
            footers: {
                default: new Footer({
                    children: [
                        new Paragraph({ spacing: { before: 240 } }),
                        new Table({
                            width: { size: 100, type: WidthType.PERCENTAGE },
                            borders: {
                                top: { style: BorderStyle.SINGLE, size: 6, color: structure.theme?.accentColor || 'CCCCCC' },
                                bottom: { style: BorderStyle.NONE },
                                left: { style: BorderStyle.NONE },
                                right: { style: BorderStyle.NONE },
                                insideVertical: { style: BorderStyle.NONE },
                                insideHorizontal: { style: BorderStyle.NONE },
                            },
                            rows: [
                                new TableRow({
                                    children: [
                                        // Left cell
                                        new TableCell({
                                            width: { size: hasFooterCenter ? 33 : 50, type: WidthType.PERCENTAGE },
                                            borders: { top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
                                            children: [
                                                new Paragraph({
                                                    alignment: AlignmentType.LEFT,
                                                    children: this.buildHeaderFooterCellRuns(
                                                        structure.headerFooter?.footerLeftRuns,
                                                        structure.headerFooter?.footerLeft || 'Confidential',
                                                        structure.theme,
                                                        FONT_SIZES.headerFooter,
                                                        '999999',
                                                        false
                                                    ),
                                                }),
                                            ],
                                        }),
                                        // Center cell (only when footerCenter is provided)
                                        ...(hasFooterCenter ? [new TableCell({
                                            width: { size: 34, type: WidthType.PERCENTAGE },
                                            borders: { top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
                                            children: [
                                                new Paragraph({
                                                    alignment: AlignmentType.CENTER,
                                                    children: this.buildHeaderFooterCellRuns(
                                                        structure.headerFooter?.footerCenterRuns,
                                                        structure.headerFooter!.footerCenter!,
                                                        structure.theme,
                                                        FONT_SIZES.headerFooter,
                                                        '999999',
                                                        false
                                                    ),
                                                }),
                                            ],
                                        })] : []),
                                        // Right cell (page number)
                                        new TableCell({
                                            width: { size: hasFooterCenter ? 33 : 50, type: WidthType.PERCENTAGE },
                                            borders: { top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
                                            children: [
                                                new Paragraph({
                                                    alignment: AlignmentType.RIGHT,
                                                    children: [
                                                        new TextRun({
                                                            text: structure.headerFooter?.footerRight ? structure.headerFooter.footerRight.replace('{page}', '') : 'Page ',
                                                            font: structure.theme?.fontFamily || 'Arial',
                                                            size: FONT_SIZES.headerFooter,
                                                            color: '999999',
                                                        }),
                                                        new TextRun({
                                                            children: [PageNumber.CURRENT],
                                                            font: structure.theme?.fontFamily || 'Arial',
                                                            size: FONT_SIZES.headerFooter,
                                                            color: '999999',
                                                        }),
                                                    ],
                                                }),
                                            ],
                                        }),
                                    ],
                                }),
                            ],
                        }),
                    ],
                }),
            },
            children,
        };
    }

    /**
     * Scan headings for bookmarks (flat scan for now - works for 90% of cases)
     */
    private scanHeadings(sections: DocumentSection[]): { id: string; text: string; level: number }[] {
        const headingInfos: { id: string; text: string; level: number }[] = [];
        let headingCounter = 0;

        const scan = (list: DocumentSection[]) => {
            for (const s of list) {
                if (s.type === 'heading' && s.content) {
                    const cleanText = stripMarkdown(s.content).replace(/[\r\n]+/g, ' ').trim();
                    if (cleanText) {
                        headingInfos.push({
                            id: `heading_${headingCounter++}`,
                            text: cleanText,
                            level: s.level || 1,
                        });
                    }
                }
                if (s.sections) {
                    scan(s.sections);
                }
            }
        };

        scan(sections);
        return headingInfos;
    }

    /**
     * Convert section objects into docx Paragraph/Table elements
     */
    private buildSectionChildren(
        sections: DocumentSection[],
        theme: DocumentTheme,
        headingInfos: { id: string; text: string; level: number }[]
    ): (Paragraph | Table)[] {
        const children: (Paragraph | Table)[] = [];

        // We need to match current section to its bookmark ID. 
        // This is tricky with recursive scan.
        // Simplified approach: find matching heading info by text and level? 
        // Or re-scan index?
        // For now, let's just find by text matching (safer).

        const getBookmarkId = (text: string): string | undefined => {
            const clean = stripMarkdown(text).replace(/[\r\n]+/g, ' ').trim();
            const found = headingInfos.find(h => h.text === clean);
            return found?.id;
        };

        for (const section of sections) {
            try {
                const secId = section.id;

                switch (section.type) {
                    case 'heading': {
                        const bookmarkId = getBookmarkId(section.content || '');
                        children.push(...this.buildHeading(section, theme, bookmarkId, secId));
                        break;
                    }

                    case 'paragraph':
                        children.push(...this.buildParagraph(section, theme, secId));
                        break;

                    case 'bullet_list':
                        children.push(...this.buildBulletList(section, theme, secId));
                        break;

                    case 'numbered_list':
                        children.push(...this.buildNumberedList(section, theme, secId));
                        break;

                    case 'table':
                        children.push(this.buildTable(section, theme, secId));
                        break;

                    case 'table_of_contents':
                        children.push(...this.buildTableOfContents(section, theme, headingInfos, secId));
                        break;

                    case 'horizontal_rule':
                        children.push(this.buildHorizontalRule(secId));
                        break;

                    case 'blockquote':
                        children.push(this.buildBlockquote(section, theme, secId));
                        break;

                    case 'callout':
                        children.push(new Paragraph({ spacing: { before: 240 }, children: [] }));
                        children.push(this.buildCallout(section, theme, secId));
                        children.push(new Paragraph({ spacing: { after: 240 }, children: [] }));
                        break;

                    case 'section_block':
                        children.push(this.buildSectionBlock(section, theme, headingInfos, secId));
                        break;

                    case 'references':
                        children.push(...this.buildReferences(section, theme, secId));
                        break;

                    case 'two_column':
                        // If we encounter a nested two_column inside a children build (e.g. inside a block),
                        // we can't easily switch page sections. 
                        // For now, just render children linearly or log warning.
                        // Ideally two_column should be top-level.
                        if (section.sections) {
                            children.push(...this.buildSectionChildren(section.sections, theme, headingInfos));
                        }
                        break;

                    default:
                        loggerUtil.warn(`Unknown section type: ${section.type}, treating as paragraph`);
                        if (section.content) {
                            children.push(new Paragraph({
                                spacing: { after: 200 },
                                children: [new TextRun({
                                    text: section.content,
                                    font: theme.fontFamily || 'Arial',
                                    size: FONT_SIZES.body,
                                    color: theme.textColor || '333333',
                                })],
                            }));
                        }
                        break;
                }
            } catch (sectionError) {
                loggerUtil.error(`Error building section of type ${section.type}`, sectionError as Error);
            }
        }

        return children;
    }

    /**
     * Build heading paragraph(s) with optional bookmark for TOC linking.
     * Emits clean spacer paragraphs for any leading blank lines and strictly
     * sanitizes text so OpenXML <w:t> NEVER contains raw \r or \n.
     */
    private buildHeading(section: DocumentSection, theme: DocumentTheme, bookmarkId?: string, secId?: string): Paragraph[] {
        const headingMap: Record<number, typeof HeadingLevel[keyof typeof HeadingLevel]> = {
            1: HeadingLevel.HEADING_1,
            2: HeadingLevel.HEADING_2,
            3: HeadingLevel.HEADING_3,
        };

        const level = section.level || 1;
        const rawContent = section.content || '';

        // Count leading empty newlines to emit clean spacer paragraphs
        const leadingNewlinesMatch = rawContent.match(/^(\r?\n)+/);
        const leadingNewlineCount = leadingNewlinesMatch ? leadingNewlinesMatch[0].split(/\r?\n/).length - 1 : 0;

        const headingText = stripMarkdown(rawContent).replace(/[\r\n]+/g, ' ').trim();

        const headingStyles: Record<number, { size: number; color: string; spacingBefore: number; spacingAfter: number }> = {
            1: { size: FONT_SIZES.h1, color: theme.headingColor || '1A1A2E', spacingBefore: 400, spacingAfter: 200 },
            2: { size: FONT_SIZES.h2, color: theme.subHeadingColor || '16213E', spacingBefore: 300, spacingAfter: 160 },
            3: { size: FONT_SIZES.h3, color: theme.subHeadingColor || '16213E', spacingBefore: 240, spacingAfter: 120 },
        };
        const style = headingStyles[level] || headingStyles[1];

        const paragraphs: Paragraph[] = [];

        // If user added blank lines before the heading, emit clean spacer paragraphs
        for (let s = 0; s < leadingNewlineCount; s++) {
            paragraphs.push(new Paragraph({
                spacing: { before: 0, after: 120 },
                children: [new TextRun({ text: '' })],
            }));
        }

        let runChildren: (TextRun | Bookmark)[] = [];

        if (secId) {
            runChildren.push(new Bookmark({
                id: `sec_${secId}`,
                children: [new TextRun({ text: '' })],
            }));
        }

        if (section.textRuns && section.textRuns.length > 0) {
            // B20: keep the spaces between runs (trim only the heading's outer edges) and render a `\n`
            // inside the heading as a real line break instead of gluing the parts together.
            const runs = section.textRuns.filter(r => r.text);
            runs.forEach((run, idx) => {
                let text = run.text;
                if (idx === 0) text = text.replace(/^\s+/, '');
                if (idx === runs.length - 1) text = text.replace(/\s+$/, '');
                if (!text) return;
                text.split(/\r?\n/).forEach((part, i) => {
                    if (i > 0 && !part) { runChildren.push(new TextRun({ break: 1 })); return; }
                    runChildren.push(new TextRun({
                        text: part,
                        break: i > 0 ? 1 : undefined,
                        // B19: an unset run inherits bold from the Heading style; an explicit false stays false
                        bold: run.bold,
                        italics: run.italic || false,
                        underline: run.underline ? {} : undefined,
                        color: run.color || style.color,
                        font: run.font || theme.fontFamily || 'Arial',
                        size: run.fontSize || style.size,
                    }));
                });
            });
        }

        if (runChildren.filter(c => !(c instanceof Bookmark)).length === 0) {
            runChildren.push(new TextRun({
                text: headingText,
                font: theme.fontFamily || 'Arial',
                size: style.size,
                bold: true,
                color: style.color,
            }));
        }

        const children = bookmarkId
            ? [
                new Bookmark({
                    id: bookmarkId,
                    children: [new TextRun({ text: '' })],
                }),
                ...runChildren,
            ]
            : runChildren;

        paragraphs.push(new Paragraph({
            heading: headingMap[level] || HeadingLevel.HEADING_1,
            spacing: { before: style.spacingBefore, after: style.spacingAfter },
            pageBreakBefore: section.pageBreakBefore || false,
            alignment: this.getAlignment(section.alignment),
            children: children as any,
        }));

        return paragraphs;
    }

    /**
     * Build one or more paragraphs (plain text or rich text with textRuns).
     * Splits multiline content into distinct <w:p> elements so justified
     * alignment naturally left-aligns the final line and never stretches word spaces.
     */
    private buildParagraph(section: DocumentSection, theme: DocumentTheme, secId?: string): Paragraph[] {
        const secBm = secId ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];

        const paraGroups: TextRunData[][] = [];
        if (section.parasRuns && section.parasRuns.length > 1) {
            for (const pRuns of section.parasRuns) {
                paraGroups.push(...splitRunsByNewlines(pRuns));
            }
        } else if (section.textRuns && section.textRuns.length > 0) {
            paraGroups.push(...splitRunsByNewlines(section.textRuns));
        } else {
            const rawContent = stripMarkdown(section.content || '');
            const rawRuns: TextRunData[] = [{
                text: rawContent,
                font: theme.fontFamily || 'Arial',
                fontSize: FONT_SIZES.body,
                color: theme.textColor || '333333',
            }];
            paraGroups.push(...splitRunsByNewlines(rawRuns));
        }

        const totalParas = paraGroups.length;
        if (totalParas === 0) {
            return [
                new Paragraph({
                    spacing: {
                        before: section.spacing?.before,
                        after: section.spacing?.after ?? 120,
                        line: 276,
                        lineRule: LineRuleType.AUTO,
                    },
                    alignment: this.getAlignment(section.alignment),
                    pageBreakBefore: section.pageBreakBefore || false,
                    children: [...secBm, new TextRun({ text: '' })] as any,
                })
            ];
        }

        return paraGroups.map((pRuns, index) => {
            const isFirst = index === 0;
            const isLast = index === totalParas - 1;

            const textRuns: (TextRun | Bookmark)[] = pRuns.map(run => new TextRun({
                text: run.text,
                bold: run.bold || false,
                italics: run.italic || false,
                underline: run.underline ? {} : undefined,
                size: run.fontSize || FONT_SIZES.body,
                font: run.font || theme.fontFamily || 'Arial',
                color: run.color || theme.textColor || '333333',
            }));

            // If empty paragraph (user entered a blank line), render an empty run so Word keeps the blank line
            const children = pRuns.length === 0 ? [new TextRun({ text: '' })] : textRuns;

            return new Paragraph({
                spacing: {
                    before: isFirst ? section.spacing?.before : (pRuns.length === 0 ? 0 : 80),
                    after: isLast ? (section.spacing?.after ?? 120) : (pRuns.length === 0 ? 120 : 80),
                    line: 276,
                    lineRule: LineRuleType.AUTO,
                },
                alignment: this.getAlignment(section.alignment),
                pageBreakBefore: isFirst ? (section.pageBreakBefore || false) : false,
                children: (isFirst ? [...secBm, ...children] : children) as any,
            });
        });
    }

    /**
     * Build bullet list items (using LevelFormat.BULLET - NEVER unicode bullets)
     */
    private buildBulletList(section: DocumentSection, theme: DocumentTheme, secId?: string): Paragraph[] {
        let items = section.items;
        if (!items || items.length === 0) {
            if (section.content && section.content.trim()) {
                items = section.content.split('\n').map(s => s.trim()).filter(Boolean);
            } else {
                items = [];
            }
        } else {
            items = items.map(s => s.trim()).filter(Boolean);
        }
        const paragraphs: Paragraph[] = [];

        if (items.length > 0) {
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                const itemRuns = section.itemRuns?.[i];

                const secBm = (secId && i === 0) ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];

                const itemChildren = (itemRuns && itemRuns.length > 0)
                    ? itemRuns.map(r => new TextRun({
                        text: r.text,
                        font: r.font || theme.fontFamily || 'Arial',
                        size: r.fontSize || FONT_SIZES.list,
                        bold: r.bold ?? false,
                        italics: r.italic ?? false,
                        color: r.color || theme.textColor || '333333',
                        underline: r.underline ? {} : undefined,
                    }))
                    : [
                        new TextRun({
                            text: stripMarkdown(item),
                            font: theme.fontFamily || 'Arial',
                            size: FONT_SIZES.list,
                            color: theme.textColor || '333333',
                        }),
                    ];

                paragraphs.push(
                    new Paragraph({
                        numbering: { reference: 'bullets', level: 0 },
                        spacing: { after: i === items.length - 1 ? 160 : 80, line: 276, lineRule: LineRuleType.AUTO },
                        children: [...secBm, ...itemChildren] as any,
                    })
                );
            }
        }

        return paragraphs;
    }

    /**
     * Build numbered list items
     */
    private buildNumberedList(section: DocumentSection, theme: DocumentTheme, secId?: string): Paragraph[] {
        let items = section.items;
        if (!items || items.length === 0) {
            if (section.content && section.content.trim()) {
                items = section.content.split('\n').map(s => s.trim()).filter(Boolean);
            } else {
                items = [];
            }
        } else {
            items = items.map(s => s.trim()).filter(Boolean);
        }
        const paragraphs: Paragraph[] = [];

        if (items.length > 0) {
            const ref = `numbered-${this.numberedListCounter++}`;

            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                const itemRuns = section.itemRuns?.[i];

                const secBm = (secId && i === 0) ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];

                const itemChildren = (itemRuns && itemRuns.length > 0)
                    ? itemRuns.map(r => new TextRun({
                        text: r.text,
                        font: r.font || theme.fontFamily || 'Arial',
                        size: r.fontSize || FONT_SIZES.list,
                        bold: r.bold ?? false,
                        italics: r.italic ?? false,
                        color: r.color || theme.textColor || '333333',
                        underline: r.underline ? {} : undefined,
                    }))
                    : [
                        new TextRun({
                            text: stripMarkdown(item),
                            font: theme.fontFamily || 'Arial',
                            size: FONT_SIZES.list,
                            color: theme.textColor || '333333',
                        }),
                    ];

                paragraphs.push(
                    new Paragraph({
                        numbering: { reference: ref, level: 0 },
                        spacing: { after: i === items.length - 1 ? 160 : 80, line: 276, lineRule: LineRuleType.AUTO },
                        children: [...secBm, ...itemChildren] as any,
                    })
                );
            }
        }

        return paragraphs;
    }

    /**
     * Recursively count all numbered_list sections and generate
     * a unique numbering config for each one.
     * This ensures every numbered list in the document has its own
     * Word-level numbering definition and resets to 1.
     */
    private generateNumberedListConfigs(
        sections: DocumentSection[],
        theme: DocumentTheme
    ): { reference: string; levels: any[] }[] {
        const count = this.countNumberedLists(sections);
        const configs: { reference: string; levels: any[] }[] = [];

        for (let i = 0; i < count; i++) {
            configs.push({
                reference: `numbered-${i}`,
                levels: [
                    {
                        level: 0,
                        format: LevelFormat.DECIMAL,
                        text: '%1.',
                        alignment: AlignmentType.LEFT,
                        style: {
                            paragraph: {
                                indent: { left: 720, hanging: 360 },
                            },
                            run: {
                                color: theme.headingColor || '000000',
                                bold: true,
                            }
                        },
                    },
                    {
                        level: 1,
                        format: LevelFormat.LOWER_LETTER,
                        text: '%2)',
                        alignment: AlignmentType.LEFT,
                        style: {
                            paragraph: {
                                indent: { left: 1440, hanging: 360 },
                            },
                        },
                    },
                ],
            });
        }

        return configs;
    }

    /**
     * Recursively count all numbered_list sections in the document tree
     */
    private countNumberedLists(sections: DocumentSection[]): number {
        let count = 0;
        for (const section of sections) {
            if (section.type === 'numbered_list') count++;
            if (section.sections) count += this.countNumberedLists(section.sections);
        }
        return count;
    }

    /**
     * Build a professional References / Bibliography section.
     *
     * Layout:
     * - Page break before (references always start on a new page)
     * - Centered, bold heading with accent bottom border
     * - Each reference entry rendered as-is with 0.5-inch hanging indent
     * - Clean spacing between entries
     */
    private buildReferences(section: DocumentSection, theme: DocumentTheme, secId?: string): Paragraph[] {
        const paragraphs: Paragraph[] = [];
        let items = (section.items && section.items.length > 0) ? section.items : [];
        let title = 'References';

        if (section.content) {
            const rawLines = section.content.split('\n').map(l => l.trim()).filter(Boolean);
            if (rawLines.length > 0) {
                if (rawLines[0].toLowerCase().includes('reference')) {
                    title = rawLines[0];
                    if (items.length === 0 && rawLines.length > 1) {
                        items = rawLines.slice(1);
                    }
                } else if (items.length === 0) {
                    items = rawLines;
                }
            }
        }

        const secBm = secId ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];

        const titleChildren = (section.titleRuns && section.titleRuns.length > 0)
            ? section.titleRuns.map(r => new TextRun({
                text: r.text,
                font: r.font || theme.fontFamily || 'Arial',
                size: r.fontSize || FONT_SIZES.h1,
                bold: r.bold ?? true,
                color: r.color || theme.headingColor || '1A1A2E',
                italics: r.italic,
                underline: r.underline ? {} : undefined,
            }))
            : [
                new TextRun({
                    text: title,
                    font: theme.fontFamily || 'Arial',
                    size: FONT_SIZES.h1,
                    bold: true,
                    color: theme.headingColor || '1A1A2E',
                }),
            ];

        // 1. References heading — centered, bold, accent bottom border
        paragraphs.push(
            new Paragraph({
                style: 'References',
                pageBreakBefore: true,
                alignment: AlignmentType.CENTER,
                spacing: { after: 300, line: 276, lineRule: LineRuleType.AUTO },
                border: {
                    bottom: {
                        color: theme.accentColor || 'D5E8F0',
                        space: 8,
                        style: BorderStyle.SINGLE,
                        size: 12,
                    },
                },
                children: [...secBm, ...titleChildren] as any,
            })
        );

        // 2. Spacer after heading
        paragraphs.push(new Paragraph({ spacing: { after: 200 }, children: [] }));

        // 3. Each reference entry — rendered as-is with proper hanging indent & line spacing
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const refText = typeof item === 'string' ? item.trim() : String(item).trim();

            if (!refText) continue;

            const itemRuns = section.itemRuns?.[i];
            const children = (itemRuns && itemRuns.length > 0)
                ? itemRuns.map(r => new TextRun({
                    text: r.text,
                    font: r.font || theme.fontFamily || 'Arial',
                    size: r.fontSize || FONT_SIZES.body,
                    bold: r.bold ?? false,
                    italics: r.italic ?? false,
                    color: r.color || theme.textColor || '333333',
                    underline: r.underline ? {} : undefined,
                }))
                : [
                    new TextRun({
                        text: refText,
                        font: theme.fontFamily || 'Arial',
                        size: FONT_SIZES.body,
                        color: theme.textColor || '333333',
                    }),
                ];

            paragraphs.push(
                new Paragraph({
                    style: 'References',
                    spacing: { after: 160, line: 276, lineRule: LineRuleType.AUTO },
                    indent: {
                        left: 720,      // 0.5 inch — continuation lines indented
                        hanging: 720,   // Hanging indent — first line pulled back to margin
                    },
                    children,
                })
            );
        }

        // 4. Bottom spacer
        paragraphs.push(new Paragraph({ spacing: { after: 400 }, children: [] }));

        return paragraphs;
    }

    /**
     * Build a table with proper dual widths and styling
     * Uses theme accentColor for header shading when cell doesn't specify its own
     */
    private buildTable(section: DocumentSection, theme: DocumentTheme, secId?: string): Table {
        const rows = section.rows || [];
        if (rows.length === 0) {
            return new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                    new TableRow({
                        children: [
                            new TableCell({
                                children: [new Paragraph({ children: [new TextRun('Empty table')] })],
                            }),
                        ],
                    }),
                ],
            });
        }

        // Calculate column count and widths
        const columnCount = Math.max(...rows.map((r: TableRowData) => r.cells.length));
        const contentWidth = 9360; // US Letter with 1" margins
        const defaultColumnWidth = Math.floor(contentWidth / columnCount);
        const columnWidths = section.columnWidths ||
            Array(columnCount).fill(defaultColumnWidth);

        const totalWidth = columnWidths.reduce((sum: number, w: number) => sum + w, 0);

        const border = { style: BorderStyle.SINGLE, size: 1, color: 'CCCCCC' };
        const borders = { top: border, bottom: border, left: border, right: border };

        const tableRows = rows.map((row: TableRowData, rIndex: number) => {
            const cells = row.cells.map((cell, cellIndex) => {
                const cellWidth = columnWidths[cellIndex] || defaultColumnWidth;

                // Use cell's shading if specified, otherwise use theme accent for headers
                let shading;
                // Helper to ensure valid hex string
                const ensureHex = (color: string | undefined): string => {
                    if (typeof color === 'string' && /^[0-9A-Fa-f]{6}$/.test(color)) {
                        return color;
                    }
                    return 'auto'; // Fallback if invalid
                };

                if (cell.shading) {
                    shading = { fill: ensureHex(cell.shading), type: ShadingType.CLEAR, color: 'auto' };
                } else if (row.isHeader) {
                    shading = { fill: ensureHex(theme.accentColor), type: ShadingType.CLEAR, color: 'auto' };
                }

                const secBm = (secId && rIndex === 0 && cellIndex === 0) ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];

                return new TableCell({
                    borders,
                    width: { size: cellWidth, type: WidthType.DXA },
                    margins: { top: 80, bottom: 80, left: 120, right: 120 },
                    shading,
                    children: [
                        new Paragraph({
                            children: [
                                ...secBm,
                                new TextRun({
                                    text: stripMarkdown(cell.text || ''),
                                    bold: cell.bold || row.isHeader || false,
                                    font: theme.fontFamily || 'Arial',
                                    size: FONT_SIZES.table,
                                    color: row.isHeader ? theme.headingColor : (theme.textColor || '333333'),
                                }),
                            ] as any,
                        }),
                    ],
                });
            });

            // Pad with empty cells if this row has fewer cells
            while (cells.length < columnCount) {
                cells.push(
                    new TableCell({
                        borders,
                        width: { size: defaultColumnWidth, type: WidthType.DXA },
                        margins: { top: 80, bottom: 80, left: 120, right: 120 },
                        children: [new Paragraph({ children: [] })],
                    })
                );
            }

            return new TableRow({ children: cells });
        });

        return new Table({
            width: { size: totalWidth, type: WidthType.DXA },
            columnWidths,
            rows: tableRows,
        });
    }

    /**
     * Convert alignment string to docx AlignmentType
     */
    private getAlignment(alignment?: string): typeof AlignmentType[keyof typeof AlignmentType] | undefined {
        if (!alignment) return undefined;
        const map: Record<string, typeof AlignmentType[keyof typeof AlignmentType]> = {
            left: AlignmentType.LEFT,
            center: AlignmentType.CENTER,
            right: AlignmentType.RIGHT,
            justified: AlignmentType.JUSTIFIED,
        };
        return map[alignment.toLowerCase()] || undefined;
    }

    /**
     * Build a professionally styled Table of Contents with full-width layout
     * - Title with bottom accent border for visual separation
     * - Each entry: left-aligned title text → dot leaders → right margin
     * - Clickable InternalHyperlink entries pointing to bookmarked headings
     * - Proper indentation by heading level (H1=0, H2=indented, H3=double indented)
     * - TOC always gets its own page (page break forced at end)
     */
    private buildTableOfContents(
        section: DocumentSection,
        theme: DocumentTheme,
        headingInfos: { id: string; text: string; level: number }[],
        secId?: string
    ): Paragraph[] {
        const tocTitle = section.tocTitle || section.content || 'Table of Contents';
        const elements: Paragraph[] = [];
        const linkColor = theme.headingColor || '0563C1';

        const secBm = secId ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];

        // ─── TOC Title with bottom accent border ───
        elements.push(
            new Paragraph({
                pageBreakBefore: section.pageBreakBefore !== undefined ? section.pageBreakBefore : true,
                spacing: { before: 600, after: 80 },
                border: {
                    bottom: {
                        style: BorderStyle.SINGLE,
                        size: 8,
                        color: theme.accentColor || 'D5E8F0',
                        space: 6,
                    },
                },
                children: [
                    new Bookmark({ id: '_toc_block_start', children: [new TextRun({ text: '' })] }),
                    ...secBm,
                    new TextRun({
                        text: tocTitle,
                        font: theme.fontFamily || 'Arial',
                        size: FONT_SIZES.tocTitle,
                        bold: true,
                        color: theme.headingColor || '1A1A2E',
                    }),
                ] as any,
            })
        );

        // Small gap after title border
        elements.push(new Paragraph({ spacing: { after: 200 }, children: [] }));

        // ─── TOC Entries ───
        // Right tab stop position = page width minus margins in DXA
        // US Letter = 12240 DXA, 1" margins = 1440 each side → content width = 9360
        const rightTabPosition = 9360;

        for (const heading of headingInfos) {
            // Skip self-reference
            if (heading.text.toLowerCase().includes('table of contents')) {
                continue;
            }

            // Indentation: 0 for H1, 360 for H2, 720 for H3
            const indentLeft = (heading.level - 1) * 360;
            const adjustedTabPos = rightTabPosition - indentLeft;

            // TOC entry size: same for all levels (body size)
            const fontSize = FONT_SIZES.tocEntry;

            elements.push(
                new Paragraph({
                    spacing: { after: 80, line: 320 },
                    indent: { left: indentLeft },
                    tabStops: [
                        {
                            type: TabStopType.RIGHT,
                            position: adjustedTabPos,
                            leader: 'dot',
                        },
                    ],
                    children: [
                        new InternalHyperlink({
                            anchor: heading.id,
                            children: [
                                // Entry text
                                new TextRun({
                                    text: heading.text,
                                    font: theme.fontFamily || 'Arial',
                                    size: fontSize,
                                    color: linkColor,
                                    bold: heading.level === 1,
                                }),
                                // Tab character → triggers dot leader fill to right margin
                                new TextRun({
                                    text: '\t',
                                    font: theme.fontFamily || 'Arial',
                                    size: fontSize,
                                }),
                            ],
                        }),
                    ],
                })
            );
        }

        if (elements.length > 0) {
            // Append end bookmark to last element's children so parser knows TOC boundary ended
            elements.push(new Paragraph({
                spacing: { before: 0, after: 0 },
                children: [
                    new Bookmark({ id: '_toc_block_end', children: [new TextRun({ text: '' })] })
                ] as any
            }));
        }

        return elements;
    }

    /**
     * Build a horizontal rule (visual separator)
     * Uses a paragraph with only a bottom border
     */
    private buildHorizontalRule(secId?: string): Paragraph {
        const secBm = secId ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];
        return new Paragraph({
            spacing: { before: 200, after: 200 },
            border: {
                bottom: {
                    style: BorderStyle.SINGLE,
                    size: 6,
                    color: 'CCCCCC',
                    space: 1,
                },
            },
            children: secBm as any,
        });
    }

    /**
     * Build a blockquote - indented text with a left accent border
     */
    private buildBlockquote(section: DocumentSection, theme: DocumentTheme, secId?: string): Paragraph {
        const secBm = secId ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];
        return new Paragraph({
            style: 'Quote',
            spacing: { after: 200, line: 360 },
            indent: { left: 720 },
            border: {
                left: {
                    style: BorderStyle.SINGLE,
                    size: 12,
                    color: theme.accentColor || 'CCCCCC',
                    space: 8,
                },
            },
            children: [
                ...secBm,
                new TextRun({
                    text: stripMarkdown(section.content || ''),
                    italics: true,
                    font: theme.fontFamily || 'Arial',
                    size: FONT_SIZES.body,
                    color: theme.textColor || '666666',
                }),
            ] as any,
        });
    }

    /**
     * Build a callout box - colored background with border
     */
    private buildCallout(section: DocumentSection, theme: DocumentTheme, secId?: string): Table {
        const bgColor = section.backgroundColor || theme.accentColor || 'F0F8FF';
        const borderColor = section.borderColor || theme.headingColor || '000000';
        const rawContent = stripMarkdown(section.content || '');

        let cellParagraphs: Paragraph[] = [];

        if (section.parasRuns && section.parasRuns.length > 0) {
            cellParagraphs = section.parasRuns.map((pRuns, index) => {
                const secBm = (secId && index === 0) ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];
                return new Paragraph({
                    style: 'Callout',
                    spacing: { before: 60, after: 120, line: 276, lineRule: LineRuleType.AUTO },
                    children: [
                        ...secBm,
                        ...pRuns.map(r => new TextRun({
                            text: r.text,
                            font: r.font || theme.fontFamily || 'Arial',
                            size: r.fontSize || FONT_SIZES.body,
                            bold: r.bold,
                            italics: r.italic,
                            color: r.color || theme.textColor || '333333',
                            underline: r.underline ? {} : undefined,
                        })),
                    ] as any,
                });
            });
        } else {
            const lines = rawContent.split('\n').map(l => l.trim()).filter(Boolean);
            cellParagraphs = (lines.length > 0 ? lines : ['']).map((line, index) => {
                const secBm = (secId && index === 0) ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];
                return new Paragraph({
                    style: 'Callout',
                    spacing: { before: 60, after: 120, line: 276, lineRule: LineRuleType.AUTO },
                    children: [
                        ...secBm,
                        new TextRun({
                            text: line,
                            font: theme.fontFamily || 'Arial',
                            size: FONT_SIZES.body,
                            color: theme.textColor || '333333',
                        }),
                    ] as any,
                });
            });
        }

        return new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            shading: { fill: bgColor, type: ShadingType.CLEAR, color: 'auto' },
                            borders: {
                                top: { style: BorderStyle.SINGLE, size: 4, color: borderColor },
                                bottom: { style: BorderStyle.SINGLE, size: 4, color: borderColor },
                                left: { style: BorderStyle.SINGLE, size: 4, color: borderColor },
                                right: { style: BorderStyle.SINGLE, size: 4, color: borderColor },
                            },
                            margins: { top: 120, bottom: 120, left: 120, right: 120 },
                            children: cellParagraphs,
                        }),
                    ],
                }),
            ],
        });
    }

    /**
     * Build a generic section block - transparent container.
     * NO visible borders by default — only shows borders when AI explicitly requests them.
     * If AI wrongly uses section_block as a wrapper, this renders as invisible.
     */
    private buildSectionBlock(
        section: DocumentSection,
        theme: DocumentTheme,
        headingInfos: { id: string; text: string; level: number }[],
        secId?: string
    ): Table {
        const bgColor = section.backgroundColor || 'FFFFFF';
        // Only show borders if AI explicitly set a borderColor
        const hasBorder = !!section.borderColor;
        const borderColor = section.borderColor || 'FFFFFF';
        const borderStyle = hasBorder ? BorderStyle.SINGLE : BorderStyle.NONE;
        const borderSize = hasBorder ? 2 : 0;

        // Render nested content
        let children: (Paragraph | Table)[] = [];
        if (section.sections) {
            children = this.buildSectionChildren(section.sections, theme, headingInfos);
        } else if (section.content) {
            const secBm = secId ? [new Bookmark({ id: `sec_${secId}`, children: [new TextRun({ text: '' })] })] : [];
            children = [
                new Paragraph({
                    children: [
                        ...secBm,
                        new TextRun({ text: stripMarkdown(section.content), font: theme.fontFamily || 'Arial', size: FONT_SIZES.body, color: theme.textColor || '212121' })
                    ] as any
                })
            ];
        }

        return new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            shading: { fill: bgColor, type: ShadingType.CLEAR, color: 'auto' },
                            borders: {
                                top: { style: borderStyle, size: borderSize, color: borderColor },
                                bottom: { style: borderStyle, size: borderSize, color: borderColor },
                                left: { style: borderStyle, size: borderSize, color: borderColor },
                                right: { style: borderStyle, size: borderSize, color: borderColor },
                            },
                            margins: hasBorder ? { top: 180, bottom: 180, left: 180, right: 180 } : { top: 0, bottom: 0, left: 0, right: 0 },
                            children: children,
                        })
                    ]
                })
            ]
        });
    }
}

