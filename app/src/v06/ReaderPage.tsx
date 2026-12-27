import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  captureAnchorFromSelection,
  type AnchorV1,
  type CapturePageContext,
} from "../anchor";
import { PDF_SECURITY_OPTIONS } from "../pdfSecurity";
import Icon from "../ui/Icon";
import { readCoachMode, type CoachMode } from "./coachMode";
import { inlineLatexToDisplay, inlineLatexToReadable } from "./latexText";
import type {
  AnchorRecord,
  DocumentSummary,
  SentenceBookEntry,
  TranslationMark,
  WordBookEntry,
} from "./types";

GlobalWorkerOptions.workerSrc = workerUrl;

const BASE_SCALE = 1.35;
const ZOOM_STEPS = [0.4, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2];
const TEXT_LAYER_VERSION = "pdfjs-6.5.438/text-layer-v1";
const MAX_SELECTION_CHARS = 2000;
const TARGET_LANGUAGE = "zh-Hans";
const EYE_CARE_KEY = "rr.v06.eyeCare";

// ---- coach contract -------------------------------------------------------

type WordItem = { term: string; meaning: string };
type StructurePart = { part: string; text: string; note: string };
type WritingBlock = { label: string; points: string[] };
type SentenceBlock = {
  translation: string;
  meaning: string;
  structure: StructurePart[];
  writing: WritingBlock;
  tags: string[];
};
type CoachRaw = {
  ok?: boolean;
  stage?: string;
  words?: unknown;
  sentence?: unknown;
  error?: { code?: string; message?: string } | null;
};

type WordsStatus = "loading" | "ready" | "error";
type SentenceStatus = "idle" | "loading" | "ready" | "error";

type CoachState = {
  key: string;
  text: string;
  neighbor: string;
  pageIndex: number;
  wordsStatus: WordsStatus;
  words: WordItem[];
  wordsError: string | null;
  sentenceStatus: SentenceStatus;
  sentence: SentenceBlock | null;
  sentenceError: string | null;
};

type CoachCacheEntry = { words?: { words: WordItem[] }; sentence?: SentenceBlock };

type Flash = { kind: "info" | "success" | "error"; text: string };

// ---- word lookup contract -------------------------------------------------

type WordLookupRaw = {
  ok?: boolean;
  word?: unknown;
  error?: { code?: string; message?: string } | null;
};

type LookupState = {
  key: string;
  word: string;
  context: string;
  status: "loading" | "ready" | "error";
  term: string;
  meaning: string;
  error: string | null;
  x: number;
  y: number;
};

// ---- layout translation contract (v0.8) -----------------------------------

type LayoutPlanPage = {
  pageIndex: number;
  pageNumber: number;
  charCount: number;
  eligibleBlocks: number;
  cachedBlocks: number;
  newBlocks: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  isReference: boolean;
  layoutOk: boolean;
  note?: string | null;
};

type LayoutTranslationPlan = {
  planId?: string;
  documentId?: string;
  targetLanguage?: string;
  ocrPages?: number;
  ocrCostCny?: number;
  ocrCached?: boolean;
  referencePages?: number[];
  pages?: LayoutPlanPage[];
  warnings?: string[];
};

type LayoutBlock = {
  blockId: string;
  kind?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  sourceText?: string;
  translation?: string | null;
  translatable?: boolean;
  reason?: string | null;
};

type LayoutRunPage = {
  pageIndex: number;
  pageNumber: number;
  layoutOk?: boolean;
  reason?: string | null;
  blocks?: LayoutBlock[];
};

type LayoutTranslationRun = {
  status?: string;
  message?: string;
  pages?: LayoutRunPage[];
  stats?: {
    pages?: number;
    translatedBlocks?: number;
    cachedBlocks?: number;
    skippedBlocks?: number;
    ocrCached?: boolean;
    ocrCostCny?: number;
  };
  warnings?: string[];
};

type TranslationViewItem = {
  block_id: string;
  page_index: number;
  order_index: number;
  kind?: string;
  original_text?: string | null;
  status?: string;
  reason?: string | null;
  translation_text?: string | null;
};

type TrBackground = { url: string; width: number; height: number };

type TranslationMode = "original" | "translation";
type TranslationPhase = "idle" | "planning" | "pages" | "running" | "done" | "error" | "unsupported";

type TrProgress = { done: number; total: number; page: number };

type SelectionUiState = {
  key: string;
  text: string;
  pageIndex: number;
  anchor: AnchorV1 | null;
  anchorStatus: "pending" | "ready" | "failed";
  left: number;
  top: number;
};

type NotePopoverState = {
  key: string;
  anchor: AnchorV1;
  existingId: string | null;
  left: number;
  top: number;
};

type TrSelection = {
  blockId: string;
  pageIndex: number;
  quote: string;
  startOffset: number;
  endOffset: number;
  left: number;
  top: number;
};

type ContextMenuState = { x: number; y: number; text: string };

// ---- small helpers --------------------------------------------------------

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseWords(raw: unknown): WordItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WordItem[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const term = str(rec.term).trim();
    const meaning = str(rec.meaning).trim();
    if (!term || !meaning) continue;
    out.push({ term, meaning });
    if (out.length >= 5) break;
  }
  return out;
}

function parseSentence(raw: unknown): SentenceBlock | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const translation = str(rec.translation).trim();
  const meaning = str(rec.meaning).trim();
  const rawStructure = Array.isArray(rec.structure) ? rec.structure : [];
  const structure: StructurePart[] = [];
  for (const entry of rawStructure) {
    const part = asRecord(entry);
    if (!part) continue;
    const item = { part: str(part.part).trim(), text: str(part.text).trim(), note: str(part.note).trim() };
    if (item.part || item.text || item.note) structure.push(item);
  }
  const writingRec = asRecord(rec.writing) ?? {};
  const rawPoints = Array.isArray(writingRec.points) ? writingRec.points : [];
  const writing: WritingBlock = {
    label: str(writingRec.label).trim(),
    points: rawPoints.map((point) => str(point).trim()).filter(Boolean),
  };
  const rawTags = Array.isArray(rec.tags) ? rec.tags : [];
  const tags = rawTags.map((tag) => str(tag).trim()).filter(Boolean);
  if (!translation && !meaning && structure.length === 0 && !writing.label && writing.points.length === 0) return null;
  return { translation, meaning, structure, writing, tags };
}

function coachErrorMessage(reason: unknown): string {
  const message = str(asRecord(reason)?.message) || errText(reason);
  const lower = message.toLowerCase();
  if (
    lower.includes("not found") ||
    lower.includes("not registered") ||
    lower.includes("unknown command") ||
    lower.includes("no such command") ||
    lower.includes("does not exist")
  ) {
    return "AI 讲解服务还没有就绪，请稍后再试。";
  }
  return message || "没能生成讲解，请稍后再试。";
}

