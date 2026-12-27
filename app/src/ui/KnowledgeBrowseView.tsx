import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "./Icon";
import {
  DISCIPLINE_LABELS,
  KnowledgeItemCard,
  MOVE_ORDER,
  PATTERN_KIND_LABELS,
  SECTION_LABELS,
  buildSearchText,
  countNumber,
  sortedOptions,
  textOf,
  type KnowledgePackStatus,
  type KnowledgeReferenceItem,
} from "./KnowledgeBaseView";

const PATTERN_ORDER = ["exemplar_analysis", "sentence_template"];
const SECTION_ORDER = ["abstract", "introduction", "methods", "results", "discussion", "conclusion"];
const DISCIPLINE_ORDER = Object.keys(DISCIPLINE_LABELS);

function countBy(values: (string | null | undefined)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) {
    if (!value) continue;
    out[value] = (out[value] ?? 0) + 1;
  }
  return out;
}

function KbSkeleton() {
  return (
    <div className="v4-kb-skeleton" role="status" aria-live="polite">
      <span className="visually-hidden">正在读取知识库…</span>
      <div className="v4-kb-skeleton-search" aria-hidden="true" />
      <div className="v4-kb-skeleton-layout" aria-hidden="true">
        <div className="v4-kb-skeleton-list">
          {[0, 1, 2, 3].map((row) => (
            <div className="v4-kb-skeleton-hit" key={row}>
              <span className="v4-skeleton-square" />
              <span className="v4-skeleton-lines">
                <span className="v4-skeleton-line is-title" />
                <span className="v4-skeleton-line is-meta" />
              </span>
            </div>
          ))}
        </div>
        <div className="v4-kb-skeleton-detail" aria-hidden="true" />
      </div>
    </div>
  );
}

/**
 * v0.4 一级「知识库」：面向读者的浏览界面。
 * 只展示搜索、筛选与条目详情；版本 / 覆盖 / 许可政策 / 更新与回滚在
 * 「设置 → 知识库管理」（KnowledgeBaseView）中。
 */
