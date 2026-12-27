import { useMemo, useRef, useState, type ChangeEvent } from "react";
import Icon from "./Icon";
import Onboarding from "./Onboarding";

export type DocumentSummary = {
  id: string;
  title: string;
  authorsJson: string;
  year: number | null;
  venue: string | null;
  doi: string | null;
  sourceFilename: string;
  storedPath: string;
  sha256: string;
  pageCount: number;
  textLayerStatus: "ok" | "partial" | "none";
  metadataOrigin: string;
  createdAt: string;
  lastOpenedAt: string | null;
};

export type PageSummary = {
  id: string;
  pageIndex: number;
  widthPt: number;
  heightPt: number;
  rotation: number;
  hasTextLayer: boolean;
  extractionStatus: "extracted" | "no_text" | "error";
  extractorVersion: string;
};

export type ImportOutcome = {
  status: "imported" | "duplicate";
  document: DocumentSummary;
  pages: PageSummary[];
};

export type BlockWriteOutcome = {
  documentId: string;
  extractorVersion: string;
  inputBlockCount: number;
  storedBlockCount: number;
  splitBlockCount: number;
  pages: { pageIndex: number; blockCount: number }[];
};

export function describeTextLayer(status: DocumentSummary["textLayerStatus"]): string {
  if (status === "ok") return "文本层可用";
  if (status === "partial") return "部分文本层";
  return "无文本层";
}

function describeExtraction(status: PageSummary["extractionStatus"]): string {
  if (status === "extracted") return "已提取";
  if (status === "no_text") return "无文本";
  return "提取错误";
}

