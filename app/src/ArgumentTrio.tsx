import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/**
 * 论证三栏：Claim（主张）/ Evidence（证据）/ Reasoning（推理）
 *
 * 设计边界（v0.3）：
 * - 三栏完全由用户自己填写，本组件不会生成或补全任何替代文本；
 * - 「检查我的论证」只调用后端本地规则，返回缺失项与引导问题；
 * - 文本只保存在本机，不进入参考库，也不会被当作 AI 的写作输入。
 */

export type ArgumentTrioRecord = {
  id?: string | null;
  documentId?: string | null;
  blockId?: string | null;
  sessionId?: string | null;
  claim?: string | null;
  evidence?: string | null;
  reasoning?: string | null;
  updatedAt?: string | null;
};

export type ArgumentTrioHints = {
  missing?: string[] | null;
  hints?: string[] | null;
};

export type ArgumentTrioBlockOption = {
  id: string;
  pageIndex: number;
  orderIndex: number;
  text: string;
};

const MISSING_LABELS: Record<string, string> = {
  claim: "主张（Claim）",
  evidence: "证据（Evidence）",
  reasoning: "推理（Reasoning）",
  claim_evidence_link: "主张与证据之间的连接",
  evidence_reasoning_link: "证据与推理之间的连接",
  citation: "证据出处",
  counterargument: "可能的反例",
  counter: "可能的反例",
  assumption: "隐含假设",
};

