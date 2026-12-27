import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  AnchorCaptureError,
  captureAnchorFromSelection,
  type AnchorV1,
  type CapturePageContext,
  type PageTextItem,
} from "./anchor";
import { measureAnchorGeometry, type AnchorGeometryResult } from "./anchorGeometry";
import { PDF_SECURITY_OPTIONS } from "./pdfSecurity";
import SessionPanel from "./SessionPanel";
import ReadingParsePanel from "./ReadingParsePanel";
import PostreadPanel from "./PostreadPanel";
import TranslationPanel from "./TranslationPanel";
import { Tabs, READER_SECTIONS, type ReaderSection } from "./ui/WorkbenchShell";
import Icon from "./ui/Icon";

GlobalWorkerOptions.workerSrc = workerUrl;

const BASE_SCALE = 1.35;
const ZOOM_STEPS = [0.4, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2] as const;
const TEXT_LAYER_VERSION = "pdfjs-6.5.438/text-layer-v1";

type ReaderDocument = {
  id: string;
  title: string;
  sha256: string;
  pageCount: number;
  sourceFilename: string;
};

type AnchorRecord = {
  id: string;
  documentId: string;
  quote: string;
  quoteHash: string;
  anchorJson: AnchorV1;
  kind: string;
  isFavorite?: boolean;
  isIntensive?: boolean;
  createdAt: string;
};

