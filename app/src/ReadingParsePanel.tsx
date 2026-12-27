import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import ArgumentTrio from "./ArgumentTrio";

type AnchorOption = { id: string; quote: string; isIntensive?: boolean; pageIndex?: number };
type BlockOption = { id: string; pageIndex: number; orderIndex: number; text: string; kind: string };
type ParagraphLabel = { id: string; sessionId: string; blockId: string; userLabel: string; customNote: string | null; revision: number; isCurrent: boolean; aiComparisonRunId: string | null; createdAt: string };
type TriggerDecision = { shouldTrigger: boolean; reason: string; mode?: string | null; policy?: string | null; blockRef: string; dedupeKey?: string | null; eventInserted: boolean };
type Citation = { reference_id: string; quote: string; source_title: string; authors: string[]; year: number | null; venue: string | null; locator: string; doi_or_url: string | null; page_index: number | null; provenance: string; verification_status: string; is_local_pdf: boolean };
type ReadingResult = {
  requestId: string; kind: string; groundingStatus: string; referenceIds: string[]; output: any;
  citations: Citation[]; skillRunId: string; model: string | null; attemptCount: number;
  candidateSetHash: string; allowedReferenceIds: string[]; requestedLayers: string[];
  paragraphLabelId?: string | null; labelRevision?: number | null;
};
type ReadingOutcome = { runId: string; status: string; attemptCount: number; candidateSetHash: string; modelCalled: boolean; result: ReadingResult | null; validationErrors: string[]; error: { class: string; message?: string } | null; comparisonStale?: boolean };
type FavoriteState = { state: "saving" | "saved" | "error"; message?: string };
type BoundVariant = {
  key: string;
  variant: string;
  referenceId: string;
  evidenceSpan: string;
  patternKind: string;
  moveCode: string;
  functionTags: string[];
  citation: Citation | null;
};

const GROUND_LABELS: Record<string, string> = {
  grounded: "有参考依据",
  partially_grounded: "部分有参考依据",
  model_inferred: "模型推断（无参考）",
};
const LAYERS = [["difficult_words", "高难词"], ["further_explanation", "进一步解释"], ["structure", "结构解析"]] as const;
const PARAGRAPH_LABELS: readonly (readonly [string, string])[] = [
  ["background", "背景"],
  ["gap", "研究空白"],
  ["purpose_hypothesis", "目的 / 假设"],
  ["method", "方法"],
  ["result", "结果"],
  ["interpretation", "解释"],
  ["limitation", "局限"],
  ["implication", "意义 / 启示"],
  ["transition", "过渡"],
  ["other", "其他"],
];
const PARAGRAPH_LABEL_NAMES: Record<string, string> = Object.fromEntries(PARAGRAPH_LABELS);
const BLOCK_KIND_LABELS: Record<string, string> = {
  paragraph: "段落",
  heading: "标题",
  caption: "图表题注",
  table: "表格",
  list: "列表",
  footnote: "脚注",
  reference: "参考文献",
  other: "其他",
};
const WORD_GROUPS: { key: "statistics_general" | "domain_specific" | "unclassified" | "basic_filtered"; label: string }[] = [
  { key: "statistics_general", label: "统计/方法词" },
  { key: "domain_specific", label: "领域专业词" },
  { key: "unclassified", label: "未分类" },
  { key: "basic_filtered", label: "基础词（已过滤）" },
];

const PATTERN_KIND_LABELS: Record<string, string> = {
  statistics_term: "统计术语",
  logical_signal: "逻辑信号",
  common_error: "常见错误",
  paragraph_function_template: "段落功能模板",
  exemplar_analysis: "范例解析",
  sentence_template: "句型模板",
  other: "其他",
};
const PATTERN_KINDS = new Set(Object.keys(PATTERN_KIND_LABELS));
const VALID_FUNCTION_TAGS = new Set(["background", "gap", "purpose_hypothesis", "method", "result", "interpretation", "limitation", "implication", "transition", "other"]);

const FOCUS_LABELS: Record<string, string> = {
  gist: "主旨把握",
  evidence: "证据判断",
  vocabulary: "词汇理解",
  sentence_logic: "句子逻辑",
  rhetorical_move: "修辞动作",
  structure: "结构分析",
  argument: "论证分析",
  claim: "主张识别",
  reasoning: "推理过程",
  assumption: "隐含假设",
  limitation: "局限识别",
  transition: "衔接过渡",
};
const ROLE_LABELS: Record<string, string> = {
  claim: "主张",
  evidence: "证据",
  reasoning: "推理",
  assumption: "隐含假设",
  contrast: "对比",
  concession: "让步",
  hedge: "限定 / 谨慎",
  hedging: "限定 / 谨慎",
  transition: "过渡",
  topic_sentence: "主题句",
  example: "例证",
  definition: "定义",
  result: "结果",
  interpretation: "解释",
  background: "背景",
  gap: "研究空白",
  limitation: "局限",
};
const MOVE_LABELS: Record<string, string> = {
  contrast: "对比",
  concession: "让步",
  cause: "因果",
  result: "结果",
  addition: "递进",
  example: "举例",
  definition: "定义",
  evidence: "证据",
  interpretation: "解释",
  limitation: "局限",
  transition: "过渡",
  gap: "指出研究空白",
  background: "交代背景",
};

