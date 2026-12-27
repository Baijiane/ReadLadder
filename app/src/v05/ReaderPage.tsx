import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  captureAnchorFromSelection,
  type AnchorV1,
  type CapturePageContext,
  type PageTextItem,
} from "../anchor";
import { PDF_SECURITY_OPTIONS } from "../pdfSecurity";
import Icon from "../ui/Icon";
import type { DocumentSummary } from "./types";

GlobalWorkerOptions.workerSrc = workerUrl;

const BASE_SCALE = 1.35;
const ZOOM_STEPS = [0.4, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2] as const;
const TEXT_LAYER_VERSION = "pdfjs-6.5.438/text-layer-v1";
const MAX_SELECTION_CHARS = 2000;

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

type CoachWord = { term: string; meaning: string };
type CoachPart = { part: string; text: string; note: string };
type CoachWriting = { label: string; points: string[] };
type CoachSentence = { meaning: string; structure: CoachPart[]; writing: CoachWriting };

type CoachRaw = {
  ok?: boolean;
  stage?: string;
  words?: unknown;
  sentence?: unknown;
  error?: { code?: string; message?: string } | null;
};

type WordsStatus = "loading" | "ready" | "error";
type SentenceStatus = "idle" | "loading" | "ready" | "error";
type HighlightStatus = "capturing" | "idle" | "saving" | "saved" | "unavailable";

type CoachState = {
  key: string;
  text: string;
  neighbor: string;
  wordsStatus: WordsStatus;
  words: CoachWord[];
  wordsError: string | null;
  sentenceStatus: SentenceStatus;
  sentence: CoachSentence | null;
  sentenceError: string | null;
  highlight: HighlightStatus;
};

type CoachCacheEntry = {
  words?: { words: CoachWord[] };
  sentence?: CoachSentence;
};

type Flash = { kind: "error" | "info"; text: string };