function ImportResult({
  outcome,
  blocks,
  onOpen,
}: {
  outcome: ImportOutcome;
  blocks: BlockWriteOutcome | null;
  onOpen: (doc: DocumentSummary) => void;
}) {
  const duplicate = outcome.status === "duplicate";
  const doc = outcome.document;
  return (
    <div
      className={`v4-import-result result-card ${duplicate ? "result-duplicate" : "result-success"}`}
      role="status"
      aria-live="polite"
    >
      <span className={`v4-import-mark${duplicate ? " is-duplicate" : ""}`} aria-hidden="true">
        <Icon name={duplicate ? "refresh" : "check"} size={18} />
      </span>
      <div className="v4-import-copy">
        <strong>{duplicate ? "这份 PDF 已在文献库中" : "已导入"}</strong>
        <p className="v4-import-title" title={doc.title}>{doc.title}</p>
        <p className="v4-import-meta">
          {doc.pageCount} 页 · {describeTextLayer(doc.textLayerStatus)} · {doc.sourceFilename}
          {duplicate ? " · 未新增重复记录" : ""}
        </p>
        <details className="v4-more v4-import-details">
          <summary>导入详情</summary>
          <dl className="meta-grid">
            <div><dt>文献标题</dt><dd>{doc.title}</dd></div>
            <div><dt>来源文件</dt><dd className="breakable">{doc.sourceFilename}</dd></div>
            <div><dt>页数</dt><dd>{doc.pageCount} 页</dd></div>
            <div><dt>文本层</dt><dd>{describeTextLayer(doc.textLayerStatus)}</dd></div>
            <div><dt>SHA-256（前 12 位）</dt><dd><code title={doc.sha256}>{doc.sha256.slice(0, 12)}</code></dd></div>
          </dl>
          <div className="meta-table-wrap">
            <table className="meta-table">
              <caption className="visually-hidden">PDF 页元数据</caption>
              <thead>
                <tr><th scope="col">页</th><th scope="col">尺寸（pt）</th><th scope="col">旋转</th><th scope="col">文本提取</th></tr>
              </thead>
              <tbody>
                {outcome.pages.map((page) => (
                  <tr key={page.id}>
                    <td>{page.pageIndex}</td>
                    <td>{page.widthPt.toFixed(1)} × {page.heightPt.toFixed(1)}</td>
                    <td>{page.rotation}</td>
                    <td>{describeExtraction(page.extractionStatus)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {blocks ? (
            <p className="meta-blocks">
              {blocks.storedBlockCount} 个文本块，覆盖 {blocks.pages.filter((page) => page.blockCount > 0).length} 页，
              {blocks.splitBlockCount} 个拆分块；提取器 {blocks.extractorVersion}。
            </p>
          ) : (
            <p className="meta-blocks hint">未取得文本块写入结果。</p>
          )}
        </details>
      </div>
      <button type="button" className="v4-ghost-button v4-import-open" onClick={() => onOpen(doc)}>
        打开阅读
        <Icon name="arrow-right" size={15} />
      </button>
    </div>
  );
}

function LibrarySkeleton() {
  return (
    <div className="v4-lib-skeleton" role="status" aria-live="polite">
      <span className="visually-hidden">正在读取本地文献…</span>
      {[0, 1, 2].map((row) => (
        <div className="v4-skeleton-row" key={row} aria-hidden="true">
          <span className="v4-skeleton-square" />
          <span className="v4-skeleton-lines">
            <span className="v4-skeleton-line is-title" />
            <span className="v4-skeleton-line is-meta" />
          </span>
        </div>
      ))}
    </div>
  );
}

type LibraryViewProps = {
  documents: DocumentSummary[];
  selectedDocumentId: string | null;
  docsLoading: boolean;
  docsRefreshing: boolean;
  docsError: string | null;
  importing: boolean;
  importError: string | null;
  lastImport: ImportOutcome | null;
  lastBlocks: BlockWriteOutcome | null;
  onChoosePdf: (event: ChangeEvent<HTMLInputElement>) => void;
  onRefresh: () => void;
  onOpenDocument: (doc: DocumentSummary) => void;
  showOnboarding: boolean;
  onDismissOnboarding: () => void;
  onDismissOnboardingSession: () => void;
  onOpenKnowledge: () => void;
  onOpenProvider: () => void;
};

type DocSort = "recent" | "added" | "title";

export default function LibraryView({
  documents,
  selectedDocumentId,
  docsLoading,
  docsRefreshing,
  docsError,
  importing,
  importError,
  lastImport,
  lastBlocks,
  onChoosePdf,
  onRefresh,
  onOpenDocument,
  showOnboarding,
  onDismissOnboarding,
  onDismissOnboardingSession,
  onOpenKnowledge,
  onOpenProvider,
}: LibraryViewProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [docQuery, setDocQuery] = useState("");
  const [docSort, setDocSort] = useState<DocSort>("recent");
  const blockExtractionFailed = Boolean(importError?.startsWith("PDF 已导入，但文本块提取失败"));

  const visibleDocs = useMemo(() => {
    const query = docQuery.trim().toLowerCase();
    const filtered = query
      ? documents.filter((doc) =>
          [doc.title, doc.sourceFilename, doc.venue ?? "", doc.year ? String(doc.year) : ""]
            .some((value) => value.toLowerCase().includes(query)),
        )
      : documents;
    return [...filtered].sort((a, b) => {
      if (docSort === "title") return a.title.localeCompare(b.title, "zh-CN");
      if (docSort === "added") return (b.createdAt || "").localeCompare(a.createdAt || "");
      const at = a.lastOpenedAt || a.createdAt || "";
      const bt = b.lastOpenedAt || b.createdAt || "";
      return bt.localeCompare(at);
    });
  }, [documents, docQuery, docSort]);

  function openPicker() {
    if (!importing) inputRef.current?.click();
  }

  return (
    <div className="view-library v4-page v4-library" data-view="library">
      <header className="v4-lib-head">
        <div>
          <h1>文献库</h1>
          <p className="v4-lib-sub">
            {docsLoading
              ? "正在读取…"
              : documents.length > 0
                ? `${documents.length} 篇本地文献 · 仅保存在本机`
                : "导入 PDF，开始你的本地阅读"}
          </p>
        </div>
        <div className="v4-lib-actions">
          <button
            type="button"
            className="v4-icon-button"
            onClick={onRefresh}
            disabled={docsLoading || docsRefreshing}
            aria-label="刷新文献列表"
            title="刷新文献列表"
          >
            <Icon name="refresh" size={18} className={docsRefreshing ? "v4-spin" : undefined} />
          </button>
          <button
            type="button"
            className="v4-primary-button import-trigger"
            onClick={openPicker}
            disabled={importing}
            aria-busy={importing}
          >
            <Icon name="upload" size={16} />
            {importing ? "正在导入…" : "导入 PDF"}
          </button>
        </div>
      </header>

      {showOnboarding ? (
        <Onboarding
          onImport={openPicker}
          onOpenKnowledge={onOpenKnowledge}
          onOpenProvider={onOpenProvider}
          onDismiss={onDismissOnboarding}
          onDismissSession={onDismissOnboardingSession}
        />
      ) : null}

      <input
        ref={inputRef}
        className="library-file-input v4-file-input"
        type="file"
        accept=".pdf,application/pdf"
        onChange={onChoosePdf}
        disabled={importing}
        tabIndex={-1}
        aria-label="选择一份 PDF 文件"
      />

      {importing ? (
        <div className="v4-import-progress" role="status">
          <span className="v4-spinner" aria-hidden="true" />
          正在导入并解析 PDF…
        </div>
      ) : null}

      {importError ? (
        <div className={`v4-alert${blockExtractionFailed ? " is-warning" : " is-error"}`} role="alert">
          <Icon name={blockExtractionFailed ? "info" : "alert"} size={18} />
          <div>
            <strong>{blockExtractionFailed ? "文献已导入，但文本块提取失败" : "导入失败"}</strong>
            <p>{importError}</p>
            <p className="v4-alert-help">
              {blockExtractionFailed
                ? "文献与页信息已保存；文本块可能不完整。可在下方列表打开该文献，或重新导入重试。"
                : "本次导入未完成；无效 PDF 不会产生文献记录。请确认文件是有效 PDF 后重试。"}
            </p>
          </div>
        </div>
      ) : null}

      {!importing && lastImport ? (
        <ImportResult outcome={lastImport} blocks={lastBlocks} onOpen={onOpenDocument} />
      ) : null}

      {docsError ? (
        <div className="v4-alert is-error" role="alert">
          <Icon name="alert" size={18} />
          <div>
            <strong>读取本地文献失败</strong>
            <p>{docsError}</p>
            <p className="v4-alert-help">文献列表没有更新，已有记录不会被修改。</p>
            <button
              type="button"
              className="v4-ghost-button v4-alert-action"
              onClick={onRefresh}
              disabled={docsLoading || docsRefreshing}
            >
              重试
            </button>
          </div>
        </div>
      ) : null}

      {docsLoading && documents.length === 0 ? (
        <LibrarySkeleton />
      ) : documents.length === 0 ? (
        docsError ? null : showOnboarding ? (
          <p className="v4-welcome-inline">
            <Icon name="book-open" size={16} />
            还没有本地文献 —— 从上面的「导入 PDF」开始，或先逛逛知识库。
          </p>
        ) : (
          <section className="v4-welcome" aria-labelledby="library-welcome-heading">
            <div className="v4-welcome-art" aria-hidden="true">
              <span className="v4-welcome-glyph">
                <Icon name="book-open" size={30} />
              </span>
            </div>
            <h2 id="library-welcome-heading">从一篇 PDF 开始</h2>
            <p>
              无需先配置 API Key：导入一篇 PDF 就能查看原文、保存高亮；也可以先逛逛内置知识库。
            </p>
            <div className="v4-welcome-actions">
              <button type="button" className="v4-primary-button v4-btn-lg" onClick={openPicker} disabled={importing}>
                <Icon name="upload" size={17} />
                {importing ? "正在导入…" : "导入 PDF"}
              </button>
              <button type="button" className="v4-ghost-button v4-btn-lg" onClick={onOpenKnowledge}>
                <Icon name="book-marked" size={17} />
                浏览知识库
              </button>
              <button type="button" className="v4-ghost-button v4-btn-lg" onClick={onOpenProvider}>
                <Icon name="key" size={17} />
                配置模型（可选）
              </button>
            </div>
            <ul className="v4-welcome-points">
              <li><Icon name="shield" size={15} /> 仅保存在本机</li>
              <li><Icon name="highlighter" size={15} /> 拖选即高亮</li>
              <li><Icon name="sparkles" size={15} /> 精读助手可选</li>
            </ul>
          </section>
        )
      ) : (
        <section className="v4-docs-area" aria-labelledby="documents-heading">
          <div className="v4-lib-toolbar">
            <h2 id="documents-heading" className="visually-hidden">已导入文献</h2>
            <label className="v4-searchbox v4-lib-search">
              <Icon name="search" size={16} />
              <input
                type="search"
                value={docQuery}
                onChange={(event) => setDocQuery(event.target.value)}
                placeholder="搜索标题或文件名"
                aria-label="搜索本地文献"
              />
              {docQuery ? (
                <button type="button" className="v4-search-clear" onClick={() => setDocQuery("")} aria-label="清除文献搜索">
                  <Icon name="x" size={14} />
                </button>
              ) : null}
            </label>
            <div className="v4-lib-toolbar-right">
              <span className="v4-lib-count" aria-live="polite">
                {docQuery.trim() ? `${visibleDocs.length} / ${documents.length} 篇` : `${documents.length} 篇`}
              </span>
              <label className="v4-select-wrap v4-lib-sort">
                <span className="visually-hidden">排序方式</span>
                <select
                  value={docSort}
                  onChange={(event) => setDocSort(event.target.value as DocSort)}
                  aria-label="文献排序方式"
                >
                  <option value="recent">最近打开</option>
                  <option value="added">最近导入</option>
                  <option value="title">按标题</option>
                </select>
                <Icon name="chevron-down" size={13} />
              </label>
            </div>
          </div>

          {visibleDocs.length === 0 ? (
            <div className="v4-docs-empty">
              <p>没有找到匹配「{docQuery.trim()}」的文献。</p>
              <button type="button" className="v4-link-button" onClick={() => setDocQuery("")}>
                清除搜索
              </button>
            </div>
          ) : (
            <ul className="v4-docs">
              {visibleDocs.map((doc) => {
                const selected = selectedDocumentId === doc.id;
                return (
                  <li key={doc.id}>
                    <button
                      type="button"
                      className={`v4-doc${selected ? " selected" : ""}`}
                      onClick={() => onOpenDocument(doc)}
                      aria-label={`打开 ${doc.title}，${doc.pageCount} 页，${describeTextLayer(doc.textLayerStatus)}`}
                      aria-current={selected ? "true" : undefined}
                      title={doc.title}
                      data-doc-id={doc.id}
                    >
                      <span className="v4-doc-glyph" aria-hidden="true">
                        <Icon name="file-text" size={20} />
                      </span>
                      <span className="v4-doc-main">
                        <strong className="v4-doc-title">{doc.title}</strong>
                        <span className="v4-doc-meta">
                          {doc.year ? <span>{doc.year}</span> : null}
                          {doc.year ? <span aria-hidden="true">·</span> : null}
                          <span>{doc.pageCount} 页</span>
                          <span aria-hidden="true">·</span>
                          <span className={`text-layer-label text-layer-${doc.textLayerStatus}`}>
                            {describeTextLayer(doc.textLayerStatus)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="v4-doc-file">{doc.sourceFilename}</span>
                        </span>
                      </span>
                      <Icon name="chevron-right" size={17} className="v4-doc-chevron" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
