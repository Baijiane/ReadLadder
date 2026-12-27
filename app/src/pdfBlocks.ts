// P1-03 deterministic text-block extraction.
//
// Pure geometry over PDF.js text items: no DOM, no AI, no network.  The module
// deliberately has no value imports from pdfjs-dist so the same algorithm can
// be exercised from Node for evidence while the app passes a real PDFDocumentProxy.

export type NormRect = { x: number; y: number; w: number; h: number };

export type BlockKind =
  | "body"
  | "heading"
  | "caption"
  | "table"
  | "formula"
  | "reference_list"
  | "header_footer"
  | "other";

export type PdfBlockInput = {
  pageIndex: number;
  kind: BlockKind;
  confidence: number;
  text: string;
  rects: NormRect[];
};

type Matrix = number[];

type TextItemLike = {
  str?: string;
  transform?: Matrix;
  width?: number;
  height?: number;
  hasEOL?: boolean;
  dir?: string;
};

type ViewportLike = {
  width: number;
  height: number;
  scale: number;
  transform: Matrix;
};

type PageLike = {
  getViewport(params: { scale: number }): ViewportLike;
  getTextContent(params?: { disableNormalization?: boolean }): Promise<{
    items: TextItemLike[];
  }>;
};

export type PdfLike = {
  numPages: number;
  getPage(pageIndex: number): Promise<PageLike>;
};

type RawItem = {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  baseline: number;
};

type Fragment = {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  baseline: number;
  column: "full" | "left" | "right" | "single";
};

export type PdfBlockStats = {
  extractedLines: number;
  columnsDetected: 1 | 2;
  blocksBeforeLimitSplit: number;
  itemsWithText: number;
  nonTextItemsSkipped: number;
};

export type PdfBlockResult = {
  extractorVersion: string;
  blocks: PdfBlockInput[];
  stats: PdfBlockStats;
};

const EXTRACTOR_VERSION = "pdfjs-6.5.438/block-extractor-v1";

