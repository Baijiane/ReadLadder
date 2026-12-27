// P1-04 anchor.v1 capture from a real DOM Selection.
//
// The persisted anchor contains no DOM path: text item indices + char offsets,
// line texts, and all range_client_rect geometry normalized to the base viewport.
// DOM spans are used only transiently to read the selection; reconstruction uses
// stored rects (overlay) and item indices (text verification).

export type AnchorRect = {
  x: number;
  y: number;
  w: number;
  h: number;
  line_index: number;
  source: "range_client_rect";
};

export type AnchorLine = {
  line_index: number;
  text: string;
  start: { item_index: number; char_offset: number };
  end: { item_index: number; char_offset: number };
  rect_indexes: number[];
  rect_source: "range_client_rect";
};

export type AnchorTextItem = {
  item_index: number;
  char_start: number;
  char_end: number;
  text: string;
};

export type AnchorV1 = {
  schema_version: "anchor.v1";
  document_id: string;
  document_sha256: string;
  pdfjs_version: "6.5.438";
  extractor_version: string;
  anchor_generator_version: "anchor-v1";
  page_index: number;
  quote: string;
  quote_hash: string;
  quote_compare_hash: string;
  segments: Array<{
    page_index: number;
    base_viewport: { width: number; height: number; rotation: number; scale: 1.0 };
    start: { item_index: number; char_offset: number; line_index: number };
    end: { item_index: number; char_offset: number; line_index: number };
    text_items: AnchorTextItem[];
    lines: AnchorLine[];
    rects: AnchorRect[];
  }>;
};

export type PageTextItem = { itemIndex: number; str: string };

export type CapturePageContext = {
  pageEl: HTMLElement;
  pageIndex: number;
  textLayerEl: HTMLElement;
  textItems: PageTextItem[];
  baseViewport: { width: number; height: number; rotation: number };
  extractorVersion: string;
};

export type CaptureInput = {
  documentId: string;
  documentSha256: string;
  pages: CapturePageContext[];
};

export class AnchorCaptureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnchorCaptureError";
  }
}

export function normalizeCompare(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function textNodesIn(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    out.push(current as Text);
    current = walker.nextNode();
  }
  return out;
}

function boundaryPoint(node: Node, offset: number): { node: Node; offset: number } {
  if (node.nodeType === Node.TEXT_NODE) {
    return { node, offset };
  }
  // Element boundary: convert child index into first text-node position where
  // possible; most selection endpoints are text nodes in Chromium.
  const element = node as Element;
  const child = element.childNodes[Math.max(0, Math.min(offset, element.childNodes.length - 1))];
  if (child?.nodeType === Node.TEXT_NODE) return { node: child, offset: 0 };
  const nodes = textNodesIn(element);
  if (nodes.length) return { node: nodes[0], offset: 0 };
  throw new AnchorCaptureError("selection boundary is not a text item");
}

function closestTextSpan(node: Node, textLayerEl: HTMLElement): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const span = element?.closest<HTMLElement>("[data-text-item-index]") ?? null;
  if (!span || !textLayerEl.contains(span)) return null;
  return span;
}

function boundaryInItem(
  node: Node,
  offset: number,
  textLayerEl: HTMLElement,
): { span: HTMLElement; itemIndex: number; charOffset: number } {
  const span = closestTextSpan(node, textLayerEl);
  if (!span) throw new AnchorCaptureError("selection boundary is outside the PDF text layer");
  const itemIndex = Number(span.dataset.textItemIndex);
  if (!Number.isInteger(itemIndex) || itemIndex < 0) {
    throw new AnchorCaptureError("text item index mapping is missing");
  }
  const range = document.createRange();
  range.setStart(span, 0);
  try {
    const point = boundaryPoint(node, offset);
    range.setEnd(point.node, point.offset);
  } catch {
    throw new AnchorCaptureError("selection boundary could not be mapped into the text item");
  }
  return { span, itemIndex, charOffset: range.toString().length };
}