function newCoachRequestId(): string {
  return `coach-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function newLookupRequestId(): string {
  return `lookup-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function newTranslationRequestId(): string {
  return `tr-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

// DeepSeek list prices (CNY per 1M tokens). 高峰 = 北京时间 9:00–18:00.
// Flash: 2 / 8 peak, 1 / 4 off-peak. Pro: 9 / 27 peak, 4.5 / 13.5 off-peak.
function translationPriceFor(model: string): {
  peakIn: number;
  peakOut: number;
  offIn: number;
  offOut: number;
  note: string;
} {
  const name = (model || "").trim().toLowerCase();
  if (name.includes("pro")) {
    return { peakIn: 9, peakOut: 27, offIn: 4.5, offOut: 13.5, note: "按 Pro 价估算" };
  }
  return { peakIn: 2, peakOut: 8, offIn: 1, offOut: 4, note: "按 Flash 价估算" };
}

function formatCostYuan(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "¥0.00";
  if (value < 0.01) return "<¥0.01";
  if (value < 1) return `¥${value.toFixed(4)}`;
  return `¥${value.toFixed(2)}`;
}

function formatTokenCount(value: number): string {
  const rounded = Number.isFinite(value) ? Math.round(value) : 0;
  try {
    return rounded.toLocaleString("en-US");
  } catch {
    return String(rounded);
  }
}

// Copy with the same fallback chain as the library / 积累 pages: async clipboard
// first, then a hidden textarea + execCommand("copy") when the API is denied
// or unavailable. Returns true only when the browser reports success.
async function copyPlain(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function zoomLabel(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function readEyeCare(): boolean {
  try {
    return localStorage.getItem(EYE_CARE_KEY) === "1";
  } catch {
    return false;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function annotationStyleOf(rec: AnchorRecord): "highlight" | "underline" | "note" {
  const raw = (rec.annotationStyle ?? "").toLowerCase();
  if (raw === "underline") return "underline";
  if (raw === "note") return "note";
  if (rec.kind === "note") return "note";
  return "highlight";
}

function sameAnchor(rec: AnchorRecord, anchor: AnchorV1): boolean {
  return rec.anchorJson?.page_index === anchor.page_index && rec.anchorJson?.quote_hash === anchor.quote_hash;
}

// ---- annotation colors (v0.7, persisted locally) ---------------------------

type AnnotationColor = { id: string; label: string; value: string };

const HIGHLIGHT_COLORS: AnnotationColor[] = [
  { id: "yellow", label: "黄色", value: "#f2d24b" },
  { id: "green", label: "绿色", value: "#9bd49b" },
  { id: "blue", label: "蓝色", value: "#9fc2f2" },
  { id: "pink", label: "粉色", value: "#f1afc2" },
];
const UNDERLINE_COLORS: AnnotationColor[] = [
  { id: "gold", label: "金色", value: "#b8892c" },
  { id: "cobalt", label: "蓝色", value: "#3f62d8" },
  { id: "red", label: "红色", value: "#c0503f" },
  { id: "green", label: "绿色", value: "#3b7a57" },
];
const ANNOTATION_COLOR_KEY = "rr.v07.annotationColors";
const ANNOTATION_COLOR_MAP_KEY = "rr.v07.annotationColorMap";
type AnnotationColorDefaults = { underline: string; highlight: string };

function colorOptions(style: "underline" | "highlight"): AnnotationColor[] {
  return style === "underline" ? UNDERLINE_COLORS : HIGHLIGHT_COLORS;
}

function hasAnnotationColor(style: "underline" | "highlight", id: string): boolean {
  return colorOptions(style).some((c) => c.id === id);
}

function readAnnotationColorDefaults(): AnnotationColorDefaults {
  try {
    const raw = JSON.parse(localStorage.getItem(ANNOTATION_COLOR_KEY) || "{}") as Record<string, unknown>;
    return {
      underline: typeof raw.underline === "string" && hasAnnotationColor("underline", raw.underline) ? raw.underline : "gold",
      highlight: typeof raw.highlight === "string" && hasAnnotationColor("highlight", raw.highlight) ? raw.highlight : "yellow",
    };
  } catch {
    return { underline: "gold", highlight: "yellow" };
  }
}

function readAnnotationColorMap(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(ANNOTATION_COLOR_MAP_KEY) || "{}") as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [id, value] of Object.entries(raw)) {
      if (typeof value === "string") out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function annotationColorFor(
  rec: AnchorRecord,
  defaults: AnnotationColorDefaults,
  map: Record<string, string>,
): string | null {
  const style = annotationStyleOf(rec);
  if (style === "note") return null;
  const override = map[rec.id];
  if (override && hasAnnotationColor(style, override)) return override;
  const fallback = defaults[style];
  return hasAnnotationColor(style, fallback) ? fallback : style === "underline" ? "gold" : "yellow";
}

function renderMarkedText(text: string, marks: TranslationMark[]): ReactNode {
  const display = inlineLatexToDisplay(text);
  const chars = Array.from(display.text);
  if (marks.length === 0) return display.text;
  const rawLength = Array.from(text).length;
  const segments = marks
    .filter((mark) => typeof mark.startOffset === "number" && typeof mark.endOffset === "number")
    .map((mark) => {
      const rawStart = Math.max(0, Math.min(rawLength, Number(mark.startOffset)));
      const rawEnd = Math.max(0, Math.min(rawLength, Number(mark.endOffset)));
      let start = chars.length;
      let end = -1;
      for (let index = 0; index < display.ranges.length; index += 1) {
        const range = display.ranges[index];
        if (range.end > rawStart && range.start < rawEnd) {
          start = Math.min(start, index);
          end = Math.max(end, index + 1);
        }
      }
      return { mark, start, end: Math.max(start, end) };
    })
    .filter((segment) => segment.end > segment.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (segments.length === 0) return display.text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const segment of segments) {
    const start = Math.max(cursor, segment.start);
    const end = Math.max(start, segment.end);
    if (end <= start) continue;
    if (start > cursor) nodes.push(chars.slice(cursor, start).join(""));
    const kind = ["highlight", "underline", "note"].includes(segment.mark.kind) ? segment.mark.kind : "highlight";
    nodes.push(
      <mark
        key={`${segment.mark.id}-${start}`}
        className={`v6-tr-mark v6-tr-mark-${kind}`}
        data-mark-id={segment.mark.id}
        title={segment.mark.note || undefined}
      >
        {chars.slice(start, end).join("")}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < chars.length) nodes.push(chars.slice(cursor).join(""));
  return nodes;
}

// ---- component ------------------------------------------------------------

type ReaderPageProps = { document: DocumentSummary; onBack: () => void };

export default function ReaderPage({ document: doc, onBack }: ReaderPageProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trScrollRef = useRef<HTMLDivElement | null>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<ReturnType<typeof getDocument> | null>(null);
  const pageContextsRef = useRef<Map<number, CapturePageContext>>(new Map());
  const annotationsRef = useRef<AnchorRecord[]>([]);
  const activeAnchorRef = useRef<string | null>(null);
  const renderTokenRef = useRef(0);
  const busyRef = useRef(false);
  const zoomRef = useRef(1);
  const autoFitRef = useRef(true);
  const renderedZoomRef = useRef(1);
  const baseWidthRef = useRef(0);
  const zoomTimerRef = useRef<number | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const saveScrollTimerRef = useRef<number | null>(null);
  const restoreScrollPendingRef = useRef(false);
  const coachCacheRef = useRef<Map<string, CoachCacheEntry>>(new Map());
  const coachReqRef = useRef(0);
  const coachKeyRef = useRef<string | null>(null);
  const pendingAnchorRef = useRef<{ key: string; anchor: AnchorV1 } | null>(null);
  const selectionKeyRef = useRef<string | null>(null);
  const lookupReqRef = useRef(0);
  const trRunRef = useRef(0);
  const trSelectionRef = useRef<TrSelection | null>(null);
  const contextMenuRef = useRef<ContextMenuState | null>(null);
  const [coachMode] = useState<CoachMode>(() => readCoachMode());

  const [zoom, setZoom] = useState(1);
  const [autoFit, setAutoFit] = useState(true);
  const [status, setStatus] = useState("正在加载文档…");
  const [error, setError] = useState<string | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [annotations, setAnnotations] = useState<AnchorRecord[]>([]);
  const [annotationBusy, setAnnotationBusy] = useState(false);
  const [annotationColorDefaults, setAnnotationColorDefaults] = useState<AnnotationColorDefaults>(readAnnotationColorDefaults);
  const annotationColorDefaultsRef = useRef(annotationColorDefaults);
  const [annotationColorMap, setAnnotationColorMap] = useState<Record<string, string>>(readAnnotationColorMap);
  const annotationColorMapRef = useRef(annotationColorMap);
  const [recentSelection, setRecentSelection] = useState<{
    anchor: AnchorV1;
    text: string;
    left: number;
    top: number;
  } | null>(null);
  const [selectionUi, setSelectionUi] = useState<SelectionUiState | null>(null);
  const [notePopover, setNotePopover] = useState<NotePopoverState | null>(null);
  const [noteText, setNoteText] = useState("");
  const [coach, setCoach] = useState<CoachState | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<"coach" | "annotations">("coach");
  const [lookupPop, setLookupPop] = useState<LookupState | null>(null);
  const [eyeCare, setEyeCare] = useState<boolean>(readEyeCare);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [savedWordTerms, setSavedWordTerms] = useState<string[]>([]);
  const [savedSentenceKeys, setSavedSentenceKeys] = useState<string[]>([]);
  const [savingWord, setSavingWord] = useState<string | null>(null);
  const [savingSentence, setSavingSentence] = useState<string | null>(null);
  const [translationOn, setTranslationOn] = useState(false);
  const [trMode, setTrMode] = useState<TranslationMode>("original");
  const [trPhase, setTrPhase] = useState<TranslationPhase>("idle");
  const [trPlan, setTrPlan] = useState<LayoutTranslationPlan | null>(null);
  const [trPages, setTrPages] = useState<LayoutRunPage[] | null>(null);
  const [trBackgrounds, setTrBackgrounds] = useState<Record<number, TrBackground>>({});
  const [trProgress, setTrProgress] = useState<TrProgress | null>(null);
  const [trSelectedPages, setTrSelectedPages] = useState<number[]>([]);
  const [trModel, setTrModel] = useState("");
  const [trError, setTrError] = useState<string | null>(null);
  const [trMessage, setTrMessage] = useState<string | null>(null);
  const [translationMarks, setTranslationMarks] = useState<TranslationMark[]>([]);
  const [trSelection, setTrSelection] = useState<TrSelection | null>(null);
  const [trNoteOpen, setTrNoteOpen] = useState(false);
  const [trNoteText, setTrNoteText] = useState("");
  const [trBusy, setTrBusy] = useState(false);
  const [showTranslationReminder, setShowTranslationReminder] = useState(false);
  const [showDisableConfirm, setShowDisableConfirm] = useState(false);

  useEffect(() => {
    trSelectionRef.current = trSelection;
    contextMenuRef.current = contextMenu;
  }, [trSelection, contextMenu]);

  // ---- annotation drawing --------------------------------------------------

  function drawAnnotations() {
    const contexts = pageContextsRef.current;
    for (const ctx of contexts.values()) {
      const overlay = ctx.pageEl.querySelector<HTMLElement>(".anchor-overlay");
      if (overlay) overlay.replaceChildren();
    }
    for (const rec of annotationsRef.current) {
      const anchor = rec.anchorJson;
      if (!anchor) continue;
      const ctx = contexts.get(anchor.page_index);
      if (!ctx) continue;
      const overlay = ctx.pageEl.querySelector<HTMLElement>(".anchor-overlay");
      if (!overlay) continue;
      const style = annotationStyleOf(rec);
      const color = annotationColorFor(rec, annotationColorDefaultsRef.current, annotationColorMapRef.current);
      const stale =
        anchor.document_sha256 !== doc.sha256 ||
        anchor.pdfjs_version !== "6.5.438" ||
        anchor.extractor_version !== TEXT_LAYER_VERSION;
      const segment = anchor.segments?.[0];
      if (!segment) continue;
      for (const rect of segment.rects ?? []) {
        const el = document.createElement("div");
        el.className = `annotation-rect annotation-${style}${stale ? " is-stale" : ""}${
          activeAnchorRef.current === rec.id ? " is-active" : ""
        }`;
        el.style.left = `${rect.x * 100}%`;
        el.style.top = `${rect.y * 100}%`;
        el.style.width = `${rect.w * 100}%`;
        el.style.height = `${rect.h * 100}%`;
        el.dataset.annotationId = rec.id;
        el.dataset.style = style;
        if (color) el.dataset.annotationColor = color;
        el.title = style === "note" && rec.note ? rec.note : rec.quote || anchor.quote;
        overlay.appendChild(el);
      }
    }
  }

  function applyAnnotations(next: AnchorRecord[]) {
    annotationsRef.current = next;
    setAnnotations(next);
    drawAnnotations();
    setStatus(`共 ${pdfRef.current?.numPages ?? doc.pageCount} 页 · ${next.length} 处标注`);
  }

  // ---- pdf rendering / zoom ------------------------------------------------

  async function renderPages(pdf: PDFDocumentProxy, zoomValue: number) {
    const token = ++renderTokenRef.current;
    busyRef.current = true;
    const viewer = viewerRef.current;
    if (!viewer) {
      if (token === renderTokenRef.current) busyRef.current = false;
      return;
    }
    const scroller = scrollRef.current;
    const prevRatio =
      scroller && scroller.scrollHeight > scroller.clientHeight
        ? scroller.scrollTop / (scroller.scrollHeight - scroller.clientHeight)
        : 0;
    viewer.replaceChildren();
    viewer.style.zoom = "1";
    pageContextsRef.current.clear();
    try {
      const total = pdf.numPages;
      for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
        if (token !== renderTokenRef.current) return;
        const page = await pdf.getPage(pageNumber);
        if (token !== renderTokenRef.current) return;
        const scale = BASE_SCALE * zoomValue;
        const viewport = page.getViewport({ scale });
        const baseViewport = page.getViewport({ scale: 1 });
        if (pageNumber === 1) baseWidthRef.current = baseViewport.width * BASE_SCALE;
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
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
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
        await page.render({ canvas, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined }).promise;
        if (token !== renderTokenRef.current) return;
        const textContent = await page.getTextContent({ disableNormalization: true });
        if (token !== renderTokenRef.current) return;
        const textLayer = new TextLayer({ textContentSource: textContent, container: textLayerEl, viewport });
        await textLayer.render();
        if (token !== renderTokenRef.current) return;
        const itemStrs: string[] = textLayer.textContentItemsStr;
        const divs: HTMLElement[] = textLayer.textDivs;
        const textItems = itemStrs.map((itemStr, index) => ({ itemIndex: index, str: itemStr }));
        divs.forEach((div, index) => {
          if (index < textItems.length) div.dataset.textItemIndex = String(index);
        });
        const ctx: CapturePageContext = {
          pageEl,
          pageIndex: pageNumber,
          textLayerEl,
          textItems,
          baseViewport: { width: baseViewport.width, height: baseViewport.height, rotation: Math.trunc(baseViewport.rotation) },
          extractorVersion: TEXT_LAYER_VERSION,
        };
        pageContextsRef.current.set(pageNumber, ctx);
      }
      if (token !== renderTokenRef.current) return;
      drawAnnotations();
      if (scroller) {
        scroller.scrollTop = prevRatio * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      }
      if (zoomValue === zoomRef.current) {
        if (viewerRef.current) viewerRef.current.style.zoom = "1";
        renderedZoomRef.current = zoomValue;
        if (restoreScrollPendingRef.current) {
          restoreScrollPendingRef.current = false;
          window.setTimeout(() => {
            if (token === renderTokenRef.current) restoreScrollPosition();
          }, 0);
        }
      }
      setStatus(`共 ${total} 页 · ${annotationsRef.current.length} 处标注`);
    } finally {
      if (token === renderTokenRef.current) busyRef.current = false;
    }
  }

  function scheduleZoomRender() {
    if (zoomTimerRef.current !== null) window.clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = window.setTimeout(() => {
      zoomTimerRef.current = null;
      const pdf = pdfRef.current;
      if (!pdf) return;
      void renderPages(pdf, zoomRef.current).catch((reason) => setError(errText(reason)));
    }, 160);
  }

  function chooseZoom(nextZoom: number, fit = false) {
    if (!pdfRef.current) return;
    autoFitRef.current = fit;
    setAutoFit(fit);
    const target = Math.min(2, Math.max(0.4, nextZoom));
    const prevRendered = renderedZoomRef.current;
    zoomRef.current = target;
    setZoom(target);
    const viewer = viewerRef.current;
    if (viewer) viewer.style.zoom = String(target / Math.max(0.01, prevRendered));
    scheduleZoomRender();
  }

  function fitToWidth() {
    const pdf = pdfRef.current;
    const scroller = scrollRef.current;
    if (!pdf || !scroller) return;
    if (baseWidthRef.current <= 0) return;
    if (scroller.clientWidth === 0) return;
    const style = window.getComputedStyle(scroller);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const available = Math.max(240, scroller.clientWidth - padX - 2);
    let next = Math.floor((available / baseWidthRef.current) * 100) / 100;
    next = Math.min(1, Math.max(0.4, next));
    if (Math.abs(next - zoomRef.current) < 0.005) {
      autoFitRef.current = true;
      setAutoFit(true);
      return;
    }
    chooseZoom(next, true);
  }

  function zoomBy(direction: 1 | -1) {
    const current = zoomRef.current;
    let next: number | null = null;
    if (direction > 0) {
      for (const step of ZOOM_STEPS) {
        if (step > current + 0.02) {
          next = step;
          break;
        }
      }
    } else {
      for (let index = ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
        if (ZOOM_STEPS[index] < current - 0.02) {
          next = ZOOM_STEPS[index];
          break;
        }
      }
    }
    if (next === null) return;
    chooseZoom(next, false);
  }

  // ---- scroll memory -------------------------------------------------------

  function saveScrollPosition() {
    try {
      const scroller = scrollRef.current;
      const viewer = viewerRef.current;
      if (!scroller || !viewer || scroller.clientHeight === 0) return;
      const pages = Array.from(viewer.querySelectorAll<HTMLElement>(".pdf-page"));
      if (pages.length === 0) return;
      const top = scroller.getBoundingClientRect().top + 48;
      let chosen = pages[0];
      for (const page of pages) {
        if (page.getBoundingClientRect().top <= top) chosen = page;
        else break;
      }
      const rect = chosen.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (top - rect.top) / Math.max(1, rect.height)));
      localStorage.setItem(
        `rr.v06.readPos.${doc.id}`,
        JSON.stringify({ page: Number(chosen.dataset.page) || 1, ratio }),
      );
    } catch {
      /* scroll memory is best-effort */
    }
  }

  function restoreScrollPosition() {
    try {
      const raw = localStorage.getItem(`rr.v06.readPos.${doc.id}`);
      if (!raw) return;
      const saved = JSON.parse(raw) as { page?: number; ratio?: number };
      const scroller = scrollRef.current;
      const viewer = viewerRef.current;
      if (!scroller || !viewer) return;
      const el = viewer.querySelector<HTMLElement>(`.pdf-page[data-page="${saved.page ?? 1}"]`);
      if (!el) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const target = scroller.scrollTop + (elRect.top - scrollerRect.top) + (saved.ratio ?? 0) * elRect.height - 48;
      scroller.scrollTop = Math.max(0, target);
    } catch {
      /* ignore corrupt scroll memory */
    }
  }

  function handlePdfScroll() {
    if (contextMenuRef.current) setContextMenu(null);
    if (trSelectionRef.current) setTrSelection(null);
    if (selectionKeyRef.current) clearSelectionUi();
    if (saveScrollTimerRef.current !== null) window.clearTimeout(saveScrollTimerRef.current);
    saveScrollTimerRef.current = window.setTimeout(() => {
      saveScrollTimerRef.current = null;
      saveScrollPosition();
    }, 260);
  }

  // ---- load / effects ------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      trRunRef.current += 1;
      coachReqRef.current += 1;
      lookupReqRef.current += 1;
      coachKeyRef.current = null;
      pendingAnchorRef.current = null;
      annotationsRef.current = [];
      setAnnotations([]);
      setTranslationMarks([]);
      setTranslationOn(false);
      setTrMode("original");
      setTrPhase("idle");
      setTrPlan(null);
      setTrPages(null);
      setTrBackgrounds({});
      setTrError(null);
      setTrMessage(null);
      setTrProgress(null);
      setTrSelection(null);
      setTrNoteOpen(false);
      setTrNoteText("");
      setShowTranslationReminder(false);
      setShowDisableConfirm(false);
      setPanelOpen(false);
      setPanelTab("coach");
      setLookupPop(null);
      setContextMenu(null);
      setCoach(null);
      selectionKeyRef.current = null;
      setSelectionUi(null);
      setRecentSelection(null);
      setNotePopover(null);
      setNoteText("");
      setTrSelectedPages([]);
      setTrModel("");
      setSavedWordTerms([]);
      setSavedSentenceKeys([]);
      setSavingWord(null);
      setSavingSentence(null);
      setAnnotationBusy(false);
      setTrBusy(false);
      setFlash(null);
      setStatus("正在加载文档…");
      setError(null);
      setAutoFit(true);
      autoFitRef.current = true;
      zoomRef.current = 1;
      renderedZoomRef.current = 1;
      baseWidthRef.current = 0;
      restoreScrollPendingRef.current = false;
      setZoom(1);
      pageContextsRef.current.clear();
      if (zoomTimerRef.current !== null) {
        window.clearTimeout(zoomTimerRef.current);
        zoomTimerRef.current = null;
      }
      if (saveScrollTimerRef.current !== null) {
        window.clearTimeout(saveScrollTimerRef.current);
        saveScrollTimerRef.current = null;
      }
      try {
        const raw = await invoke<number[] | ArrayBuffer>("read_document_pdf", { documentId: doc.id });
        if (cancelled) return;
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
        const task = getDocument({ data: bytes, ...PDF_SECURITY_OPTIONS });
        loadingTaskRef.current = task;
        const pdf = await task.promise;
        if (cancelled) {
          try {
            void task.destroy();
          } catch {
            /* ignore */
          }
          return;
        }
        pdfRef.current = pdf;
        try {
          const list = await invoke<AnchorRecord[]>("list_anchors", { documentId: doc.id });
          if (!cancelled) {
            const next = Array.isArray(list) ? list : [];
            annotationsRef.current = next;
            setAnnotations(next);
          }
        } catch {
          /* annotations are optional */
        }
        try {
          const marks = await invoke<TranslationMark[]>("list_translation_marks_cmd", { documentId: doc.id });
          if (!cancelled) setTranslationMarks(Array.isArray(marks) ? marks : []);
        } catch {
          /* translation marks are optional */
        }
        try {
          const [wordBook, sentenceBook] = await Promise.all([
            invoke<WordBookEntry[]>("list_word_book_cmd"),
            invoke<SentenceBookEntry[]>("list_sentence_book_cmd"),
          ]);
          if (!cancelled) {
            const words = Array.isArray(wordBook) ? wordBook : [];
            setSavedWordTerms(words.map((entry) => (entry.term ?? "").toLowerCase()).filter(Boolean));
            const entries = Array.isArray(sentenceBook) ? sentenceBook : [];
            const keys: string[] = [];
            for (const entry of entries) {
              const type = (entry.entryType ?? "").toLowerCase();
              if (type === "structure") keys.push(`structure|${entry.originalText ?? ""}`);
              if (type === "expression") keys.push(`expression|${entry.originalText ?? ""}`);
            }
            setSavedSentenceKeys(keys);
          }
        } catch {
          /* books are optional on first run */
        }
        try {
          const providers = await invoke<Array<{ role?: string; model?: string }>>("list_providers");
          if (!cancelled) {
            const chat = Array.isArray(providers) ? providers.find((item) => item.role === "chat") : undefined;
            setTrModel(typeof chat?.model === "string" ? chat.model : "");
          }
        } catch {
          /* model name is only used for the translation estimate */
        }
        if (cancelled) return;
        await renderPages(pdf, zoomRef.current);
        if (cancelled) return;
        fitToWidth();
        restoreScrollPendingRef.current = true;
        window.setTimeout(() => {
          if (!cancelled && restoreScrollPendingRef.current) {
            restoreScrollPendingRef.current = false;
            restoreScrollPosition();
          }
        }, 520);
      } catch (reason) {
        if (cancelled) return;
        setError(errText(reason));
        setStatus("文档未能加载");
      }
    })();
    return () => {
      cancelled = true;
      try {
        saveScrollPosition();
      } catch {
        /* ignore */
      }
      renderTokenRef.current += 1;
      trRunRef.current += 1;
      if (zoomTimerRef.current !== null) {
        window.clearTimeout(zoomTimerRef.current);
        zoomTimerRef.current = null;
      }
      if (saveScrollTimerRef.current !== null) {
        window.clearTimeout(saveScrollTimerRef.current);
        saveScrollTimerRef.current = null;
      }
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      try {
        loadingTaskRef.current?.destroy();
      } catch {
        /* ignore */
      }
      loadingTaskRef.current = null;
      pdfRef.current = null;
    };
  }, [doc.id, loadNonce]);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 4500);
    return () => window.clearTimeout(timer);
  }, [flash]);

  useEffect(() => {
    function handleResize() {
      if (!autoFitRef.current) return;
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        if (translationOn && trMode === "translation") return;
        fitToWidth();
      }, 160);
    }
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
  }, [translationOn, trMode]);

  useEffect(() => {
    if (!autoFitRef.current) return;
    if (translationOn && trMode === "translation") return;
    const timer = window.setTimeout(() => {
      fitToWidth();
    }, 230);
    return () => window.clearTimeout(timer);
  }, [panelOpen, translationOn, trMode]);

  useEffect(() => {
    if (!contextMenu) return;
    function handleDown(event: MouseEvent) {
      const target = event.target as Element | null;
      if (target?.closest("#reader-context-menu")) return;
      setContextMenu(null);
    }
    document.addEventListener("mousedown", handleDown);
    return () => document.removeEventListener("mousedown", handleDown);
  }, [contextMenu]);

  useEffect(() => {
    if (!lookupPop) return;
    function handleDown(event: MouseEvent) {
      const target = event.target as Element | null;
      if (target?.closest("#word-lookup-pop")) return;
      lookupReqRef.current += 1;
      setLookupPop(null);
    }
    document.addEventListener("mousedown", handleDown);
    return () => document.removeEventListener("mousedown", handleDown);
  }, [lookupPop]);

  // The selection toolbar and the note popover close on any outside press;
  // presses inside either control (and the buttons' own mousedown guard) keep
  // both the text selection and the toolbar alive.
  useEffect(() => {
    if (!selectionUi && !notePopover) return;
    function handleDown(event: MouseEvent) {
      const target = event.target as Element | null;
      if (target?.closest("#selection-toolbar, #note-popover, #annotation-toolbar")) return;
      if (notePopover) {
        setNotePopover(null);
        setNoteText("");
        return;
      }
      if (selectionUi) clearSelectionUi();
    }
    document.addEventListener("mousedown", handleDown);
    return () => document.removeEventListener("mousedown", handleDown);
  }, [selectionUi, notePopover]);

  // Keyboard: Esc closes transient UI, Ctrl/Cmd +/−/0 zoom.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (contextMenuRef.current) {
          setContextMenu(null);
          return;
        }
        if (lookupPop) {
          lookupReqRef.current += 1;
          setLookupPop(null);
          return;
        }
        if (trSelectionRef.current) {
          setTrSelection(null);
          setTrNoteOpen(false);
          setTrNoteText("");
          return;
        }
        if (notePopover) {
          setNotePopover(null);
          setNoteText("");
          return;
        }
        if (selectionUi) {
          clearSelectionUi();
          return;
        }
        if (showTranslationReminder) {
          setShowTranslationReminder(false);
          return;
        }
        if (showDisableConfirm) {
          setShowDisableConfirm(false);
          return;
        }
        if (trPhase === "pages") {
          closeTranslationDialog();
          return;
        }
        if (trPhase === "planning" || trPhase === "running" || trPhase === "error" || trPhase === "unsupported") {
          cancelTranslation();
          return;
        }
        if (panelOpen) setPanelOpen(false);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !isTypingTarget(event.target)) {
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          zoomBy(1);
        } else if (event.key === "-") {
          event.preventDefault();
          zoomBy(-1);
        } else if (event.key === "0") {
          event.preventDefault();
          chooseZoom(1, false);
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  // ---- annotations ---------------------------------------------------------

  function clearSelectionUi() {
    selectionKeyRef.current = null;
    setSelectionUi(null);
    setNotePopover(null);
    setNoteText("");
  }

  function toggleAnnotationStyle(style: "underline" | "highlight") {
    if (annotationBusy) return;
    const ui = selectionUi;
    const anchor = ui?.anchor ?? recentSelection?.anchor ?? null;
    if (!anchor) {
      setFlash({ kind: "info", text: "这处标注暂时无法保存，请重新划选。" });
      return;
    }
    const existing = annotationsRef.current.find(
      (rec) => sameAnchor(rec, anchor) && annotationStyleOf(rec) === style,
    );
    setAnnotationBusy(true);
    void (async () => {
      try {
        if (existing) {
          await invoke<boolean>("delete_anchor", { id: existing.id });
          if (activeAnchorRef.current === existing.id) activeAnchorRef.current = null;
          applyAnnotations(annotationsRef.current.filter((rec) => rec.id !== existing.id));
          setFlash({ kind: "success", text: style === "underline" ? "已取消下划线" : "已取消高亮" });
        } else {
          const saved = await invoke<AnchorRecord>("save_annotation_cmd", {
            documentId: doc.id,
            anchor,
            kind: "highlight",
            note: null,
            guessText: null,
            style,
          });
          const nextMap = { ...annotationColorMapRef.current, [saved.id]: annotationColorDefaultsRef.current[style] };
          annotationColorMapRef.current = nextMap;
          setAnnotationColorMap(nextMap);
          try {
            localStorage.setItem(ANNOTATION_COLOR_MAP_KEY, JSON.stringify(nextMap));
          } catch {
            /* storage may be unavailable; the annotation itself is saved in the backend */
          }
          applyAnnotations([...annotationsRef.current, saved]);
          setFlash({ kind: "success", text: style === "underline" ? "已添加下划线" : "已添加高亮" });
        }
      } catch (reason) {
        setFlash({ kind: "error", text: `标注没有保存：${errText(reason)}` });
      } finally {
        setAnnotationBusy(false);
      }
    })();
  }

  function chooseAnnotationColor(style: "underline" | "highlight", colorId: string) {
    if (!hasAnnotationColor(style, colorId)) return;
    const anchor = selectionUi?.anchor ?? recentSelection?.anchor ?? null;
    const existing = anchor
      ? annotationsRef.current.find((rec) => sameAnchor(rec, anchor) && annotationStyleOf(rec) === style)
      : null;
    const noun = style === "underline" ? "下划线" : "高亮";
    if (existing) {
      const nextMap = { ...annotationColorMapRef.current, [existing.id]: colorId };
      annotationColorMapRef.current = nextMap;
      setAnnotationColorMap(nextMap);
      try {
        localStorage.setItem(ANNOTATION_COLOR_MAP_KEY, JSON.stringify(nextMap));
      } catch {
        /* best effort persistence */
      }
      drawAnnotations();
      setFlash({ kind: "success", text: `已更改${noun}颜色` });
      return;
    }
    const nextDefaults = { ...annotationColorDefaultsRef.current, [style]: colorId };
    annotationColorDefaultsRef.current = nextDefaults;
    setAnnotationColorDefaults(nextDefaults);
    try {
      localStorage.setItem(ANNOTATION_COLOR_KEY, JSON.stringify(nextDefaults));
    } catch {
      /* best effort persistence */
    }
    setFlash({ kind: "info", text: `已设为默认${noun}颜色` });
  }

  function openNotePopover() {
    const ui = selectionUi;
    const anchor = ui?.anchor ?? recentSelection?.anchor ?? null;
    if (!anchor) {
      setFlash({ kind: "info", text: "这处标注暂时无法保存，请重新划选。" });
      return;
    }
    const existing = annotationsRef.current.find(
      (rec) => sameAnchor(rec, anchor) && annotationStyleOf(rec) === "note",
    );
    setNoteText(existing?.note ?? "");
    const baseLeft = ui?.left ?? recentSelection?.left ?? 24;
    const baseTop = ui?.top ?? recentSelection?.top ?? 96;
    setNotePopover({
      key: ui?.key ?? `recent|${doc.id}|${anchor.page_index}`,
      anchor,
      existingId: existing?.id ?? null,
      left: Math.min(baseLeft, Math.max(8, window.innerWidth - 328)),
      top: Math.min(Math.max(12, baseTop + 42), Math.max(12, window.innerHeight - 240)),
    });
  }

  async function saveNoteFromPopover() {
    if (!notePopover || annotationBusy) return;
    const text = noteText.trim();
    if (!text) {
      setFlash({ kind: "info", text: "请先写下一点笔记。" });
      return;
    }
    const current = notePopover;
    setAnnotationBusy(true);
    try {
      if (current.existingId) {
        const updated = await invoke<AnchorRecord>("update_annotation_note_cmd", {
          id: current.existingId,
          note: text,
        });
        applyAnnotations(annotationsRef.current.map((rec) => (rec.id === current.existingId ? updated : rec)));
      } else {
        const saved = await invoke<AnchorRecord>("save_annotation_cmd", {
          documentId: doc.id,
          anchor: current.anchor,
          kind: "note",
          note: text,
          guessText: null,
          style: "note",
        });
        applyAnnotations([...annotationsRef.current, saved]);
      }
      setNotePopover(null);
      setNoteText("");
      setFlash({ kind: "success", text: "已保存想法" });
    } catch (reason) {
      setFlash({ kind: "error", text: `笔记没有保存：${errText(reason)}` });
    } finally {
      setAnnotationBusy(false);
    }
  }

  async function deleteNoteFromPopover() {
    if (!notePopover?.existingId || annotationBusy) return;
    const id = notePopover.existingId;
    setAnnotationBusy(true);
    try {
      await invoke<boolean>("delete_anchor", { id });
      if (activeAnchorRef.current === id) activeAnchorRef.current = null;
      applyAnnotations(annotationsRef.current.filter((rec) => rec.id !== id));
      setNotePopover(null);
      setNoteText("");
      setFlash({ kind: "success", text: "已删除笔记" });
    } catch (reason) {
      setFlash({ kind: "error", text: `删除笔记失败：${errText(reason)}` });
    } finally {
      setAnnotationBusy(false);
    }
  }

  async function deleteAnnotation(id: string) {
    try {
      await invoke<boolean>("delete_anchor", { id });
      const next = annotationsRef.current.filter((rec) => rec.id !== id);
      if (activeAnchorRef.current === id) activeAnchorRef.current = null;
      applyAnnotations(next);
      setFlash({ kind: "success", text: "已删除标注" });
    } catch (reason) {
      setFlash({ kind: "error", text: `删除标注失败：${errText(reason)}` });
    }
  }

  async function deleteTranslationMark(id: string) {
    try {
      await invoke<boolean>("delete_translation_mark_cmd", { id });
      setTranslationMarks((prev) => prev.filter((mark) => mark.id !== id));
      setFlash({ kind: "success", text: "已删除译文标注" });
    } catch (reason) {
      setFlash({ kind: "error", text: `删除译文标注失败：${errText(reason)}` });
    }
  }

  function jumpToPage(page: number) {
    if (!page) return;
    if (translationOn && trMode === "translation") setTrMode("original");
    window.setTimeout(() => {
      const pageEl = viewerRef.current?.querySelector<HTMLElement>(`.pdf-page[data-page="${page}"]`);
      if (pageEl) pageEl.scrollIntoView({ block: "start", behavior: "smooth" });
    }, 80);
  }

  function jumpToAnnotation(rec: AnchorRecord) {
    activeAnchorRef.current = rec.id;
    drawAnnotations();
    jumpToPage(rec.anchorJson?.page_index ?? 1);
  }

  function jumpToTranslationMark(mark: TranslationMark) {
    if (!translationOn) {
      setFlash({ kind: "info", text: "开启全文翻译后可查看译文标注。" });
      return;
    }
    if (trMode !== "translation") setTrMode("translation");
    window.setTimeout(() => {
      const nodes = Array.from(document.querySelectorAll<HTMLElement>("#translation-doc [data-tr-block-id]"));
      const node = nodes.find((candidate) => candidate.dataset.trBlockId === mark.blockId);
      if (node) node.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 120);
  }

  // ---- coach ---------------------------------------------------------------

  function buildNeighborContext(selection: Selection, text: string): string {
    try {
      const anchorNode = selection.anchorNode;
      const anchorEl = anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement;
      const pageEl = anchorEl?.closest<HTMLElement>(".pdf-page");
      const page = pageEl?.dataset.page ? Number(pageEl.dataset.page) : null;
      if (!page) return "";
      const ctx = pageContextsRef.current.get(page);
      if (!ctx) return "";
      const joined = ctx.textItems
        .map((item) => item.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (!joined) return "";
      const probe = text.replace(/\s+/g, " ").slice(0, 60);
      const index = probe ? joined.indexOf(probe) : -1;
      if (index >= 0) {
        return joined.slice(Math.max(0, index - 380), Math.min(joined.length, index + probe.length + 380)).slice(0, 900);
      }
      return joined.slice(0, 600);
    } catch {
      return "";
    }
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
          prev && prev.key === key ? { ...prev, wordsStatus: "error", wordsError: message, words: [] } : prev,
        );
        return;
      }
      const words = parseWords(response?.words);
      const entry = coachCacheRef.current.get(key) ?? {};
      entry.words = { words };
      coachCacheRef.current.set(key, entry);
      setCoach((prev) =>
        prev && prev.key === key ? { ...prev, wordsStatus: "ready", words, wordsError: null } : prev,
      );
    } catch (reason) {
      if (token !== coachReqRef.current) return;
      const message = coachErrorMessage(reason);
      setCoach((prev) =>
        prev && prev.key === key ? { ...prev, wordsStatus: "error", wordsError: message, words: [] } : prev,
      );
    }
  }

  async function callSentence(text: string, key: string, token: number, neighbor: string) {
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
        prev && prev.key === key ? { ...prev, sentenceStatus: "ready", sentence, sentenceError: null } : prev,
      );
    } catch (reason) {
      if (token !== coachReqRef.current) return;
      const message = coachErrorMessage(reason);
      setCoach((prev) =>
        prev && prev.key === key ? { ...prev, sentenceStatus: "error", sentenceError: message } : prev,
      );
    }
  }

  function startCoach(text: string, neighbor: string, pageIndex: number) {
    const key = `${doc.id}|${text}`;
    const cached = coachCacheRef.current.get(key);
    const token = ++coachReqRef.current;
    coachKeyRef.current = key;
    pendingAnchorRef.current = null;
    const wantAll = coachMode === "all";
    setCoach({
      key,
      text,
      neighbor,
      pageIndex,
      wordsStatus: cached?.words ? "ready" : "loading",
      words: cached?.words?.words ?? [],
      wordsError: null,
      sentenceStatus: cached?.sentence ? "ready" : wantAll ? "loading" : "idle",
      sentence: cached?.sentence ?? null,
      sentenceError: null,
    });
    if (!cached?.words) void callWords(text, key, token, neighbor);
    if (wantAll && !cached?.sentence) void callSentence(text, key, token, neighbor);
  }

  function retryWords() {
    if (!coach || coach.wordsStatus === "loading") return;
    if (coachMode === "all") {
      startCoach(coach.text, coach.neighbor, coach.pageIndex);
      return;
    }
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
    if (!text) return;
    if (coachMode === "all") {
      startCoach(text, neighbor, coach.pageIndex);
      return;
    }
    const token = ++coachReqRef.current;
    setCoach((prev) =>
      prev && prev.key === key ? { ...prev, sentenceStatus: "loading", sentenceError: null } : prev,
    );
    await callSentence(text, key, token, neighbor);
  }

  async function handleSelection() {
    const initial = window.getSelection();
    if (!initial || initial.isCollapsed || initial.rangeCount === 0) return;
    const initialNode = initial.anchorNode;
    if (!initialNode || !viewerRef.current?.contains(initialNode)) return;
    await new Promise((resolve) => window.setTimeout(resolve, 20));
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString().replace(/\u00a0/g, " ").trim();
    if (!text) return;
    if (text.length > MAX_SELECTION_CHARS) {
      clearSelectionUi();
      setFlash({ kind: "info", text: "选中的内容有点长，请选一句或一小段。" });
      return;
    }
    let neighbor = "";
    try {
      neighbor = buildNeighborContext(selection, text);
    } catch {
      neighbor = "";
    }
    const key = `${doc.id}|${text}`;
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const toolbarWidth = 236;
    const left = Math.min(
      Math.max(8, rect.left + rect.width / 2 - toolbarWidth / 2),
      Math.max(8, window.innerWidth - toolbarWidth - 8),
    );
    const top = rect.top - 52 >= 64 ? rect.top - 52 : Math.min(rect.bottom + 12, window.innerHeight - 62);
    selectionKeyRef.current = key;
    setSelectionUi({ key, text, pageIndex: 1, anchor: null, anchorStatus: "pending", left, top });
    setNotePopover(null);
    setNoteText("");
    setContextMenu(null);
    setPanelOpen(true);
    setPanelTab("coach");
    startCoach(text, neighbor, 1);
    try {
      const anchor = await captureAnchorFromSelection({
        documentId: doc.id,
        documentSha256: doc.sha256,
        pages: Array.from(pageContextsRef.current.values()),
      });
      if (selectionKeyRef.current !== key) return;
      pendingAnchorRef.current = { key, anchor };
      setRecentSelection({ anchor, text, left, top });
      setSelectionUi((prev) =>
        prev && prev.key === key ? { ...prev, anchor, anchorStatus: "ready", pageIndex: anchor.page_index } : prev,
      );
      setCoach((prev) => (prev && prev.key === key ? { ...prev, pageIndex: anchor.page_index } : prev));
    } catch {
      if (selectionKeyRef.current === key) {
        pendingAnchorRef.current = null;
        setSelectionUi((prev) => (prev && prev.key === key ? { ...prev, anchorStatus: "failed" } : prev));
      }
    }
  }

  async function saveWordItem(word: WordItem) {
    if (!coach || savingWord) return;
    const term = word.term.trim();
    if (!term) return;
    if (savedWordTerms.includes(term.toLowerCase())) return;
    setSavingWord(term);
    try {
      await invoke("save_word_cmd", {
        term,
        meaning: word.meaning,
        exampleText: coach.text,
        documentId: doc.id,
        sourceTitle: doc.title || doc.sourceFilename,
        pageIndex: coach.pageIndex,
      });
      setSavedWordTerms((prev) => (prev.includes(term.toLowerCase()) ? prev : [...prev, term.toLowerCase()]));
      setFlash({ kind: "success", text: "已收藏到词汇本" });
    } catch (reason) {
      setFlash({ kind: "error", text: `收藏失败：${errText(reason)}` });
    } finally {
      setSavingWord(null);
    }
  }

  async function saveStructurePart(part: StructurePart) {
    if (!coach || savingSentence) return;
    const key = `structure|${part.text}`;
    if (savedSentenceKeys.includes(key)) return;
    setSavingSentence(key);
    try {
      await invoke("save_sentence_cmd", {
        entryType: "structure",
        originalText: part.text,
        partLabel: part.part || null,
        note: part.note || null,
        meaning: part.note || null,
        sentenceText: coach.text,
        writingLabel: null,
        tags: coach.sentence?.tags ?? [],
        documentId: doc.id,
        sourceTitle: doc.title || doc.sourceFilename,
        pageIndex: coach.pageIndex,
      });
      setSavedSentenceKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
      setFlash({ kind: "success", text: "已收藏到句式本" });
    } catch (reason) {
      setFlash({ kind: "error", text: `收藏失败：${errText(reason)}` });
    } finally {
      setSavingSentence(null);
    }
  }

  async function saveExpression() {
    if (!coach || !coach.sentence || savingSentence) return;
    const key = `expression|${coach.text}`;
    if (savedSentenceKeys.includes(key)) return;
    setSavingSentence(key);
    try {
      await invoke("save_sentence_cmd", {
        entryType: "expression",
        originalText: coach.text,
        partLabel: null,
        note: null,
        meaning: coach.sentence.meaning || null,
        sentenceText: coach.text,
        writingLabel: coach.sentence.writing.label || null,
        tags: coach.sentence.tags,
        documentId: doc.id,
        sourceTitle: doc.title || doc.sourceFilename,
        pageIndex: coach.pageIndex,
      });
      setSavedSentenceKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
      setFlash({ kind: "success", text: "已收藏到句式本" });
    } catch (reason) {
      setFlash({ kind: "error", text: `收藏失败：${errText(reason)}` });
    } finally {
      setSavingSentence(null);
    }
  }

  // ---- word lookup inside the panel ---------------------------------------

  async function startLookup(word: string, x: number, y: number) {
    const token = ++lookupReqRef.current;
    const context = (coach?.text ?? word).slice(0, 1800);
    setLookupPop({
      key: `lookup-${token}`,
      word,
      context,
      status: "loading",
      term: "",
      meaning: "",
      error: null,
      x,
      y,
    });
    try {
      const response = await invoke<WordLookupRaw>("lookup_word_cmd", {
        request: { requestId: newLookupRequestId(), word, context },
      });
      if (token !== lookupReqRef.current) return;
      if (!response || response.ok === false || response.error) {
        const message = str(response?.error?.message) || "没能查到这个词，请稍后再试。";
        setLookupPop((prev) =>
          prev && prev.key === `lookup-${token}` ? { ...prev, status: "error", error: message } : prev,
        );
        return;
      }
      const result = asRecord(response.word);
      const term = str(result?.term).trim() || word;
      const meaning = str(result?.meaning).trim();
      if (!meaning) {
        setLookupPop((prev) =>
          prev && prev.key === `lookup-${token}`
            ? { ...prev, status: "error", error: "这次没有查到释义，请再试一次。" }
            : prev,
        );
        return;
      }
      setLookupPop((prev) =>
        prev && prev.key === `lookup-${token}` ? { ...prev, status: "ready", term, meaning, error: null } : prev,
      );
    } catch (reason) {
      if (token !== lookupReqRef.current) return;
      setLookupPop((prev) =>
        prev && prev.key === `lookup-${token}`
          ? { ...prev, status: "error", error: coachErrorMessage(reason) }
          : prev,
      );
    }
  }

  function handlePanelMouseUp(event: ReactMouseEvent<HTMLElement>) {
    if (event.button !== 0) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const anchorNode = selection.anchorNode;
    const anchorEl = anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement;
    if (!anchorEl || !anchorEl.closest("#reader-panel")) return;
    if (anchorEl.closest("input, textarea, select, #word-lookup-pop")) return;
    const word = selection.toString().replace(/\s+/g, " ").trim();
    if (word.length < 1 || word.length > 80) return;
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const x = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 312));
    let y = rect.bottom + 8;
    if (y + 176 > window.innerHeight) y = Math.max(8, rect.top - 176);
    void startLookup(word, x, y);
  }

  // ---- translation (layout v0.8) -------------------------------------------

  async function refreshTranslationMarks() {
    try {
      const list = await invoke<TranslationMark[]>("list_translation_marks_cmd", { documentId: doc.id });
      setTranslationMarks(Array.isArray(list) ? list : []);
    } catch {
      /* marks are optional */
    }
  }

  function trPlanPages(plan: LayoutTranslationPlan | null): LayoutPlanPage[] {
    if (!plan || !Array.isArray(plan.pages)) return [];
    return plan.pages
      .filter((row) => row && typeof row.pageIndex === "number")
      .slice()
      .sort((a, b) => a.pageIndex - b.pageIndex);
  }

  function eligibleLayoutPages(plan: LayoutTranslationPlan | null): number[] {
    return trPlanPages(plan)
      .filter((row) => row.layoutOk)
      .map((row) => row.pageIndex);
  }

  function bodyLayoutPages(plan: LayoutTranslationPlan | null): number[] {
    return trPlanPages(plan)
      .filter((row) => row.layoutOk && !row.isReference)
      .map((row) => row.pageIndex);
  }

  async function planTranslation(): Promise<LayoutTranslationPlan | null> {
    const token = ++trRunRef.current;
    setTrError(null);
    setTrMessage(null);
    setTrPhase("planning");
    try {
      const plan = await invoke<LayoutTranslationPlan>("layout_translation_plan_cmd", {
        request: {
          requestId: newTranslationRequestId(),
          documentId: doc.id,
          targetLanguage: TARGET_LANGUAGE,
        },
      });
      if (token !== trRunRef.current) return null;
      if (!plan) throw new Error("翻译服务没有返回结果");
      const rows = trPlanPages(plan);
      if (rows.length === 0) {
        setTrPlan(null);
        setTrPhase("unsupported");
        setTrMessage("这本 PDF 暂时没有可翻译的页面（可能是扫描版或没有文字层）。可以继续阅读原文。");
        return null;
      }
      if (!rows.some((row) => row.layoutOk)) {
        setTrPlan(plan);
        setTrPhase("unsupported");
        setTrMessage("没有可以识别版式的页面，暂时无法翻译。可以继续阅读原文。");
        return null;
      }
      setTrPlan(plan);
      return plan;
    } catch (reason) {
      if (token !== trRunRef.current) return null;
      setTrPhase("error");
      setTrError(`翻译准备失败：${errText(reason)}`);
      return null;
    }
  }

  async function openTranslationDialog() {
    const plan = await planTranslation();
    if (!plan) return;
    if (eligibleLayoutPages(plan).length === 0) {
      setTrPhase("unsupported");
      setTrMessage("这本 PDF 没有可勾选的页面。可以继续阅读原文。");
      return;
    }
    setTrSelectedPages([]);
    setTrPhase("pages");
  }

  function toggleTrPage(page: number, checked: boolean) {
    setTrSelectedPages((prev) => {
      if (checked) return Array.from(new Set([...prev, page])).sort((a, b) => a - b);
      return prev.filter((item) => item !== page);
    });
  }

  function selectAllTrPages() {
    setTrSelectedPages(eligibleLayoutPages(trPlan));
  }

  function selectBodyTrPages() {
    setTrSelectedPages(bodyLayoutPages(trPlan));
  }

  function clearTrPageSelection() {
    setTrSelectedPages([]);
  }

  function closeTranslationDialog() {
    if (trPhase === "running") return;
    trRunRef.current += 1;
    setTrError(null);
    setTrProgress(null);
    setTrPhase((trPages?.length ?? 0) > 0 ? "done" : "idle");
  }

  function mergeLayoutPages(base: LayoutRunPage[] | null, next: LayoutRunPage[]): LayoutRunPage[] {
    const map = new Map<number, LayoutRunPage>();
    for (const page of base ?? []) map.set(page.pageIndex, page);
    for (const page of next) map.set(page.pageIndex, page);
    return Array.from(map.values()).sort((a, b) => a.pageIndex - b.pageIndex);
  }

  async function paintTranslationBackgrounds(pageIndexes: number[]) {
    const pdf = pdfRef.current;
    if (!pdf) return;
    const next: Record<number, TrBackground> = {};
    for (const pageIndex of pageIndexes) {
      try {
        const page = await pdf.getPage(pageIndex + 1);
        const viewport = page.getViewport({ scale: 1.4 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        await page.render({ canvas, viewport }).promise;
        next[pageIndex] = { url: canvas.toDataURL("image/jpeg", 0.86), width: viewport.width, height: viewport.height };
      } catch {
        /* the paper-coloured fallback still keeps the translated text readable */
      }
    }
    setTrBackgrounds((prev) => ({ ...prev, ...next }));
  }

  async function runSelectedTranslation() {
    if (trPhase === "running") return;
    const planRows = trPlanPages(trPlan);
    const eligible = new Set<number>(planRows.filter((row) => row.layoutOk).map((row) => row.pageIndex));
    const selected = Array.from(new Set(trSelectedPages))
      .filter((page) => eligible.has(page))
      .sort((a, b) => a - b);
    if (selected.length === 0) return;
    const token = ++trRunRef.current;
    setTrError(null);
    setTrMessage(null);
    setPanelOpen(false);
    setLookupPop(null);
    setTrSelection(null);
    setTrNoteOpen(false);
    setTrNoteText("");
    setTrPhase("running");
    setTrProgress({ done: 0, total: selected.length, page: selected[0] });
    try {
      await paintTranslationBackgrounds(selected);
      if (token !== trRunRef.current) return;
      const completed: LayoutRunPage[] = [];
      let done = 0;
      for (const pageIndex of selected) {
        if (token !== trRunRef.current) return;
        setTrProgress({ done, total: selected.length, page: pageIndex });
        const outcome = await invoke<LayoutTranslationRun>("layout_translation_run_cmd", {
          request: {
            requestId: newTranslationRequestId(),
            documentId: doc.id,
            targetLanguage: TARGET_LANGUAGE,
            pages: [pageIndex],
          },
        });
        if (token !== trRunRef.current) return;
        if (!outcome) throw new Error("翻译服务没有返回结果");
        if (outcome.status && outcome.status !== "success" && outcome.status !== "partial") {
          throw new Error(outcome.message || "翻译服务暂时不可用，请稍后再试");
        }
        const got = Array.isArray(outcome.pages)
          ? outcome.pages.filter((row) => row && typeof row.pageIndex === "number")
          : [];
        const row = got.find((item) => item.pageIndex === pageIndex) ?? got[0];
        if (row) completed.push(row);
        done += 1;
        setTrProgress({ done, total: selected.length, page: pageIndex });
      }
      if (token !== trRunRef.current) return;
      setTrPages((prev) => mergeLayoutPages(prev, completed));
      setTranslationOn(true);
      setTrMode("translation");
      setTrPhase("done");
      setTrProgress(null);
      setTrMessage(`已翻译 ${selected.length} 页。`);
      void refreshTranslationMarks();
    } catch (reason) {
      if (token !== trRunRef.current) return;
      setTrPhase("error");
      setTrProgress(null);
      setTrError(`翻译中断：${errText(reason)}`);
    }
  }

  function beginTranslationFlow() {
    setShowTranslationReminder(false);
    setTrSelection(null);
    setTrNoteOpen(false);
    setTrNoteText("");
    setPanelOpen(false);
    setLookupPop(null);
    clearSelectionUi();
    void openTranslationDialog();
  }

  function exitTranslation() {
    trRunRef.current += 1;
    setTranslationOn(false);
    setTrMode("original");
    setTrSelection(null);
    setTrNoteOpen(false);
    setTrNoteText("");
    setTrProgress(null);
    setTrPhase((trPages?.length ?? 0) > 0 ? "done" : "idle");
    window.setTimeout(() => {
      if (autoFitRef.current) fitToWidth();
    }, 60);
  }

  function cancelTranslation() {
    trRunRef.current += 1;
    setShowDisableConfirm(false);
    setShowTranslationReminder(false);
    setTranslationOn(false);
    setTrMode("original");
    setTrPhase("idle");
    setTrPlan(null);
    setTrError(null);
    setTrMessage(null);
    setTrProgress(null);
    setTrSelection(null);
    setTrNoteOpen(false);
    setTrNoteText("");
    setTrSelectedPages([]);
    window.setTimeout(() => {
      if (autoFitRef.current) fitToWidth();
    }, 60);
  }

  function handleTranslateClick() {
    if (translationOn) {
      exitTranslation();
      return;
    }
    if ((trPages?.length ?? 0) > 0) {
      setTranslationOn(true);
      setTrMode("translation");
      setTrPhase("done");
      setPanelOpen(false);
      setLookupPop(null);
      setTrSelection(null);
      setTrNoteOpen(false);
      setTrNoteText("");
      return;
    }
    setShowTranslationReminder(true);
  }

  function handleTrScroll() {
    if (trSelectionRef.current) setTrSelection(null);
  }

  // Shrink translated text to fit its OCR box, then allow growth back when the
  // viewport widens. Re-runs whenever the translated pages or backgrounds change.
  useEffect(() => {
    if (!translationOn || trPhase !== "done") return;
    const root = document.getElementById("translation-doc");
    if (!root) return;
    let frame = 0;
    const fit = () => {
      frame = 0;
      const blocks = root.querySelectorAll<HTMLElement>(".v8-tr-block");
      blocks.forEach((block) => {
        const text = block.querySelector<HTMLElement>(".v8-tr-text");
        if (!text) return;
        let size = 16;
        text.style.fontSize = `${size}px`;
        let guard = 0;
        while (text.scrollHeight > block.clientHeight + 1 && size > 7 && guard < 30) {
          size -= 0.5;
          text.style.fontSize = `${size}px`;
          guard += 1;
        }
      });
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(fit);
    };
    schedule();
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("resize", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [translationOn, trPhase, trPages, trBackgrounds]);

  function offsetInBlock(blockEl: HTMLElement, node: Node, offset: number): number {
    try {
      const range = document.createRange();
      range.selectNodeContents(blockEl);
      range.setEnd(node, offset);
      return Array.from(range.toString()).length;
    } catch {
      return 0;
    }
  }

  function handleTranslationMouseUp(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    const startEl = (startNode instanceof Element ? startNode : startNode.parentElement)?.closest<HTMLElement>(
      "[data-tr-block-id]",
    );
    const endEl = (endNode instanceof Element ? endNode : endNode.parentElement)?.closest<HTMLElement>(
      "[data-tr-block-id]",
    );
    if (!startEl || !endEl || startEl !== endEl) {
      setTrSelection(null);
      return;
    }
    const blockId = startEl.dataset.trBlockId;
    if (!blockId) return;
    const item = translatedItems.find((candidate) => candidate.block_id === blockId);
    if (!item || !item.translation_text) return;
    const chars = Array.from(item.translation_text);
    const display = inlineLatexToDisplay(item.translation_text);
    let displayStart = offsetInBlock(startEl, range.startContainer, range.startOffset);
    let displayEnd = offsetInBlock(startEl, range.endContainer, range.endOffset);
    if (displayStart > displayEnd) {
      const tmp = displayStart;
      displayStart = displayEnd;
      displayEnd = tmp;
    }
    displayStart = Math.max(0, Math.min(display.startMap.length - 1, displayStart));
    displayEnd = Math.max(0, Math.min(display.endMap.length - 1, displayEnd));
    let start = display.startMap[displayStart];
    let end = display.endMap[displayEnd];
    start = Math.max(0, Math.min(chars.length, start));
    end = Math.max(0, Math.min(chars.length, end));
    while (start < end && /\s/.test(chars[start])) start += 1;
    while (end > start && /\s/.test(chars[end - 1])) end -= 1;
    if (end <= start) return;
    const quote = chars.slice(start, end).join("");
    const rect = range.getBoundingClientRect();
    let left = Math.min(Math.max(8, rect.left + rect.width / 2 - 140), Math.max(8, window.innerWidth - 300));
    let top = rect.bottom + 8;
    if (top + 54 > window.innerHeight) top = Math.max(8, rect.top - 54);
    setTrNoteOpen(false);
    setTrNoteText("");
    setTrSelection({
      blockId,
      pageIndex: item.page_index,
      quote,
      startOffset: start,
      endOffset: end,
      left,
      top,
    });
  }

  async function saveTrMark(kind: "underline" | "highlight" | "note") {
    if (!trSelection || trBusy) return;
    if (kind === "note" && !trNoteText.trim()) return;
    setTrBusy(true);
    try {
      await invoke("save_translation_mark_cmd", {
        documentId: doc.id,
        blockId: trSelection.blockId,
        pageIndex: trSelection.pageIndex,
        quote: trSelection.quote,
        startOffset: trSelection.startOffset,
        endOffset: trSelection.endOffset,
        kind,
        note: kind === "note" ? trNoteText.trim() : null,
      });
      await refreshTranslationMarks();
      setTrSelection(null);
      setTrNoteOpen(false);
      setTrNoteText("");
      window.getSelection()?.removeAllRanges();
      setFlash({
        kind: "success",
        text: kind === "note" ? "已添加译文笔记" : kind === "underline" ? "已添加译文下划线" : "已添加译文高亮",
      });
    } catch (reason) {
      setFlash({ kind: "error", text: `译文标注没有保存：${errText(reason)}` });
    } finally {
      setTrBusy(false);
    }
  }

  // ---- misc handlers -------------------------------------------------------

  function toggleEyeCare() {
    setEyeCare((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(EYE_CARE_KEY, next ? "1" : "0");
      } catch {
        /* session-only when storage is unavailable */
      }
      return next;
    });
  }

  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    if (!text) return;
    const node = selection?.anchorNode;
    if (!node || !viewerRef.current?.contains(node)) return;
    event.preventDefault();
    setContextMenu({
      x: Math.min(event.clientX, Math.max(8, window.innerWidth - 176)),
      y: Math.min(event.clientY, Math.max(8, window.innerHeight - 104)),
      text,
    });
  }

  function copyContextText() {
    if (!contextMenu) return;
    const text = contextMenu.text;
    setContextMenu(null);
    void copyPlain(text).then((ok) => {
      setFlash(
        ok
          ? { kind: "success", text: "已复制" }
          : { kind: "error", text: "复制失败，请重新选择文字后再试。" },
      );
    });
  }

  function cancelContextSelection() {
    window.getSelection()?.removeAllRanges();
    setContextMenu(null);
  }

  function toggleAnnotationsPanel() {
    setLookupPop(null);
    if (panelOpen && panelTab === "annotations") {
      setPanelOpen(false);
      return;
    }
    setPanelOpen(true);
    setPanelTab("annotations");
  }

  // ---- derived values ------------------------------------------------------

  const selectionAnchor = selectionUi?.anchor ?? recentSelection?.anchor ?? null;
  const selectionStyleSaved = (style: "underline" | "highlight" | "note") =>
    Boolean(
      selectionAnchor && annotations.some((rec) => sameAnchor(rec, selectionAnchor) && annotationStyleOf(rec) === style),
    );
  const underlineSaved = selectionStyleSaved("underline");
  const highlightSaved = selectionStyleSaved("highlight");
  const noteSaved = selectionStyleSaved("note");
  const selectionAnnotated = Boolean(selectionAnchor && annotations.some((rec) => sameAnchor(rec, selectionAnchor)));
  const colorForStyle = (style: "underline" | "highlight"): string => {
    if (!selectionAnchor) return annotationColorDefaults[style];
    const rec = annotations.find((item) => sameAnchor(item, selectionAnchor) && annotationStyleOf(item) === style);
    const override = rec ? annotationColorMap[rec.id] : undefined;
    if (override && hasAnnotationColor(style, override)) return override;
    return annotationColorDefaults[style];
  };
  const underlineColorId = colorForStyle("underline");
  const highlightColorId = colorForStyle("highlight");
  const wordsReady = coach?.wordsStatus === "ready";
  const sentenceReady = coach?.sentenceStatus === "ready";
  const sentenceLoading = coach?.sentenceStatus === "loading";
  const showSentenceButton = Boolean(coach) && !sentenceReady && coachMode === "step";
  const sentenceButtonLabel = sentenceLoading
    ? "正在解析整句…"
    : coach && coach.words.length > 0
      ? "还不理解？看整句解析"
      : "看这句话的解析";
  const expressionKey = coach ? `expression|${coach.text}` : "";
  const expressionSaved = Boolean(coach && savedSentenceKeys.includes(expressionKey));
  const totalAnnotations = annotations.length + translationMarks.length;
  const panelShowingAnnotations = panelOpen && panelTab === "annotations";

  const translatedItems = useMemo<TranslationViewItem[]>(() => {
    const pages = trPages ?? [];
    const items: TranslationViewItem[] = [];
    for (const page of pages) {
      const blocks = Array.isArray(page.blocks) ? page.blocks : [];
      blocks.forEach((block, index) => {
        if (!block.translation) return;
        items.push({
          block_id: block.blockId,
          page_index: page.pageNumber,
          order_index: index,
          kind: block.kind,
          original_text: block.sourceText ?? "",
          translation_text: block.translation,
          status: "translated",
        });
      });
    }
    return items;
  }, [trPages]);

  const marksByBlock = useMemo(() => {
    const map = new Map<string, TranslationMark[]>();
    for (const mark of translationMarks) {
      if (!mark.blockId) continue;
      const list = map.get(mark.blockId);
      if (list) list.push(mark);
      else map.set(mark.blockId, [mark]);
    }
    return map;
  }, [translationMarks]);

  const translatedPageCount = trPages?.length ?? 0;
  let translationStatusText = "";
  if (trPhase === "planning") translationStatusText = "正在准备翻译…";
  else if (trPhase === "pages") translationStatusText = "请选择要翻译的页面";
  else if (trPhase === "running" && trProgress)
    translationStatusText = `正在翻译第 ${Math.min(trProgress.total, trProgress.done + 1)} / ${trProgress.total} 页…`;
  else if (trPhase === "error") translationStatusText = "翻译中断";
  else if (trPhase === "unsupported") translationStatusText = "暂无可翻译的正文";
  else if (trPhase === "done" && translatedPageCount > 0)
    translationStatusText = `已翻译 ${translatedPageCount} 页 · 共 ${translatedItems.length} 块`;
  else if (translationOn) translationStatusText = translatedPageCount > 0 ? `已翻译 ${translatedPageCount} 页` : "已开启翻译";

  // ---- translation page dialog values (layout plan, 0-based pageIndex) -----
  const trDialogRows = trPlanPages(trPlan);
  const trSelectedRows = trDialogRows.filter((row) => trSelectedPages.includes(row.pageIndex));
  const trSelectedPagesCount = trSelectedRows.filter((row) => row.layoutOk).length;
  const trSkippedReferenceCount = trDialogRows.filter(
    (row) => row.layoutOk && row.isReference && !trSelectedPages.includes(row.pageIndex),
  ).length;
  const trLayoutFailedCount = trDialogRows.filter((row) => !row.layoutOk).length;
  const trDialogStats = trSelectedRows.reduce(
    (acc, row) => ({
      chars: acc.chars + Number(row.charCount ?? 0),
      input: acc.input + Number(row.estimatedInputTokens ?? 0),
      output: acc.output + Number(row.estimatedOutputTokens ?? 0),
      newBlocks: acc.newBlocks + Number(row.newBlocks ?? 0),
      cachedBlocks: acc.cachedBlocks + Number(row.cachedBlocks ?? 0),
    }),
    { chars: 0, input: 0, output: 0, newBlocks: 0, cachedBlocks: 0 },
  );
  const trPrice = translationPriceFor(trModel);
  const trPeakCost = (trDialogStats.input * trPrice.peakIn + trDialogStats.output * trPrice.peakOut) / 1_000_000;
  const trOffCost = (trDialogStats.input * trPrice.offIn + trDialogStats.output * trPrice.offOut) / 1_000_000;
  const trCanStart = trSelectedPagesCount > 0 && trPhase !== "running" && trPhase !== "planning";


  return (
    <div
      className={`v5-root v5-reader-root v6-reader-root${eyeCare ? " is-eye-care" : ""}`}
      data-view="reader"
      data-translation-mode={translationOn ? trMode : "off"}
      ref={rootRef}
    >
      <header className="v5-reader-topbar v6-reader-topbar">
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
        <div className="v5-reader-tools v6-reader-tools" role="group" aria-label="阅读工具">
          <div className="v5-zoom" role="group" aria-label="页面缩放">
            <button
              id="reader-zoom-out"
              type="button"
              className="v5-zoom-button"
              aria-label="缩小"
              title="缩小"
              disabled={zoom <= 0.41}
              onClick={() => zoomBy(-1)}
            >
              <Icon name="minus" size={14} />
            </button>
            <button
              id="reader-zoom-value"
              type="button"
              className="v5-zoom-value"
              aria-label={`当前缩放 ${zoomLabel(zoom)}，点击恢复 100%`}
              title="恢复 100%"
              onClick={() => chooseZoom(1, false)}
            >
              {zoomLabel(zoom)}
            </button>
            <button
              id="reader-zoom-in"
              type="button"
              className="v5-zoom-button"
              aria-label="放大"
              title="放大"
              disabled={zoom >= 1.99}
              onClick={() => zoomBy(1)}
            >
              <Icon name="plus" size={14} />
            </button>
          </div>
          <button
            id="reader-zoom-fit"
            type="button"
            className="v5-zoom-fit"
            aria-label="适应宽度"
            title="适应宽度"
            aria-pressed={autoFit}
            onClick={() => fitToWidth()}
          >
            <Icon name="fit" size={16} />
          </button>
          <span className="v6-toolbar-sep" aria-hidden="true" />
          <button
            id="reader-eye-care"
            type="button"
            className="v5-zoom-fit v6-tool-toggle"
            aria-label="护眼模式"
            title={eyeCare ? "退出护眼模式" : "护眼模式"}
            aria-pressed={eyeCare}
            onClick={toggleEyeCare}
          >
            <Icon name={eyeCare ? "eye-off" : "eye"} size={17} />
          </button>
          <button
            id="reader-translate-button"
            type="button"
            className="v5-zoom-fit v6-tool-toggle"
            aria-label="全文翻译"
            title="全文翻译"
            aria-pressed={translationOn}
            onClick={handleTranslateClick}
          >
            <Icon name="languages" size={17} />
          </button>
          <button
            id="reader-annotations-button"
            type="button"
            className="v5-zoom-fit v6-tool-toggle"
            aria-label="标注"
            title="标注"
            aria-expanded={panelShowingAnnotations}
            onClick={toggleAnnotationsPanel}
          >
            <Icon name="highlighter" size={17} />
            <span id="reader-notes-count" className="v6-tool-count" aria-hidden="true">
              {totalAnnotations}
            </span>
          </button>
        </div>
      </header>

      <div
        id="annotation-toolbar"
        className="v6-annotation-bar"
        role="toolbar"
        aria-label="标注工具栏"
        data-has-selection={selectionAnchor ? "true" : "false"}
      >
        <div className="v6-annotation-bar-main">
          <span className="v6-annotation-bar-label">标注</span>
          <div className="v6-annotation-bar-group" role="group" aria-label="下划线">
            <button
              id="annot-underline"
              type="button"
              className={`v6-annot-button${underlineSaved ? " is-active" : ""}`}
              aria-label="下划线"
              aria-pressed={underlineSaved}
              title={underlineSaved ? "取消下划线" : "添加下划线"}
              disabled={!selectionAnchor || annotationBusy}
              onClick={() => toggleAnnotationStyle("underline")}
            >
              <Icon name="underline" size={15} />
              <span>下划线</span>
            </button>
            <div className="v6-ann-swatches" role="group" aria-label="下划线颜色">
              {UNDERLINE_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`v6-ann-swatch${underlineColorId === c.id ? " is-active" : ""}`}
                  data-ann-style="underline"
                  data-ann-color={c.id}
                  aria-label={`下划线颜色：${c.label}`}
                  title={`下划线颜色：${c.label}`}
                  aria-pressed={underlineColorId === c.id}
                  style={{ backgroundColor: c.value }}
                  onClick={() => chooseAnnotationColor("underline", c.id)}
                />
              ))}
            </div>
          </div>
          <span className="v6-annotation-bar-sep" aria-hidden="true" />
          <div className="v6-annotation-bar-group" role="group" aria-label="高亮">
            <button
              id="annot-highlight"
              type="button"
              className={`v6-annot-button${highlightSaved ? " is-active" : ""}`}
              aria-label="高亮"
              aria-pressed={highlightSaved}
              title={highlightSaved ? "取消高亮" : "添加高亮"}
              disabled={!selectionAnchor || annotationBusy}
              onClick={() => toggleAnnotationStyle("highlight")}
            >
              <Icon name="highlighter" size={15} />
              <span>高亮</span>
            </button>
            <div className="v6-ann-swatches" role="group" aria-label="高亮颜色">
              {HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`v6-ann-swatch${highlightColorId === c.id ? " is-active" : ""}`}
                  data-ann-style="highlight"
                  data-ann-color={c.id}
                  aria-label={`高亮颜色：${c.label}`}
                  title={`高亮颜色：${c.label}`}
                  aria-pressed={highlightColorId === c.id}
                  style={{ backgroundColor: c.value }}
                  onClick={() => chooseAnnotationColor("highlight", c.id)}
                />
              ))}
            </div>
          </div>
          <span className="v6-annotation-bar-sep" aria-hidden="true" />
          <button
            id="annot-note"
            type="button"
            className={`v6-annot-button${noteSaved ? " is-active" : ""}`}
            aria-label="想法"
            aria-pressed={noteSaved}
            title={noteSaved ? "编辑想法" : "写下想法"}
            disabled={!selectionAnchor || annotationBusy}
            onClick={openNotePopover}
          >
            <Icon name="note" size={15} />
            <span>想法</span>
          </button>
        </div>
        <span id="annotation-toolbar-hint" className="v6-annotation-bar-hint">
          {selectionAnchor ? "对当前/最近选区生效" : "在 PDF 中划选文字后可用"}
        </span>
      </div>

      {translationOn ? (
        <div id="translation-bar" className="v6-translation-bar" data-translation-active="true">
          <div className="v6-tr-bar-info">
            <span className="v6-tr-bar-label">译文</span>
            <span id="translation-status" className="v6-tr-status" role="status">
              {translationStatusText}
            </span>
          </div>
          <div className="v6-tr-bar-actions">
            <button
              id="translation-range-button"
              type="button"
              className="v6-link-button"
              onClick={() => void openTranslationDialog()}
            >
              选择页
            </button>
            <button id="tr-exit-button" type="button" className="v6-link-button v6-tr-off" onClick={exitTranslation}>
              切回原文
            </button>
          </div>
        </div>
      ) : null}

      <div className={`v6-reader-body${panelOpen ? " has-panel" : ""}`}>
        <main className="v5-reader-main v6-reader-main">
          {error ? (
            <div className="v5-reader-error v6-reader-error" role="alert">
              <span className="v6-reader-error-mark" aria-hidden="true">
                <Icon name="alert" size={24} />
              </span>
              <h2>文档没能打开</h2>
              <p>{error}</p>
              <div className="v6-reader-error-actions">
                <button id="reader-retry" type="button" className="v5-primary-button" onClick={() => setLoadNonce((n) => n + 1)}>
                  重试
                </button>
                <button type="button" className="v5-ghost-button" onClick={onBack}>
                  返回文献库
                </button>
              </div>
            </div>
          ) : (
            <div
              className={`v6-reading-area${translationOn && trPhase === "done" && trMode === "translation" ? " is-translation-only" : ""}`}
            >
              <div
                id="reader-scroll"
                className="v5-reader-scroll v6-pdf-scroll"
                ref={scrollRef}
                tabIndex={0}
                role="region"
                aria-label="PDF 正文"
                onScroll={handlePdfScroll}
              >
                <div
                  className="pdf-viewer v5-pdf-viewer v6-pdf-viewer"
                  ref={viewerRef}
                  onMouseUp={(event) => {
                    if (event.button === 0) void handleSelection();
                  }}
                  onContextMenu={handleContextMenu}
                />
              </div>
              {translationOn && trPhase === "done" ? (
                <div
                  id="translation-scroll"
                  className="v6-tr-scroll v8-layout-scroll"
                  ref={trScrollRef}
                  onScroll={handleTrScroll}
                >
                  <div id="translation-doc" className="v8-translation-doc" onMouseUp={handleTranslationMouseUp}>
                    <p className="v8-tr-keep-note" role="note">
                      图表与图片保留原文；图内文字未翻译。
                    </p>
                    {trPages && trPages.length > 0 ? (
                      trPages.map((page) => {
                        const bg = trBackgrounds[page.pageIndex];
                        if (page.layoutOk === false) {
                          return (
                            <section
                              key={page.pageIndex}
                              className="v8-tr-page v8-tr-page-failed"
                              data-tr-page={page.pageNumber}
                              data-tr-layout-ok="false"
                            >
                              <p className="v8-tr-failed-note" role="note">
                                第 {page.pageNumber} 页版式识别失败，已跳过，保留原文。
                              </p>
                            </section>
                          );
                        }
                        const blocks = Array.isArray(page.blocks) ? page.blocks : [];
                        return (
                          <section
                            key={page.pageIndex}
                            className="v8-tr-page"
                            data-tr-page={page.pageNumber}
                            data-tr-layout-ok="true"
                          >
                            <div
                              className="v8-tr-page-inner"
                              style={bg ? { aspectRatio: `${bg.width} / ${bg.height}` } : undefined}
                            >
                              {bg ? (
                                <img
                                  className="v8-tr-page-bg"
                                  src={bg.url}
                                  alt=""
                                  aria-hidden="true"
                                  draggable={false}
                                />
                              ) : null}
                              {blocks.map((block) => {
                                if (!block.translation || block.translatable === false) return null;
                                const x = Math.max(0, Math.min(1, Number(block.x) || 0));
                                const y = Math.max(0, Math.min(1, Number(block.y) || 0));
                                const w = Math.max(0.01, Math.min(1, Number(block.w) || 0));
                                const h = Math.max(0.01, Math.min(1, Number(block.h) || 0));
                                return (
                                  <div
                                    key={block.blockId}
                                    className={`v8-tr-block v8-tr-block-${block.kind === "title" ? "title" : "body"}`}
                                    data-tr-kind={block.kind ?? "text"}
                                    data-tr-block-id={block.blockId}
                                    style={{
                                      left: `${x * 100}%`,
                                      top: `${y * 100}%`,
                                      width: `${w * 100}%`,
                                      height: `${h * 100}%`,
                                    }}
                                  >
                                    <p className="v8-tr-text">
                                      {renderMarkedText(block.translation, marksByBlock.get(block.blockId) ?? [])}
                                    </p>
                                  </div>
                                );
                              })}
                            </div>
                          </section>
                        );
                      })
                    ) : (
                      <div className="v6-tr-empty" id="translation-empty">
                        还没有译文。点击「开始翻译」后将在这里显示。
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {!error && status === "正在加载文档…" ? (
            <div className="v5-reader-loading v6-reader-loading" role="status">
              <span className="v5-spinner" aria-hidden="true" />
              正在加载文档…
            </div>
          ) : null}

          {flash ? (
            <div
              id="reader-flash"
              className={`v5-reader-flash v6-reader-flash is-${flash.kind}`}
              role={flash.kind === "error" ? "alert" : "status"}
            >
              <Icon name={flash.kind === "error" ? "alert" : "check"} size={15} />
              <span>{flash.text}</span>
              <button
                type="button"
                className="v5-icon-button"
                aria-label="关闭提示"
                title="关闭提示"
                onClick={() => setFlash(null)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          ) : null}
        </main>

        {panelOpen ? (
          <aside
            id="reader-panel"
            className="v6-review-panel"
            aria-label="精读助手"
            onMouseUp={handlePanelMouseUp}
          >
            <header className="v6-panel-head">
              <div className="v6-panel-title-wrap">
                <span className="v6-panel-mark" aria-hidden="true">
                  <Icon name="sparkles" size={15} />
                </span>
                <h2 className="v6-panel-title">精读助手</h2>
              </div>
              <button
                id="reader-panel-close"
                type="button"
                className="v5-icon-button"
                aria-label="关闭精读助手"
                title="关闭精读助手（Esc）"
                onClick={() => {
                  setPanelOpen(false);
                  setLookupPop(null);
                }}
              >
                <Icon name="x" size={16} />
              </button>
            </header>
            <div className="v6-panel-tabs" role="tablist" aria-label="精读助手视图">
              <button
                id="reader-tab-coach"
                type="button"
                role="tab"
                aria-selected={panelTab === "coach"}
                aria-controls="reader-panel-coach"
                data-panel-tab="coach"
                className={`v6-panel-tab${panelTab === "coach" ? " is-active" : ""}`}
                onClick={() => {
                  setPanelTab("coach");
                  setLookupPop(null);
                }}
              >
                精读
              </button>
              <button
                id="reader-tab-annotations"
                type="button"
                role="tab"
                aria-selected={panelTab === "annotations"}
                aria-controls="reader-panel-annotations"
                data-panel-tab="annotations"
                className={`v6-panel-tab${panelTab === "annotations" ? " is-active" : ""}`}
                onClick={() => {
                  setPanelTab("annotations");
                  setLookupPop(null);
                }}
              >
                标注
                {totalAnnotations > 0 ? <span className="v6-panel-tab-count">{totalAnnotations}</span> : null}
              </button>
            </div>
            <div className="v6-panel-scroll">
              {panelTab === "coach" ? (
                <section
                  id="reader-panel-coach"
                  role="tabpanel"
                  aria-labelledby="reader-tab-coach"
                  className="v6-panel-pane"
                >
                  {!coach ? (
                    <div className="v6-panel-empty" id="coach-empty">
                      <span className="v6-panel-empty-mark" aria-hidden="true">
                        <Icon name="sparkles" size={22} />
                      </span>
                      <p>
                        选中 PDF 里的文字，
                        <br />
                        这里会给出难词和句意。
                      </p>
                    </div>
                  ) : (
                    <div className="v6-coach" data-coach-stage={sentenceReady ? "sentence" : "words"}>
                      <blockquote className="v5-coach-quote v6-coach-quote" lang="en" title={coach.text}>
                        {coach.text}
                      </blockquote>
                      {coach.wordsStatus === "loading" ? (
                        <div id="coach-loading" className="v6-coach-loading" role="status">
                          <span className="v6-dots" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                          正在理解你划的内容…
                        </div>
                      ) : null}

                      {coach.wordsStatus === "error" ? (
                        <div id="coach-error" className="v6-coach-error" role="alert">
                          <p>{coach.wordsError || "没能生成讲解，请稍后再试。"}</p>
                          <button
                            id="coach-retry"
                            type="button"
                            className="v5-ghost-button v5-small-button"
                            onClick={retryWords}
                          >
                            <Icon name="refresh" size={13} />
                            重试
                          </button>
                        </div>
                      ) : null}

                      {wordsReady && coach.words.length === 0 ? (
                        <p id="coach-no-words" className="v6-coach-none">
                          没有发现特别难的词，可以直接看整句解析
                        </p>
                      ) : null}

                      {wordsReady && coach.words.length > 0 ? (
                        <ul
                          id="coach-words"
                          className="v6-coach-words"
                          data-testid="coach-words"
                          aria-label="难词释义"
                        >
                          {coach.words.map((word, index) => {
                            const saved = savedWordTerms.includes(word.term.toLowerCase());
                            return (
                              <li
                                key={`${word.term}-${index}`}
                                className="v6-coach-word"
                                data-testid="coach-word"
                              >
                                <div className="v6-coach-word-main">
                                  <span className="v6-word-term">{word.term}</span>
                                  <span className="v6-word-meaning">{word.meaning}</span>
                                </div>
                                <button
                                  type="button"
                                  className={`v6-word-star${saved ? " is-saved" : ""}`}
                                  data-word-star={word.term}
                                  aria-label={saved ? `已收藏 ${word.term}` : `收藏词汇 ${word.term}`}
                                  title={saved ? "已收藏到词汇本" : "收藏到词汇本"}
                                  aria-pressed={saved}
                                  disabled={saved || savingWord === word.term}
                                  onClick={() => void saveWordItem(word)}
                                >
                                  <Icon name="star" size={15} />
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}

                      {showSentenceButton ? (
                        <div className="v6-coach-cta">
                          <button
                            id="coach-sentence-button"
                            type="button"
                            className="v5-primary-button v5-coach-primary v6-coach-primary"
                            disabled={coach.wordsStatus === "loading" || sentenceLoading}
                            onClick={() => void requestSentence()}
                          >
                            {sentenceButtonLabel}
                          </button>
                        </div>
                      ) : null}

                      {sentenceLoading ? (
                        <div id="coach-sentence-loading" className="v6-coach-sentence-loading" role="status">
                          <span className="v6-dots" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                          正在解析整句…
                        </div>
                      ) : null}

                      {coach.sentenceStatus === "error" ? (
                        <div id="coach-sentence-error" className="v6-coach-error" role="alert">
                          <p>{coach.sentenceError || "没能生成整句讲解，请稍后再试。"}</p>
                          <button
                            id="coach-sentence-retry"
                            type="button"
                            className="v5-ghost-button v5-small-button"
                            onClick={() => {
                              if (!coach) return;
                              if (coachMode === "all") void startCoach(coach.text, coach.neighbor, coach.pageIndex);
                              else void requestSentence();
                            }}
                          >
                            <Icon name="refresh" size={13} />
                            重试
                          </button>
                        </div>
                      ) : null}

                      {sentenceReady && coach.sentence ? (
                        <div id="coach-sentence" className="v6-coach-sentence" data-testid="coach-sentence">
                          {coach.sentence.translation || coach.sentence.meaning ? (
                            <section className="v6-coach-section" data-coach-section="meaning">
                              <h3 className="v6-coach-h3">句意</h3>
                              {coach.sentence.translation ? (
                                <div className="v8-sentence-translation" data-testid="coach-sentence-translation">
                                  <span className="v8-sentence-label">原句意思</span>
                                  <p className="v8-sentence-translation-text">
                                    {inlineLatexToReadable(coach.sentence.translation)}
                                  </p>
                                </div>
                              ) : null}
                              {coach.sentence.meaning ? (
                                <div className="v8-sentence-analysis">
                                  {coach.sentence.translation ? (
                                    <span className="v8-sentence-label">解析</span>
                                  ) : null}
                                  <p className="v6-coach-meaning">{coach.sentence.meaning}</p>
                                </div>
                              ) : null}
                            </section>
                          ) : null}

                          {coach.sentence.structure.length > 0 ? (
                            <section className="v6-coach-section" data-coach-section="structure">
                              <h3 className="v6-coach-h3">句式结构</h3>
                              <ul className="v6-structure-list">
                                {coach.sentence.structure.map((part, index) => {
                                  const key = `structure|${part.text}`;
                                  const saved = savedSentenceKeys.includes(key);
                                  return (
                                    <li
                                      key={`${part.part}-${index}`}
                                      className="v6-structure-item"
                                      data-testid="coach-part"
                                    >
                                      <div className="v6-structure-row">
                                        <span className="v6-structure-part">{part.part}</span>
                                        <span className="v6-structure-text" lang="en">
                                          {part.text}
                                        </span>
                                        <button
                                          type="button"
                                          className={`v6-word-star${saved ? " is-saved" : ""}`}
                                          data-part-star={index}
                                          aria-label={saved ? "已收藏句式" : "收藏句式"}
                                          title={saved ? "已收藏到句式本" : "收藏到句式本"}
                                          aria-pressed={saved}
                                          disabled={saved || savingSentence === key}
                                          onClick={() => void saveStructurePart(part)}
                                        >
                                          <Icon name="star" size={14} />
                                        </button>
                                      </div>
                                      {part.note ? <p className="v6-structure-note">{part.note}</p> : null}
                                    </li>
                                  );
                                })}
                              </ul>
                            </section>
                          ) : null}

                          {coach.sentence.writing.label ||
                          coach.sentence.writing.points.length > 0 ||
                          coach.sentence.tags.length > 0 ? (
                            <section className="v6-coach-section" data-coach-section="writing">
                              <div className="v6-writing-head">
                                <h3 className="v6-coach-h3">写作解析</h3>
                                <button
                                  type="button"
                                  className={`v6-expression-star${expressionSaved ? " is-saved" : ""}`}
                                  data-expression-star
                                  aria-label={expressionSaved ? "已收藏表达" : "收藏表达"}
                                  aria-pressed={expressionSaved}
                                  title={expressionSaved ? "已收藏到句式本" : "收藏到句式本"}
                                  disabled={expressionSaved || savingSentence === expressionKey}
                                  onClick={() => void saveExpression()}
                                >
                                  <Icon name="star" size={14} />
                                  <span>{expressionSaved ? "已收藏表达" : "收藏表达"}</span>
                                </button>
                              </div>
                              {coach.sentence.writing.label ? (
                                <p className="v6-writing-label">{coach.sentence.writing.label}</p>
                              ) : null}
                              {coach.sentence.writing.points.length > 0 ? (
                                <ul className="v6-writing-points">
                                  {coach.sentence.writing.points.map((point, index) => (
                                    <li key={index}>{point}</li>
                                  ))}
                                </ul>
                              ) : null}
                              {coach.sentence.tags.length > 0 ? (
                                <ul id="coach-tags" className="v6-coach-tags" aria-label="表达标签">
                                  {coach.sentence.tags.map((tag) => (
                                    <li key={tag} className="v6-coach-tag">
                                      #{tag}
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </section>
                          ) : null}

                          <p className="v6-coach-foot-hint">讲解由 AI 生成，仅供学习参考。</p>
                        </div>
                      ) : null}
                    </div>
                  )}
                </section>
              ) : (
                <section
                  id="reader-panel-annotations"
                  role="tabpanel"
                  aria-labelledby="reader-tab-annotations"
                  className="v6-panel-pane"
                >
                  {annotations.length === 0 && translationMarks.length === 0 ? (
                    <div className="v6-panel-empty" id="annotations-empty">
                      <span className="v6-panel-empty-mark" aria-hidden="true">
                        <Icon name="highlighter" size={22} />
                      </span>
                      <p>还没有标注。划词后可在右侧添加。</p>
                    </div>
                  ) : (
                    <ul className="v6-annotation-list" aria-label="标注列表">
                      {annotations.map((rec) => {
                        const style = annotationStyleOf(rec);
                        const styleLabel = style === "underline" ? "下划线" : style === "note" ? "笔记" : "高亮";
                        return (
                          <li
                            key={rec.id}
                            className="v6-annotation-row"
                            data-annotation-row={rec.id}
                            data-annotation-style={style}
                          >
                            <div className="v6-annotation-head">
                              <span className="v6-annotation-type">
                                <Icon
                                  name={style === "underline" ? "underline" : style === "note" ? "note" : "highlighter"}
                                  size={13}
                                />
                                {styleLabel}
                              </span>
                              <span className="v6-annotation-page">第 {rec.anchorJson?.page_index ?? 1} 页</span>
                              <button
                                type="button"
                                className="v5-icon-button v6-annotation-jump"
                                data-annotation-jump={rec.id}
                                aria-label="跳转到这处标注"
                                title="跳转到原文"
                                onClick={() => jumpToAnnotation(rec)}
                              >
                                <Icon name="arrow-right" size={14} />
                              </button>
                              <button
                                type="button"
                                className="v5-icon-button v6-annotation-delete"
                                data-annotation-delete={rec.id}
                                aria-label="删除这处标注"
                                title="删除"
                                onClick={() => void deleteAnnotation(rec.id)}
                              >
                                <Icon name="trash" size={14} />
                              </button>
                            </div>
                            <blockquote className="v6-annotation-quote" lang="en">
                              {rec.quote || rec.anchorJson?.quote}
                            </blockquote>
                            {rec.note ? <p className="v6-annotation-note">{rec.note}</p> : null}
                          </li>
                        );
                      })}
                      {translationMarks.map((mark) => {
                        const kindLabel = mark.kind === "underline" ? "下划线" : mark.kind === "note" ? "笔记" : "高亮";
                        return (
                          <li
                            key={mark.id}
                            className="v6-annotation-row is-translation"
                            data-translation-mark-row={mark.id}
                          >
                            <div className="v6-annotation-head">
                              <span className="v6-annotation-type">
                                <Icon name="languages" size={13} />
                                译文{kindLabel}
                              </span>
                              <span className="v6-annotation-page">第 {mark.pageIndex ?? 1} 页</span>
                              <button
                                type="button"
                                className="v5-icon-button v6-annotation-jump"
                                data-translation-mark-jump={mark.id}
                                aria-label="跳转到这处译文标注"
                                title="跳转到译文"
                                onClick={() => jumpToTranslationMark(mark)}
                              >
                                <Icon name="arrow-right" size={14} />
                              </button>
                              <button
                                type="button"
                                className="v5-icon-button v6-annotation-delete"
                                data-translation-mark-delete={mark.id}
                                aria-label="删除这处译文标注"
                                title="删除"
                                onClick={() => void deleteTranslationMark(mark.id)}
                              >
                                <Icon name="trash" size={14} />
                              </button>
                            </div>
                            <blockquote className="v6-annotation-quote" lang="zh-CN">
                              {inlineLatexToReadable(mark.quote ?? "")}
                            </blockquote>
                            {mark.note ? <p className="v6-annotation-note">{mark.note}</p> : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}
            </div>

            {lookupPop ? (
              <div
                id="word-lookup-pop"
                className="v6-lookup"
                role="dialog"
                aria-label="查词"
                style={{ left: lookupPop.x, top: lookupPop.y }}
              >
                <div className="v6-lookup-head">
                  <span className="v6-lookup-title">{lookupPop.word}</span>
                  <button
                    id="word-lookup-close"
                    type="button"
                    className="v6-lookup-close"
                    aria-label="关闭查词"
                    title="关闭"
                    onClick={() => {
                      lookupReqRef.current += 1;
                      setLookupPop(null);
                    }}
                  >
                    <Icon name="x" size={13} />
                  </button>
                </div>
                {lookupPop.status === "loading" ? (
                  <div id="word-lookup-loading" className="v6-lookup-loading" role="status">
                    <span className="v6-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    正在查这个词…
                  </div>
                ) : null}
                {lookupPop.status === "error" ? (
                  <div id="word-lookup-error" className="v6-lookup-error" role="alert">
                    <p>{lookupPop.error || "没能查到这个词，请稍后再试。"}</p>
                    <button
                      id="word-lookup-retry"
                      type="button"
                      className="v6-link-button"
                      onClick={() => void startLookup(lookupPop.word, lookupPop.x, lookupPop.y)}
                    >
                      重试
                    </button>
                  </div>
                ) : null}
                {lookupPop.status === "ready" ? (
                  <div id="word-lookup-result" className="v6-lookup-result">
                    {lookupPop.term.trim().toLowerCase() !== lookupPop.word.trim().toLowerCase() ? (
                      <p className="v6-lookup-term">{lookupPop.term}</p>
                    ) : null}
                    <p className="v6-lookup-meaning">{lookupPop.meaning}</p>
                  </div>
                ) : null}
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>

      {!error ? (
        <footer className="v5-reader-foot v6-reader-foot">
          <span className="v5-reader-foot-hint v6-reader-foot-hint">
            <Icon name="highlighter" size={13} />
            拖选文字，查看讲解
          </span>
          <span className="v5-reader-status v6-reader-status" role="status">
            {status}
          </span>
        </footer>
      ) : null}

      {contextMenu ? (
        <div
          id="reader-context-menu"
          className="v6-context-menu"
          role="menu"
          aria-label="选区操作"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button id="context-copy" type="button" role="menuitem" className="v6-context-item" onClick={() => void copyContextText()}>
            <Icon name="copy" size={14} />
            复制
          </button>
          <button
            id="context-cancel"
            type="button"
            role="menuitem"
            className="v6-context-item"
            onClick={cancelContextSelection}
          >
            <Icon name="x" size={14} />
            取消选择
          </button>
        </div>
      ) : null}

      {trSelection ? (
        <div
          id="translation-selection-toolbar"
          className="v6-tr-toolbar"
          role="toolbar"
          aria-label="译文标注"
          style={{ left: trSelection.left, top: trSelection.top }}
        >
          {trNoteOpen ? (
            <div className="v6-tr-note-box">
              <input
                id="translation-note-input"
                type="text"
                className="v6-tr-note-input"
                value={trNoteText}
                onChange={(event) => setTrNoteText(event.target.value)}
                placeholder="写下你的理解…"
                aria-label="译文笔记"
                autoFocus
              />
              <button
                id="translation-note-save"
                type="button"
                className="v6-small-primary"
                disabled={trBusy || trNoteText.trim().length === 0}
                onClick={() => void saveTrMark("note")}
              >
                保存
              </button>
              <button
                id="translation-note-cancel"
                type="button"
                className="v6-link-button"
                onClick={() => {
                  setTrNoteOpen(false);
                  setTrNoteText("");
                }}
              >
                取消
              </button>
            </div>
          ) : (
            <>
              <button
                id="tr-mark-underline"
                type="button"
                className="v6-tr-tool"
                aria-label="给译文加下划线"
                title="下划线"
                onClick={() => void saveTrMark("underline")}
              >
                <Icon name="underline" size={15} />
                下划线
              </button>
              <button
                id="tr-mark-highlight"
                type="button"
                className="v6-tr-tool"
                aria-label="给译文加高亮"
                title="高亮"
                onClick={() => void saveTrMark("highlight")}
              >
                <Icon name="highlighter" size={15} />
                高亮
              </button>
              <button
                id="tr-mark-note"
                type="button"
                className="v6-tr-tool"
                aria-label="给译文加笔记"
                title="笔记"
                onClick={() => {
                  setTrNoteOpen(true);
                  setTrNoteText("");
                }}
              >
                <Icon name="note" size={15} />
                笔记
              </button>
              <button
                id="translation-selection-close"
                type="button"
                className="v6-tr-toolbar-close"
                aria-label="关闭译文标注工具"
                title="关闭"
                onClick={() => setTrSelection(null)}
              >
                <Icon name="x" size={13} />
              </button>
            </>
          )}
        </div>
      ) : null}

      {selectionUi ? (
        <div
          id="selection-toolbar"
          className="v6-selection-toolbar"
          role="toolbar"
          aria-label="选区标注"
          data-selection-toolbar="true"
          data-selection-annotated={selectionAnnotated ? "true" : "false"}
          style={{ left: selectionUi.left, top: selectionUi.top }}
          onMouseDown={(event) => event.preventDefault()}
        >
          {selectionUi.anchorStatus === "failed" ? (
            <span className="v6-sel-hint">这处暂时无法添加标注</span>
          ) : (
            <>
              <button
                id="sel-underline"
                type="button"
                className={`v6-sel-button${underlineSaved ? " is-active" : ""}`}
                aria-label="下划线"
                title={underlineSaved ? "取消下划线" : "添加下划线"}
                aria-pressed={underlineSaved}
                disabled={annotationBusy || selectionUi.anchorStatus !== "ready"}
                onClick={() => toggleAnnotationStyle("underline")}
              >
                <Icon name="underline" size={15} />
                <span>下划线</span>
              </button>
              <button
                id="sel-highlight"
                type="button"
                className={`v6-sel-button${highlightSaved ? " is-active" : ""}`}
                aria-label="高亮"
                title={highlightSaved ? "取消高亮" : "添加高亮"}
                aria-pressed={highlightSaved}
                disabled={annotationBusy || selectionUi.anchorStatus !== "ready"}
                onClick={() => toggleAnnotationStyle("highlight")}
              >
                <Icon name="highlighter" size={15} />
                <span>高亮</span>
              </button>
              <button
                id="sel-note"
                type="button"
                className={`v6-sel-button${noteSaved ? " is-active" : ""}`}
                aria-label="想法"
                title={noteSaved ? "编辑想法" : "写下想法"}
                aria-pressed={noteSaved}
                disabled={annotationBusy || selectionUi.anchorStatus !== "ready"}
                onClick={openNotePopover}
              >
                <Icon name="note" size={15} />
                <span>想法</span>
              </button>
            </>
          )}
        </div>
      ) : null}

      {notePopover ? (
        <div
          id="note-popover"
          className="v6-note-popover"
          role="dialog"
          aria-label="写下想法"
          style={{ left: notePopover.left, top: notePopover.top }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <label className="v6-note-label" htmlFor="note-popover-input">
            写下这段文字给你的想法
          </label>
          <textarea
            id="note-popover-input"
            className="v6-note-input"
            value={noteText}
            onChange={(event) => setNoteText(event.target.value)}
            placeholder="用一两句话记下你的理解…"
            rows={3}
            autoFocus
          />
          <div className="v6-note-popover-actions">
            {notePopover.existingId ? (
              <button
                id="note-popover-delete"
                type="button"
                className="v6-link-button v6-note-delete"
                disabled={annotationBusy}
                onClick={() => void deleteNoteFromPopover()}
              >
                删除
              </button>
            ) : null}
            <span className="v6-note-spacer" />
            <button
              id="note-popover-cancel"
              type="button"
              className="v6-link-button"
              onClick={() => {
                setNotePopover(null);
                setNoteText("");
              }}
            >
              取消
            </button>
            <button
              id="note-popover-save"
              type="button"
              className="v6-small-primary"
              disabled={annotationBusy || noteText.trim().length === 0}
              onClick={() => void saveNoteFromPopover()}
            >
              {annotationBusy ? "正在保存…" : "保存"}
            </button>
          </div>
        </div>
      ) : null}

      {showTranslationReminder ? (
        <div
          className="v6-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowTranslationReminder(false);
          }}
        >
          <div
            id="translation-reminder-dialog"
            className="v6-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="translation-reminder-title"
            aria-describedby="translation-reminder-desc"
          >
            <div className="v6-modal-mark" aria-hidden="true">
              <Icon name="languages" size={20} />
            </div>
            <h2 id="translation-reminder-title" className="v6-modal-title">
              确定要全文翻译吗？
            </h2>
            <p id="translation-reminder-desc" className="v6-modal-text">
              可只选择需要翻译的页码，翻译完成后查看整页译文。
            </p>
            <div className="v6-modal-actions">
              <button
                id="translation-reminder-cancel"
                type="button"
                className="v5-ghost-button"
                onClick={() => setShowTranslationReminder(false)}
              >
                取消
              </button>
              <button
                id="translation-reminder-confirm"
                type="button"
                className="v5-primary-button"
                onClick={beginTranslationFlow}
              >
                选择页码
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {trPhase === "planning" ? (
        <div className="v6-modal-backdrop" role="presentation">
          <div
            id="translation-planning-dialog"
            className="v6-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="translation-planning-title"
          >
            <div className="v6-modal-mark" aria-hidden="true">
              <Icon name="languages" size={20} />
            </div>
            <h2 id="translation-planning-title" className="v6-modal-title">
              正在读取页码…
            </h2>
            <p className="v6-modal-text">请稍候，马上就可以选择要翻译的页面。</p>
          </div>
        </div>
      ) : null}

      {trPhase === "pages" && trPlan ? (
        <div
          className="v6-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeTranslationDialog();
          }}
        >
          <div
            id="translation-page-dialog"
            className="v6-modal v6-tr-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="translation-page-title"
          >
            <div className="v6-modal-mark" aria-hidden="true">
              <Icon name="languages" size={20} />
            </div>
            <h2 id="translation-page-title" className="v6-modal-title">
              选择要翻译的页面
            </h2>
            <p className="v6-modal-text">
              翻译会把所选页面的英文原文发送给 AI 服务，仅用于生成中文译文。不要翻译整篇论文，只选你需要的页码范围；带「参考文献」标记的页面通常不用翻译。
            </p>
            <div className="v6-tr-page-tools" role="group" aria-label="选择页面快捷操作">
              <button id="translation-select-body" type="button" className="v6-link-button" onClick={selectBodyTrPages}>
                只译正文（跳过参考文献）
              </button>
              <button id="translation-select-all" type="button" className="v6-link-button" onClick={selectAllTrPages}>
                全选
              </button>
              <button id="translation-clear" type="button" className="v6-link-button" onClick={clearTrPageSelection}>
                清空
              </button>
            </div>
            <div id="translation-page-list" className="v6-tr-page-list" role="group" aria-label="选择要翻译的页面">
              {trDialogRows.map((row) => {
                const page = row.pageIndex;
                const pageNumber = row.pageNumber;
                const eligible = row.layoutOk;
                const isReference = row.isReference;
                const checked = trSelectedPages.includes(page);
                return (
                  <label
                    key={page}
                    className={`v6-tr-page-row${isReference ? " is-reference" : ""}${!eligible ? " is-empty" : ""}`}
                    data-translation-page-row={pageNumber}
                    data-translation-page-index={page}
                    data-reference={isReference ? "true" : "false"}
                    data-layout-ok={eligible ? "true" : "false"}
                  >
                    <input
                      id={`translation-page-${pageNumber}`}
                      type="checkbox"
                      checked={checked}
                      disabled={!eligible}
                      onChange={(event) => toggleTrPage(page, event.target.checked)}
                    />
                    <span className="v6-tr-page-num">第 {pageNumber} 页</span>
                    {isReference ? (
                      <span className="v6-tr-ref-badge" title="参考文献页通常不需要翻译">
                        参考文献
                      </span>
                    ) : null}
                    <span className="v6-tr-page-chars">
                      {eligible ? `约 ${formatTokenCount(Number(row.charCount ?? 0))} 字符` : "版式识别失败"}
                    </span>
                    {isReference && eligible ? <span className="v6-tr-page-hint">通常跳过</span> : null}
                    {!eligible ? (
                      <span className="v6-tr-page-hint">版式识别失败，将跳过</span>
                    ) : null}
                  </label>
                );
              })}
            </div>
            <div className="v6-tr-dialog-summary" aria-live="polite">
              <p id="translation-selection-summary" className="v6-tr-summary-line">
                已选 {trSelectedPagesCount} 页 / 共 {trDialogRows.length} 页；跳过 {trSkippedReferenceCount} 页参考文献
              </p>
              <p id="translation-token-estimate" className="v6-tr-summary-line">
                预计输入约 {formatTokenCount(trDialogStats.input)} tokens · 输出约 {formatTokenCount(trDialogStats.output)} tokens
              </p>
              <p id="translation-cost-estimate" className="v6-tr-summary-line">
                预估费用：高峰约 {formatCostYuan(trPeakCost)} · 空闲约 {formatCostYuan(trOffCost)}（以官方账单为准）
              </p>
              {typeof trPlan?.ocrCostCny === "number" ? (
                <p id="translation-ocr-estimate" className="v6-tr-summary-line">
                  版式识别：
                  {trPlan.ocrCached
                    ? "已缓存，本次不再收费"
                    : `首次约 ${formatCostYuan(Number(trPlan.ocrCostCny))}`}
                </p>
              ) : null}
              <p className="v6-tr-summary-note">
                按 DeepSeek 官方定价估算（{trPrice.note}），可能随官方调整；按所选 {trSelectedPagesCount} 页估算，不含缓存命中折扣和图片。
              </p>
              <p className="v6-tr-summary-note">
                发送给：{trModel || "当前 AI 模型"}。只发送所选页面的正文段落，不会上传 PDF 原文文件。
              </p>
              {trLayoutFailedCount > 0 ? (
                <p id="translation-layout-failed-note" className="v6-tr-summary-note">
                  有 {trLayoutFailedCount} 页版式识别失败，已置灰跳过（保留原文）。
                </p>
              ) : null}
            </div>
            <div className="v6-modal-actions">
              <button
                id="translation-confirm-cancel"
                type="button"
                className="v5-ghost-button"
                onClick={closeTranslationDialog}
              >
                取消
              </button>
              <button
                id="translation-confirm-run"
                type="button"
                className="v5-primary-button"
                disabled={!trCanStart}
                onClick={() => void runSelectedTranslation()}
              >
                开始翻译（{trSelectedPagesCount} 页）
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {trPhase === "running" ? (
        <div className="v6-modal-backdrop" role="presentation">
          <div
            id="translation-progress-dialog"
            className="v6-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="translation-progress-title"
          >
            <div className="v6-modal-mark" aria-hidden="true">
              <Icon name="languages" size={20} />
            </div>
            <h2 id="translation-progress-title" className="v6-modal-title">
              正在翻译所选页面…
            </h2>
            <p id="translation-progress-text" className="v6-modal-text" role="status" aria-live="polite">
              {trProgress
                ? `正在识别版式并翻译 · 第 ${Math.min(trProgress.total, trProgress.done + 1)} / ${trProgress.total} 页…`
                : "正在准备译文…"}
            </p>
            <div className="v6-tr-progress" aria-hidden="true">
              <div
                className="v6-tr-progress-bar"
                style={{
                  width: `${trProgress && trProgress.total > 0 ? Math.max(4, Math.round((trProgress.done / trProgress.total) * 100)) : 4}%`,
                }}
              />
            </div>
            <p className="v6-modal-note">完成后会直接显示整页译文，翻译过程中不会显示半成品。</p>
            <div className="v6-modal-actions">
              <button id="translation-running-cancel" type="button" className="v5-ghost-button" onClick={cancelTranslation}>
                取消翻译
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {trPhase === "error" ? (
        <div
          className="v6-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) cancelTranslation();
          }}
        >
          <div
            id="translation-error-dialog"
            className="v6-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="translation-error-title"
          >
            <div className="v6-modal-mark" aria-hidden="true">
              <Icon name="alert" size={20} />
            </div>
            <h2 id="translation-error-title" className="v6-modal-title">
              翻译没有完成
            </h2>
            <p id="translation-error" className="v6-modal-text" role="alert">
              {trError || "翻译中断，请稍后再试。"}
            </p>
            <p className="v6-modal-note">已完成的部分会保留，重试时不会重复翻译。</p>
            <div className="v6-modal-actions">
              <button id="translation-error-cancel" type="button" className="v5-ghost-button" onClick={cancelTranslation}>
                取消
              </button>
              <button
                id="translation-retry"
                type="button"
                className="v5-primary-button"
                disabled={trSelectedPagesCount === 0}
                onClick={() => void runSelectedTranslation()}
              >
                重试
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {trPhase === "unsupported" ? (
        <div className="v6-modal-backdrop" role="presentation">
          <div
            id="translation-unsupported-dialog"
            className="v6-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="translation-unsupported-title"
          >
            <div className="v6-modal-mark" aria-hidden="true">
              <Icon name="alert" size={20} />
            </div>
            <h2 id="translation-unsupported-title" className="v6-modal-title">
              暂无可翻译的正文
            </h2>
            <p id="translation-unsupported" className="v6-modal-text">
              {trMessage || "这本 PDF 暂时没有可翻译的正文。"}
            </p>
            <div className="v6-modal-actions">
              <button
                id="translation-unsupported-close"
                type="button"
                className="v5-primary-button"
                onClick={cancelTranslation}
              >
                知道了
              </button>
            </div>
          </div>
        </div>
      ) : null}

    </div>
  );
}
