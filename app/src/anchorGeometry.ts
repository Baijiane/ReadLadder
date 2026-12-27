// P1-05 geometry gate measurement helpers.
// The oracle is built from the stored text-item indices/offsets mapped to the
// current DOM text layer (NOT from anchor.rects and NOT from quote search).

import { normalizeCompare, type AnchorV1, type CapturePageContext } from "./anchor";

export type AnchorLike = { id: string; quote: string; anchorJson: AnchorV1 };

type PxRect = { x: number; y: number; w: number; h: number };

export type LineGeometryResult = {
  line_index: number;
  anchor_rect_count: number;
  oracle_rect_count: number;
  center_deviation_px: number;
  coverage: number;
  outward_max_px: number;
  overreach_px2: number;
  quote_line_ok: boolean;
  thresholds: { center_px: number; coverage: number; outward_px: number };
  passed: boolean;
  failures: Array<{ metric: string; measured: number | boolean; threshold: number | boolean }>;
};

export type AnchorGeometryResult = {
  anchor_id: string;
  quote_preview: string;
  page_index: number;
  zoom_percent: 50 | 100 | 200;
  actual_scale: number;
  quote_ok: boolean;
  passed: boolean;
  lines: LineGeometryResult[];
  failures: Array<{ line_index: number | null; metric: string; measured: number | boolean; threshold: number | boolean }>;
};

function textNodesIn(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out: Text[] = [];
  let node = walker.nextNode();
  while (node) {
    out.push(node as Text);
    node = walker.nextNode();
  }
  return out;
}

function pointAtOffset(span: HTMLElement, offset: number): { node: Text; offset: number } | null {
  const nodes = textNodesIn(span);
  if (!nodes.length) return null;
  let consumed = 0;
  for (const node of nodes) {
    if (offset <= consumed + node.data.length) {
      return { node, offset: offset - consumed };
    }
    consumed += node.data.length;
  }
  return null;
}

function rangeForItemSlice(
  textLayerEl: HTMLElement,
  itemIndex: number,
  startChar: number,
  endChar: number,
): Range | null {
  const span = textLayerEl.querySelector<HTMLElement>(`[data-text-item-index="${itemIndex}"]`);
  if (!span) return null;
  const startPoint = pointAtOffset(span, startChar);
  const endPoint = pointAtOffset(span, endChar);
  if (!startPoint || !endPoint) return null;
  try {
    const range = document.createRange();
    range.setStart(startPoint.node, startPoint.offset);
    range.setEnd(endPoint.node, endPoint.offset);
    return range;
  } catch {
    return null;
  }
}

function pxRectFromClient(rect: DOMRect, pageRect: DOMRect): PxRect {
  return {
    x: rect.left - pageRect.left,
    y: rect.top - pageRect.top,
    w: rect.width,
    h: rect.height,
  };
}

function rectsFromRange(range: Range, pageRect: DOMRect): PxRect[] {
  return Array.from(range.getClientRects())
    .filter((r) => r.width > 0.05 && r.height > 0.05)
    .map((r) => pxRectFromClient(r, pageRect));
}

function bbox(rects: PxRect[]): PxRect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.w));
  const bottom = Math.max(...rects.map((r) => r.y + r.h));
  return { x, y, w: right - x, h: bottom - y };
}

function clipRect(rect: PxRect, bounds: PxRect): PxRect | null {
  const x = Math.max(rect.x, bounds.x);
  const y = Math.max(rect.y, bounds.y);
  const right = Math.min(rect.x + rect.w, bounds.x + bounds.w);
  const bottom = Math.min(rect.y + rect.h, bounds.y + bounds.h);
  if (right <= x || bottom <= y) return null;
  return { x, y, w: right - x, h: bottom - y };
}

