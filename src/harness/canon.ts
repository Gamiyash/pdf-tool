/**
 * Canonical XML: what "unchanged" means for this project.
 * Ignored: attribute order, namespace declarations, XML declaration, whitespace between tags,
 * xml:space, w14:paraId / w14:textId (minted by the editor), mc:Ignorable.
 */
import { DOMParser } from '@xmldom/xmldom';

const IGNORED_ATTRS = new Set(['xml:space', 'w14:paraId', 'w14:textId', 'mc:Ignorable']);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export const canonNode = (node: any): string => {
    if (node.nodeType === 3) {
        const keep = node.parentNode?.nodeName === 'w:t' || node.parentNode?.nodeName === 'w:instrText';
        return !keep && node.nodeValue.trim() === '' ? '' : esc(node.nodeValue);
    }
    if (node.nodeType !== 1) return '';
    const attrs: string[] = [];
    for (let i = 0; i < node.attributes.length; i++) {
        const a = node.attributes[i];
        if (a.name.startsWith('xmlns') || IGNORED_ATTRS.has(a.name)) continue;
        attrs.push(`${a.name}="${a.value}"`);
    }
    attrs.sort();
    let kids = '';
    for (let c = node.firstChild; c; c = c.nextSibling) kids += canonNode(c);
    return `<${node.nodeName}${attrs.length ? ' ' + attrs.join(' ') : ''}>${kids}</${node.nodeName}>`;
};

export const canonXml = (xml: string): string => canonNode(new DOMParser().parseFromString(xml, 'text/xml').documentElement);
