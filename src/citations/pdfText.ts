import { App, loadPdfJs, TFile } from "obsidian";

export interface PdfText {
  text: string;
  /** Offset in `text` where each page starts. */
  pageStarts: number[];
}

const cache = new Map<string, { mtime: number; result: PdfText }>();

interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
}

/** The slice of pdf.js this file uses (loadPdfJs is typed as any). */
interface PdfJs {
  getDocument(src: { data: Uint8Array }): { promise: Promise<PdfDocument> };
}
interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }>;
  destroy?(): Promise<void>;
}

/**
 * A PDF's text, extracted with the pdf.js Obsidian already ships. Claude's
 * Read tool hands it the PDF itself rather than text, so this is what PDF
 * citations are checked against. Cached until the file changes.
 */
export async function extractPdfText(app: App, file: TFile): Promise<PdfText> {
  const hit = cache.get(file.path);
  if (hit && hit.mtime === file.stat.mtime) return hit.result;

  const pdfjs = (await loadPdfJs()) as PdfJs;
  const data = await app.vault.readBinary(file);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(data) }).promise;
  let text = "";
  const pageStarts: number[] = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      pageStarts.push(text.length);
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      for (const item of content.items as PdfTextItem[]) {
        if (typeof item.str !== "string") continue;
        text += item.str + (item.hasEOL ? "\n" : item.str ? " " : "");
      }
      text += "\n\n";
    }
  } finally {
    void doc.destroy?.();
  }

  const result = { text, pageStarts };
  cache.set(file.path, { mtime: file.stat.mtime, result });
  return result;
}