function unionArea(rects: PxRect[]): number {
  if (!rects.length) return 0;
  const xs = Array.from(new Set(rects.flatMap((r) => [r.x, r.x + r.w]))).sort((a, b) => a - b);
  const ys = Array.from(new Set(rects.flatMap((r) => [r.y, r.y + r.h]))).sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i < xs.length - 1; i += 1) {
    for (let j = 0; j < ys.length - 1; j += 1) {
      const cx = (xs[i] + xs[i + 1]) / 2;
      const cy = (ys[j] + ys[j + 1]) / 2;
      if (rects.some((r) => cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h)) {
        area += (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
      }
    }
  }
  return area;
}

export function measureAnchorGeometry(
  anchors: AnchorLike[],
  pages: Map<number, CapturePageContext>,
  zoomPercent: 50 | 100 | 200,
  actualScale: number,
): { results: AnchorGeometryResult[]; failures: AnchorGeometryResult[] } {
  const centerThreshold = zoomPercent === 50 ? 3 : 2;
  const results: AnchorGeometryResult[] = [];
  for (const anchor of anchors) {
    const segment = anchor.anchorJson.segments[0];
    const context = pages.get(anchor.anchorJson.page_index);
    const result: AnchorGeometryResult = {
      anchor_id: anchor.id,
      quote_preview: anchor.quote.length > 90 ? `${anchor.quote.slice(0, 87)}...` : anchor.quote,
      page_index: anchor.anchorJson.page_index,
      zoom_percent: zoomPercent,
      actual_scale: actualScale,
      quote_ok: false,
      passed: false,
      lines: [],
      failures: [],
    };
    if (!segment || !context) {
      result.failures.push({ line_index: null, metric: "page_context", measured: false, threshold: true });
      results.push(result);
      continue;
    }
    const pageRect = context.pageEl.getBoundingClientRect();
    const normalizedLines = segment.lines.map((line) => line);
    const reconstructedLines: string[] = [];
    for (const line of normalizedLines) {
      const failures: LineGeometryResult["failures"] = [];
      // Glyph oracle: union of per-text-item/char-range client rects for the
      // selected text locators (not one merged line hull, which would count
      // blank word gaps as "selected glyphs" and is not a glyph bbox).
      const oracleRects: PxRect[] = [];
      let reconstructedLineText = "";
      let oracleAvailable = true;
      for (const item of segment.text_items) {
        if (
          item.item_index < line.start.item_index ||
          item.item_index > line.end.item_index
        ) {
          continue;
        }
        let cs = item.char_start;
        let ce = item.char_end;
        if (item.item_index === line.start.item_index) {
          cs = Math.max(cs, line.start.char_offset);
        }
        if (item.item_index === line.end.item_index) {
          ce = Math.min(ce, line.end.char_offset);
        }
        if (ce <= cs) continue;
        const itemRange = rangeForItemSlice(context.textLayerEl, item.item_index, cs, ce);
        if (!itemRange) {
          oracleAvailable = false;
          break;
        }
        oracleRects.push(...rectsFromRange(itemRange, pageRect));
        reconstructedLineText += itemRange.toString();
      }
      const oracleBox = bbox(oracleRects);
      if (!oracleAvailable || !oracleBox || oracleRects.length === 0) {
        failures.push({ metric: "oracle_range", measured: false, threshold: true });
        result.lines.push({
          line_index: line.line_index,
          anchor_rect_count: 0,
          oracle_rect_count: oracleRects.length,
          center_deviation_px: Number.POSITIVE_INFINITY,
          coverage: 0,
          outward_max_px: Number.POSITIVE_INFINITY,
          overreach_px2: Number.POSITIVE_INFINITY,
          quote_line_ok: false,
          thresholds: { center_px: centerThreshold, coverage: 0.9, outward_px: 2 },
          passed: false,
          failures,
        });
        continue;
      }
      reconstructedLines.push(reconstructedLineText);
      const lineQuoteOk = normalizeCompare(reconstructedLineText) === normalizeCompare(line.text);
      const anchorLineRects = segment.rects
        .filter((rect) => rect.line_index === line.line_index)
        .map((rect) => ({
          x: rect.x * pageRect.width,
          y: rect.y * pageRect.height,
          w: rect.w * pageRect.width,
          h: rect.h * pageRect.height,
        }));
      const anchorBox = bbox(anchorLineRects);
      let centerDeviation = Number.POSITIVE_INFINITY;
      let coverage = 0;
      let outwardMax = 0;
      let overreach = Number.POSITIVE_INFINITY;
      if (anchorBox) {
        centerDeviation = Math.max(
          Math.abs(anchorBox.x + anchorBox.w / 2 - (oracleBox.x + oracleBox.w / 2)),
          Math.abs(anchorBox.y + anchorBox.h / 2 - (oracleBox.y + oracleBox.h / 2)),
        );
        // Coverage is measured against the union of selected glyph rects
        // (not their rectangular hull, which includes blank word gaps).
        const intersectionRects: PxRect[] = [];
        for (const anchorRect of anchorLineRects) {
          for (const oracleRect of oracleRects) {
            const clipped = clipRect(anchorRect, oracleRect);
            if (clipped) intersectionRects.push(clipped);
          }
        }
        const oracleUnionArea = unionArea(oracleRects);
        coverage = oracleUnionArea > 0 ? unionArea(intersectionRects) / oracleUnionArea : 0;
        const expanded = {
          x: oracleBox.x - 2,
          y: oracleBox.y - 2,
          w: oracleBox.w + 4,
          h: oracleBox.h + 4,
        };
        for (const rect of anchorLineRects) {
          const outward = Math.max(
            0,
            oracleBox.x - rect.x,
            rect.x + rect.w - (oracleBox.x + oracleBox.w),
            oracleBox.y - rect.y,
            rect.y + rect.h - (oracleBox.y + oracleBox.h),
          );
          outwardMax = Math.max(outwardMax, outward);
        }
        const inside = anchorLineRects
          .map((r) => clipRect(r, expanded))
          .filter((r): r is PxRect => r !== null);
        overreach = Math.max(0, unionArea(anchorLineRects) - unionArea(inside));
      }
      if (centerDeviation > centerThreshold) {
        failures.push({ metric: "center_deviation_px", measured: centerDeviation, threshold: centerThreshold });
      }
      if (coverage < 0.9) {
        failures.push({ metric: "coverage", measured: coverage, threshold: 0.9 });
      }
      if (outwardMax > 2) {
        failures.push({ metric: "outward_max_px", measured: outwardMax, threshold: 2 });
      }
      if (!lineQuoteOk) {
        failures.push({ metric: "quote_line_normalized", measured: false, threshold: true });
      }
      const passed = failures.length === 0;
      result.lines.push({
        line_index: line.line_index,
        anchor_rect_count: anchorLineRects.length,
        oracle_rect_count: oracleRects.length,
        center_deviation_px: Number.isFinite(centerDeviation) ? Math.round(centerDeviation * 1000) / 1000 : centerDeviation,
        coverage: Math.round(coverage * 100000) / 100000,
        outward_max_px: Number.isFinite(outwardMax) ? Math.round(outwardMax * 1000) / 1000 : outwardMax,
        overreach_px2: Number.isFinite(overreach) ? Math.round(overreach * 1000) / 1000 : overreach,
        quote_line_ok: lineQuoteOk,
        thresholds: { center_px: centerThreshold, coverage: 0.9, outward_px: 2 },
        passed,
        failures,
      });
      for (const failure of failures) {
        result.failures.push({ line_index: line.line_index, ...failure });
      }
    }
    result.quote_ok = normalizeCompare(reconstructedLines.join("\n")) === normalizeCompare(anchor.quote);
    if (!result.quote_ok) {
      result.failures.push({ line_index: null, metric: "quote_normalized", measured: false, threshold: true });
    }
    result.passed = result.failures.length === 0 && result.lines.every((l) => l.passed);
    results.push(result);
  }
  return { results, failures: results.filter((r) => !r.passed) };
}