function zoomLabel(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

function errText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function parseWords(raw: unknown): CoachWord[] {
  const list = Array.isArray(raw) ? raw : [];
  const words: CoachWord[] = [];
  for (const item of list) {
    const record = asRecord(item);
    const term = str(record.term);
    const meaning = str(record.meaning);
    if (!term) continue;
    words.push({ term, meaning });
    if (words.length >= 5) break;
  }
  return words;
}

function parseSentence(raw: unknown): CoachSentence | null {
  const record = asRecord(raw);
  if (Object.keys(record).length === 0) return null;
  const meaning = str(record.meaning);
  const structure: CoachPart[] = [];
  for (const item of Array.isArray(record.structure) ? record.structure : []) {
    const part = asRecord(item);
    const next = { part: str(part.part), text: str(part.text), note: str(part.note) };
    if (next.part || next.text || next.note) structure.push(next);
  }
  const rawWriting = asRecord(record.writing);
  const rawPoints = Array.isArray(rawWriting.points) ? rawWriting.points : [];
  const points: string[] = [];
  for (const point of rawPoints) {
    const text = str(point);
    if (text) points.push(text);
  }
  const writing: CoachWriting = { label: str(rawWriting.label), points };
  if (!meaning && structure.length === 0 && !writing.label && points.length === 0) return null;
  return { meaning, structure, writing };
}

function coachErrorMessage(reason: unknown): string {
  const message = errText(reason).trim();
  const lower = message.toLowerCase();
  if (
    lower.includes("not found") ||
    lower.includes("not registered") ||
    lower.includes("unknown command") ||
    lower.includes("no such command")
  ) {
    return "AI 讲解服务还没有就绪，请稍后再试。";
  }
  return message || "没能生成讲解，请稍后再试。";
}

function newCoachRequestId(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  return `coach-${random}`;
}

export default function ReaderPage({
  document: doc,
  onBack,
}: {
  document: DocumentSummary;
  onBack: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<{ destroy: () => Promise<void> } | null>(null);
  const pageContextsRef = useRef<Map<number, CapturePageContext>>(new Map());
  const anchorsRef = useRef<AnchorRecord[]>([]);
  const activeAnchorRef = useRef<string | null>(null);
  const renderTokenRef = useRef(0);
  const busyRef = useRef(false);
  const zoomRef = useRef(1);
  const autoFitRef = useRef(true);
  const coachCacheRef = useRef<Map<string, CoachCacheEntry>>(new Map());
  const coachReqRef = useRef(0);
  const coachKeyRef = useRef<string | null>(null);
  const pendingAnchorRef = useRef<{ key: string; anchor: AnchorV1 } | null>(null);
  const highlightBusyRef = useRef<string | null>(null);
  const resizeTimerRef = useRef<number | null>(null);

  const [zoom, setZoom] = useState(1);
  const [autoFit, setAutoFit] = useState(true);
  const [status, setStatus] = useState("正在加载文档…");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadNonce, setLoadNonce] = useState(0);
  const [coach, setCoach] = useState<CoachState | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const [flash, setFlash] = useState<Flash | null>(null);

  /* ---------------- PDF rendering + anchor geometry (from v0.4 Reader) ---------------- */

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
      setStatus(`共 ${pdf.numPages} 页 · ${anchorsRef.current.length} 处高亮`);
    } finally {
      if (token === renderTokenRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  async function chooseZoom(nextZoom: number, fit = false) {
    if (busyRef.current || !pdfRef.current) return;
    autoFitRef.current = fit;
    setAutoFit(fit);
    zoomRef.current = nextZoom;
    setZoom(nextZoom);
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
    const padX = (parseFloat(scrollerStyle.paddingLeft) || 0) + (parseFloat(scrollerStyle.paddingRight) || 0);
    // Round down: rounding up leaves the page a couple of pixels wider than the
    // pane, which shows a pointless horizontal scrollbar in "fit width" mode.
    const available = Math.max(240, scroller.clientWidth - padX - 2);
    // Auto-fit may shrink a page to fit a narrow window, but never magnifies it
    // past 100% — on wide windows the page stays a comfortable centered column.
    const nextZoom = Math.min(1, Math.max(0.4, Math.floor((available / baseWidth) * 100) / 100));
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

  /* ---------------- load document ---------------- */

  useEffect(() => {
    let cancelled = false;
    anchorsRef.current = [];
    activeAnchorRef.current = null;
    setStatus("正在加载文档…");
    setError(null);
    setFlash(null);
    setCoach(null);
    setTooLong(false);
    coachReqRef.current += 1;
    coachKeyRef.current = null;
    pendingAnchorRef.current = null;
    highlightBusyRef.current = null;
    void (async () => {
      try {
        const raw = await invoke<number[] | ArrayBuffer>("read_document_pdf", { documentId: doc.id });
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
        const loadingTask = getDocument({ data: bytes, ...PDF_SECURITY_OPTIONS });
        loadingTaskRef.current = loadingTask;
        const pdf = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }
        pdfRef.current = pdf;
        const loadedAnchors = await invoke<AnchorRecord[]>("list_anchors", { documentId: doc.id });
        anchorsRef.current = Array.isArray(loadedAnchors) ? loadedAnchors : [];
        await renderPages(pdf, zoomRef.current);
        if (!cancelled) await fitToWidth();
      } catch (reason) {
        if (!cancelled) {
          setError(errText(reason));
          setStatus("文档未能加载");
        }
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
    // Loading depends only on the document and on an explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id, loadNonce]);

  /* ---------------- side effects: Esc, resize re-fit, flash timeout ---------------- */

  useEffect(() => {
    if (!coach && !tooLong) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        dismissCoach();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coach, tooLong]);

  useEffect(() => {
    function handleResize() {
      if (!autoFitRef.current || !pdfRef.current || busyRef.current) return;
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        void fitToWidth();
      }, 160);
    }
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 5000);
    return () => window.clearTimeout(timer);
  }, [flash]);

  /* ---------------- selection -> coach ---------------- */

  function dismissCoach() {
    coachReqRef.current += 1;
    coachKeyRef.current = null;
    pendingAnchorRef.current = null;
    setCoach(null);
    setTooLong(false);
  }

  function buildNeighborContext(selection: Selection, text: string): string {
    const node = selection.anchorNode;
    const element = node
      ? node.nodeType === Node.ELEMENT_NODE
        ? (node as Element)
        : node.parentElement
      : null;
    const pageEl = element?.closest<HTMLElement>(".pdf-page");
    const pageNumber = Number(pageEl?.dataset.page ?? "");
    const context = Number.isFinite(pageNumber) ? pageContextsRef.current.get(pageNumber) : undefined;
    if (!context) return "";
    const pageText = context.textItems
      .map((item) => item.str)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!pageText) return "";
    const probe = text.replace(/\s+/g, " ").slice(0, 60);
    const at = probe ? pageText.indexOf(probe) : -1;
    if (at < 0) return pageText.slice(0, 600);
    const start = Math.max(0, at - 380);
    const end = Math.min(pageText.length, at + text.length + 380);
    return pageText.slice(start, end).slice(0, 900);
  }

  async function callWords(text: string, key: string, token: number, neighbor: string) {
    try {
      const response = await invoke<CoachRaw>("coach_selection_cmd", {
        request: {
          requestId: newCoachRequestId(),
          stage: "words",
          selectionText: text,
          documentId: doc.id,
          neighborContext: neighbor,
        },
      });
      if (token !== coachReqRef.current) return;
      if (response?.ok === false || response?.error) {
        const message = str(response?.error?.message) || "没能生成讲解，请稍后再试。";
        setCoach((prev) =>
          prev && prev.key === key
            ? { ...prev, wordsStatus: "error", wordsError: message, words: [] }
            : prev,
        );
        return;
      }
      const words = parseWords(response?.words);
      const entry = coachCacheRef.current.get(key) ?? {};
      entry.words = { words };
      coachCacheRef.current.set(key, entry);
      setCoach((prev) =>
        prev && prev.key === key
          ? { ...prev, wordsStatus: "ready", words, wordsError: null }
          : prev,
      );
    } catch (reason) {
      if (token !== coachReqRef.current) return;
      const message = coachErrorMessage(reason);
      setCoach((prev) =>
        prev && prev.key === key
          ? { ...prev, wordsStatus: "error", wordsError: message, words: [] }
          : prev,
      );
    }
  }

  function startCoach(text: string, neighbor: string) {
    const key = `${doc.id}|${text}`;
    const cached = coachCacheRef.current.get(key);
    const token = ++coachReqRef.current;
    setCoach({
      key,
      text,
      neighbor,
      wordsStatus: cached?.words ? "ready" : "loading",
      words: cached?.words?.words ?? [],
      wordsError: null,
      sentenceStatus: cached?.sentence ? "ready" : "idle",
      sentence: cached?.sentence ?? null,
      sentenceError: null,
      highlight: "capturing",
    });
    coachKeyRef.current = key;
    pendingAnchorRef.current = null;
    if (!cached?.words) void callWords(text, key, token, neighbor);
  }

  function retryWords() {
    if (!coach || coach.wordsStatus === "loading") return;
    const { key, text, neighbor } = coach;
    const token = ++coachReqRef.current;
    setCoach((prev) =>
      prev && prev.key === key ? { ...prev, wordsStatus: "loading", wordsError: null } : prev,
    );
    void callWords(text, key, token, neighbor);
  }

  async function requestSentence() {
    if (!coach || coach.sentenceStatus === "loading" || coach.sentenceStatus === "ready") return;
    const { key, text, neighbor } = coach;
    const token = ++coachReqRef.current;
    setCoach((prev) =>
      prev && prev.key === key ? { ...prev, sentenceStatus: "loading", sentenceError: null } : prev,
    );
    try {
      const response = await invoke<CoachRaw>("coach_selection_cmd", {
        request: {
          requestId: newCoachRequestId(),
          stage: "sentence",
          selectionText: text,
          documentId: doc.id,
          neighborContext: neighbor,
        },
      });
      if (token !== coachReqRef.current) return;
      if (response?.ok === false || response?.error) {
        const message = str(response?.error?.message) || "没能生成整句讲解，请稍后再试。";
        setCoach((prev) =>
          prev && prev.key === key ? { ...prev, sentenceStatus: "error", sentenceError: message } : prev,
        );
        return;
      }
      const sentence = parseSentence(response?.sentence);
      if (!sentence) {
        setCoach((prev) =>
          prev && prev.key === key
            ? { ...prev, sentenceStatus: "error", sentenceError: "这次没有生成整句讲解，请再试一次。" }
            : prev,
        );
        return;
      }
      const entry = coachCacheRef.current.get(key) ?? {};
      entry.sentence = sentence;
      coachCacheRef.current.set(key, entry);
      setCoach((prev) =>
        prev && prev.key === key
          ? { ...prev, sentenceStatus: "ready", sentence, sentenceError: null }
          : prev,
      );
    } catch (reason) {
      if (token !== coachReqRef.current) return;
      const message = coachErrorMessage(reason);
      setCoach((prev) =>
        prev && prev.key === key ? { ...prev, sentenceStatus: "error", sentenceError: message } : prev,
      );
    }
  }

  async function handleSelection() {
    if (busyRef.current) return;
    const initial = window.getSelection();
    if (!initial || initial.isCollapsed || initial.rangeCount === 0) return;
    await new Promise((resolve) => window.setTimeout(resolve, 25));
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString().replace(/\u00a0/g, " ").trim();
    if (!text) return;
    if (text.length > MAX_SELECTION_CHARS) {
      coachReqRef.current += 1;
      coachKeyRef.current = null;
      pendingAnchorRef.current = null;
      setCoach(null);
      setTooLong(true);
      return;
    }
    setTooLong(false);
    let neighbor = "";
    try {
      neighbor = buildNeighborContext(selection, text);
    } catch {
      neighbor = "";
    }
    // Selecting a passage only opens its explanation. A highlight is written
    // only when the reader explicitly presses the highlighter in the coach card.
    startCoach(text, neighbor);
    const key = `${doc.id}|${text}`;
    try {
      const anchor = await captureAnchorFromSelection({
        documentId: doc.id,
        documentSha256: doc.sha256,
        pages: Array.from(pageContextsRef.current.values()),
      });
      if (coachKeyRef.current !== key) return;
      pendingAnchorRef.current = { key, anchor };
      const existing = anchorsRef.current.find(
        (item) =>
          item.anchorJson?.page_index === anchor.page_index &&
          item.anchorJson?.quote_hash === anchor.quote_hash,
      );
      setCoach((prev) =>
        prev && prev.key === key ? { ...prev, highlight: existing ? "saved" : "idle" } : prev,
      );
    } catch {
      // Capture is optional: a failure only leaves the highlighter unavailable
      // and never interrupts the explanation.
      if (coachKeyRef.current === key) {
        pendingAnchorRef.current = null;
        setCoach((prev) => (prev && prev.key === key ? { ...prev, highlight: "unavailable" } : prev));
      }
    } finally {
      window.getSelection()?.removeAllRanges();
    }
  }

  async function saveHighlight() {
    if (!coach || coach.highlight !== "idle" || highlightBusyRef.current === coach.key) return;
    const key = coach.key;
    const pending = pendingAnchorRef.current;
    if (!pending || pending.key !== key) {
      setCoach((prev) => (prev && prev.key === key ? { ...prev, highlight: "unavailable" } : prev));
      return;
    }
    highlightBusyRef.current = key;
    setCoach((prev) => (prev && prev.key === key ? { ...prev, highlight: "saving" } : prev));
    const { anchor } = pending;
    const sameAnchor = (item: AnchorRecord) =>
      item.anchorJson?.page_index === anchor.page_index &&
      item.anchorJson?.quote_hash === anchor.quote_hash;
    try {
      const existing = anchorsRef.current.find(sameAnchor);
      if (existing) {
        activeAnchorRef.current = existing.id;
        drawAnchors();
        setCoach((prev) => (prev && prev.key === key ? { ...prev, highlight: "saved" } : prev));
        return;
      }
      const saved = await invoke<AnchorRecord>("save_anchor", {
        documentId: doc.id,
        anchor,
        kind: "highlight",
        note: null,
        guessText: null,
      });
      anchorsRef.current = [...anchorsRef.current, saved];
      activeAnchorRef.current = saved.id;
      drawAnchors();
      setStatus(`共 ${pdfRef.current?.numPages ?? doc.pageCount} 页 · ${anchorsRef.current.length} 处高亮`);
      setCoach((prev) => (prev && prev.key === key ? { ...prev, highlight: "saved" } : prev));
    } catch {
      // Keep the failure quiet; the highlighter simply becomes unavailable.
      setCoach((prev) => (prev && prev.key === key ? { ...prev, highlight: "unavailable" } : prev));
    } finally {
      if (highlightBusyRef.current === key) highlightBusyRef.current = null;
    }
  }

  const wordsReady = coach?.wordsStatus === "ready";
  const sentenceReady = coach?.sentenceStatus === "ready";
  const sentenceLoading = coach?.sentenceStatus === "loading";
  const showSentenceButton = Boolean(coach) && !sentenceReady;
  const sentenceButtonDisabled = !coach || coach.wordsStatus === "loading" || sentenceLoading;
  const sentenceButtonLabel = sentenceLoading
    ? "正在解析整句…"
    : coach && coach.words.length > 0
      ? "还不理解？看整句解析"
      : "看这句话的解析";
  const highlightState = coach?.highlight ?? "unavailable";
  const highlightSaved = highlightState === "saved";
  const highlightBusy = highlightState === "capturing" || highlightState === "saving";
  const highlightDisabled = !coach || highlightSaved || highlightBusy || highlightState === "unavailable";

  return (
    <div className="v5-root v5-reader-root" data-view="reader" ref={rootRef}>
      <header className="v5-reader-topbar">
        <div className="v5-reader-left">
          <button
            id="reader-back"
            type="button"
            className="v5-icon-button"
            aria-label="返回文献库"
            title="返回文献库"
            onClick={onBack}
          >
            <Icon name="arrow-left" size={18} />
          </button>
          <h1 id="reader-heading" className="v5-reader-title" title={doc.title || doc.sourceFilename}>
            {doc.title || doc.sourceFilename}
          </h1>
        </div>
        <div className="v5-reader-tools" role="group" aria-label="页面缩放">
          <div className="v5-zoom">
            <button
              id="reader-zoom-out"
              type="button"
              aria-label="缩小"
              title="缩小"
              onClick={() => zoomBy(-1)}
              disabled={busy || zoom <= 0.41}
            >
              <Icon name="minus" size={15} />
            </button>
            <button
              id="reader-zoom-value"
              type="button"
              className="v5-zoom-value"
              aria-label={`当前缩放 ${zoomLabel(zoom)}，点击恢复 100%`}
              title="恢复 100%"
              onClick={() => void chooseZoom(1)}
              disabled={busy}
            >
              {zoomLabel(zoom)}
            </button>
            <button
              id="reader-zoom-in"
              type="button"
              aria-label="放大"
              title="放大"
              onClick={() => zoomBy(1)}
              disabled={busy || zoom >= 1.99}
            >
              <Icon name="plus" size={15} />
            </button>
          </div>
          <button
            id="reader-zoom-fit"
            type="button"
            className="v5-zoom-fit"
            aria-label="适应宽度"
            title="适应宽度"
            aria-pressed={autoFit}
            onClick={() => void fitToWidth()}
            disabled={busy}
          >
            <Icon name="fit" size={16} />
          </button>
        </div>
      </header>

      <main className="v5-reader-main">
        {error ? (
          <div className="v5-reader-error" role="alert">
            <span className="v5-reader-error-mark" aria-hidden="true">
              <Icon name="alert" size={22} />
            </span>
            <h2>文档没能打开</h2>
            <p>{error}</p>
            <div className="v5-reader-error-actions">
              <button
                id="reader-retry"
                type="button"
                className="v5-primary-button"
                onClick={() => setLoadNonce((value) => value + 1)}
              >
                <Icon name="refresh" size={15} />
                <span>重试</span>
              </button>
              <button type="button" className="v5-ghost-button" onClick={onBack}>
                返回文献库
              </button>
            </div>
          </div>
        ) : (
          <div
            id="reader-scroll"
            className="v5-reader-scroll"
            ref={scrollRef}
            tabIndex={0}
            role="region"
            aria-label="PDF 正文"
          >
            <div
              className="pdf-viewer v5-pdf-viewer"
              ref={viewerRef}
              onMouseUp={() => void handleSelection()}
            />
          </div>
        )}

        {!error && status === "正在加载文档…" ? (
          <p className="v5-reader-loading" role="status">
            <span className="v5-spinner" aria-hidden="true" />
            正在加载文档…
          </p>
        ) : null}

        {flash ? (
          <div className={`v5-reader-flash is-${flash.kind}`} role={flash.kind === "error" ? "alert" : "status"}>
            <Icon name="alert" size={14} />
            <span>{flash.text}</span>
            <button
              type="button"
              className="v5-icon-button"
              aria-label="关闭提示"
              title="关闭"
              onClick={() => setFlash(null)}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        ) : null}
      </main>

      {!error ? (
        <footer className="v5-reader-foot">
          <span className="v5-reader-foot-hint">
            <Icon name="highlighter" size={13} />
            <span>拖选文字，查看讲解</span>
          </span>
          <span className="v5-reader-status" role="status">
            {status}
          </span>
        </footer>
      ) : null}

      {tooLong ? (
        <aside
          id="coach-too-long"
          className="v5-coach v5-coach-too-long"
          role="alert"
          aria-label="划词讲解"
        >
          <div className="v5-coach-head">
            <span className="v5-coach-mark" aria-hidden="true">
              <Icon name="sparkles" size={15} />
            </span>
            <h2 className="v5-coach-title">划词讲解</h2>
            <button
              type="button"
              className="v5-icon-button"
              aria-label="关闭讲解"
              title="关闭（Esc）"
              onClick={dismissCoach}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
          <p className="v5-coach-longtext">选中的内容有点长，请选一句或一小段。</p>
        </aside>
      ) : null}

      {coach ? (
        <aside
          id="coach-card"
          className="v5-coach"
          data-testid="coach-card"
          data-coach-stage={sentenceReady ? "sentence" : "words"}
          role="dialog"
          aria-label="划词讲解"
        >
          <div className="v5-coach-head">
            <span className="v5-coach-mark" aria-hidden="true">
              <Icon name="sparkles" size={15} />
            </span>
            <h2 className="v5-coach-title">划词讲解</h2>
            <div className="v5-coach-actions">
              {highlightSaved ? (
                <span className="v5-coach-highlight-note" role="status">
                  已高亮
                </span>
              ) : null}
              <button
                id="coach-highlight"
                type="button"
                className="v5-icon-button v5-coach-highlight"
                aria-label="高亮这句"
                title={highlightSaved ? "已高亮" : "高亮这句"}
                aria-pressed={highlightSaved}
                aria-busy={highlightBusy || undefined}
                data-highlight-state={highlightState}
                disabled={highlightDisabled}
                onClick={() => void saveHighlight()}
              >
                <Icon name="highlighter" size={15} />
              </button>
              <button
                id="coach-close"
                type="button"
                className="v5-icon-button"
                aria-label="关闭讲解"
                title="关闭（Esc）"
                onClick={dismissCoach}
              >
                <Icon name="x" size={16} />
              </button>
            </div>
          </div>
          <blockquote className="v5-coach-quote" lang="en" title={coach.text}>
            {coach.text}
          </blockquote>

          {coach.wordsStatus === "loading" ? (
            <div className="v5-coach-loading" id="coach-loading" role="status">
              <span className="v5-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>正在理解你划的内容…</span>
            </div>
          ) : null}

          {coach.wordsStatus === "error" ? (
            <div className="v5-coach-error" id="coach-error" role="alert">
              <p>{coach.wordsError || "没能生成讲解，请稍后再试。"}</p>
              <button
                id="coach-retry"
                type="button"
                className="v5-ghost-button v5-small-button"
                onClick={retryWords}
              >
                <Icon name="refresh" size={13} />
                <span>重试</span>
              </button>
            </div>
          ) : null}

          {wordsReady ? (
            coach.words.length > 0 ? (
              <ul className="v5-coach-words" id="coach-words" data-testid="coach-words" aria-label="难词释义">
                {coach.words.map((word, index) => (
                  <li className="v5-coach-word" data-testid="coach-word" key={`${word.term}-${index}`}>
                    <span className="v5-word-term">{word.term}</span>
                    <span className="v5-word-meaning">{word.meaning}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="v5-coach-none" id="coach-no-words">
                没有发现特别难的词，可以直接看整句解析
              </p>
            )
          ) : null}

          {sentenceLoading ? (
            <div className="v5-coach-sentence-loading" id="coach-sentence-loading" role="status">
              <span className="v5-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>正在解析整句…</span>
            </div>
          ) : null}

          {coach.sentenceStatus === "error" ? (
            <div className="v5-coach-error" id="coach-sentence-error" role="alert">
              <p>{coach.sentenceError || "没能生成整句讲解，请稍后再试。"}</p>
              <button
                id="coach-sentence-retry"
                type="button"
                className="v5-ghost-button v5-small-button"
                onClick={() => void requestSentence()}
              >
                <Icon name="refresh" size={13} />
                <span>重试</span>
              </button>
            </div>
          ) : null}

          {sentenceReady && coach.sentence ? (
            <div className="v5-coach-sentence" id="coach-sentence" data-testid="coach-sentence">
              {coach.sentence.meaning ? (
                <section className="v5-coach-section" data-coach-section="meaning">
                  <h3>句意</h3>
                  <p className="v5-coach-meaning">{coach.sentence.meaning}</p>
                </section>
              ) : null}
              {coach.sentence.structure.length > 0 ? (
                <section className="v5-coach-section" data-coach-section="structure">
                  <h3>句式结构</h3>
                  <ul className="v5-structure-list">
                    {coach.sentence.structure.map((part, index) => (
                      <li className="v5-structure-item" key={index}>
                        <div className="v5-structure-row">
                          <span className="v5-structure-part">{part.part || "成分"}</span>
                          {part.text ? (
                            <span className="v5-structure-text" lang="en">
                              {part.text}
                            </span>
                          ) : null}
                        </div>
                        {part.note ? <p className="v5-structure-note">{part.note}</p> : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {coach.sentence.writing.label || coach.sentence.writing.points.length > 0 ? (
                <section className="v5-coach-section" data-coach-section="writing">
                  <h3>写作解析</h3>
                  {coach.sentence.writing.label ? (
                    <p className="v5-writing-label">{coach.sentence.writing.label}</p>
                  ) : null}
                  {coach.sentence.writing.points.length > 0 ? (
                    <ul className="v5-writing-points">
                      {coach.sentence.writing.points.map((point, index) => (
                        <li key={index}>{point}</li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </div>
          ) : null}

          <div className="v5-coach-foot">
            {showSentenceButton ? (
              <button
                id="coach-sentence-button"
                type="button"
                className="v5-primary-button v5-coach-primary"
                disabled={sentenceButtonDisabled}
                onClick={() => void requestSentence()}
              >
                <Icon name="sparkles" size={14} />
                <span>{sentenceButtonLabel}</span>
              </button>
            ) : null}
            <span className="v5-coach-foot-hint">讲解由 AI 生成，仅供学习参考。</span>
          </div>
        </aside>
      ) : null}
    </div>
  );
}
