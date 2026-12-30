import JSZip from 'jszip';
export const partXml = async (buf: Buffer, part = 'word/document.xml'): Promise<string> =>
    (await (await JSZip.loadAsync(buf)).file(part)!.async('string'));
