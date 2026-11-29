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

/**
 * A PDF's text, extracted with the pdf.js Obsidian already ships. Claude's
 * Read tool hands it the PDF itself rather than text, so this is what PDF
 * citations are checked against. Cached until the file changes.
 */
export async function extractPdfText(app: App, file: TFile): Promise<PdfText> {
  const hit = cache.get(file.path);
  if (hit && hit.mtime === file.stat.mtime) return hit.result;

  const pdfjs = await loadPdfJs();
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