function rangeForCharSlice(span: HTMLElement, start: number, end: number): Range | null {
  if (end <= start) return null;
  const nodes = textNodesIn(span);
  if (!nodes.length) return null;
  let consumed = 0;
  let startPoint: { node: Text; offset: number } | null = null;
  let endPoint: { node: Text; offset: number } | null = null;
  for (const textNode of nodes) {
    const length = textNode.data.length;
    if (!startPoint && start <= consumed + length) {
      startPoint = { node: textNode, offset: start - consumed };
    }
    if (!endPoint && end <= consumed + length) {
      endPoint = { node: textNode, offset: end - consumed };
      break;
    }
    consumed += length;
  }
  if (!startPoint || !endPoint) return null;
  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  return range;
}

type Segment = {
  itemIndex: number;
  charStart: number;
  charEnd: number;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rects: Array<{ x: number; y: number; w: number; h: number }>;
};

type LineAccum = {
  text: string;
  start: { item_index: number; char_offset: number };
  end: { item_index: number; char_offset: number };
  rects: Array<{ x: number; y: number; w: number; h: number }>;
  y: number;
  h: number;
};

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export async function captureAnchorFromSelection(input: CaptureInput): Promise<AnchorV1> {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    throw new AnchorCaptureError("no text is selected; drag to select a phrase first");
  }
  const range = selection.getRangeAt(0);
  const quote = selection.toString().replace(/\r\n?/g, "\n").trim();
  if (!quote) throw new AnchorCaptureError("selection is empty; please reselect");

  // Locate the page from either endpoint (must be the same page).
  const startPageEl =
    (range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement
    )?.closest<HTMLElement>(".pdf-page") ?? null;
  const endPageEl =
    (range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as Element)
      : range.endContainer.parentElement
    )?.closest<HTMLElement>(".pdf-page") ?? null;
  if (!startPageEl || !endPageEl) {
    throw new AnchorCaptureError("selection is not inside a rendered PDF page");
  }
  if (startPageEl !== endPageEl) {
    throw new AnchorCaptureError("cross-page selections are not supported in Phase 1; please reselect within one page");
  }
  const page = input.pages.find((p) => p.pageEl === startPageEl);
  if (!page) throw new AnchorCaptureError("selected page is not registered");
  const pageRect = page.pageEl.getBoundingClientRect();
  if (pageRect.width <= 0 || pageRect.height <= 0) throw new AnchorCaptureError("page has invalid layout");

  const startBoundary = boundaryInItem(range.startContainer, range.startOffset, page.textLayerEl);
  const endBoundary = boundaryInItem(range.endContainer, range.endOffset, page.textLayerEl);
  if (startBoundary.itemIndex > endBoundary.itemIndex) {
    throw new AnchorCaptureError("selection item order is invalid; please reselect");
  }
  // Normalize boundaries that fall at the very end of an item to the next item.
  let startItem = startBoundary.itemIndex;
  let startChar = startBoundary.charOffset;
  let endItem = endBoundary.itemIndex;
  let endChar = endBoundary.charOffset;
  while (startItem < endItem && startChar >= (page.textItems[startItem]?.str.length ?? 0)) {
    startItem += 1;
    startChar = 0;
  }
  while (endItem > startItem && endChar === 0) {
    endItem -= 1;
    endChar = page.textItems[endItem]?.str.length ?? 0;
  }

  const segments: Segment[] = [];
  for (let itemIndex = startItem; itemIndex <= endItem; itemIndex += 1) {
    const item = page.textItems[itemIndex];
    if (!item) throw new AnchorCaptureError("selected text item is missing from the text layer");
    const cs = itemIndex === startItem ? startChar : 0;
    const ce = itemIndex === endItem ? endChar : item.str.length;
    if (ce <= cs) continue;
    const span = page.textLayerEl.querySelector<HTMLElement>(
      `[data-text-item-index="${itemIndex}"]`,
    );
    if (!span) throw new AnchorCaptureError("selected text span is missing; please reselect");
    const sliceRange = rangeForCharSlice(span, cs, ce);
    if (!sliceRange) throw new AnchorCaptureError("selection char range is unavailable; please reselect");
    const text = sliceRange.toString();
    if (text !== item.str.slice(cs, ce)) {
      throw new AnchorCaptureError("selected text does not match the mapped text item; please reselect");
    }
    const clientRects = Array.from(sliceRange.getClientRects()).filter(
      (r) => r.width > 0.05 && r.height > 0.05,
    );
    if (text.trim() && clientRects.length === 0) {
      throw new AnchorCaptureError("selected text has no glyph rects; please reselect");
    }
    const rects = clientRects
      .map((r) => {
        const x = clamp((r.left - pageRect.left) / pageRect.width);
        const y = clamp((r.top - pageRect.top) / pageRect.height);
        const right = clamp((r.right - pageRect.left) / pageRect.width);
        const bottom = clamp((r.bottom - pageRect.top) / pageRect.height);
        return { x, y, w: right - x, h: bottom - y };
      })
      .filter((r) => r.w > 0 && r.h > 0);
    if (text.trim() && rects.length === 0) {
      throw new AnchorCaptureError("selected glyph rects are empty; please reselect");
    }
    if (!rects.length) continue;
    const x = Math.min(...rects.map((r) => r.x));
    const y = Math.min(...rects.map((r) => r.y));
    const right = Math.max(...rects.map((r) => r.x + r.w));
    const bottom = Math.max(...rects.map((r) => r.y + r.h));
    segments.push({ itemIndex, charStart: cs, charEnd: ce, text, x, y, w: right - x, h: bottom - y, rects });
  }
  if (!segments.length) throw new AnchorCaptureError("selection contains no capturable text");

  const lines: LineAccum[] = [];
  for (const segment of segments) {
    const center = segment.y + segment.h / 2;
    const last = lines[lines.length - 1];
    const sameLine =
      last &&
      Math.abs(center - (last.y + last.h / 2)) <= Math.max(2, 0.55 * Math.max(segment.h, last.h)) &&
      Math.min(segment.y + segment.h, last.y + last.h) - Math.max(segment.y, last.y) >=
        Math.min(segment.h, last.h) * 0.25;
    if (sameLine) {
      last.text += segment.text;
      last.end = { item_index: segment.itemIndex, char_offset: segment.charEnd };
      last.rects.push(...segment.rects);
      last.y = Math.min(last.y, segment.y);
      last.h = Math.max(last.y + last.h, segment.y + segment.h) - last.y;
    } else {
      lines.push({
        text: segment.text,
        start: { item_index: segment.itemIndex, char_offset: segment.charStart },
        end: { item_index: segment.itemIndex, char_offset: segment.charEnd },
        rects: [...segment.rects],
        y: segment.y,
        h: segment.h,
      });
    }
  }

  const anchorLines: AnchorLine[] = [];
  const anchorRects: AnchorRect[] = [];
  lines.forEach((line, lineIndex) => {
    const rectIndexes: number[] = [];
    for (const rect of line.rects) {
      rectIndexes.push(anchorRects.length);
      anchorRects.push({ ...rect, line_index: lineIndex, source: "range_client_rect" });
    }
    anchorLines.push({
      line_index: lineIndex,
      text: line.text,
      start: line.start,
      end: line.end,
      rect_indexes: rectIndexes,
      rect_source: "range_client_rect",
    });
  });

  const joined = anchorLines.map((line) => line.text).join("\n");
  if (normalizeCompare(joined) !== normalizeCompare(quote)) {
    throw new AnchorCaptureError(
      "selected lines do not match the quote after normalize_compare; please reselect",
    );
  }
  const textItems: AnchorTextItem[] = segments.map((segment) => ({
    item_index: segment.itemIndex,
    char_start: segment.charStart,
    char_end: segment.charEnd,
    text: segment.text,
  }));

  return {
    schema_version: "anchor.v1",
    document_id: input.documentId,
    document_sha256: input.documentSha256,
    pdfjs_version: "6.5.438",
    extractor_version: page.extractorVersion,
    anchor_generator_version: "anchor-v1",
    page_index: page.pageIndex,
    quote,
    quote_hash: await sha256Hex(quote),
    quote_compare_hash: await sha256Hex(normalizeCompare(quote)),
    segments: [
      {
        page_index: page.pageIndex,
        base_viewport: {
          width: page.baseViewport.width,
          height: page.baseViewport.height,
          rotation: page.baseViewport.rotation,
          scale: 1.0,
        },
        start: { ...anchorLines[0].start, line_index: 0 },
        end: { ...anchorLines[anchorLines.length - 1].end, line_index: anchorLines.length - 1 },
        text_items: textItems,
        lines: anchorLines,
        rects: anchorRects,
      },
    ],
  };
}
