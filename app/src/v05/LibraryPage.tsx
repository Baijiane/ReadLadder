import { useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import Icon from "../ui/Icon";
import type { DocumentSummary, FlashNotice } from "./types";

type SortKey = "recent" | "title";

type LibraryPageProps = {
  documents: DocumentSummary[];
  loading: boolean;
  error: string | null;
  importing: boolean;
  notice: FlashNotice | null;
  onDismissNotice: () => void;
  onImportFile: (file: File) => void;
  onRetry: () => void;
  onOpenDocument: (doc: DocumentSummary) => void;
  onOpenSettings: (tab?: "ai" | "data" | "about") => void;
  providerConfigured: boolean | null;
};

function timeValue(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatShortDate(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function docMeta(doc: DocumentSummary): string {
  const parts: string[] = [`${doc.pageCount} 页`];
  const year = typeof doc.year === "number" && doc.year > 0 ? `${doc.year} 年` : "";
  if (year) parts.push(year);
  const opened = formatShortDate(doc.lastOpenedAt);
  if (opened) parts.push(`最近阅读 ${opened}`);
  return parts.join(" · ");
}

export default function LibraryPage({
  documents,
  loading,
  error,
  importing,
  notice,
  onDismissNotice,
  onImportFile,
  onRetry,
  onOpenDocument,
  onOpenSettings,
  providerConfigured,
}: LibraryPageProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("recent");
  const [dragging, setDragging] = useState(false);

  const hasDocuments = documents.length > 0;
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? documents.filter((doc) =>
          `${doc.title || ""} ${doc.sourceFilename || ""}`.toLowerCase().includes(needle),
        )
      : documents.slice();
    filtered.sort((a, b) => {
      if (sort === "title") return (a.title || "").localeCompare(b.title || "", "zh-CN");
      const delta = timeValue(b.lastOpenedAt ?? b.createdAt) - timeValue(a.lastOpenedAt ?? a.createdAt);
      if (delta !== 0) return delta;
      return (a.title || "").localeCompare(b.title || "", "zh-CN");
    });
    return filtered;
  }, [documents, query, sort]);

  function openPicker() {
    if (importing) return;
    const input = inputRef.current;
    if (!input) return;
    input.value = "";
    input.click();
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) onImportFile(file);
  }

  function hasFiles(event: DragEvent<HTMLDivElement>): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes("Files");
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (!dragging) setDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) onImportFile(file);
  }

  const aiHint =
    providerConfigured === false ? (
      <p className="v5-ai-hint" id="library-ai-hint">
        <Icon name="sparkles" size={13} />
        <span>还没配置 AI 服务？</span>
        <button type="button" className="v5-link-button" onClick={() => onOpenSettings("ai")}>
          配置 AI 服务
        </button>
      </p>
    ) : null;

  return (
    <div
      className="v5-root v5-library-root"
      data-view="library"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <main className="v5-library-main">
        <div className="v5-library-head">
          <div className="v5-library-heading">
            <h1 id="library-heading">文献库</h1>
            {hasDocuments ? <p className="v5-library-sub">共 {documents.length} 篇 · 仅保存在本机</p> : null}
          </div>
          <button
            id="library-import-button"
            type="button"
            className="v5-primary-button"
            onClick={openPicker}
            disabled={importing}
          >
            <Icon name="upload" size={15} />
            <span>{importing ? "正在导入…" : "导入 PDF"}</span>
          </button>
        </div>

        <input
          ref={inputRef}
          id="library-file-input"
          className="v5-file-input"
          type="file"
          accept=".pdf,application/pdf"
          aria-label="选择 PDF 文件"
          tabIndex={-1}
          onChange={handleInputChange}
        />

        {importing ? (
          <div className="v5-notice v5-notice-info" role="status">
            <span className="v5-spinner" aria-hidden="true" />
            <span>正在导入并解析 PDF…</span>
          </div>
        ) : null}

        {notice ? (
          <div
            id="library-notice"
            className={`v5-notice v5-notice-${notice.kind}`}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            <Icon name={notice.kind === "error" ? "alert" : notice.kind === "success" ? "check" : "info"} size={15} />
            <span>{notice.text}</span>
            <button
              type="button"
              className="v5-icon-button v5-notice-close"
              aria-label="关闭提示"
              title="关闭"
              onClick={onDismissNotice}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        ) : null}

        {error && !hasDocuments ? (
          <div id="library-error" className="v5-notice v5-notice-error" role="alert">
            <Icon name="alert" size={15} />
            <span>文献列表读取失败：{error}</span>
            <button type="button" className="v5-ghost-button v5-small-button" onClick={onRetry}>
              重试
            </button>
          </div>
        ) : null}

        {loading && !hasDocuments && !error ? (
          <p className="v5-library-loading" role="status">
            <span className="v5-spinner" aria-hidden="true" />
            正在读取文献库…
          </p>
        ) : null}

        {!loading && !error && !hasDocuments ? (
          <section className="v5-library-empty" aria-labelledby="library-empty-heading">
            <div className="v5-empty-art" aria-hidden="true">
              <Icon name="book-open" size={30} />
            </div>
            <h2 id="library-empty-heading">导入一篇 PDF，开始阅读</h2>
            <p>在文中划选喜欢的句子或不认识的词，AI 会用中文为你讲解。</p>
            <button
              id="library-empty-import"
              type="button"
              className="v5-primary-button v5-button-lg"
              onClick={openPicker}
              disabled={importing}
            >
              <Icon name="upload" size={15} />
              <span>选择 PDF</span>
            </button>
            <p className="v5-drop-hint">也可以把 PDF 拖到这里</p>
            {aiHint}
          </section>
        ) : null}

        {hasDocuments ? (
          <section className="v5-library-collection" aria-label="本地文献">
            <div className="v5-library-tools">
              <label className="v5-search">
                <Icon name="search" size={16} />
                <span className="visually-hidden">搜索文献</span>
                <input
                  id="library-search"
                  type="search"
                  placeholder="搜索标题或文件名"
                  aria-label="搜索文献"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <div className="v5-library-tools-right">
                {query.trim() ? (
                  <span className="v5-library-match" aria-live="polite">
                    {visible.length} 篇匹配
                  </span>
                ) : null}
                <label className="v5-select-wrap">
                  <span className="visually-hidden">排序方式</span>
                  <select
                    id="library-sort"
                    aria-label="排序方式"
                    value={sort}
                    onChange={(event) => setSort(event.target.value as SortKey)}
                  >
                    <option value="recent">最近阅读</option>
                    <option value="title">按标题</option>
                  </select>
                  <Icon name="chevron-down" size={14} />
                </label>
              </div>
            </div>

            {visible.length === 0 ? (
              <div className="v5-docs-empty" role="status">
                <p>没有找到匹配「{query.trim()}」的文献。</p>
                <button type="button" className="v5-link-button" onClick={() => setQuery("")}>
                  清除搜索
                </button>
              </div>
            ) : (
              <ul className="v5-doc-list">
                {visible.map((doc) => (
                  <li key={doc.id}>
                    <button
                      type="button"
                      className="v5-doc-row"
                      data-document-id={doc.id}
                      onClick={() => onOpenDocument(doc)}
                      title={`打开《${doc.title}》`}
                    >
                      <span className="v5-doc-icon" aria-hidden="true">
                        <Icon name="file-text" size={19} />
                      </span>
                      <span className="v5-doc-main">
                        <span className="v5-doc-title">{doc.title || doc.sourceFilename}</span>
                        <span className="v5-doc-meta">{docMeta(doc)}</span>
                      </span>
                      <span className="v5-doc-arrow" aria-hidden="true">
                        <Icon name="chevron-right" size={17} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {aiHint}
            <p className="v5-library-foot">PDF 与笔记只保存在这台电脑。</p>
          </section>
        ) : null}
      </main>

      {dragging ? (
        <div className="v5-drop-overlay" aria-hidden="true">
          <div className="v5-drop-box">
            <Icon name="upload" size={24} />
            <p>松开即可导入 PDF</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