function transform(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function normalizeRect(x: number, y: number, w: number, h: number, viewport: ViewportLike): NormRect {
  // pdf.js may report glyph boxes that touch or cross the page edge (for
  // example the running journal name in a narrow margin). Clamp the opposite
  // corners first and derive width/height from them, so every normalized rect
  // stays inside the page (x + w <= 1, y + h <= 1) and is accepted by the
  // backend's block validator.
  const vw = Math.max(1e-6, viewport.width);
  const vh = Math.max(1e-6, viewport.height);
  const left = clamp01(x / vw);
  const top = clamp01(y / vh);
  const right = clamp01((x + Math.max(0, w)) / vw);
  const bottom = clamp01((y + Math.max(0, h)) / vh);
  return {
    x: left,
    y: top,
    w: Math.max(0, right - left),
    h: Math.max(0, bottom - top),
  };
}

function median(values: number[]): number {
  if (!values.length) return 10;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function joinItemText(previous: string, next: string, gap: number, fontHeight: number): string {
  if (!previous) return next;
  if (!next) return previous;
  if (/\s$/.test(previous) || /^\s/.test(next)) return previous + next;
  if (gap > Math.max(0.8, 0.18 * fontHeight)) return previous + " " + next;
  return previous + next;
}

function rowsFromItems(items: RawItem[]): RawItem[][] {
  const sorted = [...items].sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const rows: { baseline: number; h: number; items: RawItem[] }[] = [];
  for (const item of sorted) {
    const last = rows[rows.length - 1];
    const tolerance = Math.max(1.2, 0.35 * Math.min(item.h, last?.h ?? item.h));
    if (last && Math.abs(item.baseline - last.baseline) <= tolerance) {
      last.items.push(item);
    } else {
      rows.push({ baseline: item.baseline, h: item.h, items: [item] });
    }
  }
  return rows.map((row) => row.items);
}

function fragmentsFromRow(row: RawItem[]): Fragment[] {
  const sorted = [...row].sort((a, b) => a.x - b.x);
  if (!sorted.length) return [];
  const maxH = Math.max(...sorted.map((i) => i.h));
  const splitGap = Math.max(16, 1.6 * maxH);
  const groups: RawItem[][] = [];
  let current: RawItem[] = [sorted[0]];
  let currentRight = sorted[0].x + sorted[0].w;
  for (const item of sorted.slice(1)) {
    if (item.x - currentRight > splitGap) {
      groups.push(current);
      current = [item];
    } else {
      current.push(item);
    }
    currentRight = Math.max(currentRight, item.x + item.w);
  }
  groups.push(current);
  return groups.map((group) => {
    let text = "";
    let previousRight = group[0].x;
    for (const item of group) {
      const gap = item.x - previousRight;
      text = joinItemText(text, item.text, gap, item.h);
      previousRight = item.x + item.w;
    }
    const x = Math.min(...group.map((i) => i.x));
    const y = Math.min(...group.map((i) => i.y));
    const right = Math.max(...group.map((i) => i.x + i.w));
    const bottom = Math.max(...group.map((i) => i.y + i.h));
    return {
      text: text.trim(),
      x,
      y,
      w: Math.max(1, right - x),
      h: Math.max(1, bottom - y),
      baseline: group[0].baseline,
      column: "single" as const,
    };
  });
}

function detectColumnSplit(fragments: Fragment[], pageWidth: number): number | null {
  const narrow = fragments.filter((f) => f.w < pageWidth * 0.45 && f.text.length > 0);
  if (narrow.length < 6) return null;
  const left = narrow.filter((f) => f.x + f.w / 2 < pageWidth * 0.5);
  const right = narrow.filter((f) => f.x + f.w / 2 >= pageWidth * 0.5);
  if (left.length < 3 || right.length < 3) return null;
  const leftRightEdge = Math.max(...left.map((f) => f.x + f.w));
  const rightLeftEdge = Math.min(...right.map((f) => f.x));
  const gutter = rightLeftEdge - leftRightEdge;
  if (gutter > pageWidth * 0.02 && rightLeftEdge > pageWidth * 0.45) {
    return (leftRightEdge + rightLeftEdge) / 2;
  }
  return null;
}

export async function extractPdfBlocks(pdf: PdfLike): Promise<PdfBlockResult> {
  const blocks: PdfBlockInput[] = [];
  let itemCount = 0;
  let skippedNonText = 0;
  let columnsDetected: 1 | 2 = 1;
  for (let pageIndex = 1; pageIndex <= pdf.numPages; pageIndex += 1) {
    const page = await pdf.getPage(pageIndex);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent({ disableNormalization: true });
    const raw: RawItem[] = [];
    for (const item of content.items) {
      const text = (item as TextItemLike).str;
      if (typeof text !== "string" || !text.trim()) {
        skippedNonText += 1;
        continue;
      }
      const itemTransform = (item as TextItemLike).transform;
      if (!itemTransform || itemTransform.length < 6) {
        skippedNonText += 1;
        continue;
      }
      const tx = transform(viewport.transform, itemTransform);
      const fontHeight = Math.hypot(tx[2], tx[3]);
      if (!Number.isFinite(fontHeight) || fontHeight <= 0) continue;
      const width = Math.max(1, Number((item as TextItemLike).width ?? 0));
      const baseline = tx[5];
      const x = tx[4];
      const y = baseline - fontHeight;
      if (![x, y, width, fontHeight].every(Number.isFinite)) continue;
      itemCount += 1;
      raw.push({ text, x, y, w: width, h: fontHeight, baseline });
    }
    const fragments: Fragment[] = [];
    for (const row of rowsFromItems(raw)) {
      fragments.push(...fragmentsFromRow(row));
    }
    if (!fragments.length) continue;

    // Column-aware page block builder (vertical normalization needs page height).
    const rawH = median(fragments.map((f) => f.h));
    const splitX = detectColumnSplit(fragments, viewport.width);
    columnsDetected = splitX == null ? 1 : 2;
    let ordered: Fragment[];
    if (splitX == null) {
      ordered = [...fragments].sort((a, b) => a.y - b.y || a.x - b.x);
      ordered.forEach((f) => (f.column = "single"));
    } else {
      for (const fragment of fragments) {
        if (fragment.w >= viewport.width * 0.45 || (fragment.x < splitX && fragment.x + fragment.w > splitX)) {
          fragment.column = "full";
        } else if (fragment.x < splitX) {
          fragment.column = "left";
        } else {
          fragment.column = "right";
        }
      }
      const byY = (a: Fragment, b: Fragment) => a.y - b.y || a.x - b.x;
      ordered = [
        ...fragments.filter((f) => f.column === "full").sort(byY),
        ...fragments.filter((f) => f.column === "left").sort(byY),
        ...fragments.filter((f) => f.column === "right").sort(byY),
      ];
    }
    const classify = (fragment: Fragment): BlockKind => {
      if (fragment.h >= rawH * 1.25) return "heading";
      if (/^(Figure|Table)\s+\d+/i.test(fragment.text)) return "caption";
      return "body";
    };
    const gapThreshold = Math.max(5.5, rawH * 0.92);
    let current: { kind: BlockKind; lines: Fragment[] } | null = null;
    const flush = () => {
      if (!current || !current.lines.length) return;
      const lines = current.lines;
      blocks.push({
        pageIndex,
        kind: current.kind,
        confidence: current.kind === "heading" ? 0.8 : current.kind === "caption" ? 0.72 : 0.84,
        text: lines.map((line) => line.text).join("\n"),
        rects: lines
          .map((line) => normalizeRect(line.x, line.y, line.w, line.h, viewport))
          .filter((rect) => rect.w > 0 && rect.h > 0),
      });
    };
    for (const fragment of ordered) {
      const kind = classify(fragment);
      const last = current?.lines[current.lines.length - 1];
      const newBlock =
        !current ||
        !last ||
        kind !== current.kind ||
        last.column !== fragment.column ||
        fragment.y - (last.y + last.h) > gapThreshold ||
        fragment.y < last.y - 2;
      if (newBlock) {
        flush();
        current = { kind, lines: [fragment] };
      } else {
        current!.lines.push(fragment);
      }
    }
    flush();
  }
  return {
    extractorVersion: EXTRACTOR_VERSION,
    blocks,
    stats: {
      extractedLines: itemCount,
      columnsDetected,
      blocksBeforeLimitSplit: blocks.length,
      itemsWithText: itemCount,
      nonTextItemsSkipped: skippedNonText,
    },
  };
}
