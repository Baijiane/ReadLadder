import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "./Icon";

/* ------------------------------------------------------------------------- *
 * v0.3 知识库视图
 * 所有数字都来自 knowledge_pack_status_cmd / knowledge_pack_items_cmd；
 * 不预置、不伪造版本号、条目或统计。接口字段均可缺省/null，按容错方式读取。
 * ------------------------------------------------------------------------- */

export type KnowledgeCounts = {
  items?: number | null;
  articles?: number | null;
  enabled?: number | null;
  byDiscipline?: Record<string, number> | null;
  byPatternKind?: Record<string, number> | null;
  byMove?: Record<string, number> | null;
  bySection?: Record<string, number> | null;
};

export type KnowledgeTarget = {
  initialArticles?: number | null;
  initialItems?: number | null;
  targetArticles?: number | null;
  targetItems?: number | null;
};

export type KnowledgeVersion = {
  version: string;
  state?: string | null;
  active?: boolean | null;
  importedAt?: string | null;
  bundled?: boolean | null;
  counts?: KnowledgeCounts | null;
  generatedAt?: string | null;
  description?: string | null;
};

export type KnowledgeImportLog = {
  id?: string | number | null;
  action?: string | null;
  fromVersion?: string | null;
  toVersion?: string | null;
  status?: string | null;
  createdAt?: string | null;
  note?: string | null;
};

export type KnowledgePackStatus = {
  activeVersion?: string | null;
  activeCounts?: KnowledgeCounts | null;
  target?: KnowledgeTarget | null;
  coverage?: Record<string, unknown> | null;
  licenseSummary?: Record<string, number> | null;
  moveLabels?: Record<string, string> | null;
  manifest?: Record<string, unknown> | null;
  versions?: KnowledgeVersion[] | null;
  importLog?: KnowledgeImportLog[] | null;
  normativeCount?: number | null;
};

export type KnowledgeUpdateCheck = {
  checkedAt?: string | null;
  manifestUrl?: string | null;
  currentVersion?: string | null;
  latestVersion?: string | null;
  updateAvailable?: boolean | null;
  latest?: {
    version?: string | null;
    generatedAt?: string | null;
    counts?: KnowledgeCounts | null;
    licenseSummary?: Record<string, number> | null;
    files?: unknown;
  } | null;
};

export type KnowledgePackActionResult = {
  status?: string | null;
  activeVersion?: string | null;
  previousVersion?: string | null;
};

/** ReferenceItem as returned by knowledge_pack_items_cmd (superset of v0.2). */
export type KnowledgeReferenceItem = {
  id: string;
  quote: string;
  sourceTitle?: string | null;
  authorsJson?: string | null;
  year?: number | string | null;
  venue?: string | null;
  locator?: string | null;
  doiOrUrl?: string | null;
  provenance?: string | null;
  verificationStatus?: string | null;
  functionTagsJson?: string | null;
  disciplineCode?: string | null;
  patternKind?: string | null;
  applicability?: string | null;
  builtinCatalogId?: string | null;
  builtinVersion?: string | null;
  licenseMetaJson?: string | null;
  isEnabled?: boolean | null;
  userNote?: string | null;
  licenseId?: string | null;
  licenseUrl?: string | null;
  attribution?: string | null;
  sourceDoi?: string | null;
  sourceYear?: number | string | null;
  sourceVenue?: string | null;
  quoteVerified?: boolean | null;
  moveCode?: string | null;
  sectionCode?: string | null;
  knowledgePackVersion?: string | null;
  knowledgeArticleId?: string | null;
  analysisJson?: string | null;
  argumentJson?: string | null;
  wordingFeaturesJson?: string | null;
  licenseEvidenceUrl?: string | null;
  licenseEvidenceHash?: string | null;
};

/* ------------------------------ 中文标签 ------------------------------ */

export const DISCIPLINE_LABELS: Record<string, string> = {
  oncology_immunology: "肿瘤与免疫",
  biomedicine: "生物医学",
  clinical_medicine: "临床医学",
  public_health_epidemiology: "公共卫生与流行病学",
};

export const PATTERN_KIND_LABELS: Record<string, string> = {
  exemplar_analysis: "范例解析",
  sentence_template: "句型模板",
};

export const SECTION_LABELS: Record<string, string> = {
  abstract: "摘要",
  introduction: "引言",
  methods: "方法",
  results: "结果",
  discussion: "讨论",
  conclusion: "结论",
};

export const FUNCTION_TAG_LABELS: Record<string, string> = {
  background: "研究背景",
  gap: "研究空白",
  purpose_hypothesis: "目的与假设",
  method: "研究方法",
  result: "结果呈现",
  interpretation: "结果解释",
  limitation: "研究局限",
  implication: "意义与启示",
  transition: "过渡衔接",
  other: "其他",
};

export const LICENSE_LABELS: Record<string, string> = {
  "CC-BY-4.0": "CC BY 4.0",
  "CC-BY-3.0": "CC BY 3.0",
  "CC0-1.0": "CC0 1.0",
};

export const KNOWN_LICENSES = ["CC-BY-4.0", "CC-BY-3.0", "CC0-1.0"] as const;
const DISCIPLINE_ORDER = Object.keys(DISCIPLINE_LABELS);
const PATTERN_ORDER = ["exemplar_analysis", "sentence_template"];
export const MOVE_ORDER = ["B1", "B2", "B3", "M1", "M2", "R1", "R2", "D1", "D2", "D3", "D4", "T1"];
const SECTION_ORDER = ["abstract", "introduction", "methods", "results", "discussion", "conclusion"];

const UPDATE_ACTION_LABELS: Record<string, string> = {
  import: "导入",
  bundled_import: "内置载入",
  seed: "初始化",
  update: "更新",
  apply_update: "安装更新",
  rollback: "回滚",
};

const UPDATE_STATUS_LABELS: Record<string, string> = {
  success: "成功",
  succeeded: "成功",
  completed: "完成",
  failed: "失败",
  error: "失败",
};

/* ------------------------------ 容错工具 ------------------------------ */

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** analysisJson / argumentJson 等字段可能是 JSON 字符串，也可能已是对象。 */
function parseObject(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return null;
}

export function textOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

export function countNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseStringList(value: unknown): string[] {
  let source: unknown = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      source = JSON.parse(trimmed);
    } catch {
      return [trimmed];
    }
  }
  if (!Array.isArray(source)) return [];
  return source
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      const record = asRecord(entry);
      return record ? textOf(record.name) : "";
    })
    .filter(Boolean);
}

export function uniqueStrings(value: unknown): string[] {
  const list = parseStringList(value);
  return Array.from(new Set(list));
}

function normalizeLicenseKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "-").replace(/_/g, "-");
}

export function licenseLabel(raw: string): string {
  const key = normalizeLicenseKey(raw);
  return LICENSE_LABELS[key] ?? raw.trim();
}

export function shortHash(hash: string): string {
  const clean = hash.trim().replace(/^sha256:/i, "");
  return clean.length > 14 ? `${clean.slice(0, 12)}…` : clean;
}

