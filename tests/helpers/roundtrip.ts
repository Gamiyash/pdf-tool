import { DocumentService } from '../../src/services/document.service';
import { extractSectionsFromDocx, ParsedDocxResult } from '../../src/services/docx-parser.service';
import type { DocumentStructure } from '../../src/types/document.types';

export const buildDocx = (s: DocumentStructure): Promise<Buffer> => new DocumentService().buildDocx(s);

export const parseDocx = (b: Buffer): Promise<ParsedDocxResult> => extractSectionsFromDocx(b);