function zoomLabel(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export default function Reader({
  document: doc,
  activeSection,
  onSectionChange,
  onOpenReferences,
  onBack,
}: {
  document: ReaderDocument;
  activeSection: ReaderSection;
  onSectionChange: (section: ReaderSection) => void;
  onOpenReferences?: () => void;
  onBack?: () => void;
}) {
  const viewerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const assistantScrollRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<{ destroy: () => Promise<void> } | null>(null);
  const pageContextsRef = useRef<Map<number, CapturePageContext>>(new Map());
  const anchorsRef = useRef<AnchorRecord[]>([]);
  const activeAnchorRef = useRef<string | null>(null);
  const renderTokenRef = useRef(0);
  const busyRef = useRef(false);
  const zoomRef = useRef(1);
  const autoFitRef = useRef(true);
  const [zoom, setZoom] = useState(1);
  const [autoFit, setAutoFit] = useState(true);
  const [anchors, setAnchors] = useState<AnchorRecord[]>([]);
  const [status, setStatus] = useState("正在加载文档…");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [geometryBusy, setGeometryBusy] = useState(false);
  const [geometrySummary, setGeometrySummary] = useState<string | null>(null);
  const [parseTrigger, setParseTrigger] = useState<{ anchorId: string; nonce: number; triggerKind: "intensive_mark" } | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeAnchorId, setActiveAnchorId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [dockOpen, setDockOpen] = useState<boolean>(() => {
    try {
      return window.innerWidth >= 1280;
    } catch {
      return true;
    }
  });
  const [assistantOpen, setAssistantOpen] = useState<boolean>(() => {
    try {
      // On a small native window a permanently open assistant would squeeze the
      // PDF to an unreadable zoom on first open. Start with the document only
      // and let the "精读助手" toolbar button reveal the panels on demand.
      return window.innerWidth >= 1100;
    } catch {
      return true;
    }
  });
  const dockPinnedRef = useRef(false);
  const autoGeometryRanRef = useRef(false);

  function drawAnchors() {
    const contexts = pageContextsRef.current;
    for (const context of contexts.values()) {
      const overlay = context.pageEl.querySelector<HTMLElement>(".anchor-overlay");
      overlay?.replaceChildren();
    }
    for (const anchor of anchorsRef.current) {
      const pageIndex = anchor.anchorJson.page_index;
      const context = contexts.get(pageIndex);
      if (!context) continue;
      const overlay = context.pageEl.querySelector<HTMLElement>(".anchor-overlay");
      if (!overlay) continue;
      const stale =
        anchor.anchorJson.document_sha256 !== doc.sha256 ||
        anchor.anchorJson.pdfjs_version !== "6.5.438" ||
        anchor.anchorJson.extractor_version !== TEXT_LAYER_VERSION;
      for (const rect of anchor.anchorJson.segments[0]?.rects ?? []) {
        const div = document.createElement("div");
        div.className = "highlight-rect";
        if (stale) div.classList.add("stale");
        if (activeAnchorRef.current === anchor.id) div.classList.add("active");
        div.style.left = `${rect.x * 100}%`;
        div.style.top = `${rect.y * 100}%`;
        div.style.width = `${rect.w * 100}%`;
        div.style.height = `${rect.h * 100}%`;
        div.dataset.anchorId = anchor.id;
        div.title = stale ? "锚点已过期（文档或版本发生变化）" : anchor.quote;
        overlay.appendChild(div);
      }
    }
  }

  async function renderPages(pdf: PDFDocumentProxy, zoomValue: number) {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const token = ++renderTokenRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    viewer.replaceChildren();
    pageContextsRef.current.clear();
    try {
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        if (token !== renderTokenRef.current) return;
        const page = await pdf.getPage(pageNumber);
        if (token !== renderTokenRef.current) return;
        const scale = BASE_SCALE * zoomValue;
        const viewport = page.getViewport({ scale });
        const baseViewport = page.getViewport({ scale: 1 });
        const pageEl = document.createElement("div");
        pageEl.className = "pdf-page";
        pageEl.dataset.page = String(pageNumber);
        pageEl.style.width = `${viewport.width}px`;
        pageEl.style.height = `${viewport.height}px`;
        pageEl.style.setProperty("--scale-factor", String(scale));
        pageEl.style.setProperty("--user-unit", "1");
        pageEl.style.setProperty("--total-scale-factor", String(scale));

        const canvas = document.createElement("canvas");
        canvas.className = "pdf-canvas";
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("2D canvas context unavailable");
        pageEl.appendChild(canvas);

        const textLayerEl = document.createElement("div");
        textLayerEl.className = "textLayer";
        textLayerEl.style.setProperty("--scale-factor", String(scale));
        textLayerEl.style.setProperty("--user-unit", "1");
        textLayerEl.style.setProperty("--total-scale-factor", String(scale));
        pageEl.appendChild(textLayerEl);

        const overlay = document.createElement("div");
        overlay.className = "anchor-overlay";
        pageEl.appendChild(overlay);
        viewer.appendChild(pageEl);

        const renderTask = page.render({
          canvas,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        await renderTask.promise;
        if (token !== renderTokenRef.current) return;

        const textContent = await page.getTextContent({ disableNormalization: true });
        if (token !== renderTokenRef.current) return;
        const textLayer = new TextLayer({
          textContentSource: textContent,
          container: textLayerEl,
          viewport,
        });
        await textLayer.render();
        if (token !== renderTokenRef.current) return;
        const itemStrs = textLayer.textContentItemsStr;
        const divs = textLayer.textDivs;
        const textItems: PageTextItem[] = itemStrs.map((str, index) => ({ itemIndex: index, str }));
        divs.forEach((div, index) => {
          if (index < textItems.length) div.dataset.textItemIndex = String(index);
        });
        if (divs.length !== itemStrs.length) {
          throw new Error("PDF.js text layer item mapping is inconsistent");
        }
        // Avoid stale DOM item mappings when re-rendering.
        pageEl.querySelectorAll<HTMLElement>("[data-text-item-index]").forEach((el) => {
          el.dataset.textItemIndex = el.dataset.textItemIndex ?? "0";
        });
        pageContextsRef.current.set(pageNumber, {
          pageEl,
          pageIndex: pageNumber,
          textLayerEl,
          textItems,
          baseViewport: {
            width: baseViewport.width,
            height: baseViewport.height,
            rotation: Math.trunc(baseViewport.rotation),
          },
          extractorVersion: TEXT_LAYER_VERSION,
        });
      }
      if (token !== renderTokenRef.current) return;
      drawAnchors();
      setStatus(
        `已渲染 ${pdf.numPages} 页 · 缩放 ${zoomLabel(zoomValue)} · ${anchorsRef.current.length} 处高亮`,
      );
    } finally {
      if (token === renderTokenRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    let cancelled = false;
    setAnchors([]);
    anchorsRef.current = [];
    activeAnchorRef.current = null;
    setStatus("正在加载文档…");
    setError(null);
    setNotice(null);
    (async () => {
      try {
        const raw = await invoke<number[] | ArrayBuffer>("read_document_pdf", {
          documentId: doc.id,
        });
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
        const loadingTask = getDocument({ data: bytes, ...PDF_SECURITY_OPTIONS });
        loadingTaskRef.current = loadingTask;
        const pdf = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }
        pdfRef.current = pdf;
        const loadedAnchors = await invoke<AnchorRecord[]>("list_anchors", {
          documentId: doc.id,
        });
        anchorsRef.current = loadedAnchors;
        setAnchors(loadedAnchors);
        await renderPages(pdf, zoomRef.current);
        if (!cancelled) await fitToWidth();
        if (!cancelled && !autoGeometryRanRef.current) {
          const qa = await invoke<{ autoGeometry: boolean }>("qa_config").catch(() => ({ autoGeometry: false }));
          if (qa.autoGeometry && anchorsRef.current.length > 0) {
            autoGeometryRanRef.current = true;
            await runGeometryGate();
          }
        }
      } catch (reason) {
        if (!cancelled) setError(String(reason));
      }
    })();
    return () => {
      cancelled = true;
      renderTokenRef.current += 1;
      const task = loadingTaskRef.current;
      loadingTaskRef.current = null;
      pdfRef.current = null;
      if (task) void task.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id]);

  useEffect(() => {
    drawAnchors();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchors]);

  // Keep the page fitted to the PDF pane when the dock / assistant is toggled,
  // unless the reader explicitly chose a manual zoom.
  useEffect(() => {
    if (!autoFitRef.current || !pdfRef.current || busyRef.current) return;
    const timer = window.setTimeout(() => {
      void fitToWidth();
    }, 120);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dockOpen, assistantOpen]);

  useEffect(() => {
    assistantScrollRef.current?.scrollTo({ top: 0 });
  }, [activeSection]);

  // On narrow windows the highlights dock floats over the PDF. If the window
  // shrinks below the comfortable three-pane width, close it automatically
  // unless the reader explicitly opened it at this size (pinned).
  useEffect(() => {
    function handleResize() {
      if (window.innerWidth < 1280 && !dockPinnedRef.current) setDockOpen(false);
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  async function chooseZoom(nextZoom: number, fit = false) {
    if (busyRef.current || !pdfRef.current) return;
    autoFitRef.current = fit;
    setAutoFit(fit);
    zoomRef.current = nextZoom;
    setZoom(nextZoom);
    setNotice(null);
    try {
      await renderPages(pdfRef.current, nextZoom);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function fitToWidth() {
    if (busyRef.current || !pdfRef.current) return;
    const scroller = scrollRef.current;
    const pageEl = viewerRef.current?.querySelector<HTMLElement>(".pdf-page");
    if (!scroller || !pageEl) return;
    const currentWidth = pageEl.getBoundingClientRect().width;
    if (currentWidth <= 0 || zoomRef.current <= 0) return;
    const baseWidth = currentWidth / zoomRef.current;
    const scrollerStyle = window.getComputedStyle(scroller);
    const padX =
      (parseFloat(scrollerStyle.paddingLeft) || 0) + (parseFloat(scrollerStyle.paddingRight) || 0);
    // Round down: rounding up leaves the page 1–2px wider than the pane, which
    // shows a pointless horizontal scrollbar in "fit width" mode.
    const available = Math.max(240, scroller.clientWidth - padX - 2);
    const nextZoom = Math.min(2, Math.max(0.4, Math.floor((available / baseWidth) * 100) / 100));
    if (Math.abs(nextZoom - zoomRef.current) < 0.005) {
      autoFitRef.current = true;
      setAutoFit(true);
      return;
    }
    await chooseZoom(nextZoom, true);
  }

  function zoomBy(direction: 1 | -1) {
    const current = zoomRef.current;
    let next: number | undefined;
    if (direction > 0) {
      next = ZOOM_STEPS.find((value) => value > current + 0.02);
    } else {
      next = [...ZOOM_STEPS].reverse().find((value) => value < current - 0.02);
    }
    if (next !== undefined && Math.abs(next - current) > 0.01) void chooseZoom(next);
  }

  async function captureCurrentSelection() {
    if (busyRef.current) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    await new Promise((resolve) => window.setTimeout(resolve, 25));
    setError(null);
    setNotice(null);
    try {
      const anchor = await captureAnchorFromSelection({
        documentId: doc.id,
        documentSha256: doc.sha256,
        pages: Array.from(pageContextsRef.current.values()),
      });
      const saved = await invoke<AnchorRecord>("save_anchor", {
        documentId: doc.id,
        anchor,
        kind: "highlight",
        note: null,
        guessText: null,
      });
      anchorsRef.current = [...anchorsRef.current, saved];
      setAnchors(anchorsRef.current);
      activeAnchorRef.current = saved.id;
      setActiveAnchorId(saved.id);
      drawAnchors();
      window.getSelection()?.removeAllRanges();
      setNotice(`已保存高亮：${anchor.segments[0].lines.length} 行、${anchor.segments[0].rects.length} 个选区。`);
      setStatus(
        `已渲染 ${pdfRef.current?.numPages ?? 0} 页 · 缩放 ${zoomLabel(zoomRef.current)} · ${anchorsRef.current.length} 处高亮`,
      );
    } catch (reason) {
      if (reason instanceof AnchorCaptureError) setError(`选区未保存：${reason.message}`);
      else setError(`选区未保存：${String(reason)}`);
    }
  }

  async function removeAnchor(anchorId: string) {
    try {
      await invoke("delete_anchor", { id: anchorId });
      anchorsRef.current = anchorsRef.current.filter((a) => a.id !== anchorId);
      setAnchors(anchorsRef.current);
      activeAnchorRef.current = null;
      drawAnchors();
      setNotice("高亮已删除。");
      setConfirmDeleteId(null);
      setActiveAnchorId(null);
      setStatus(
        `已渲染 ${pdfRef.current?.numPages ?? 0} 页 · 缩放 ${zoomLabel(zoomRef.current)} · ${anchorsRef.current.length} 处高亮`,
      );
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function toggleFavorite(anchor: AnchorRecord) {
    try {
      await invoke("set_highlight_favorite", { highlightId: anchor.id, isFavorite: !anchor.isFavorite });
      const loaded = await invoke<AnchorRecord[]>("list_anchors", { documentId: doc.id });
      anchorsRef.current = loaded;
      setAnchors(loaded);
      setNotice(anchor.isFavorite ? "已取消收藏。" : "已收藏；可在参考库中显式晋升为候选。");
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function toggleIntensive(anchor: AnchorRecord) {
    try {
      await invoke("set_highlight_intensive", { highlightId: anchor.id, isIntensive: !anchor.isIntensive });
      const loaded = await invoke<AnchorRecord[]>("list_anchors", { documentId: doc.id });
      anchorsRef.current = loaded;
      setAnchors(loaded);
      if (!anchor.isIntensive) {
        setParseTrigger({ anchorId: anchor.id, nonce: Date.now(), triggerKind: "intensive_mark" });
        onSectionChange("scaffold");
        setAssistantOpen(true);
        setNotice("已标记精读：正在按当前模式评估提示。");
      } else {
        setNotice("已取消精读标记。");
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  function locateAnchor(anchor: AnchorRecord) {
    activeAnchorRef.current = anchor.id;
    setActiveAnchorId(anchor.id);
    drawAnchors();
    const pageEl = pageContextsRef.current.get(anchor.anchorJson.page_index)?.pageEl;
    if (pageEl) pageEl.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function runGeometryGate() {
    if (busyRef.current || geometryBusy || !pdfRef.current) return;
    if (anchorsRef.current.length === 0) {
      setGeometrySummary("未运行几何校验：当前文档还没有高亮。");
      return;
    }
    setGeometryBusy(true);
    setError(null);
    setGeometrySummary(null);
    const priorZoom = zoomRef.current;
    const priorAutoFit = autoFitRef.current;
    const configs: Array<{ zoom: 0.5 | 1 | 2; percent: 50 | 100 | 200; scale: number }> = [
      { zoom: 0.5, percent: 50, scale: BASE_SCALE * 0.5 },
      { zoom: 1, percent: 100, scale: BASE_SCALE * 1 },
      { zoom: 2, percent: 200, scale: BASE_SCALE * 2 },
    ];
    try {
      autoFitRef.current = false;
      setAutoFit(false);
      const allResults: AnchorGeometryResult[] = [];
      const allFailures: AnchorGeometryResult[] = [];
      for (const config of configs) {
        zoomRef.current = config.zoom;
        setZoom(config.zoom);
        await renderPages(pdfRef.current, config.zoom);
        await new Promise((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 80)));
        const measured = measureAnchorGeometry(
          anchorsRef.current,
          pageContextsRef.current,
          config.percent,
          config.scale,
        );
        allResults.push(...measured.results);
        allFailures.push(...measured.failures);
      }
      const report = {
        schema_version: "p1-05-anchor-geometry.v1",
        generated_at: new Date().toISOString(),
        document_id: doc.id,
        document_sha256: doc.sha256,
        pdfjs_version: "6.5.438",
        zoom_percents: [50, 100, 200],
        actual_scales: [BASE_SCALE * 0.5, BASE_SCALE, BASE_SCALE * 2],
        anchor_count: anchorsRef.current.length,
        anchor_zoom_checks: allResults.length,
        passed_checks: allResults.filter((r) => r.passed).length,
        failed_checks: allFailures.length,
        overall_pass: allFailures.length === 0,
        failures: allFailures,
        results: allResults,
        method: "glyph oracle = union of per-text-item/char-range client rects from stored item indices/offsets on current DOM text layer (not anchor rects; not merged blank-gap hull); anchor rects from highlights.anchor_json; per-line max-axis center deviation vs oracle bbox; coverage = area(anchor ∩ union(oracle glyph rects)) / area(union(oracle glyph rects)); outward max ≤2 CSS px vs oracle bbox; quote NFKC+ws-folded via lines joined \\n.",
        thresholds: { center_px: { "50": 3, "100": 2, "200": 2 }, coverage_min: 0.9, outward_max_px: 2 },
      };
      const savedPath = await invoke<string>("save_p1_05_evidence", {
        documentId: doc.id,
        report,
      });
      setGeometrySummary(
        `P1-05 gate for ${doc.id}: ${report.passed_checks}/${report.anchor_zoom_checks} anchor-zoom checks passed; failures=${report.failed_checks}; saved ${savedPath}`,
      );
    } catch (reason) {
      setGeometrySummary(`P1-05 gate error: ${String(reason)}`);
    } finally {
      zoomRef.current = priorZoom;
      setZoom(priorZoom);
      autoFitRef.current = priorAutoFit;
      setAutoFit(priorAutoFit);
      if (pdfRef.current) {
        try {
          await renderPages(pdfRef.current, priorZoom);
        } catch {
          // keep the geometry summary/error visible
        }
      }
      setGeometryBusy(false);
    }
  }

  return (
    <section className="reader-panel reader-workspace v4-reader" aria-labelledby="reader-heading">
      <header className="v4-reader-toolbar">
        <div className="v4-reader-titlebar">
          <button
            type="button"
            className="v4-icon-button v4-reader-back"
            onClick={onBack}
            aria-label="返回文献库"
            title="返回文献库"
          >
            <Icon name="arrow-left" size={18} />
          </button>
          <div className="v4-reader-doc">
            <h1 id="reader-heading" className="document-title v4-reader-doc-title" title={doc.title}>
              {doc.title}
            </h1>
            <p className="v4-reader-meta" title={doc.sourceFilename}>
              {doc.pageCount} 页 · {doc.sourceFilename}
            </p>
          </div>
        </div>

        <div className="v4-reader-tools">
          <div className="zoom-bar v4-zoom-bar" role="group" aria-label="PDF 缩放">
            <button
              type="button"
              className="v4-zoom-button"
              onClick={() => zoomBy(-1)}
              disabled={busy || zoom <= 0.41}
              aria-label="缩小"
              title="缩小"
            >
              <Icon name="minus" size={15} />
            </button>
            <button
              type="button"
              className="v4-zoom-value"
              onClick={() => void chooseZoom(1)}
              title="恢复到 100%"
              aria-label={`当前缩放 ${zoomLabel(zoom)}，点击恢复 100%`}
            >
              {zoomLabel(zoom)}
            </button>
            <button
              type="button"
              className="v4-zoom-button"
              onClick={() => zoomBy(1)}
              disabled={busy || zoom >= 1.99}
              aria-label="放大"
              title="放大"
            >
              <Icon name="plus" size={15} />
            </button>
            <button
              type="button"
              className={`v4-zoom-button${autoFit ? " is-on" : ""}`}
              onClick={() => void fitToWidth()}
              disabled={busy}
              aria-label="适应宽度"
              aria-pressed={autoFit}
              title="适应宽度"
            >
              <Icon name="fit" size={15} />
            </button>
          </div>

          <span className="v4-toolbar-sep" aria-hidden="true" />

          <button
            type="button"
            className={`v4-tool-button${dockOpen ? " is-on" : ""}`}
            onClick={() => {
              const next = !dockOpen;
              dockPinnedRef.current = next;
              setDockOpen(next);
            }}
            aria-expanded={dockOpen}
            aria-controls="reader-dock"
            aria-label={dockOpen ? "收起高亮面板" : "展开高亮面板"}
            title={dockOpen ? "收起高亮" : "展开高亮"}
          >
            <Icon name="highlighter" size={16} />
            <span>高亮</span>
            <span className="v4-count-badge">{anchors.length}</span>
          </button>
          <button
            type="button"
            className={`v4-tool-button${assistantOpen ? " is-on" : ""}`}
            onClick={() => setAssistantOpen((open) => !open)}
            aria-expanded={assistantOpen}
            aria-controls="reader-assistant"
            aria-label={assistantOpen ? "收起精读助手" : "展开精读助手"}
            title={assistantOpen ? "收起精读助手" : "展开精读助手"}
          >
            <Icon name="sparkles" size={16} />
            <span>精读助手</span>
          </button>
          {onOpenReferences ? (
            <button
              type="button"
              className="v4-icon-button"
              onClick={onOpenReferences}
              aria-label="打开参考库"
              title="打开参考库"
            >
              <Icon name="book-marked" size={18} />
            </button>
          ) : null}
        </div>
      </header>

      {error ? (
        <div className="v4-reader-alert is-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{error}</span>
          <button type="button" className="v4-icon-button" onClick={() => setError(null)} aria-label="关闭错误提示" title="关闭">
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : null}
      {notice ? (
        <div className="v4-reader-alert is-info" role="status">
          <Icon name="info" size={15} />
          <span>{notice}</span>
          <button type="button" className="v4-icon-button" onClick={() => setNotice(null)} aria-label="关闭提示" title="关闭">
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : null}

      <div className={`v4-reader-body${assistantOpen ? " has-assistant" : ""}`}>
        <div className="v4-pdf-pane">
          <div
            className="v4-pdf-scroll"
            ref={scrollRef}
            tabIndex={0}
            role="region"
            aria-label="PDF 正文"
          >
            <div
              className="pdf-viewer v4-pdf-viewer"
              ref={viewerRef}
              onMouseUp={() => void captureCurrentSelection()}
            />
          </div>

          <div className="v4-pdf-foot">
            <span className="v4-gesture-hint">
              <Icon name="highlighter" size={13} />
              在 PDF 文字上拖选即可保存高亮
            </span>
            <span className="reader-status v4-pdf-status" role="status">
              {status}
            </span>
          </div>

          <details className="diagnostic-details reader-diagnostics v4-reader-diagnostics">
            <summary>开发者诊断：高亮几何校验</summary>
            <div className="geometry-toolbar">
              <button
                type="button"
                className="text-button"
                onClick={() => void runGeometryGate()}
                disabled={busy || geometryBusy || anchors.length === 0}
              >
                {geometryBusy ? "正在运行几何校验…" : "运行几何校验"}
              </button>
              {geometrySummary ? <span className="geometry-summary">{geometrySummary}</span> : null}
            </div>
          </details>
        </div>

        <aside id="reader-dock" className="v4-dock" aria-label="高亮与信息" hidden={!dockOpen}>
          <header className="v4-dock-head">
            <h2>
              <Icon name="highlighter" size={16} />
              高亮
              <span className="v4-count-badge">{anchors.length}</span>
            </h2>
            <button
              type="button"
              className="v4-icon-button"
              onClick={() => {
                dockPinnedRef.current = false;
                setDockOpen(false);
              }}
              aria-label="收起高亮面板"
              title="收起"
            >
              <Icon name="x" size={15} />
            </button>
          </header>

          {anchors.length === 0 ? (
            <div className="v4-dock-empty">
              <span className="v4-dock-empty-icon" aria-hidden="true">
                <Icon name="highlighter" size={22} />
              </span>
              <strong>还没有高亮</strong>
              <p>在 PDF 中拖选文字，松开即可保存第一处高亮。</p>
            </div>
          ) : (
            <ul className="v4-hl-list" aria-label="高亮列表">
              {anchors.map((anchor) => {
                const pageIndex = anchor.anchorJson.page_index;
                const confirming = confirmDeleteId === anchor.id;
                const active = activeAnchorId === anchor.id;
                return (
                  <li key={anchor.id} className={`v4-hl-item${active ? " is-active" : ""}`}>
                    <button
                      type="button"
                      className="v4-hl-quote"
                      onClick={() => locateAnchor(anchor)}
                      aria-label={`定位高亮：${clipText(anchor.quote, 80)}`}
                      title={anchor.quote}
                    >
                      <span className="v4-hl-page">p.{pageIndex}</span>
                      <span className="v4-hl-text" lang="en">
                        {clipText(anchor.quote, 150)}
                      </span>
                    </button>
                    <div className="v4-hl-actions">
                      <button
                        type="button"
                        className={`v4-hl-action${anchor.isFavorite ? " is-on" : ""}`}
                        onClick={() => void toggleFavorite(anchor)}
                        aria-pressed={Boolean(anchor.isFavorite)}
                        aria-label={anchor.isFavorite ? "取消收藏此高亮" : "收藏此高亮"}
                        title={anchor.isFavorite ? "已收藏（点击取消）" : "收藏"}
                      >
                        <Icon name="star" size={15} />
                      </button>
                      <button
                        type="button"
                        className={`v4-hl-action${anchor.isIntensive ? " is-on" : ""}`}
                        onClick={() => void toggleIntensive(anchor)}
                        aria-pressed={Boolean(anchor.isIntensive)}
                        aria-label={anchor.isIntensive ? "取消精读标记" : "精读标记并触发提示"}
                        title={anchor.isIntensive ? "取消精读标记" : "精读标记（触发提示）"}
                      >
                        <Icon name="book-open" size={15} />
                      </button>
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            className="v4-hl-action is-danger"
                            onClick={() => void removeAnchor(anchor.id)}
                            aria-label="确认删除高亮"
                            title="确认删除"
                          >
                            <Icon name="check" size={15} />
                          </button>
                          <button
                            type="button"
                            className="v4-hl-action"
                            onClick={() => setConfirmDeleteId(null)}
                            aria-label="取消删除"
                            title="取消"
                          >
                            <Icon name="x" size={15} />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="v4-hl-action is-danger-ghost"
                          onClick={() => setConfirmDeleteId(anchor.id)}
                          aria-label={`删除高亮：${clipText(anchor.quote, 30)}`}
                          title="删除"
                        >
                          <Icon name="trash" size={15} />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <footer className="v4-dock-foot">
            {onOpenReferences ? (
              <button type="button" className="v4-link-button" onClick={onOpenReferences}>
                在参考库中管理收藏
                <Icon name="arrow-right" size={13} />
              </button>
            ) : null}
          </footer>
        </aside>

        <aside id="reader-assistant" className="v4-assistant" aria-label="精读助手" hidden={!assistantOpen}>
          <header className="v4-assistant-head">
            <h2>
              <Icon name="sparkles" size={16} />
              精读助手
            </h2>
            <button
              type="button"
              className="v4-icon-button"
              onClick={() => setAssistantOpen(false)}
              aria-label="收起精读助手"
              title="收起"
            >
              <Icon name="x" size={15} />
            </button>
          </header>

          <div className="v4-assistant-session">
            <SessionPanel documentId={doc.id} onActiveSessionChange={setActiveSessionId} />
          </div>

          <div className="v4-assistant-tabs">
            <Tabs
              label="精读助手"
              items={READER_SECTIONS.map((item) => ({ id: item.id, label: item.label }))}
              active={activeSection}
              onChange={(id) => {
                onSectionChange(id as ReaderSection);
                setAssistantOpen(true);
              }}
              idPrefix="reader"
            />
          </div>

          <div className="v4-assistant-panels" ref={assistantScrollRef}>
            <div
              role="tabpanel"
              id="reader-panel-scaffold"
              aria-labelledby="reader-tab-scaffold"
              tabIndex={0}
              hidden={activeSection !== "scaffold"}
              className="reader-tab-panel v4-assistant-panel"
            >
              <ReadingParsePanel
                documentId={doc.id}
                documentTitle={doc.title}
                activeSessionId={activeSessionId}
                anchors={anchors.map((a) => ({
                  id: a.id,
                  quote: a.quote,
                  isIntensive: a.isIntensive,
                  pageIndex: (a.anchorJson as any)?.page_index ?? 1,
                }))}
                triggerAnchorId={parseTrigger?.anchorId ?? null}
                triggerNonce={parseTrigger?.nonce}
                triggerKind={parseTrigger?.triggerKind}
                onOpenReferences={onOpenReferences}
              />
            </div>

            <div
              role="tabpanel"
              id="reader-panel-postread"
              aria-labelledby="reader-tab-postread"
              tabIndex={0}
              hidden={activeSection !== "postread"}
              className="reader-tab-panel v4-assistant-panel"
            >
              <PostreadPanel documentId={doc.id} activeSessionId={activeSessionId} />
            </div>

            <div
              role="tabpanel"
              id="reader-panel-translation"
              aria-labelledby="reader-tab-translation"
              tabIndex={0}
              hidden={activeSection !== "translation"}
              className="reader-tab-panel v4-assistant-panel"
            >
              <TranslationPanel documentId={doc.id} />
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
}