function txt(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function asArray<T = any>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}
function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}
function mapLabel(map: Record<string, string>, code: unknown): string {
  const key = txt(code);
  return key ? map[key] || key : "";
}
function paragraphLabelName(code: string): string {
  return PARAGRAPH_LABEL_NAMES[code] || code || "未选择";
}
function rid(prefix: string) { return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`; }
function errText(e: unknown) { return e instanceof Error ? e.message : String(e); }

function SupportBadge({ support }: { support: any }) {
  if (!support || typeof support !== "object") return null;
  const basis = support.basis === "reference" ? "reference" : "model_inferred";
  return <span className={basis === "reference" ? "ground-badge grounded" : "ground-badge inferred"}>{basis === "reference" ? `参考依据 · ${asArray(support.reference_ids).join(", ")}` : "模型推断（非参考）"}</span>;
}
function GroundBadge({ status }: { status: string }) {
  return <span className={`ground-badge ${status === "grounded" ? "grounded" : status === "partially_grounded" ? "partial" : "inferred"}`}>{GROUND_LABELS[status] || status || "尚未标注依据"}</span>;
}
function Citations({ citations }: { citations: Citation[] | null | undefined }) {
  const items = asArray<Citation>(citations);
  if (!items.length) return <p className="hint">本次结果没有引用参考条目（可能是模型推断，或没有可引用的参考）。</p>;
  return (
    <details className="citations">
      <summary>出处（{items.length}）</summary>
      <ul>
        {items.map((c) => (
          <li key={c.reference_id}>
            <strong>{c.source_title}</strong> · {c.locator}{c.page_index ? ` · 第 ${c.page_index} 页` : ""}
            <div>“{c.quote}”</div>
            <span className="hint">
              {asArray<string>(c.authors).join(", ")}{c.year ? ` · ${c.year}` : ""}{c.venue ? ` · ${c.venue}` : ""}{c.doi_or_url ? ` · ${c.doi_or_url}` : ""}{c.is_local_pdf ? " · 本地 PDF 可回原页" : ""}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
function ResultFooter({ r }: { r: ReadingResult }) {
  return <p className="hint">run {r.skillRunId} · attempts {r.attemptCount} · candidate_set_hash {r.candidateSetHash} · reference_ids {asArray<string>(r.referenceIds).join(", ") || "[]"} · allowed {asArray(r.allowedReferenceIds).length}{r.paragraphLabelId ? ` · label ${r.paragraphLabelId} rev ${r.labelRevision}` : ""}</p>;
}
function ErrorBox({ outcome, label }: { outcome: ReadingOutcome; label: string }) {
  const valid = Boolean(outcome.result && outcome.status === "success" && !outcome.comparisonStale);
  const validationErrors = asArray<string>(outcome.validationErrors);
  if (valid && validationErrors.length === 0) return null;
  return (
    <div className="parse-error" role="alert">
      {!valid ? (
        <p>
          <strong>本次{label}没有可展示的已校验结果。</strong>{" "}
          {outcome.comparisonStale
            ? "你已修改段落标签，旧对照已经过期；请先保存标签，再重新请求 AI 对照。"
            : `（状态：${outcome.status}${outcome.error ? ` · ${outcome.error.class}${outcome.error.message ? `：${outcome.error.message}` : ""}` : ""}）`}
        </p>
      ) : null}
      {validationErrors.length ? (
        <>
          <p>校验未通过的内容不会显示：</p>
          <ul>{validationErrors.slice(0, 8).map((e, i) => <li key={i}>{e}</li>)}</ul>
        </>
      ) : null}
      {outcome.comparisonStale ? <p>旧对照已过期，未展示未校验内容。</p> : null}
    </div>
  );
}

function FavoriteControl({ fav, onFavorite }: { fav?: FavoriteState; onFavorite: () => void }) {
  const saving = fav?.state === "saving";
  const saved = fav?.state === "saved";
  return (
    <div className="favorite-control">
      <button type="button" className="text-button favorite-button" disabled={saving || saved} onClick={onFavorite}>
        {saved ? "已收藏" : saving ? "正在收藏…" : "收藏到表达库"}
      </button>
      {saved ? <span className="favorite-note" role="status">已收藏，到参考库查看</span> : null}
      {fav?.state === "error" ? <span className="favorite-note favorite-note-error" role="alert">收藏失败：{fav.message}</span> : null}
    </div>
  );
}

export default function ReadingParsePanel({ documentId, documentTitle, activeSessionId, anchors, triggerAnchorId, triggerNonce, triggerKind, onOpenReferences }: {
  documentId: string;
  documentTitle?: string | null;
  activeSessionId: string | null;
  anchors: AnchorOption[];
  triggerAnchorId?: string | null;
  triggerNonce?: number;
  triggerKind?: string | null;
  onOpenReferences?: () => void;
}) {
  const [anchorId, setAnchorId] = useState<string>(anchors[0]?.id ?? "");
  const [hintOutcome, setHintOutcome] = useState<ReadingOutcome | null>(null);
  const [layerOutcome, setLayerOutcome] = useState<ReadingOutcome | null>(null);
  const [selectedLayers, setSelectedLayers] = useState<string[]>([]);
  const [blocks, setBlocks] = useState<BlockOption[]>([]);
  const [labels, setLabels] = useState<ParagraphLabel[]>([]);
  const [blockId, setBlockId] = useState("");
  const [userLabel, setUserLabel] = useState("");
  const [customNote, setCustomNote] = useState("");
  const [paraOutcome, setParaOutcome] = useState<ReadingOutcome | null>(null);
  const [guessText, setGuessText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [favoriteStates, setFavoriteStates] = useState<Record<string, FavoriteState>>({});
  const [favoriteToast, setFavoriteToast] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [moveLabels, setMoveLabels] = useState<Record<string, string>>({});
  const lastTrigger = useRef<number>(0);
  const autoBusy = useRef(false);

  useEffect(() => { if (!anchorId && anchors[0]) setAnchorId(anchors[0].id); }, [anchors, anchorId]);
  useEffect(() => { void invoke<BlockOption[]>("list_document_blocks", { documentId }).then(setBlocks).catch(() => setBlocks([])); }, [documentId]);
  useEffect(() => { if (activeSessionId) void invoke<ParagraphLabel[]>("list_paragraph_labels_cmd", { sessionId: activeSessionId }).then(setLabels).catch(() => setLabels([])); else setLabels([]); }, [activeSessionId]);

  const selectedAnchor = anchors.find((a) => a.id === anchorId);
  const currentPage = selectedAnchor?.pageIndex ?? 1;
  const persistedLabel = labels.find((l) => l.blockId === blockId);
  const noteNormalized = customNote.trim() || null;
  const canCompare = Boolean(activeSessionId && blockId && userLabel && persistedLabel && persistedLabel.userLabel === userLabel && (persistedLabel.customNote || null) === noteNormalized);

  const layersPayload: Record<string, any> = asRecord(layerOutcome?.result?.output?.payload?.layers) || {};
  const layerPayload: Record<string, any> = asRecord(layerOutcome?.result?.output?.payload) || {};
  const hintPayload: Record<string, any> = asRecord(hintOutcome?.result?.output?.payload?.hint) || {};
  const paraPayload: Record<string, any> = asRecord(paraOutcome?.result?.output?.payload) || {};

  const further = asRecord(layersPayload.further_explanation);
  const structure = asRecord(layersPayload.structure);

  // ---- word cards, grouped by term_category (legacy results without it go to 未分类) ----
  const rawWords = asArray(layersPayload.difficult_words);
  const wordGroups: Record<string, { word: Record<string, any>; index: number }[]> = {
    statistics_general: [],
    domain_specific: [],
    unclassified: [],
    basic_filtered: [],
  };
  rawWords.forEach((word, index) => {
    const src = asRecord(word) || {};
    const category = txt(src.term_category);
    const group = category === "statistics_general" || category === "domain_specific" || category === "basic_filtered" ? category : "unclassified";
    wordGroups[group].push({ word: src, index });
  });

  // ---- pattern_variants: canonical location payload.layers.structure.pattern_variants; tolerate payload.pattern_variants ----
  const rawVariants: unknown[] = layerOutcome?.result
    ? (asArray(structure?.pattern_variants).length ? asArray(structure?.pattern_variants) : asArray(layerPayload.pattern_variants))
    : [];
  const boundVariants: BoundVariant[] = [];
  if (layerOutcome?.result && !layerOutcome.comparisonStale) {
    const citationList = asArray<Citation>(layerOutcome.result.citations);
    const allowed = asArray<string>(layerOutcome.result.allowedReferenceIds);
    const seen = new Set<string>();
    rawVariants.forEach((raw, index) => {
      const src = asRecord(raw);
      if (!src) return;
      const referenceId = txt(src.reference_id);
      const evidenceSpan = txt(src.evidence_span);
      // Only show variants with a legitimate binding: a reference id AND an evidence span, backed by a citation.
      if (!referenceId || !evidenceSpan) return;
      const citation = citationList.find((c) => c.reference_id === referenceId) || null;
      if (!citation) return;
      if (allowed.length > 0 && !allowed.includes(referenceId)) return;
      const variant = txt(src.variant);
      const rawKind = txt(src.pattern_kind);
      const patternKind = PATTERN_KINDS.has(rawKind) ? rawKind : "sentence_template";
      const functionTags = asArray<string>(src.function_tags ?? src.functionTags).filter((t) => VALID_FUNCTION_TAGS.has(t));
      const key = `${referenceId}:${index}:${variant || evidenceSpan}`;
      if (seen.has(key)) return;
      seen.add(key);
      boundVariants.push({ key, variant, referenceId, evidenceSpan, patternKind, moveCode: txt(src.move_code), functionTags, citation });
    });
  }
  const variantMoveKey = Array.from(new Set(boundVariants.map((v) => v.moveCode).filter(Boolean))).sort().join("|");
  useEffect(() => {
    if (!variantMoveKey) return;
    let cancelled = false;
    void invoke<{ moveLabels?: Record<string, string> }>("knowledge_pack_status_cmd")
      .then((status) => {
        if (!cancelled && status && status.moveLabels && typeof status.moveLabels === "object") setMoveLabels(status.moveLabels);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [variantMoveKey]);

  async function refreshLabels() {
    if (!activeSessionId) { setLabels([]); return; }
    try { setLabels(await invoke<ParagraphLabel[]>("list_paragraph_labels_cmd", { sessionId: activeSessionId })); } catch (e) { setError(errText(e)); }
  }

  async function addFavorite(key: string, quoteRaw: unknown, options: { patternKind: string; functionTags?: string[]; locator: string }) {
    const quote = typeof quoteRaw === "string" ? quoteRaw.trim() : "";
    if (!quote) {
      setFavoriteStates((prev) => ({ ...prev, [key]: { state: "error", message: "没有可核验的英文原句，未收藏。" } }));
      setFavoriteToast({ kind: "error", text: "收藏失败：这条内容没有可核验的英文原句。" });
      return;
    }
    setFavoriteStates((prev) => ({ ...prev, [key]: { state: "saving" } }));
    try {
      const tags = (options.functionTags || []).filter((t) => VALID_FUNCTION_TAGS.has(t)).slice(0, 4);
      const patternKind = PATTERN_KINDS.has(options.patternKind) ? options.patternKind : "exemplar_analysis";
      await invoke("favorite_from_reading_cmd", {
        request: {
          documentId,
          blockId: blockId || null,
          sessionId: activeSessionId ?? null,
          quote,
          sourceTitle: documentTitle?.trim() || "当前文献",
          locator: options.locator,
          patternKind,
          functionTags: tags.length ? tags : ["other"],
          disciplineCode: null,
          note: null,
        },
      });
      setFavoriteStates((prev) => ({ ...prev, [key]: { state: "saved" } }));
      setFavoriteToast({ kind: "success", text: "已收藏，到参考库查看" });
    } catch (e) {
      const msg = errText(e);
      setFavoriteStates((prev) => ({ ...prev, [key]: { state: "error", message: msg } }));
      setFavoriteToast({ kind: "error", text: `收藏失败：${msg}` });
    }
  }

  async function request(kind: "hint" | "layers" | "paragraph_comparison", extra: Record<string, unknown>) {
    const kindName = kind === "hint" ? "最小提示" : kind === "layers" ? "三层解析" : "段落功能对照";
    setBusy(true); setError(null); setMessage(null);
    try {
      const requestId = rid("req_p4_parse");
      const r = await invoke<ReadingOutcome>("run_reading_parse_cmd", { request: { requestId, kind, sessionId: activeSessionId, ...extra } });
      if (kind === "hint") setHintOutcome(r); else if (kind === "layers") setLayerOutcome(r); else { setParaOutcome(r); await refreshLabels(); }
      setMessage(r.status === "success" ? `已收到「${kindName}」结果（尝试 ${r.attemptCount} 次）${r.comparisonStale ? "；但标签已变更，此对照已过期" : ""}` : `「${kindName}」未成功：${r.status}`);
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  }
  const runHint = useCallback(async (id: string) => { if (!id) { setError("请先选择一条高亮。"); return; } await request("hint", { highlightId: id }); }, [activeSessionId]);

  // Policy evaluation: auto hint only when the backend says so; manual buttons bypass.
  async function evaluateAuto(anchor: AnchorOption, kind: "first_select" | "intensive_mark", token?: number) {
    if (autoBusy.current) return;
    if (!activeSessionId) { setMessage("还没有进行中的阅读会话，未自动触发提示；你仍可手动点「给我最小提示」。"); return; }
    autoBusy.current = true;
    try {
      const page = anchor.pageIndex ?? 1;
      const d = await invoke<TriggerDecision>("evaluate_trigger_cmd", {
        sessionId: activeSessionId, blockRef: anchor.id, triggerKind: kind, pageIndex: page,
        blockRefs: [anchor.id], pageIndexes: [page], triggerToken: token ? String(token) : null,
      });
      if (d.shouldTrigger) await runHint(anchor.id);
      else setMessage(`这次没有自动弹出提示：${d.reason}（策略：${d.policy ?? d.mode ?? "默认"}）。你仍可手动点「给我最小提示」。`);
    } catch (e) { setError(errText(e)); } finally { autoBusy.current = false; }
  }
  useEffect(() => {
    if (!triggerNonce || triggerNonce === lastTrigger.current || !triggerAnchorId) return;
    lastTrigger.current = triggerNonce;
    setAnchorId(triggerAnchorId);
    const a = anchors.find((x) => x.id === triggerAnchorId);
    if (a) void evaluateAuto(a, triggerKind === "first_select" ? "first_select" : "intensive_mark", triggerNonce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triggerNonce, triggerAnchorId]);
  function selectAnchor(nextId: string) {
    setAnchorId(nextId); setHintOutcome(null); setLayerOutcome(null); setGuessText("");
    const a = anchors.find((x) => x.id === nextId);
    if (a) void evaluateAuto(a, "first_select", Date.now());
  }
  async function dismissHint() {
    if (!activeSessionId) { setMessage("当前没有进行中的阅读会话：只关闭了这次提示的显示。"); setHintOutcome(null); return; }
    try {
      await invoke<boolean>("dismiss_hint_cmd", { sessionId: activeSessionId, blockRef: anchorId });
      setHintOutcome(null);
      setMessage("已跳过这次提示：同一会话的同一高亮不会再自动提示；你仍可手动请求。");
    } catch (e) { setError(errText(e)); }
  }
  function changeBlock(nextBlockId: string) {
    setBlockId(nextBlockId);
    setParaOutcome(null);
    const saved = labels.find((l) => l.blockId === nextBlockId);
    setUserLabel(saved?.userLabel ?? "");
    setCustomNote(saved?.customNote ?? "");
  }
  async function saveLabel() {
    if (!activeSessionId) { setError("请先开始一个进行中的阅读会话，才能保存段落标签（AI 不会替你标）。"); return; }
    if (!blockId || !userLabel) { setError("请先选择段落块，并选择你的标签。"); return; }
    setBusy(true); setError(null);
    try {
      const before = persistedLabel;
      const saved = await invoke<ParagraphLabel>("save_paragraph_label_cmd", { sessionId: activeSessionId, blockId, userLabel, customNote: noteNormalized });
      setParaOutcome(null);
      await refreshLabels();
      setMessage(before && (before.id !== saved.id)
        ? `你的标签已更新为「${paragraphLabelName(saved.userLabel)}」；旧对照已过期，请重新请求 AI 对照。`
        : `你的标签已保存：「${paragraphLabelName(saved.userLabel)}」。现在可以请求 AI 对照。`);
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  }

  const hintText = txt(hintPayload.text);
  const hintFocus = txt(hintPayload.focus);
  const hintNext = txt(hintPayload.next_action);
  const roleItems = asArray<Record<string, any>>(structure?.sentence_roles);
  const moveItems = asArray<Record<string, any>>(structure?.connection_moves);

  return (
    <section className="reading-parse-panel" aria-labelledby="reading-parse-heading">
      <div className="tab-view-header">
        <p className="eyebrow">精读辅助 · 先自己读，再请它提示</p>
        <h2 id="reading-parse-heading">精读脚手架</h2>
        <p className="page-description">不代写、不生成完整答案、不自动全开。先写下你的猜测，再按需请求最小提示、逐层解析或段落功能对照；所有输出都经过校验，校验失败的内容不会显示。</p>
        <div className="policy-chips" aria-label="脚手架边界">
          <span>先自己写</span><span>不代写</span><span>按需勾选</span><span>只提示，不写入笔记</span><span>不自动重试</span>
        </div>
        <p className="hint">{activeSessionId ? "当前有进行中的阅读会话：满足触发策略时会自动给出提示，也可以随时手动请求。" : "当前没有进行中的阅读会话：自动提示和保存段落标签暂不可用；手动请求提示仍可用。"}</p>
      </div>

      {busy ? <p className="reader-notice" role="status">正在请求解析…（只发出本次明确请求，不自动继续）</p> : null}
      {favoriteToast ? (
        <div className={`favorite-toast${favoriteToast.kind === "error" ? " favorite-toast-error" : ""}`} role={favoriteToast.kind === "error" ? "alert" : "status"}>
          <span>{favoriteToast.text}</span>
          {favoriteToast.kind === "success" && onOpenReferences ? (
            <button type="button" className="text-button" onClick={onOpenReferences}>去参考库查看</button>
          ) : null}
          <button type="button" className="text-button" onClick={() => setFavoriteToast(null)}>关闭提示</button>
        </div>
      ) : null}
      {message ? <p className="reader-notice" role="status">{message}</p> : null}
      {error ? <p className="status error" role="alert">{error}</p> : null}

      <ArgumentTrio
        documentId={documentId}
        blockId={blockId || null}
        sessionId={activeSessionId}
        blocks={blocks}
        onBlockChange={changeBlock}
      />

      <div className="parse-card">
        <h4>1 · 当前高亮与最小提示</h4>
        {anchors.length === 0 ? <p className="hint">这篇文档还没有高亮：先在 PDF 文本上拖选，保存一条高亮后再回来。</p> : (
          <>
            <div className="parse-row">
              <label>当前高亮
                <select value={anchorId} onChange={(e) => selectAnchor(e.target.value)}>
                  {anchors.map((a) => <option key={a.id} value={a.id}>{a.quote.slice(0, 80)}{a.quote.length > 80 ? "…" : ""}</option>)}
                </select>
              </label>
              <button type="button" className="text-button" disabled={busy || !anchorId} onClick={() => void runHint(anchorId)}>给我最小提示</button>
              <button type="button" className="text-button" disabled={busy || !anchorId} onClick={() => void request("hint", { highlightId: anchorId, argumentHint: true })}>论证提示：主张 / 理由 / 隐含假设</button>
            </div>
            {selectedAnchor ? <p className="hint">当前选区：“{selectedAnchor.quote.slice(0, 240)}”{selectedAnchor.isIntensive ? " · 已标为精读" : ""}</p> : null}
          </>
        )}

        {hintOutcome ? (
          <div className="hint-result">
            <h5>最小提示</h5>
            <ErrorBox outcome={hintOutcome} label="最小提示" />
            {hintOutcome.result && !hintOutcome.comparisonStale ? (
              <>
                <GroundBadge status={hintOutcome.result.groundingStatus} />
                <p className="hint-text"><strong>{hintText || "（未返回提示文本）"}</strong></p>
                {(hintFocus || hintNext) ? (
                  <dl className="parse-meta">
                    {hintFocus ? <div><dt>关注点</dt><dd>{mapLabel(FOCUS_LABELS, hintFocus)}</dd></div> : null}
                    {hintNext ? <div><dt>下一步</dt><dd>{hintNext}</dd></div> : null}
                  </dl>
                ) : null}
                <SupportBadge support={hintPayload.support} />
                <Citations citations={hintOutcome.result.citations} />
                <div className="parse-row">
                  <button type="button" className="text-button" onClick={() => void dismissHint()}>跳过 / 关闭本次提示</button>
                </div>
                <details className="diagnostic-details parse-diagnostics">
                  <summary>技术信息（开发者诊断）</summary>
                  <ResultFooter r={hintOutcome.result} />
                </details>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {anchors.length > 0 ? (
        <div className="parse-card">
          <h4>2 · 三层解析（按需勾选，不自动全开）</h4>
          <label className="hint">先写下你的猜测（只保存在本面板，不写入笔记，也不会提交给 AI）：<textarea value={guessText} onChange={(e) => setGuessText(e.target.value)} rows={2} placeholder="先猜：这句话的作用是什么？" aria-label="写下你的猜测（仅本面板）" /></label>
          <div className="layer-checks">{LAYERS.map(([key, label]) => <label key={key}><input type="checkbox" checked={selectedLayers.includes(key)} onChange={(e) => setSelectedLayers((x) => e.target.checked ? [...x, key] : x.filter((v) => v !== key))} /> {label}</label>)}</div>
          <button type="button" className="text-button" disabled={busy || !anchorId || selectedLayers.length === 0} onClick={() => void request("layers", { highlightId: anchorId, requestedLayers: selectedLayers })}>展开所选层</button>
          {layerOutcome ? (
            <div className="layer-result">
              <ErrorBox outcome={layerOutcome} label="三层解析" />
              {layerOutcome.result && !layerOutcome.comparisonStale ? (
                <>
                  <div className="parse-result-head">
                    <h5>解析结果</h5>
                    <GroundBadge status={layerOutcome.result.groundingStatus} />
                  </div>

                  {rawWords.length > 0 ? (
                    <div className="word-section">
                      <h5>高难词</h5>
                      {WORD_GROUPS.map((group) => {
                        const items = wordGroups[group.key];
                        if (!items.length) return null;
                        const cards = (
                          <ul className="word-list">
                            {items.map(({ word: w, index }) => {
                              const term = txt(w.term) || txt(w.surface_form) || "（未命名词条）";
                              const surface = txt(w.surface_form) || txt(w.surface);
                              const phonetic = txt(w.phonetic).replace(/^\/+|\/+$/g, "");
                              const meaning = txt(w.context_meaning_zh) || txt(w.meaning_zh) || txt(w.definition_zh);
                              const why = txt(w.why_hard) || txt(w.why_hard_zh);
                              const evidence = txt(w.evidence_quote) || txt(w.quote) || txt(w.span);
                              const favKey = `word:${group.key}:${term}:${evidence || index}`;
                              return (
                                <li className="word-card" key={`${group.key}:${index}:${term}`}>
                                  <div className="word-head">
                                    <strong className="word-term">{term}</strong>
                                    {surface && surface !== term ? <span className="word-surface">文中形式：{surface}</span> : null}
                                    {phonetic ? <span className="word-phonetic">/{phonetic}/</span> : null}
                                    <SupportBadge support={w.support} />
                                  </div>
                                  {meaning ? <p className="word-meaning"><span className="word-label">中文释义</span>{meaning}</p> : null}
                                  {why ? <p className="word-why"><span className="word-label">为什么难</span>{why}</p> : null}
                                  {evidence ? (
                                    <blockquote className="word-evidence"><span className="word-label">原文证据</span>“{evidence}”</blockquote>
                                  ) : (
                                    <p className="hint">这一条没有返回可核验的原文证据，暂不能收藏。</p>
                                  )}
                                  <FavoriteControl
                                    fav={favoriteStates[favKey]}
                                    onFavorite={() => void addFavorite(favKey, evidence, { patternKind: "exemplar_analysis", locator: `第 ${currentPage} 页 · 高难词「${term}」` })}
                                  />
                                </li>
                              );
                            })}
                          </ul>
                        );
                        if (group.key === "basic_filtered") {
                          return (
                            <details className="word-group word-group-basic" key={group.key}>
                              <summary>{group.label}<span className="word-group-count">{items.length}</span><span className="word-group-note">通常不必专门记忆，按需展开</span></summary>
                              {cards}
                            </details>
                          );
                        }
                        return (
                          <div className="word-group" key={group.key}>
                            <h6 className="word-group-title">{group.label}<span className="word-group-count">{items.length}</span></h6>
                            {cards}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {further ? (
                    <div className="layer-block">
                      <h5>进一步解释</h5>
                      {txt(further.focus) ? <p className="layer-focus"><strong>{txt(further.focus)}</strong></p> : null}
                      {txt(further.plain_explanation) ? <p>{txt(further.plain_explanation)}</p> : null}
                      {asArray<string>(further.logical_steps).length ? (
                        <>
                          <h6 className="layer-subtitle">思路步骤</h6>
                          <ol className="layer-steps">{asArray<string>(further.logical_steps).map((s, i) => <li key={i}>{txt(s)}</li>)}</ol>
                        </>
                      ) : null}
                      {asArray<string>(further.what_to_notice).length ? (
                        <>
                          <h6 className="layer-subtitle">值得注意</h6>
                          <ul className="layer-notes">{asArray<string>(further.what_to_notice).map((s, i) => <li key={i}>{txt(s)}</li>)}</ul>
                        </>
                      ) : null}
                      {asArray<string>(further.limit_notes).length ? (
                        <>
                          <h6 className="layer-subtitle">边界提醒</h6>
                          <ul className="layer-notes">{asArray<string>(further.limit_notes).map((s, i) => <li key={i}>{txt(s)}</li>)}</ul>
                        </>
                      ) : null}
                      {txt(further.question_to_user) ? <p className="layer-question"><strong>留给你自己的问题：</strong>{txt(further.question_to_user)}</p> : null}
                      <SupportBadge support={further.support} />
                    </div>
                  ) : null}

                  {structure ? (
                    <div className="layer-block">
                      <h5>结构解析</h5>
                      {txt(structure.rhetorical_function) ? <p>{txt(structure.rhetorical_function)}</p> : null}
                      {roleItems.length ? (
                        <>
                          <h6 className="layer-subtitle">有用句型与结构</h6>
                          <ul className="pattern-list">
                            {roleItems.map((s, i) => {
                              const span = txt(s.span);
                              const roleName = mapLabel(ROLE_LABELS, s.role);
                              const comment = txt(s.comment);
                              const favKey = `role:${i}:${span}`;
                              return (
                                <li className="pattern-item" key={favKey}>
                                  {roleName ? <div className="pattern-head"><span className="pattern-role">{roleName}</span></div> : null}
                                  {span ? <blockquote className="pattern-span">“{span}”</blockquote> : null}
                                  {comment ? <p className="pattern-comment">{comment}</p> : null}
                                  <FavoriteControl
                                    fav={favoriteStates[favKey]}
                                    onFavorite={() => void addFavorite(favKey, span, { patternKind: "sentence_template", locator: `第 ${currentPage} 页 · 句型结构` })}
                                  />
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      ) : null}
                      {moveItems.length ? (
                        <>
                          <h6 className="layer-subtitle">句子之间的连接</h6>
                          <ul className="move-list">
                            {moveItems.map((m, i) => {
                              const from = txt(m.from_span);
                              const to = txt(m.to_span);
                              const move = txt(m.move);
                              const moveName = move ? (moveLabels[move] || MOVE_LABELS[move] || move) : "";
                              return (
                                <li className="move-item" key={`move:${i}:${from}:${to}`}>
                                  {moveName ? <div className="pattern-head"><span className="pattern-role">{moveName}</span></div> : null}
                                  <p className="move-spans">“{from}” → “{to}”</p>
                                  {txt(m.comment) ? <p className="pattern-comment">{txt(m.comment)}</p> : null}
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      ) : null}
                      {txt(structure.reading_question) ? <p className="layer-question"><strong>读后自问：</strong>{txt(structure.reading_question)}</p> : null}
                      <SupportBadge support={structure.support} />
                    </div>
                  ) : null}

                  {boundVariants.length > 0 ? (
                    <div className="variant-section">
                      <h5>可迁移句型（仿写练习）</h5>
                      <div className="variant-warning" role="note">
                        <strong>仅供仿写练习，不可直接投稿</strong>
                        <span>这些句型绑定到已入库的知识条目，只用于练习仿写，不能当作自己的原创表达直接投稿；引用时请保留来源署名。</span>
                      </div>
                      <ul className="variant-list">
                        {boundVariants.map((v) => {
                          const favKey = `variant:${v.key}`;
                          const cite = v.citation;
                          const pkLabel = mapLabel(PATTERN_KIND_LABELS, v.patternKind);
                          const moveName = v.moveCode ? (moveLabels[v.moveCode] || MOVE_LABELS[v.moveCode] || v.moveCode) : "";
                          return (
                            <li className="variant-card" key={v.key}>
                              <div className="variant-head">
                                <span className="variant-badge">仿写句型</span>
                                {pkLabel ? <span className="pattern-role">{pkLabel}</span> : null}
                                {moveName ? <span className="variant-move">写作动作：{moveName}</span> : null}
                              </div>
                              <blockquote className="variant-text">“{v.variant || v.evidenceSpan}”</blockquote>
                              <dl className="variant-meta">
                                <div><dt>绑定参考 ID</dt><dd><code>{v.referenceId}</code></dd></div>
                                <div><dt>来源证据片段</dt><dd>“{v.evidenceSpan}”</dd></div>
                                <div>
                                  <dt>来源署名</dt>
                                  <dd>
                                    {cite
                                      ? <>{cite.source_title}{asArray<string>(cite.authors).length ? ` · ${asArray<string>(cite.authors).join(", ")}` : ""}{cite.year ? ` · ${cite.year}` : ""}{cite.venue ? ` · ${cite.venue}` : ""}</>
                                      : <>{v.referenceId}（未匹配到引用详情）</>}
                                  </dd>
                                </div>
                              </dl>
                              <FavoriteControl
                                fav={favoriteStates[favKey]}
                                onFavorite={() => void addFavorite(favKey, v.variant || v.evidenceSpan, { patternKind: v.patternKind, functionTags: v.functionTags, locator: `第 ${currentPage} 页 · 仿写句型` })}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}

                  <Citations citations={layerOutcome.result.citations} />
                  <details className="diagnostic-details parse-diagnostics">
                    <summary>技术信息（开发者诊断）</summary>
                    <ResultFooter r={layerOutcome.result} />
                    {asArray<string>(layerPayload.requested_layers).length ? <p className="hint">requested_layers：{asArray<string>(layerPayload.requested_layers).join(", ")}</p> : null}
                  </details>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="parse-card">
        <h4>3 · 段落功能对照</h4>
        <p className="hint">先由你给选中的段落选择功能并保存，再让 AI 对照你的判断。AI 只读取你已保存的标签，不改写、不替你选；修改标签会生成新的版本，旧对照随之过期。</p>
        {!activeSessionId ? <p className="parse-inline-warning">还没有进行中的阅读会话：请先在「阅读会话」里开始一个，才能保存段落标签和请求对照。</p> : null}
        <div className="parse-row">
          <label>段落块
            <select value={blockId} onChange={(e) => changeBlock(e.target.value)}>
              <option value="">（选择一个段落块）</option>
              {blocks.map((b) => <option key={b.id} value={b.id}>p{b.pageIndex} · {mapLabel(BLOCK_KIND_LABELS, b.kind)} · {b.text.slice(0, 70)}…</option>)}
            </select>
          </label>
          <label>你的标签
            <select value={userLabel} onChange={(e) => { setUserLabel(e.target.value); setParaOutcome(null); setMessage("标签已修改但尚未保存：请先点「保存我的标签」，再请求 AI 对照。"); }}>
              <option value="">（先选择你的标签）</option>
              {PARAGRAPH_LABELS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select>
          </label>
          <label>备注（可选）
            <input value={customNote} onChange={(e) => { setCustomNote(e.target.value); setParaOutcome(null); }} placeholder="你的理由或限定" aria-label="段落标签备注" />
          </label>
          <button type="button" className="text-button" disabled={busy || !activeSessionId || !blockId || !userLabel} onClick={() => void saveLabel()}>保存我的标签</button>
          <button type="button" className="text-button" disabled={busy || !canCompare} onClick={() => void request("paragraph_comparison", { blockId, userLabel, labelRevision: persistedLabel?.revision, customNote: noteNormalized })}>AI 对照我的标注</button>
        </div>
        {persistedLabel ? (
          <p className="hint">已保存的标签：<strong>{paragraphLabelName(persistedLabel.userLabel)}</strong>{persistedLabel.customNote ? ` · 备注：${persistedLabel.customNote}` : ""}{" · "}修订 {persistedLabel.revision}{persistedLabel.aiComparisonRunId ? " · 已有 AI 对照" : ""}</p>
        ) : <p className="hint">这个段落还没有保存标签；未保存前不能请求 AI 对照。</p>}
        {userLabel && persistedLabel && (persistedLabel.userLabel !== userLabel || (persistedLabel.customNote || null) !== noteNormalized) ? <p className="parse-inline-warning" role="status">当前草稿与已保存的标签或备注不一致：请先点「保存我的标签」，再请求 AI 对照（旧对照已过期）。</p> : null}
        {paraOutcome ? (
          <div className="para-result">
            <ErrorBox outcome={paraOutcome} label="段落功能对照" />
            {paraOutcome.result && !paraOutcome.comparisonStale ? (
              <>
                <GroundBadge status={paraOutcome.result.groundingStatus} />
                <p className="para-summary">你的标签：<strong>{paragraphLabelName(txt(paraPayload.user_label) || userLabel)}</strong>　·　AI 的对照：<strong>{txt(paraPayload.comparison) || "（未返回）"}</strong></p>
                {txt(paraPayload.explanation) ? <p>{txt(paraPayload.explanation)}</p> : null}
                {asArray<string>(paraPayload.evidence_quotes).length ? (
                  <>
                    <h5>原文依据</h5>
                    <ul className="quote-list">{asArray<string>(paraPayload.evidence_quotes).map((q, i) => <li key={i}>“{txt(q)}”</li>)}</ul>
                  </>
                ) : null}
                {asArray<string>(paraPayload.alternative_labels).length ? <p><strong>其他可能的标签：</strong>{asArray<string>(paraPayload.alternative_labels).map((l) => paragraphLabelName(txt(l))).join("、")}</p> : null}
                {txt(paraPayload.follow_up_question) ? <p className="layer-question"><strong>留给你思考的问题：</strong>{txt(paraPayload.follow_up_question)}</p> : null}
                <SupportBadge support={paraPayload.support} />
                <Citations citations={paraOutcome.result.citations} />
                <details className="diagnostic-details parse-diagnostics">
                  <summary>技术信息（开发者诊断）</summary>
                  <ResultFooter r={paraOutcome.result} />
                  {persistedLabel ? <p className="hint">当前保存的标签 ID：{persistedLabel.id} · revision {persistedLabel.revision} · ai_comparison_run_id：{persistedLabel.aiComparisonRunId || "（无）"}</p> : null}
                </details>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