export function formatDateTime(value: unknown): string {
  const raw = textOf(value);
  if (!raw) return "时间未提供";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function TimeText({ value }: { value: unknown }) {
  const raw = textOf(value);
  if (!raw) return <>时间未提供</>;
  return (
    <time dateTime={raw} title={raw}>
      {formatDateTime(raw)}
    </time>
  );
}

function orderedKeys(
  source: Record<string, number> | null | undefined,
  knownOrder: readonly string[],
  includeKnownWithZero: boolean,
): string[] {
  if (!source) return [];
  const present = Object.keys(source);
  const known = knownOrder.filter(
    (key) => includeKnownWithZero || Object.prototype.hasOwnProperty.call(source, key),
  );
  const extra = present.filter((key) => !knownOrder.includes(key)).sort((a, b) => a.localeCompare(b));
  return [...known, ...extra];
}

function countRows(
  source: Record<string, number> | null | undefined,
  knownOrder: readonly string[],
  labelOf: (key: string) => string,
  includeKnownWithZero: boolean,
): { key: string; label: string; count: number }[] {
  return orderedKeys(source, knownOrder, includeKnownWithZero).map((key) => ({
    key,
    label: labelOf(key),
    count: countNumber(source?.[key]) ?? 0,
  }));
}

function versionIsActive(version: KnowledgeVersion, activeVersion?: string | null): boolean {
  if (typeof version.active === "boolean") return version.active;
  if (version.state) return version.state === "active";
  return Boolean(activeVersion) && version.version === activeVersion;
}

function truncateQuote(quote: string, max = 46): string {
  const clean = quote.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/* ------------------------------ 小组件 ------------------------------ */

function ExternalLink({
  href,
  className,
  children,
  label,
}: {
  href: string;
  className?: string;
  children: ReactNode;
  label?: string;
}) {
  return (
    <a
      className={className}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={label ?? href}
      aria-label={label}
    >
      {children}
      <span className="kb-ext-mark" aria-hidden="true">↗</span>
    </a>
  );
}

function DistributionBars({
  heading,
  rows,
  emptyText = "暂无分布数据",
  wideLabel = false,
}: {
  heading: string;
  rows: { key: string; label: string; count: number }[];
  emptyText?: string;
  wideLabel?: boolean;
}) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const max = rows.reduce((value, row) => Math.max(value, row.count), 0);
  return (
    <div className="kb-dist-block">
      <h3>{heading}</h3>
      {rows.length === 0 ? (
        <p className="kb-muted">{emptyText}</p>
      ) : (
        <ul className={`kb-bars${wideLabel ? " kb-bars-wide" : ""}`}>
          {rows.map((row) => {
            const width = max > 0 ? Math.round((row.count / max) * 100) : 0;
            const share = total > 0 ? Math.round((row.count / total) * 100) : 0;
            return (
              <li key={row.key} className="kb-bar-row">
                <span className="kb-bar-label" title={row.key}>
                  {row.label}
                </span>
                <span className="kb-bar-track" role="img" aria-label={`${row.label}：${row.count} 条，占 ${share}%`}>
                  <span
                    className="kb-bar-fill"
                    style={{ width: `${row.count > 0 ? Math.max(width, 3) : 0}%` }}
                  />
                </span>
                <span className="kb-bar-count">{row.count}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function LicenseChips({
  summary,
  emptyText = "暂无许可摘要",
}: {
  summary: Record<string, number> | null | undefined;
  emptyText?: string;
}) {
  if (!summary) return <p className="kb-muted">{emptyText}</p>;
  const rows = countRows(summary, KNOWN_LICENSES, licenseLabel, true);
  return (
    <ul className="kb-license-chips" aria-label="许可摘要">
      {rows.map((row) => (
        <li key={row.key} className={`kb-license-chip${row.count === 0 ? " kb-license-chip-zero" : ""}`}>
          <span className="kb-license-chip-name">{row.label}</span>
          <span className="kb-license-chip-count">{row.count} 条</span>
        </li>
      ))}
    </ul>
  );
}

function TargetMeter({
  label,
  current,
  goal,
  unit,
}: {
  label: string;
  current: number;
  goal: number;
  unit: string;
}) {
  const pct = goal > 0 ? Math.min(100, Math.round((current / goal) * 100)) : 0;
  return (
    <div className="kb-meter">
      <div className="kb-meter-head">
        <span>{label}</span>
        <span className="kb-meter-value">
          {current} / {goal} {unit} · {pct}%
        </span>
      </div>
      <div
        className="kb-meter-track"
        role="progressbar"
        aria-label={`${label}：已交付 ${current} ${unit}，里程碑 ${goal} ${unit}`}
        aria-valuemin={0}
        aria-valuemax={goal}
        aria-valuenow={Math.min(current, goal)}
      >
        <span className="kb-meter-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function KnowledgeItemCard({
  item,
  moveLabels,
  activeVersion,
  busy,
  onToggle,
  compact = false,
}: {
  item: KnowledgeReferenceItem;
  moveLabels: Record<string, string>;
  activeVersion: string | null;
  busy: boolean;
  onToggle: (item: KnowledgeReferenceItem) => void;
  /** 浏览视图用的紧凑版：只保留 quote / 分层解析 / 论证 / 来源 / 许可 / 启用开关。 */
  compact?: boolean;
}) {
  const analysis = parseObject(item.analysisJson);
  const argument = parseObject(item.argumentJson);
  const wording = parseObject(item.wordingFeaturesJson);
  const licenseMeta = parseObject(item.licenseMetaJson);

  const licenseId =
    textOf(item.licenseId) || textOf(licenseMeta?.license_id) || textOf(licenseMeta?.licenseId);
  const licenseUrl =
    textOf(item.licenseUrl) || textOf(licenseMeta?.license_url) || textOf(licenseMeta?.licenseUrl);
  const attribution = textOf(item.attribution) || textOf(licenseMeta?.attribution);
  const evidenceUrl =
    textOf(item.licenseEvidenceUrl) ||
    textOf(licenseMeta?.evidence_url) ||
    textOf(licenseMeta?.evidenceUrl) ||
    textOf(licenseMeta?.license_evidence_url);
  const evidenceHash =
    textOf(item.licenseEvidenceHash) ||
    textOf(licenseMeta?.evidence_sha256) ||
    textOf(licenseMeta?.license_evidence_hash) ||
    textOf(licenseMeta?.evidenceSha256);

  const authors = parseStringList(item.authorsJson);
  const year = textOf(item.sourceYear) || textOf(item.year);
  const venue = textOf(item.sourceVenue) || textOf(item.venue);
  const sourceTitle = textOf(item.sourceTitle);
  const doiRaw = (textOf(item.sourceDoi) || textOf(item.doiOrUrl)).replace(/^doi:\s*/i, "");
  let doiHref = "";
  let doiLabel = "";
  if (doiRaw) {
    if (/^https?:\/\//i.test(doiRaw)) {
      doiHref = doiRaw;
      doiLabel = doiRaw;
    } else {
      const bare = doiRaw.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
      doiHref = `https://doi.org/${encodeURI(bare)}`;
      doiLabel = bare;
    }
  }

  const analysisRows: { label: string; value: string; lang: string }[] = [];
  const analysisMap: [string, string][] = [
    ["architecture", "字面与含义"],
    ["wording", "语义与逻辑"],
    ["expression", "写作动作"],
    ["template", "可迁移模板"],
  ];
  for (const [key, label] of analysisMap) {
    const value = textOf(analysis?.[key]);
    if (value) analysisRows.push({ label, value, lang: key === "template" ? "en" : "zh-CN" });
  }

  const argumentRows: { label: string; value: string }[] = [];
  for (const [key, label] of [
    ["claim", "主张（Claim）"],
    ["evidence", "证据（Evidence）"],
    ["reasoning", "推理（Reasoning）"],
  ] as const) {
    const value = textOf(argument?.[key]);
    if (value) argumentRows.push({ label, value });
  }

  const wordingRows: { label: string; values: string[] }[] = [];
  for (const [key, label] of [
    ["signals", "信号词"],
    ["hedges", "模糊限制语"],
    ["stance", "立场表达"],
  ] as const) {
    const values = uniqueStrings(wording?.[key]);
    if (values.length > 0) wordingRows.push({ label, values });
  }

  const functionTags = uniqueStrings(item.functionTagsJson).map(
    (tag) => FUNCTION_TAG_LABELS[tag] ?? tag,
  );
  const disciplineCode = textOf(item.disciplineCode);
  const patternKind = textOf(item.patternKind);
  const moveCode = textOf(item.moveCode);
  const sectionCode = textOf(item.sectionCode);
  const moveLabel = moveCode ? textOf(moveLabels?.[moveCode]) : "";
  const applicability = textOf(item.applicability);
  const enabled = item.isEnabled !== false;
  const packVersion =
    textOf(item.knowledgePackVersion) || textOf(item.builtinVersion) || activeVersion || "";
  const verified = item.quoteVerified === true;
  const verifyLabel =
    item.quoteVerified === true
      ? "✓ 原句已核验"
      : item.quoteVerified === false
        ? "原句未核验"
        : "核验状态未知";
  const verifyClass = verified
    ? "kb-verify kb-verify-ok"
    : item.quoteVerified === false
      ? "kb-verify kb-verify-warn"
      : "kb-verify kb-verify-unknown";

  return (
    <article
      className={`kb-item${compact ? " kb-item-compact" : ""}${enabled ? "" : " kb-item-disabled"}`}
      aria-label={`知识条目：${truncateQuote(item.quote, 60)}`}
    >
      <div className="kb-item-chips">
        {disciplineCode ? (
          <span className="kb-chip kb-chip-discipline" title={disciplineCode}>
            {DISCIPLINE_LABELS[disciplineCode] ?? disciplineCode}
          </span>
        ) : null}
        {moveCode ? (
          <span className="kb-chip kb-chip-move" title={`move_code：${moveCode}`}>
            写作动作 {moveCode}
            {moveLabel ? ` · ${moveLabel}` : ""}
          </span>
        ) : null}
        {sectionCode ? (
          <span className="kb-chip kb-chip-section" title={`section_code：${sectionCode}`}>
            章节 · {SECTION_LABELS[sectionCode] ?? sectionCode}
            {SECTION_LABELS[sectionCode] ? <span className="kb-code">{sectionCode}</span> : null}
          </span>
        ) : null}
        {patternKind ? (
          <span className="kb-chip kb-chip-pattern" title={`patternKind：${patternKind}`}>
            {PATTERN_KIND_LABELS[patternKind] ?? patternKind}
            {PATTERN_KIND_LABELS[patternKind] ? <span className="kb-code">{patternKind}</span> : null}
          </span>
        ) : null}
        <span className={verifyClass}>{verifyLabel}</span>
        {!enabled ? <span className="kb-chip kb-chip-disabled">已禁用 · 不参与检索</span> : null}
      </div>

      <blockquote className="kb-quote" lang="en">
        <span className="kb-quote-mark" aria-hidden="true">“</span>
        {item.quote}
        <span className="kb-quote-mark" aria-hidden="true">”</span>
      </blockquote>

      {analysisRows.length > 0 ? (
        <dl className="kb-analysis" aria-label="分层解析">
          {analysisRows.map((row) => (
            <div
              key={row.label}
              className={`kb-analysis-row${row.lang === "en" ? " kb-analysis-template" : ""}`}
            >
              <dt>{row.label}</dt>
              <dd lang={row.lang}>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : item.analysisJson && !analysis ? (
        <p className="kb-muted kb-small">该条目的分层解析暂不可读。</p>
      ) : null}

      {argumentRows.length > 0 ? (
        <details className="kb-argument">
          <summary>
            {compact ? "论证三栏 · 主张 / 证据 / 推理" : "论证三栏 · 主张 / 证据 / 推理（展开查看）"}
          </summary>
          <dl>
            {argumentRows.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}

      {!compact && wordingRows.length > 0 ? (
        <details className="kb-wording">
          <summary>措辞特征（写作信号）</summary>
          <dl>
            {wordingRows.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd>
                  <ul className="kb-tags">
                    {row.values.map((value) => (
                      <li key={value} className="kb-tag">
                        {value}
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}

      {!compact && applicability ? (
        <p className="kb-applicability">
          <span className="kb-inline-label">适用场景</span>
          {applicability}
        </p>
      ) : null}

      {!compact && functionTags.length > 0 ? (
        <div className="kb-function-row">
          <span className="kb-inline-label">功能</span>
          <ul className="kb-tags" aria-label="功能标签">
            {functionTags.map((tag) => (
              <li key={tag} className="kb-tag">
                {tag}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="kb-source">
        <div className="kb-source-main">
          <p className="kb-source-title">{sourceTitle || "来源标题未提供"}</p>
          <p className="kb-source-meta">
            {authors.length > 0 ? authors.join("、") : "作者未提供"}
            {year ? ` · ${year}` : ""}
            {venue ? ` · ${venue}` : ""}
          </p>
        </div>
        {doiHref ? (
          <ExternalLink
            className="kb-doi"
            href={doiHref}
            label={`在新窗口打开 DOI：${doiHref}`}
          >
            DOI：{doiLabel}
          </ExternalLink>
        ) : null}
      </div>

      <div className="kb-license-row">
        {licenseId ? (
          licenseUrl ? (
            <ExternalLink
              className="kb-license-badge"
              href={licenseUrl}
              label={`查看许可 ${licenseLabel(licenseId)}：${licenseUrl}`}
            >
              {licenseLabel(licenseId)}
            </ExternalLink>
          ) : (
            <span className="kb-license-badge">{licenseLabel(licenseId)}</span>
          )
        ) : (
          <span className="kb-license-badge kb-license-missing">许可未标注</span>
        )}
        {attribution ? <span className="kb-attribution">署名：{attribution}</span> : null}
        <span className="kb-license-evidence">
          {evidenceUrl ? (
            <ExternalLink
              className="kb-text-link"
              href={evidenceUrl}
              label={`查看许可证据：${evidenceUrl}`}
            >
              许可证据
            </ExternalLink>
          ) : null}
          {evidenceHash ? (
            <span className="kb-evidence-hash" title={`完整 SHA-256：${evidenceHash}`}>
              哈希 <code>{shortHash(evidenceHash)}</code>
            </span>
          ) : null}
        </span>
      </div>

      {compact ? (
        <div className="kb-item-foot kb-item-foot-compact">
          <div className="kb-item-foot-meta">
            {packVersion ? (
              <span>
                版本 <code>{packVersion}</code>
              </span>
            ) : null}
            <span title={item.id}>
              <code>{item.id}</code>
            </span>
          </div>
          <button
            type="button"
            className="v4-ghost-button kb-toggle-button"
            onClick={() => onToggle(item)}
            disabled={busy}
            aria-label={enabled ? `禁用条目（从检索池移除）：${truncateQuote(item.quote, 30)}` : `重新启用条目：${truncateQuote(item.quote, 30)}`}
          >
            {busy ? "处理中…" : enabled ? "禁用" : "启用"}
          </button>
        </div>
      ) : (
        <div className="kb-item-foot">
          <div className="kb-item-foot-meta">
            <span title={item.id}>
              条目 ID：<code>{item.id}</code>
            </span>
            {packVersion ? (
              <span>
                知识包版本：<code>{packVersion}</code>
              </span>
            ) : null}
            {item.userNote ? <span>我的笔记：{item.userNote}</span> : null}
          </div>
          <button
            type="button"
            className="secondary-button kb-toggle-button"
            onClick={() => onToggle(item)}
            disabled={busy}
            aria-label={enabled ? `禁用条目（从检索池移除）：${truncateQuote(item.quote, 30)}` : `重新启用条目：${truncateQuote(item.quote, 30)}`}
          >
            {busy ? "处理中…" : enabled ? "禁用（移出检索池）" : "重新启用"}
          </button>
        </div>
      )}
    </article>
  );
}

/* ------------------------------ 主视图 ------------------------------ */

export type Filters = {
  query: string;
  discipline: string;
  moveCode: string;
  patternKind: string;
  sectionCode: string;
};

export const EMPTY_FILTERS: Filters = {
  query: "",
  discipline: "",
  moveCode: "",
  patternKind: "",
  sectionCode: "",
};

export function buildSearchText(item: KnowledgeReferenceItem, moveLabels: Record<string, string>): string {
  const analysis = parseObject(item.analysisJson);
  const argument = parseObject(item.argumentJson);
  const parts: (string | null | undefined)[] = [
    item.quote,
    item.sourceTitle,
    item.venue,
    item.sourceVenue,
    item.applicability,
    item.attribution,
    item.userNote,
    item.disciplineCode,
    item.moveCode,
    item.sectionCode,
    item.patternKind,
    item.licenseId,
    ...parseStringList(item.authorsJson),
    ...uniqueStrings(item.functionTagsJson).map((tag) => FUNCTION_TAG_LABELS[tag] ?? tag),
  ];
  if (item.disciplineCode) parts.push(DISCIPLINE_LABELS[item.disciplineCode]);
  if (item.moveCode) parts.push(moveLabels[item.moveCode]);
  if (item.patternKind) parts.push(PATTERN_KIND_LABELS[item.patternKind]);
  if (item.sectionCode) parts.push(SECTION_LABELS[item.sectionCode]);
  if (analysis) {
    for (const value of Object.values(analysis)) if (typeof value === "string") parts.push(value);
  }
  if (argument) {
    for (const value of Object.values(argument)) if (typeof value === "string") parts.push(value);
  }
  return parts.filter(Boolean).join(" ").toLocaleLowerCase();
}

export function sortedOptions(values: (string | null | undefined)[], order: readonly string[]): string[] {
  const set = new Set<string>();
  for (const value of values) if (value && value.trim()) set.add(value.trim());
  return Array.from(set).sort((a, b) => {
    const ai = order.indexOf(a);
    const bi = order.indexOf(b);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.localeCompare(b);
  });
}

/**
 * v0.4 设置 → 知识库管理：版本、覆盖、许可、更新与回滚都在这里；
 * 日常浏览与搜索放在一级「知识库」页面（KnowledgeBrowseView）。
 */
export default function KnowledgeBaseView({ onOpenBrowse }: { onOpenBrowse?: () => void } = {}) {
  const [status, setStatus] = useState<KnowledgePackStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [items, setItems] = useState<KnowledgeReferenceItem[]>([]);
  const [itemsLoading, setItemsLoading] = useState(true);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);

  // 手动更新
  const [manifestUrl, setManifestUrl] = useState("");
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [updateCheck, setUpdateCheck] = useState<KnowledgeUpdateCheck | null>(null);
  const [updateConfirm, setUpdateConfirm] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);

  // 版本回滚
  const [rollbackTarget, setRollbackTarget] = useState<string | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);

  // 条目启用/禁用
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null);
  const [toggleNotice, setToggleNotice] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const loadStatus = useCallback(async (silent = false) => {
    if (!silent) setStatusLoading(true);
    try {
      const next = await invoke<KnowledgePackStatus>("knowledge_pack_status_cmd");
      setStatus(next ?? {});
      setStatusError(null);
      return next;
    } catch (error) {
      setStatusError(errorText(error));
      throw error;
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const loadItems = useCallback(async (silent = false) => {
    if (!silent) setItemsLoading(true);
    try {
      const list = await invoke<KnowledgeReferenceItem[]>("knowledge_pack_items_cmd", {
        filter: { includeDisabled: true },
      });
      if (!Array.isArray(list)) throw new Error("知识条目返回格式异常");
      setItems(list);
      setItemsError(null);
      return list;
    } catch (error) {
      setItemsError(errorText(error));
      throw error;
    } finally {
      setItemsLoading(false);
    }
  }, []);

  const reloadAll = useCallback(
    async (silent = false): Promise<boolean> => {
      const results = await Promise.allSettled([loadStatus(silent), loadItems(silent)]);
      return results.every((result) => result.status === "fulfilled");
    },
    [loadStatus, loadItems],
  );

  useEffect(() => {
    void loadStatus().catch(() => undefined);
    void loadItems().catch(() => undefined);
  }, [loadStatus, loadItems]);

  async function refreshAll() {
    setRefreshing(true);
    await reloadAll(true);
    setRefreshing(false);
  }

  const moveLabels = useMemo<Record<string, string>>(() => {
    const labels = status?.moveLabels;
    if (!labels || typeof labels !== "object") return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(labels)) {
      if (typeof value === "string" && value.trim()) result[key] = value.trim();
    }
    return result;
  }, [status]);

  const counts = status?.activeCounts ?? null;
  const activeVersion = textOf(status?.activeVersion) || null;
  const articleCount = countNumber(counts?.articles) ?? 0;
  const itemCount = countNumber(counts?.items) ?? 0;
  const enabledCount = countNumber(counts?.enabled);
  const target = status?.target ?? null;
  const versions = useMemo(() => {
    const raw = status?.versions;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (version): version is KnowledgeVersion =>
        Boolean(version) && typeof version === "object" && typeof version.version === "string" && version.version.trim() !== "",
    );
  }, [status]);
  const importLog = useMemo(() => {
    const raw = status?.importLog;
    return Array.isArray(raw) ? raw.filter((entry) => entry && typeof entry === "object") : [];
  }, [status]);

  const targetGoals = useMemo(() => {
    if (!target) return [];
    const goals: { label: string; current: number; goal: number; unit: string }[] = [];
    if (typeof target.initialArticles === "number" && target.initialArticles > 0) {
      goals.push({ label: "初始里程碑 · 文章", current: articleCount, goal: target.initialArticles, unit: "篇" });
    }
    if (typeof target.initialItems === "number" && target.initialItems > 0) {
      goals.push({ label: "初始里程碑 · 知识条目", current: itemCount, goal: target.initialItems, unit: "条" });
    }
    if (typeof target.targetArticles === "number" && target.targetArticles > 0) {
      goals.push({ label: "完整目标 · 文章", current: articleCount, goal: target.targetArticles, unit: "篇" });
    }
    if (typeof target.targetItems === "number" && target.targetItems > 0) {
      goals.push({ label: "完整目标 · 知识条目", current: itemCount, goal: target.targetItems, unit: "条" });
    }
    return goals;
  }, [target, articleCount, itemCount]);

  const disciplineOptions = useMemo(
    () =>
      sortedOptions(
        [
          ...DISCIPLINE_ORDER,
          ...Object.keys(counts?.byDiscipline ?? {}),
          ...items.map((item) => item.disciplineCode),
        ],
        DISCIPLINE_ORDER,
      ),
    [counts, items],
  );
  const moveOptions = useMemo(
    () =>
      sortedOptions(
        [...Object.keys(counts?.byMove ?? {}), ...items.map((item) => item.moveCode)],
        MOVE_ORDER,
      ),
    [counts, items],
  );
  const patternOptions = useMemo(
    () =>
      sortedOptions(
        [...Object.keys(counts?.byPatternKind ?? {}), ...items.map((item) => item.patternKind)],
        PATTERN_ORDER,
      ),
    [counts, items],
  );
  const sectionOptions = useMemo(
    () =>
      sortedOptions(
        [...Object.keys(counts?.bySection ?? {}), ...items.map((item) => item.sectionCode)],
        SECTION_ORDER,
      ),
    [counts, items],
  );

  const filteredItems = useMemo(() => {
    const tokens = filters.query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      if (filters.discipline && (item.disciplineCode ?? "") !== filters.discipline) return false;
      if (filters.moveCode && (item.moveCode ?? "") !== filters.moveCode) return false;
      if (filters.patternKind && (item.patternKind ?? "") !== filters.patternKind) return false;
      if (filters.sectionCode && (item.sectionCode ?? "") !== filters.sectionCode) return false;
      if (tokens.length > 0) {
        const haystack = buildSearchText(item, moveLabels);
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });
  }, [items, filters, moveLabels]);

  const filtersActive =
    filters.query.trim() !== "" ||
    filters.discipline !== "" ||
    filters.moveCode !== "" ||
    filters.patternKind !== "" ||
    filters.sectionCode !== "";

  function setFilter<K extends keyof Filters>(key: K, value: Filters[K]) {
    setFilters((previous) => ({ ...previous, [key]: value }));
  }

  const disciplineRows = useMemo(
    () =>
      countRows(
        counts?.byDiscipline,
        DISCIPLINE_ORDER,
        (key) => DISCIPLINE_LABELS[key] ?? key,
        true,
      ),
    [counts],
  );
  const moveRows = useMemo(
    () => countRows(counts?.byMove, MOVE_ORDER, (key) => (moveLabels[key] ? `${key} · ${moveLabels[key]}` : key), false),
    [counts, moveLabels],
  );
  const patternRows = useMemo(
    () => countRows(counts?.byPatternKind, PATTERN_ORDER, (key) => PATTERN_KIND_LABELS[key] ?? key, false),
    [counts],
  );
  const sectionRows = useMemo(
    () => countRows(counts?.bySection, SECTION_ORDER, (key) => SECTION_LABELS[key] ?? key, false),
    [counts],
  );

  /* ----------------------------- 更新动作 ----------------------------- */

  async function checkForUpdate() {
    const url = manifestUrl.trim();
    setCheckError(null);
    setApplyError(null);
    setUpdateNotice(null);
    setUpdateCheck(null);
    setUpdateConfirm(false);
    if (!url) {
      setCheckError("请先填写管理员/发布者提供的 knowledge-pack manifest 地址。当前版本仍然生效，未改动。");
      return;
    }
    setCheckBusy(true);
    try {
      const result = await invoke<KnowledgeUpdateCheck>("knowledge_pack_check_update_cmd", {
        manifestUrl: url,
      });
      if (!result || typeof result !== "object") {
        setCheckError("检查更新失败：返回为空。旧版本仍然生效，未改动。");
        return;
      }
      setUpdateCheck(result);
    } catch (error) {
      setCheckError(`检查更新失败：${errorText(error)}。旧版本仍然生效，未改动。`);
    } finally {
      setCheckBusy(false);
    }
  }

  async function applyUpdate() {
    if (!updateCheck) return;
    const latestVersion = textOf(updateCheck.latestVersion) || textOf(updateCheck.latest?.version);
    const url = textOf(updateCheck.manifestUrl) || manifestUrl.trim();
    setApplyError(null);
    setUpdateNotice(null);
    if (!latestVersion) {
      setApplyError("检查结果缺少最新版本号，无法安装更新。旧版本仍然生效，未改动。");
      return;
    }
    if (!url) {
      setApplyError("缺少 manifest 地址，请重新填写并检查更新。旧版本仍然生效，未改动。");
      return;
    }
    if (!updateConfirm) {
      setApplyError("请先勾选确认，再安装更新。旧版本仍然生效，未改动。");
      return;
    }
    setApplyBusy(true);
    try {
      const result = await invoke<KnowledgePackActionResult>("knowledge_pack_apply_update_cmd", {
        manifestUrl: url,
        expectedVersion: latestVersion,
        confirmed: true,
      });
      const previous = textOf(result?.previousVersion) || updateCheck.currentVersion || activeVersion || "";
      const next = textOf(result?.activeVersion) || latestVersion;
      const refreshed = await reloadAll(true);
      setUpdateCheck(null);
      setUpdateConfirm(false);
      setUpdateNotice(
        refreshed
          ? `已安装更新：当前版本 ${next}${previous ? `（此前 ${previous}）` : ""}。旧版本已保留，可在版本历史中回滚。`
          : `更新已安装：当前版本 ${next}${previous ? `（此前 ${previous}）` : ""}。旧版本已保留；但状态刷新失败，请点击「刷新」重试。`,
      );
    } catch (error) {
      setApplyError(`安装更新失败：${errorText(error)}。旧版本仍然生效，未改动。`);
    } finally {
      setApplyBusy(false);
    }
  }

  async function confirmRollback() {
    if (!rollbackTarget) return;
    const version = rollbackTarget;
    setRollbackBusy(true);
    setRollbackError(null);
    setRollbackNotice(null);
    try {
      const result = await invoke<KnowledgePackActionResult>("knowledge_pack_rollback_cmd", {
        version,
        confirmed: true,
      });
      const previous = textOf(result?.previousVersion) || activeVersion || "";
      const next = textOf(result?.activeVersion) || version;
      const refreshed = await reloadAll(true);
      setRollbackTarget(null);
      setRollbackNotice(
        refreshed
          ? `已回滚：当前版本 ${next}${previous ? `（此前 ${previous}）` : ""}。`
          : `已回滚：当前版本 ${next}。但状态刷新失败，请点击「刷新」重试。`,
      );
    } catch (error) {
      setRollbackError(`回滚失败：${errorText(error)}。当前版本仍然生效，未改动。`);
    } finally {
      setRollbackBusy(false);
    }
  }

  async function toggleItem(item: KnowledgeReferenceItem) {
    if (toggleBusyId) return;
    const enable = item.isEnabled === false;
    setToggleBusyId(item.id);
    setToggleError(null);
    setToggleNotice(null);
    try {
      await invoke("set_reference_enabled_cmd", { id: item.id, enabled: enable });
      setToggleNotice(
        enable
          ? "已重新启用该条目，它已回到检索池。"
          : "已禁用该条目，它已从检索池移除；可随时重新启用。",
      );
      await reloadAll(true);
    } catch (error) {
      setToggleError(`操作失败：${errorText(error)}`);
    } finally {
      setToggleBusyId(null);
    }
  }

  /* ------------------------------ 渲染 ------------------------------ */

  const pageHeader = (
    <header className="v4-subhead v4-kbadmin-head">
      <div>
        <p className="v4-eyebrow">内置 · 生物医学开放许可知识库</p>
        <h1>知识库管理</h1>
        <p className="v4-subhead-sub">版本、许可与更新都在这里；日常看条目、搜好句请回「知识库」。</p>
      </div>
      <div className="v4-kbadmin-actions">
        {onOpenBrowse ? (
          <button type="button" className="v4-ghost-button" onClick={onOpenBrowse}>
            <Icon name="book-marked" size={15} />
            去浏览知识库
          </button>
        ) : null}
        <button
          type="button"
          className="v4-ghost-button"
          onClick={() => void refreshAll()}
          disabled={refreshing || statusLoading || itemsLoading}
        >
          <Icon name="refresh" size={15} className={refreshing ? "v4-spin" : undefined} />
          {refreshing ? "正在刷新…" : "刷新"}
        </button>
      </div>
    </header>
  );

  if (!status && statusLoading) {
    return (
      <div className="kb-admin" data-kb-admin="true">
        {pageHeader}
        <div className="kb-loading" role="status" aria-live="polite">
          <span className="kb-loading-dot" aria-hidden="true" />
          正在读取知识库状态…
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="kb-admin" data-kb-admin="true">
        {pageHeader}
        <section className="info-panel kb-error-panel" role="alert">
          <h2>知识库状态读取失败</h2>
          <p className="kb-inline-error">错误：{statusError ?? "未读取到知识库状态"}</p>
          <p className="kb-muted">暂时无法显示版本、统计与更新信息。你可以重试；已经生效的本地数据不会因此改动。</p>
          <button
            type="button"
            className="primary-button"
            onClick={() => void refreshAll()}
            disabled={refreshing || statusLoading}
          >
            {refreshing ? "正在重试…" : "重试"}
          </button>
        </section>
      </div>
    );
  }

  return (
    <div className="kb-admin" data-kb-admin="true">
      {pageHeader}

      {statusError ? (
        <div className="kb-banner kb-banner-error" role="alert">
          <span>知识库状态刷新失败：{statusError}。以下为上次读取的内容。</span>
          <button type="button" className="text-button" onClick={() => void refreshAll()}>
            重试
          </button>
        </div>
      ) : null}

      {/* 1. 状态总览 */}
      <section className="info-panel kb-hero" aria-labelledby="kb-hero-heading">
        <div className="kb-hero-head">
          <div>
            <p className="eyebrow">内置 · 生物医学开放许可知识库</p>
            <h2 id="kb-hero-heading">
              {activeVersion ? `当前版本 ${activeVersion}` : "尚未载入知识库包"}
            </h2>
            <p className="kb-hero-desc">
              {activeVersion
                ? "每条条目都是一段可核验的英文原句，配上中文分层解析、论证三栏、写作动作与许可证据。"
                : "还没有生效的知识包。请在下方「版本与更新」手动检查并安装，或点击右上角刷新。"}
            </p>
          </div>
          <div className="kb-hero-metrics" aria-label="已交付数量">
            <div className="kb-metric">
              <span className="kb-metric-value">{articleCount}</span>
              <span className="kb-metric-label">篇文章摘录</span>
            </div>
            <div className="kb-metric">
              <span className="kb-metric-value">{itemCount}</span>
              <span className="kb-metric-label">条知识条目</span>
            </div>
            {enabledCount !== null ? (
              <div className="kb-metric kb-metric-soft">
                <span className="kb-metric-value">{enabledCount}</span>
                <span className="kb-metric-label">条已启用</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="kb-targets">
          <div className="kb-targets-head">
            <h3>已交付与目标</h3>
            <p className="kb-targets-note">
              目标来自状态接口；验收参考区间：初始 20–40 篇 / 80–160 条，完整目标 60–120 篇 / 200–400 条。
            </p>
          </div>
          {targetGoals.length > 0 ? (
            <div className="kb-target-grid">
              {targetGoals.map((goal) => (
                <TargetMeter key={goal.label} {...goal} />
              ))}
            </div>
          ) : (
            <p className="kb-muted">
              状态接口暂未提供目标数据。当前已交付 {articleCount} 篇文章摘录、{itemCount} 条知识条目。
            </p>
          )}
          <p className="kb-hero-meta">
            {versions.length > 0 ? <span>共 {versions.length} 个本地版本</span> : null}
            {importLog.length > 0 ? <span>导入日志 {importLog.length} 条</span> : null}
            {typeof status.normativeCount === "number" ? (
              <span>规范注释 {status.normativeCount} 条</span>
            ) : null}
            {activeVersion ? <span>当前生效：{activeVersion}</span> : null}
          </p>
        </div>
      </section>

      {/* 2. 许可 + 分布 */}
      <div className="kb-top-grid">
        <section className="info-panel kb-policy" aria-labelledby="kb-policy-heading">
          <h2 id="kb-policy-heading">许可摘要与来源政策</h2>
          <LicenseChips summary={status.licenseSummary} />
          <ul className="kb-policy-list">
            <li>
              <strong>许可范围：</strong>只接收文章级（article-level）的 CC0 1.0、CC BY 4.0、CC BY 3.0；不接受 NC / ND / SA 或来源不明的材料。
            </li>
            <li>
              <strong>短摘录：</strong>每条只摘录原文中的短句或片段，保留来源标题、作者、年份与可点击的 DOI，不搬运全文。
            </li>
            <li>
              <strong>不是公共领域：</strong>CC BY 摘录仍受版权保护、必须保留署名（attribution）；只有 CC0 才属于公共领域。
            </li>
            <li>
              <strong>不自动抓取：</strong>知识库不会自动联网抓取或更新；仅在你填写 manifest 地址并明确确认后，才会检查或安装更新。
            </li>
          </ul>
        </section>

        <section className="info-panel kb-distributions" aria-labelledby="kb-dist-heading">
          <h2 id="kb-dist-heading">分布概览</h2>
          {counts ? (
            <div className="kb-dist-grid">
              <DistributionBars heading="学科分布（4 学科）" rows={disciplineRows} />
              <DistributionBars heading="句型类型分布" rows={patternRows} />
              <DistributionBars heading="写作动作（Move）分布" rows={moveRows} wideLabel />
              <DistributionBars heading="章节分布" rows={sectionRows} />
            </div>
          ) : (
            <p className="kb-muted">尚未载入知识包，暂无分布数据。</p>
          )}
        </section>
      </div>

      {/* 3. 版本历史与手动更新 */}
      <section className="info-panel kb-versions" aria-labelledby="kb-versions-heading">
        <div className="kb-section-head">
          <div>
            <h2 id="kb-versions-heading">版本历史与更新</h2>
            <p className="kb-section-sub">安装更新或回滚后旧版本会保留在这里；回滚只切换当前生效版本。</p>
          </div>
          <span className="kb-count-pill">{versions.length} 个版本</span>
        </div>

        {versions.length === 0 ? (
          <p className="kb-muted">暂无版本记录。首次载入知识包后，这里会显示版本历史与回滚入口。</p>
        ) : (
          <ul className="kb-version-list" aria-label="知识包版本历史">
            {versions.map((version) => {
              const active = versionIsActive(version, activeVersion);
              const vCounts = version.counts ?? null;
              const vArticles = countNumber(vCounts?.articles);
              const vItems = countNumber(vCounts?.items);
              return (
                <li
                  key={version.version}
                  className={`kb-version-row${active ? " kb-version-active" : ""}`}
                  data-version={version.version}
                >
                  <div className="kb-version-main">
                    <div className="kb-version-title">
                      <strong className="kb-version-name">{version.version}</strong>
                      {active ? (
                        <span className="kb-badge kb-badge-active">当前生效 · active</span>
                      ) : (
                        <span className="kb-badge kb-badge-history">
                          {(version.state ?? "superseded") === "superseded" ? "历史版本 · superseded" : version.state}
                        </span>
                      )}
                      {version.bundled === true ? <span className="kb-badge kb-badge-bundled">内置 · bundled</span> : null}
                      {version.description ? <span className="kb-version-desc">{version.description}</span> : null}
                    </div>
                    <p className="kb-version-meta">
                      <span>
                        导入时间：<TimeText value={version.importedAt} />
                      </span>
                      <span>
                        · 计数：{vArticles !== null || vItems !== null ? `${vArticles ?? 0} 篇文章摘录 / ${vItems ?? 0} 条知识条目` : "未提供"}
                      </span>
                      {textOf(version.generatedAt) ? (
                        <span>
                          · 生成时间：<TimeText value={version.generatedAt} />
                        </span>
                      ) : null}
                    </p>
                  </div>
                  {active ? (
                    <span className="kb-version-active-mark" aria-label="当前生效版本">
                      ✓ 生效中
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="secondary-button kb-rollback-button"
                      onClick={() => {
                        setRollbackTarget(version.version);
                        setRollbackError(null);
                        setRollbackNotice(null);
                      }}
                      disabled={rollbackBusy}
                    >
                      回滚到此版本
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {rollbackTarget ? (
          <div className="kb-confirm-panel" role="group" aria-label="确认回滚">
            <p>
              <strong>确认回滚到 {rollbackTarget}？</strong> 回滚后它将成为当前生效版本，当前版本仍保留在版本历史中，可再次切回。
            </p>
            <div className="kb-confirm-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => void confirmRollback()}
                disabled={rollbackBusy}
              >
                {rollbackBusy ? "正在回滚…" : "确认回滚"}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => setRollbackTarget(null)}
                disabled={rollbackBusy}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
        {rollbackError ? (
          <p className="kb-inline-error" role="alert">
            {rollbackError}
          </p>
        ) : null}
        {rollbackNotice ? (
          <p className="kb-inline-success" role="status">
            {rollbackNotice}
          </p>
        ) : null}

        {importLog.length > 0 ? (
          <details className="kb-importlog">
            <summary>导入与更新日志（{importLog.length}）</summary>
            <ul className="kb-log-list">
              {importLog.map((entry, index) => (
                <li key={`${textOf(entry.id) || "log"}-${index}`}>
                  <span className="kb-log-time">
                    <TimeText value={entry.createdAt} />
                  </span>
                  <span>{UPDATE_ACTION_LABELS[textOf(entry.action)] ?? (textOf(entry.action) || "操作")}</span>
                  <span className="kb-log-transition">
                    {textOf(entry.fromVersion) || "—"} → {textOf(entry.toVersion) || "—"}
                  </span>
                  <span>{UPDATE_STATUS_LABELS[textOf(entry.status)] ?? (textOf(entry.status) || "状态未知")}</span>
                  {textOf(entry.note) ? <span className="kb-log-note">{entry.note}</span> : null}
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <details className="kb-update-details" id="kb-update">
          <summary>
            <span className="kb-update-summary-title">手动检查更新与安装</span>
            <span className="kb-update-summary-hint">
              默认折叠 · 不自动联网；仅在你填写 manifest 地址并确认后检查与安装
            </span>
          </summary>
          <div className="kb-update-body">
            <div className="kb-field kb-update-field">
              <label htmlFor="kb-manifest-url">
                Manifest URL（管理员/发布者提供的 knowledge-pack manifest 地址）
              </label>
              <input
                id="kb-manifest-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://…/knowledge-pack.manifest.json"
                value={manifestUrl}
                onChange={(event) => setManifestUrl(event.target.value)}
                aria-describedby="kb-manifest-help"
              />
              <p id="kb-manifest-help" className="kb-help">
                应用没有预置任何更新地址。只有你在这里填入管理员或发布者提供的 manifest 地址，并点击「检查更新」后，才会读取该地址。
              </p>
            </div>
            <div className="kb-update-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => void checkForUpdate()}
                disabled={checkBusy || applyBusy}
              >
                {checkBusy ? "正在检查更新…" : "检查更新"}
              </button>
            </div>

            {checkError ? (
              <p className="kb-inline-error" role="alert">
                {checkError}
              </p>
            ) : null}

            {updateCheck ? (
              <div className="kb-update-result" aria-live="polite">
                <div className="kb-update-result-head">
                  <strong>
                    {updateCheck.updateAvailable === true
                      ? "发现可用更新"
                      : updateCheck.updateAvailable === false
                        ? "已是最新版本"
                        : "检查完成"}
                  </strong>
                  <span className="kb-muted">
                    检查时间：<TimeText value={updateCheck.checkedAt} />
                  </span>
                </div>
                <dl className="kb-update-grid">
                  <div>
                    <dt>当前版本</dt>
                    <dd>{textOf(updateCheck.currentVersion) || activeVersion || "未知"}</dd>
                  </div>
                  <div>
                    <dt>最新版本</dt>
                    <dd>{textOf(updateCheck.latestVersion) || textOf(updateCheck.latest?.version) || "未知"}</dd>
                  </div>
                  <div>
                    <dt>最新包生成时间</dt>
                    <dd>
                      <TimeText value={updateCheck.latest?.generatedAt} />
                    </dd>
                  </div>
                  <div>
                    <dt>最新包计数</dt>
                    <dd>
                      {updateCheck.latest?.counts
                        ? `${countNumber(updateCheck.latest.counts.articles) ?? 0} 篇文章摘录 / ${countNumber(updateCheck.latest.counts.items) ?? 0} 条知识条目`
                        : "计数未提供"}
                    </dd>
                  </div>
                </dl>
                <div className="kb-update-license">
                  <span className="kb-inline-label">最新包许可摘要</span>
                  <LicenseChips summary={updateCheck.latest?.licenseSummary} emptyText="许可摘要未提供" />
                </div>

                {updateCheck.updateAvailable === true ? (
                  (() => {
                    const latestVersion =
                      textOf(updateCheck.latestVersion) || textOf(updateCheck.latest?.version);
                    if (!latestVersion) {
                      return (
                        <p className="kb-inline-error" role="alert">
                          检查结果缺少最新版本号，暂时无法安装更新。旧版本仍然生效，未改动。
                        </p>
                      );
                    }
                    return (
                      <>
                        <p className="kb-update-note">
                          安装后当前版本 {textOf(updateCheck.currentVersion) || activeVersion || "（未知）"} 会保留在版本历史中，可随时回滚。
                        </p>
                        <label className="kb-confirm-check">
                          <input
                            type="checkbox"
                            checked={updateConfirm}
                            onChange={(event) => setUpdateConfirm(event.target.checked)}
                            disabled={applyBusy}
                          />
                          <span>
                            我确认安装更新到 <strong>{latestVersion}</strong>，并知悉旧版本会保留、可回滚。
                          </span>
                        </label>
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => void applyUpdate()}
                          disabled={!updateConfirm || applyBusy}
                        >
                          {applyBusy ? "正在安装更新…" : "安装更新"}
                        </button>
                      </>
                    );
                  })()
                ) : null}

                {applyError ? (
                  <p className="kb-inline-error" role="alert">
                    {applyError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </details>

        {updateNotice ? (
          <p className="kb-inline-success" role="status">
            {updateNotice}
          </p>
        ) : null}
      </section>

      {/* 4. 知识条目 */}
      <section className="kb-explorer" aria-labelledby="kb-items-heading">
        <div className="kb-section-head">
          <div>
            <h2 id="kb-items-heading">知识条目</h2>
            <p className="kb-section-sub">
              按学科、写作动作、句型与章节筛选；搜索会匹配英文原句、中文解析与来源。
            </p>
          </div>
          <span className="kb-count-pill">
            显示 {filteredItems.length} / 共 {items.length} 条
          </span>
        </div>

        <div className="info-panel kb-toolbar" role="search" aria-label="搜索与筛选知识条目">
          <div className="kb-field kb-search-field">
            <label htmlFor="kb-search">搜索知识条目</label>
            <input
              id="kb-search"
              type="search"
              placeholder="搜索英文原句、中文解析、来源或主题…"
              value={filters.query}
              onChange={(event) => setFilter("query", event.target.value)}
              autoComplete="off"
            />
          </div>
          <div className="kb-field">
            <label htmlFor="kb-filter-discipline">学科</label>
            <select
              id="kb-filter-discipline"
              value={filters.discipline}
              onChange={(event) => setFilter("discipline", event.target.value)}
            >
              <option value="">全部学科</option>
              {disciplineOptions.map((value) => (
                <option key={value} value={value}>
                  {DISCIPLINE_LABELS[value] ?? value}
                </option>
              ))}
            </select>
          </div>
          <div className="kb-field">
            <label htmlFor="kb-filter-move">写作动作</label>
            <select
              id="kb-filter-move"
              value={filters.moveCode}
              onChange={(event) => setFilter("moveCode", event.target.value)}
            >
              <option value="">全部写作动作</option>
              {moveOptions.map((value) => (
                <option key={value} value={value}>
                  {value}
                  {moveLabels[value] ? ` · ${moveLabels[value]}` : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="kb-field">
            <label htmlFor="kb-filter-pattern">句型类型</label>
            <select
              id="kb-filter-pattern"
              value={filters.patternKind}
              onChange={(event) => setFilter("patternKind", event.target.value)}
            >
              <option value="">全部句型类型</option>
              {patternOptions.map((value) => (
                <option key={value} value={value}>
                  {PATTERN_KIND_LABELS[value] ?? value}
                </option>
              ))}
            </select>
          </div>
          <div className="kb-field">
            <label htmlFor="kb-filter-section">章节</label>
            <select
              id="kb-filter-section"
              value={filters.sectionCode}
              onChange={(event) => setFilter("sectionCode", event.target.value)}
            >
              <option value="">全部章节</option>
              {sectionOptions.map((value) => (
                <option key={value} value={value}>
                  {SECTION_LABELS[value] ?? value}
                </option>
              ))}
            </select>
          </div>
          {filtersActive ? (
            <button
              type="button"
              className="text-button kb-reset-filters"
              onClick={() => setFilters(EMPTY_FILTERS)}
            >
              清除全部筛选
            </button>
          ) : null}
        </div>

        {toggleNotice ? (
          <p className="kb-inline-success" role="status">
            {toggleNotice}
          </p>
        ) : null}
        {toggleError ? (
          <p className="kb-inline-error" role="alert">
            {toggleError}
          </p>
        ) : null}
        {itemsError ? (
          <div className="kb-banner kb-banner-error" role="alert">
            <span>知识条目读取失败：{itemsError}</span>
            <button type="button" className="text-button" onClick={() => void loadItems().catch(() => undefined)}>
              重试
            </button>
          </div>
        ) : null}

        {itemsLoading && items.length === 0 ? (
          <div className="kb-loading" role="status" aria-live="polite">
            <span className="kb-loading-dot" aria-hidden="true" />
            正在读取知识条目…
          </div>
        ) : items.length === 0 ? (
          <div className="kb-empty">
            <h3>{itemsError ? "暂时读不到知识条目" : "知识库还没有条目"}</h3>
            <p>
              {itemsError
                ? "请稍后重试；如果问题持续，可在「版本与更新」里检查知识包状态。"
                : "当前知识包中没有可显示的条目。可以在上方「版本与更新」手动检查更新并安装，或点击「刷新知识库」。"}
            </p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void loadItems().catch(() => undefined)}
              disabled={itemsLoading}
            >
              {itemsLoading ? "正在读取…" : "重试读取条目"}
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="kb-empty">
            <h3>没有符合条件的信息条</h3>
            <p>试试更换关键词，或清除学科 / 写作动作 / 句型 / 章节筛选。</p>
            <button type="button" className="secondary-button" onClick={() => setFilters(EMPTY_FILTERS)}>
              清除筛选
            </button>
          </div>
        ) : (
          <ul className="kb-list" aria-label="知识条目列表">
            {filteredItems.map((item) => (
              <li key={item.id}>
                <KnowledgeItemCard
                  item={item}
                  moveLabels={moveLabels}
                  activeVersion={activeVersion}
                  busy={toggleBusyId === item.id}
                  onToggle={(target) => void toggleItem(target)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