function missingLabel(raw: string): string {
  const trimmed = raw.trim();
  return MISSING_LABELS[trimmed] ?? trimmed;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function formatSavedAt(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

type TrioSnapshot = { claim: string; evidence: string; reasoning: string };

export default function ArgumentTrio({
  documentId,
  blockId,
  sessionId,
  blocks = [],
  onBlockChange,
}: {
  documentId: string;
  blockId: string | null;
  sessionId: string | null;
  blocks?: ArgumentTrioBlockOption[];
  onBlockChange?: (blockId: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [claim, setClaim] = useState("");
  const [evidence, setEvidence] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [snapshot, setSnapshot] = useState<TrioSnapshot>({ claim: "", evidence: "", reasoning: "" });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [hints, setHints] = useState<ArgumentTrioHints | null>(null);
  const [hintsBusy, setHintsBusy] = useState(false);
  const [hintsError, setHintsError] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const loadRecord = useCallback(async () => {
    const token = ++loadTokenRef.current;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setSaveNotice(null);
    setHints(null);
    setHintsError(null);
    try {
      const record = await invoke<ArgumentTrioRecord | null>("get_argument_trio_cmd", {
        documentId,
        blockId,
      });
      if (token !== loadTokenRef.current) return;
      const next: TrioSnapshot = {
        claim: textValue(record?.claim),
        evidence: textValue(record?.evidence),
        reasoning: textValue(record?.reasoning),
      };
      setClaim(next.claim);
      setEvidence(next.evidence);
      setReasoning(next.reasoning);
      setSnapshot(next);
      setSavedAt(record?.updatedAt ?? null);
    } catch (error) {
      if (token !== loadTokenRef.current) return;
      setLoadError(errorText(error));
    } finally {
      if (token === loadTokenRef.current) setLoading(false);
    }
  }, [documentId, blockId]);

  useEffect(() => {
    setHints(null);
    setHintsError(null);
    void loadRecord();
  }, [loadRecord]);

  const dirty = claim !== snapshot.claim || evidence !== snapshot.evidence || reasoning !== snapshot.reasoning;

  function editClaim(value: string) {
    setClaim(value);
    setHints(null);
    setHintsError(null);
    setSaveNotice(null);
  }
  function editEvidence(value: string) {
    setEvidence(value);
    setHints(null);
    setHintsError(null);
    setSaveNotice(null);
  }
  function editReasoning(value: string) {
    setReasoning(value);
    setHints(null);
    setHintsError(null);
    setSaveNotice(null);
  }

  async function saveTrio() {
    setSaveError(null);
    setSaveNotice(null);
    if (!claim.trim() && !evidence.trim() && !reasoning.trim()) {
      setSaveError("三栏还是空的：请先用自己的话写下主张、证据或推理，再保存。");
      return;
    }
    setSaving(true);
    try {
      await invoke("save_argument_trio_cmd", {
        documentId,
        blockId: blockId ?? null,
        sessionId: sessionId ?? null,
        claim,
        evidence,
        reasoning,
      });
      setSnapshot({ claim, evidence, reasoning });
      setSavedAt(new Date().toISOString());
      setSaveNotice("已保存你的论证三栏（只保存在本机）。");
    } catch (error) {
      setSaveError(`保存失败：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }

  async function checkHints() {
    setHintsError(null);
    if (!claim.trim() && !evidence.trim() && !reasoning.trim()) {
      setHints(null);
      setHintsError("三栏都是空的：先写下你的论证，再检查缺失项。");
      return;
    }
    setHintsBusy(true);
    try {
      const result = await invoke<ArgumentTrioHints>("argument_trio_hints_cmd", {
        claim,
        evidence,
        reasoning,
      });
      setHints({
        missing: Array.isArray(result?.missing) ? result.missing.filter((item) => typeof item === "string") : [],
        hints: Array.isArray(result?.hints) ? result.hints.filter((item) => typeof item === "string") : [],
      });
    } catch (error) {
      setHintsError(`检查失败：${errorText(error)}`);
    } finally {
      setHintsBusy(false);
    }
  }

  const missing = hints?.missing ?? [];
  const hintQuestions = hints?.hints ?? [];

  return (
    <details
      className="parse-card argument-trio"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="argument-trio-summary">
        <span className="argument-trio-title">论证三栏</span>
        <span className="argument-trio-badge">自己写 · 只保存在本机</span>
        <span className="argument-trio-sub">主张 Claim · 证据 Evidence · 推理 Reasoning</span>
      </summary>

      <div className="argument-trio-body">
        <p className="argument-trio-intro">
          <strong>只提示缺失，不替你写</strong>；你的文本只保存在本机，不会进入参考库，也不会让 AI 生成替代段落。
          先用自己的话写下来，再点「检查我的论证」看看还缺什么。
        </p>

        <div className="argument-trio-binding">
          {onBlockChange ? (
            <label htmlFor="argument-trio-block">
              绑定段落
              <select
                id="argument-trio-block"
                value={blockId ?? ""}
                onChange={(event) => onBlockChange(event.target.value)}
                disabled={loading || saving || hintsBusy}
              >
                <option value="">文档级记录（不绑定具体段落）</option>
                {blocks.map((block) => (
                  <option key={block.id} value={block.id}>
                    第 {block.pageIndex} 页 · {block.text.replace(/\s+/g, " ").trim().slice(0, 60)}
                    {block.text.trim().length > 60 ? "…" : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <span className="argument-trio-binding-note">
            {blockId ? "当前记录绑定所选段落；切换段落后会读取该段自己的记录。" : "当前为文档级记录；也可以绑定到某个段落。"}
          </span>
        </div>

        {loading ? (
          <p className="argument-trio-state" role="status">
            正在读取这篇文献已有的论证三栏…
          </p>
        ) : loadError ? (
          <div className="argument-trio-error" role="alert">
            <p>读取已保存的论证三栏失败：{loadError}</p>
            <button type="button" className="secondary-button" onClick={() => void loadRecord()}>
              重试读取
            </button>
          </div>
        ) : (
          <>
            <div className="argument-trio-fields">
              <label className="argument-field" htmlFor="argument-claim">
                <span className="argument-field-head">
                  <span>
                    Claim · 主张 <small>作者想证明什么？</small>
                  </span>
                  <span className="argument-count">{claim.length} 字</span>
                </span>
                <textarea
                  id="argument-claim"
                  value={claim}
                  onChange={(event) => editClaim(event.target.value)}
                  rows={3}
                  placeholder="用你自己的话写下这段的主张…"
                  spellCheck={false}
                />
              </label>
              <label className="argument-field" htmlFor="argument-evidence">
                <span className="argument-field-head">
                  <span>
                    Evidence · 证据 <small>原文给出了什么依据？</small>
                  </span>
                  <span className="argument-count">{evidence.length} 字</span>
                </span>
                <textarea
                  id="argument-evidence"
                  value={evidence}
                  onChange={(event) => editEvidence(event.target.value)}
                  rows={3}
                  placeholder="写下你从原文找到的证据或数据…"
                  spellCheck={false}
                />
              </label>
              <label className="argument-field" htmlFor="argument-reasoning">
                <span className="argument-field-head">
                  <span>
                    Reasoning · 推理 <small>证据怎样一步步支持主张？</small>
                  </span>
                  <span className="argument-count">{reasoning.length} 字</span>
                </span>
                <textarea
                  id="argument-reasoning"
                  value={reasoning}
                  onChange={(event) => editReasoning(event.target.value)}
                  rows={3}
                  placeholder="写下从证据到主张的推理步骤…"
                  spellCheck={false}
                />
              </label>
            </div>

            <div className="argument-trio-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => void saveTrio()}
                disabled={saving || hintsBusy}
              >
                {saving ? "正在保存…" : "保存论证三栏"}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void checkHints()}
                disabled={hintsBusy || saving}
              >
                {hintsBusy ? "正在检查…" : "检查我的论证"}
              </button>
              <span className="argument-trio-status" role="status">
                {dirty
                  ? "有未保存的修改"
                  : savedAt
                    ? `已保存 · ${formatSavedAt(savedAt)}`
                    : "尚未保存"}
              </span>
            </div>

            {saveError ? (
              <p className="status error argument-trio-message" role="alert">
                {saveError}
              </p>
            ) : null}
            {saveNotice ? (
              <p className="reader-notice argument-trio-message" role="status">
                {saveNotice}
              </p>
            ) : null}

            {hintsError ? (
              <p className="status error argument-trio-message" role="alert">
                {hintsError}
              </p>
            ) : null}

            {hints ? (
              <div className="argument-hints" aria-live="polite">
                <h4>自查提示 · 只指出缺失，不替你写</h4>
                {missing.length === 0 && hintQuestions.length === 0 ? (
                  <p className="argument-hints-empty">
                    这一次没有检测到缺失项。请继续自己核对：你的推理是否真正连接了证据与主张？
                  </p>
                ) : null}
                {missing.length > 0 ? (
                  <div className="argument-hints-group">
                    <span className="argument-hints-label">还缺少</span>
                    <ul className="argument-hints-missing">
                      {missing.map((item) => (
                        <li key={item}>{missingLabel(item)}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {hintQuestions.length > 0 ? (
                  <div className="argument-hints-group">
                    <span className="argument-hints-label">引导问题（请自己回答）</span>
                    <ul className="argument-hints-questions">
                      {hintQuestions.map((item, index) => (
                        <li key={`${item}-${index}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <p className="argument-hints-foot">
                  以上只是本地规则算出的缺失项与问题，没有生成任何替代文本；请自己修改三栏后再保存。
                </p>
              </div>
            ) : null}
          </>
        )}
      </div>
    </details>
  );
}
