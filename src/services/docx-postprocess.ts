/**
 * Fixes applied to the builder's output after Packer.toBuffer.
 */
import JSZip from 'jszip';

/**
 * B0: the `docx` library writes `w:id="1"` on every bookmark. Duplicate ids are invalid OOXML and
 * the browser editor drops bookmarks it has already seen, which breaks TOC links.
 * Renumbers every bookmarkStart/bookmarkEnd pair in document order; pairs are matched in nesting
 * (LIFO) order, which is how the builder emits them.
 */
export const renumberBookmarks = (xml: string): string => {
    const stack: number[] = [];
    let next = 0;
    return xml.replace(/<w:bookmark(Start|End)\b([^>]*?)(\/?)>/g, (_m, kind: string, attrs: string, selfClose: string) => {
        let id: number;
        if (kind === 'Start') { id = ++next; stack.push(id); } else { id = stack.pop() ?? ++next; }
        const rest = attrs.replace(/\s+w:id="[^"]*"/, '');
        return `<w:bookmark${kind} w:id="${id}"${rest}${selfClose}>`;
    });
};

/**
 * B28: the library writes a `\t` in run text as a raw tab char inside <w:t>, which Word renders as a
 * space. Splits it into real <w:tab/> elements (valid inside the same <w:r>).
 */
export const realTabs = (xml: string): string =>
    xml.replace(/<w:t(\s[^>]*)?>([^<]*\t[^<]*)<\/w:t>/g, (_m, _attrs: string | undefined, text: string) =>
        text.split('\t')
            .map(part => (part ? `<w:t xml:space="preserve">${part}</w:t>` : ''))
            .join('<w:tab/>'));

/** B32: the library cannot flag a custom style as the default one; mark `Normal` as w:default="1". */
export const markNormalDefault = (stylesXml: string): string =>
    stylesXml.replace(/<w:style w:type="paragraph" w:styleId="Normal"(?![^>]*w:default)/, '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"');

/** Runs every post-build fix on the packed docx. */
export const postprocessDocx = async (docx: Buffer): Promise<Buffer> => {
    const zip = await JSZip.loadAsync(docx);
    const file = zip.file('word/document.xml');
    if (!file) return docx;
    zip.file('word/document.xml', realTabs(renumberBookmarks(await file.async('string'))));
    for (const name of Object.keys(zip.files)) {
        if (/^word\/(header|footer)\d*\.xml$/.test(name)) zip.file(name, realTabs(await zip.file(name)!.async('string')));
    }
    const styles = zip.file('word/styles.xml');
    if (styles) zip.file('word/styles.xml', markNormalDefault(await styles.async('string')));
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
};
