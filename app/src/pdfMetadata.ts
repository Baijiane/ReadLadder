import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { extractPdfBlocks, type PdfBlockInput, type PdfLike } from "./pdfBlocks";
import { PDF_SECURITY_OPTIONS } from "./pdfSecurity";
import { inferPdfTitle } from "./v06/titleInfer";

GlobalWorkerOptions.workerSrc = workerUrl;

export type ImportPageInput = {
  pageIndex: number;
  widthPt: number;
  heightPt: number;
  rotation: number;
  hasTextLayer: boolean;
  extractionStatus: "extracted" | "no_text" | "error";
};

export type PdfMetadata = {
  pageCount: number;
  pages: ImportPageInput[];
};

export type PdfImportPayload = {
  metadata: PdfMetadata;
  blocks: PdfBlockInput[];
  extractorVersion: string;
  /** Best-effort display title from embedded metadata / first-page layout. */
  suggestedTitle: string | null;
  blockStats: {
    extractedLines: number;
    columnsDetected: 1 | 2;
    blocksBeforeLimitSplit: number;
    itemsWithText: number;
    nonTextItemsSkipped: number;
  };
};

/**
 * P1-02 metadata read using the pinned local PDF.js worker.
 * Text is inspected only to decide text-layer presence; no extraction/anchor
 * work is done here (P1-03/P1-04 own that).
 */
export async function extractPdfMetadata(bytes: Uint8Array): Promise<PdfMetadata> {
  return (await extractPdfImportPayload(bytes)).metadata;
}

/**
 * Load the PDF once for import: page/text-layer metadata for P1-02 plus the
 * deterministic P1-03 block candidates. Invalid PDFs reject before any byte is
 * sent to the Rust import command.
 */
export async function extractPdfImportPayload(bytes: Uint8Array, sourceFilename?: string): Promise<PdfImportPayload> {
  // Keep `bytes` intact for the Rust import command; PDF.js may transfer
  // the buffer it receives to its worker.
  const loadingTask = getDocument({
    data: bytes.slice(),
    ...PDF_SECURITY_OPTIONS,
  });
  try {
    const pdf = await loadingTask.promise;
    if (!Number.isInteger(pdf.numPages) || pdf.numPages <= 0) {
      throw new Error("PDF has no readable pages");
    }
    const pages: ImportPageInput[] = [];
    for (let pageIndex = 1; pageIndex <= pdf.numPages; pageIndex += 1) {
      const page = await pdf.getPage(pageIndex);
      const viewport = page.getViewport({ scale: 1 });
      let hasTextLayer = false;
      let extractionStatus: ImportPageInput["extractionStatus"] = "no_text";
      try {
        const content = await page.getTextContent({ disableNormalization: true });
        for (const item of content.items) {
          if ("str" in item && item.str.trim().length > 0) {
            hasTextLayer = true;
            break;
          }
        }
        extractionStatus = hasTextLayer ? "extracted" : "no_text";
      } catch {
        hasTextLayer = false;
        extractionStatus = "error";
      }
      pages.push({
        pageIndex,
        widthPt: viewport.width,
        heightPt: viewport.height,
        rotation: Math.trunc(viewport.rotation),
        hasTextLayer,
        extractionStatus,
      });
    }
    const blockResult = await extractPdfBlocks(pdf as unknown as PdfLike);
    let suggestedTitle: string | null = null;
    try {
      suggestedTitle = await inferPdfTitle(pdf, sourceFilename);
    } catch {
      suggestedTitle = null;
    }
    return {
      metadata: { pageCount: pdf.numPages, pages },
      blocks: blockResult.blocks,
      extractorVersion: blockResult.extractorVersion,
      suggestedTitle,
      blockStats: blockResult.stats,
    };
  } finally {
    await loadingTask.destroy();
  }
}