export default function KnowledgeBrowseView({ onOpenAdmin }: { onOpenAdmin?: () => void }) {
  const [status, setStatus] = useState<KnowledgePackStatus | null>(null);
  const [items, setItems] = useState<KnowledgeReferenceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [itemsError, setItemsError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [discipline, setDiscipline] = useState("");
  const [moveCode, setMoveCode] = useState("");
  const [patternKind, setPatternKind] = useState("");
  const [sectionCode, setSectionCode] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null);
  const [toggleNotice, setToggleNotice] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const detailRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [statusResult, itemsResult] = await Promise.allSettled([
        invoke<KnowledgePackStatus>("knowledge_pack_status_cmd"),
        invoke<KnowledgeReferenceItem[]>("knowledge_pack_items_cmd", {
          filter: { includeDisabled: true },
        }),
      ]);

      if (statusResult.status === "fulfilled") {
        setStatus(statusResult.value ?? null);
        setStatusError(null);
      } else {
        setStatusError(String(statusResult.reason));
      }

      if (itemsResult.status === "fulfilled") {
        setItems(Array.isArray(itemsResult.value) ? itemsResult.value : []);
        setItemsError(null);
      } else {
        setItemsError(String(itemsResult.reason));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      setRefreshing(false);
    }
  }

  const moveLabels = useMemo<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    const raw = status?.moveLabels;
    if (raw && typeof raw === "object") {
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === "string") out[key] = value;
      }
    }
    return out;
  }, [status]);

  const counts = status?.activeCounts ?? null;
  const activeVersion = textOf(status?.activeVersion) || null;
  const articleCount = countNumber(counts?.articles) ?? 0;
  const itemCount = countNumber(counts?.items) ?? items.length;
  const enabledCount = countNumber(counts?.enabled) ?? items.filter((item) => item.isEnabled !== false).length;

  const summary = status
    ? `${articleCount} 篇文章摘录 · ${itemCount} 条知识条目 · ${enabledCount} 条可用${activeVersion ? ` · 版本 ${activeVersion}` : ""}`
    : items.length > 0
      ? `${items.length} 条知识条目`
      : loading
        ? "正在读取知识库…"
        : "";

  const disciplineOptions = useMemo(
    () => sortedOptions(items.map((item) => item.disciplineCode), DISCIPLINE_ORDER),
    [items],
  );
  const moveOptions = useMemo(() => sortedOptions(items.map((item) => item.moveCode), MOVE_ORDER), [items]);
  const patternOptions = useMemo(
    () => sortedOptions(items.map((item) => item.patternKind), PATTERN_ORDER),
    [items],
  );
  const sectionOptions = useMemo(
    () => sortedOptions(items.map((item) => item.sectionCode), SECTION_ORDER),
    [items],
  );
  const disciplineCounts = useMemo(() => countBy(items.map((item) => item.disciplineCode)), [items]);

  const filteredItems = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      if (discipline && item.disciplineCode !== discipline) return false;
      if (moveCode && item.moveCode !== moveCode) return false;
      if (patternKind && item.patternKind !== patternKind) return false;
      if (sectionCode && item.sectionCode !== sectionCode) return false;
      if (tokens.length > 0) {
        const haystack = buildSearchText(item, moveLabels);
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });
  }, [items, query, discipline, moveCode, patternKind, sectionCode, moveLabels]);

  useEffect(() => {
    if (filteredItems.length === 0) return;
    if (!selectedId || !filteredItems.some((item) => item.id === selectedId)) {
      setSelectedId(filteredItems[0].id);
    }
  }, [filteredItems, selectedId]);

  const selectedItem = filteredItems.find((item) => item.id === selectedId) ?? filteredItems[0] ?? null;
  const hasMoreFilters = Boolean(moveCode || patternKind || sectionCode);
  const anyFilter = Boolean(query.trim() || discipline || moveCode || patternKind || sectionCode);
  const moreFilterCount = [moveCode, patternKind, sectionCode].filter(Boolean).length;

  function clearFilters() {
    setQuery("");
    setDiscipline("");
    setMoveCode("");
    setPatternKind("");
    setSectionCode("");
    if (moreOpen) setMoreOpen(false);
  }

  function choose(item: KnowledgeReferenceItem) {
    setSelectedId(item.id);
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 920px)").matches) {
      window.setTimeout(() => detailRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
    }
  }

  async function toggleItem(item: KnowledgeReferenceItem) {
    setToggleBusyId(item.id);
    setToggleNotice(null);
    setToggleError(null);
    const nextEnabled = item.isEnabled === false;
    try {
      await invoke("set_reference_enabled_cmd", { id: item.id, enabled: nextEnabled });
      await load(true);
      setToggleNotice(
        nextEnabled
          ? "已启用：该条目重新进入可检索池。"
          : "已禁用：该条目已从可检索池移除；仍可在此重新启用。",
      );
    } catch (reason) {
      setToggleError(`操作失败：${String(reason)}`);
    } finally {
      setToggleBusyId(null);
    }
  }

  const head = (
    <header className="v4-kb-top">
      <div className="v4-kb-title">
        <span className="v4-kb-mark" aria-hidden="true">
          <Icon name="book-marked" size={22} />
        </span>
        <div>
          <h1 id="kb-browse-heading">知识库</h1>
          <p className="v4-kb-sub" aria-live="polite">
            {summary || "开放许可论文里的好句与写作结构"}
          </p>
        </div>
      </div>
      <div className="v4-kb-top-actions">
        <button
          type="button"
          className="v4-icon-button"
          onClick={() => void refresh()}
          disabled={loading || refreshing}
          aria-label="刷新知识库"
          title="刷新知识库"
        >
          <Icon name="refresh" size={18} className={refreshing || loading ? "v4-spin" : undefined} />
        </button>
        {onOpenAdmin ? (
          <button type="button" className="v4-ghost-button v4-kb-manage" onClick={onOpenAdmin}>
            <Icon name="settings" size={15} />
            知识包管理
          </button>
        ) : null}
      </div>
    </header>
  );

  const bothFailed = !loading && !status && items.length === 0 && Boolean(statusError || itemsError);

  if (loading && !status && items.length === 0) {
    return (
      <section className="v4-page v4-kb view-knowledge" data-view="knowledge" aria-labelledby="kb-browse-heading">
        {head}
        <KbSkeleton />
      </section>
    );
  }

  if (bothFailed) {
    return (
      <section className="v4-page v4-kb view-knowledge" data-view="knowledge" aria-labelledby="kb-browse-heading">
        {head}
        <div className="v4-kb-empty v4-kb-empty-error" role="alert">
          <span className="v4-kb-empty-icon" aria-hidden="true">
            <Icon name="alert" size={24} />
          </span>
          <h2>知识库暂时读取失败</h2>
          <p>{statusError ?? itemsError}</p>
          <p className="v4-kb-empty-help">已经生效的本地数据不会因此改动。可以重试；仍失败时请检查知识包是否已随安装就绪。</p>
          <button type="button" className="v4-primary-button" onClick={() => void load()}>
            <Icon name="refresh" size={15} />
            重试
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="v4-page v4-kb view-knowledge" data-view="knowledge" aria-labelledby="kb-browse-heading">
      {head}

      {statusError ? (
        <div className="v4-alert is-warning v4-kb-banner" role="alert">
          <Icon name="alert" size={17} />
          <div>
            <strong>知识库状态刷新失败，当前仅展示已加载的条目。</strong>
            <p>{statusError}</p>
            <button type="button" className="v4-ghost-button v4-alert-action" onClick={() => void load(true)}>
              重试
            </button>
          </div>
        </div>
      ) : null}

      {itemsError && items.length > 0 ? (
        <div className="v4-alert is-error v4-kb-banner" role="alert">
          <Icon name="alert" size={17} />
          <div>
            <strong>知识条目刷新失败，以下为上次读取的内容。</strong>
            <p>{itemsError}</p>
            <button type="button" className="v4-ghost-button v4-alert-action" onClick={() => void load(true)}>
              重试
            </button>
          </div>
        </div>
      ) : null}

      <div className="v4-kb-controls">
        <label className="v4-searchbox v4-kb-search">
          <Icon name="search" size={17} />
          <input
            id="kb-browse-search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索英文原句、中文解析或主题…"
            aria-label="搜索知识库"
            autoComplete="off"
          />
          {query ? (
            <button type="button" className="v4-search-clear" onClick={() => setQuery("")} aria-label="清除知识库搜索">
              <Icon name="x" size={14} />
            </button>
          ) : null}
        </label>

        <div className="v4-kb-chiprow" role="group" aria-label="按学科筛选">
          <button
            type="button"
            className={`v4-chip${discipline === "" ? " active" : ""}`}
            aria-pressed={discipline === ""}
            onClick={() => setDiscipline("")}
          >
            全部
            <span className="v4-chip-count">{items.length}</span>
          </button>
          {disciplineOptions.map((code) => (
            <button
              key={code}
              type="button"
              className={`v4-chip${discipline === code ? " active" : ""}`}
              aria-pressed={discipline === code}
              onClick={() => setDiscipline(discipline === code ? "" : code)}
              data-discipline={code}
            >
              {DISCIPLINE_LABELS[code] ?? code}
              <span className="v4-chip-count">{disciplineCounts[code] ?? 0}</span>
            </button>
          ))}
        </div>

        <div className="v4-kb-filterline">
          <button
            type="button"
            className={`v4-link-button v4-kb-more-toggle${moreOpen ? " is-open" : ""}`}
            aria-expanded={moreOpen}
            aria-controls="kb-more-filters"
            onClick={() => setMoreOpen((open) => !open)}
          >
            <Icon name="sliders" size={14} />
            更多筛选
            {moreFilterCount > 0 ? <span className="v4-kb-filter-badge">{moreFilterCount}</span> : null}
            <Icon name="chevron-down" size={13} className="v4-kb-more-chevron" />
          </button>
          <span className="v4-kb-resultcount" aria-live="polite">
            {filteredItems.length} / {items.length} 条
          </span>
        </div>

        {moreOpen ? (
          <div className="v4-kb-more" id="kb-more-filters">
            <label className="v4-field">
              <span>写作动作</span>
              <span className="v4-select-wrap">
                <select value={moveCode} onChange={(event) => setMoveCode(event.target.value)} aria-label="按写作动作筛选">
                  <option value="">全部写作动作</option>
                  {moveOptions.map((code) => (
                    <option key={code} value={code}>
                      {code} · {moveLabels[code] ?? "写作动作"}
                    </option>
                  ))}
                </select>
                <Icon name="chevron-down" size={13} />
              </span>
            </label>
            <label className="v4-field">
              <span>句型类型</span>
              <span className="v4-select-wrap">
                <select value={patternKind} onChange={(event) => setPatternKind(event.target.value)} aria-label="按句型类型筛选">
                  <option value="">全部句型类型</option>
                  {patternOptions.map((code) => (
                    <option key={code} value={code}>
                      {PATTERN_KIND_LABELS[code] ?? code}
                    </option>
                  ))}
                </select>
                <Icon name="chevron-down" size={13} />
              </span>
            </label>
            <label className="v4-field">
              <span>论文章节</span>
              <span className="v4-select-wrap">
                <select value={sectionCode} onChange={(event) => setSectionCode(event.target.value)} aria-label="按论文章节筛选">
                  <option value="">全部章节</option>
                  {sectionOptions.map((code) => (
                    <option key={code} value={code}>
                      {SECTION_LABELS[code] ?? code}
                    </option>
                  ))}
                </select>
                <Icon name="chevron-down" size={13} />
              </span>
            </label>
            {hasMoreFilters ? (
              <button
                type="button"
                className="v4-link-button v4-kb-more-reset"
                onClick={() => {
                  setMoveCode("");
                  setPatternKind("");
                  setSectionCode("");
                }}
              >
                重置更多筛选
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {toggleNotice ? (
        <p className="v4-kb-actionmsg is-success" role="status">
          <Icon name="check" size={15} />
          {toggleNotice}
        </p>
      ) : null}
      {toggleError ? (
        <p className="v4-kb-actionmsg is-error" role="alert">
          <Icon name="alert" size={15} />
          {toggleError}
        </p>
      ) : null}

      {anyFilter ? (
        <div className="v4-kb-resultline">
          <p>
            找到 <strong>{filteredItems.length}</strong> 条知识条目
          </p>
          <button type="button" className="v4-link-button" onClick={clearFilters}>
            清除筛选
          </button>
        </div>
      ) : null}

      {filteredItems.length === 0 ? (
        <div className="v4-kb-empty">
          <span className="v4-kb-empty-icon" aria-hidden="true">
            <Icon name="search" size={24} />
          </span>
          <h2>没有找到符合条件的知识条目</h2>
          <p>试试更短的关键词，或清除筛选查看全部。</p>
          <button type="button" className="v4-ghost-button" onClick={clearFilters}>
            清除筛选，查看全部
          </button>
        </div>
      ) : (
        <div className="v4-kb-layout">
          <ol className="v4-kb-list" aria-label="知识条目列表">
            {filteredItems.map((item, index) => {
              const active = selectedItem?.id === item.id;
              const moveLabel = item.moveCode ? moveLabels[item.moveCode] : "";
              const patternLabel = item.patternKind ? (PATTERN_KIND_LABELS[item.patternKind] ?? item.patternKind) : "";
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`v4-kb-hit${active ? " active" : ""}${item.isEnabled === false ? " is-disabled" : ""}`}
                    aria-pressed={active}
                    onClick={() => choose(item)}
                    data-kb-item-id={item.id}
                  >
                    <span className="v4-kb-hit-num" aria-hidden="true">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    <span className="v4-kb-hit-body">
                      <span className="v4-kb-hit-quote" lang="en">
                        {item.quote}
                      </span>
                      <span className="v4-kb-hit-meta">
                        <span>{DISCIPLINE_LABELS[item.disciplineCode ?? ""] ?? item.disciplineCode ?? "未分类"}</span>
                        {patternLabel ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{patternLabel}</span>
                          </>
                        ) : null}
                        {item.moveCode ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              {item.moveCode}
                              {moveLabel ? ` ${moveLabel}` : ""}
                            </span>
                          </>
                        ) : null}
                        {item.isEnabled === false ? <span className="v4-kb-off">已禁用</span> : null}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>

          <div className="v4-kb-detail" ref={detailRef}>
            {selectedItem ? (
              <KnowledgeItemCard
                item={selectedItem}
                moveLabels={moveLabels}
                activeVersion={activeVersion}
                busy={toggleBusyId === selectedItem.id}
                onToggle={(item) => void toggleItem(item)}
                compact
              />
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
