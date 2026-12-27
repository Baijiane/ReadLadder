import type { PDFDocumentProxy } from "pdfjs-dist";

/**
 * Turn a PDF metadata title or a title-like text line into a clean display
 * title, or return null when the value is not a useful paper title.
 */
export function normalizeTitleCandidate(raw: unknown, sourceFilename?: string): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  if (text.length < 8 || text.length > 300) return null;
  const lower = text.toLowerCase();
  if (
    lower === "untitled" ||
    lower.startsWith("microsoft word") ||
    lower.startsWith("untitled document") ||
    lower === "document" ||
    lower.endsWith(".pdf") ||
    lower.includes(".doc") ||
    lower.includes("\\") ||
    lower.includes("/") ||
    /^[\d\s._-]+$/.test(text)
  ) {
    return null;
  }
  if (sourceFilename) {
    const sourceNoExt = sourceFilename.replace(/\.pdf$/i, "").toLowerCase();
    if (lower === sourceNoExt.toLowerCase() || lower === sourceFilename.toLowerCase()) return null;
  }
  return text;
}

function titleFromFirstPageItems(items: Array<{ str?: string; transform?: number[] }>): string | null {
  type Line = { y: number; h: number; parts: Array<{ x: number; str: string }> };
  const lines = new Map<number, Line>();
  for (const item of items) {
    const str = typeof item.str === "string" ? item.str : "";
    if (!str.trim() || !Array.isArray(item.transform)) continue;
    const y = Math.round(item.transform[5] / 3) * 3;
    const h = Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0);
    const line = lines.get(y) ?? { y, h: 0, parts: [] };
    line.h = Math.max(line.h, h);
    line.parts.push({ x: item.transform[4] ?? 0, str });
    lines.set(y, line);
  }
  const ordered = Array.from(lines.values()).sort((a, b) => b.y - a.y);
  if (ordered.length === 0) return null;
  const maxHeight = Math.max(...ordered.map((line) => line.h));
  if (!Number.isFinite(maxHeight) || maxHeight < 12) return null;
  const picked: string[] = [];
  for (const line of ordered) {
    if (line.h < maxHeight * 0.88) {
      if (picked.length > 0) break;
      continue;
    }
    const text = line.parts
      .sort((a, b) => a.x - b.x)
      .map((part) => part.str)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    if (/^(abstract|introduction|keywords|original research|open access)$/i.test(text)) break;
    picked.push(text);
    if (picked.join(" ").length > 280 || picked.length >= 8) break;
  }
  if (picked.length === 0) return null;
  return normalizeTitleCandidate(picked.join(" "));
}

/**
 * Prefer the document's own embedded title (Dublin Core / Info.Title); fall
 * back to the largest text lines on page 1 for journals that omit metadata.
 */
export async function inferPdfTitle(pdf: PDFDocumentProxy, sourceFilename?: string): Promise<string | null> {
  try {
    const meta = await pdf.getMetadata();
    const info = (meta?.info ?? {}) as Record<string, unknown>;
    const fromInfo = normalizeTitleCandidate(info.Title, sourceFilename);
    if (fromInfo) return fromInfo;
  } catch {
    // Metadata is optional; use the layout fallback below.
  }
  try {
    const page = await pdf.getPage(1);
    const content = await page.getTextContent({ disableNormalization: true });
    const items: Array<{ str?: string; transform?: number[] }> = [];
    for (const raw of content.items as unknown[]) {
      if (raw && typeof raw === "object") {
        const item = raw as { str?: unknown; transform?: unknown };
        if (typeof item.str === "string" && Array.isArray(item.transform)) {
          items.push({ str: item.str, transform: item.transform as number[] });
        }
      }
    }
    return titleFromFirstPageItems(items);
  } catch {
    return null;
  }
}
