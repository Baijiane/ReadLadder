import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "../ui/Icon";
import { readHomeHero, type HomeHero } from "./homeHero";
import type { DocumentSummary, FlashNotice, FolderFilter, FolderRecord } from "./types";

type SortKey = "recent" | "title";

type LibraryPageProps = {
  documents: DocumentSummary[];
  folders: FolderRecord[];
  loading: boolean;
  error: string | null;
  importing: boolean;
  notice: FlashNotice | null;
  onDismissNotice: () => void;
  onImportFile: (file: File) => void;
  onRetry: () => void;
  onOpenDocument: (doc: DocumentSummary) => void;
  onOpenSettings: (tab?: "ai" | "data" | "about") => void;
  onReload: () => Promise<void>;
  onNotify: (notice: FlashNotice) => void;
  providerConfigured: boolean | null;
  activeFolder: FolderFilter;
  onFolderChange: (folder: FolderFilter) => void;
};

type ModalState =
  | { kind: "move-doc"; doc: DocumentSummary }
  | { kind: "rename-doc"; doc: DocumentSummary }
  | { kind: "delete-doc"; doc: DocumentSummary }
  | null;

type MenuState = { kind: "doc" | "folder"; id: string } | null;

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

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

export default function LibraryPage({
  documents,
  folders,
  loading,
  error,
  importing,
  notice,
  onDismissNotice,
  onImportFile,
  onRetry,
  onOpenDocument,
  onOpenSettings,
  onReload,
  onNotify,
  providerConfigured,
  activeFolder,
  onFolderChange,
}: LibraryPageProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("recent");
  const [heroMode, setHeroMode] = useState<HomeHero>(() => readHomeHero());
  const [dragging, setDragging] = useState(false);
  const [menu, setMenu] = useState<MenuState>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [dialogValue, setDialogValue] = useState("");
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const hasDocuments = documents.length > 0;
  const folderName = useMemo(() => {
    if (activeFolder === "all") return "全部文献";
    if (activeFolder === "unfiled") return "未分组";
    return folders.find((folder) => folder.id === activeFolder)?.name ?? "文件夹";
  }, [activeFolder, folders]);


  useEffect(() => {
    if (!menu) return;
    function handlePointer(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".v6-menu, .v6-doc-more, .v6-folder-more")) return;
      setMenu(null);
    }
    document.addEventListener("mousedown", handlePointer);
    return () => document.removeEventListener("mousedown", handlePointer);
  }, [menu]);

  useEffect(() => {
    if (!modal) return;
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !dialogBusy) setModal(null);
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [modal, dialogBusy]);

  // The reading preference is stored in localStorage by the settings page; pick it
  // up again when the library mounts or another window updates it.
  useEffect(() => {
    function syncHeroMode() {
      setHeroMode(readHomeHero());
    }
    window.addEventListener("storage", syncHeroMode);
    window.addEventListener("focus", syncHeroMode);
    return () => {
      window.removeEventListener("storage", syncHeroMode);
      window.removeEventListener("focus", syncHeroMode);
    };
  }, []);

  const scoped = useMemo(() => {
    if (activeFolder === "all") return documents.slice();
    if (activeFolder === "unfiled") return documents.filter((doc) => !doc.folderId);
    return documents.filter((doc) => doc.folderId === activeFolder);
  }, [documents, activeFolder]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? scoped.filter((doc) => `${doc.title || ""} ${doc.sourceFilename || ""}`.toLowerCase().includes(needle))
      : scoped.slice();
    filtered.sort((a, b) => {
      if (sort === "title") return (a.title || "").localeCompare(b.title || "", "zh-CN");
      const delta = timeValue(b.lastOpenedAt ?? b.createdAt) - timeValue(a.lastOpenedAt ?? a.createdAt);
      if (delta !== 0) return delta;
      return (a.title || "").localeCompare(b.title || "", "zh-CN");
    });
    return filtered;
  }, [scoped, query, sort]);

  const featured = useMemo(() => {
    if (activeFolder !== "all" || query.trim() || documents.length === 0) return null;
    const ranked = [...documents].sort((a, b) => {
      const delta =
        heroMode === "newest"
          ? timeValue(b.createdAt) - timeValue(a.createdAt)
          : timeValue(b.lastOpenedAt ?? b.createdAt) - timeValue(a.lastOpenedAt ?? a.createdAt);
      if (delta !== 0) return delta;
      return (a.title || "").localeCompare(b.title || "", "zh-CN");
    });
    return ranked[0] ?? null;
  }, [documents, activeFolder, query, heroMode]);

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

  function openModal(next: ModalState) {
    setMenu(null);
    setDialogError(null);
    setDialogBusy(false);
    if (next?.kind === "rename-doc") setDialogValue(next.doc.title || "");
    else setDialogValue("");
    setModal(next);
  }

  function closeModal() {
    if (dialogBusy) return;
    setModal(null);
    setDialogError(null);
  }

  async function copyTitle(doc: DocumentSummary) {
    setMenu(null);
    const ok = await copyPlain(doc.title);
    onNotify(
      ok
        ? { kind: "success", text: `已复制标题：《${doc.title}》` }
        : { kind: "error", text: "复制失败，请手动选择标题复制。" },
    );
  }

  async function submitMoveDoc(folderId: string | null) {
    if (modal?.kind !== "move-doc") return;
    const doc = modal.doc;
    const target = folderId ? folders.find((folder) => folder.id === folderId)?.name ?? "文件夹" : "未分组";
    setDialogBusy(true);
    setDialogError(null);
    try {
      await invoke("move_document_cmd", { documentId: doc.id, folderId });
      await onReload();
      setModal(null);
      onNotify({
        kind: "success",
        text: folderId ? `已把《${doc.title}》移到《${target}》。` : `已把《${doc.title}》移到「未分组」。`,
      });
    } catch (reason) {
      setDialogError(`移动失败：${errText(reason)}`);
    } finally {
      setDialogBusy(false);
    }
  }

  async function submitRenameDoc() {
    if (modal?.kind !== "rename-doc") return;
    const title = dialogValue.trim();
    if (!title) {
      setDialogError("请填写文献标题。");
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      await invoke("rename_document_cmd", {
        documentId: modal.doc.id,
        title,
        titleSource: "user",
      });
      await onReload();
      setModal(null);
      onNotify({ kind: "success", text: `已重命名为《${title}》。` });
    } catch (reason) {
      setDialogError(`重命名失败：${errText(reason)}`);
    } finally {
      setDialogBusy(false);
    }
  }

  async function submitDeleteDoc() {
    if (modal?.kind !== "delete-doc") return;
    setDialogBusy(true);
    setDialogError(null);
    try {
      await invoke("delete_document_cmd", { documentId: modal.doc.id, confirmed: true });
      await onReload();
      setModal(null);
      onNotify({ kind: "success", text: `已删除《${modal.doc.title}》。` });
    } catch (reason) {
      setDialogError(`删除失败：${errText(reason)}`);
    } finally {
      setDialogBusy(false);
    }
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

  const dialogTitle =
    modal?.kind === "move-doc"
      ? "移动到文件夹"
      : modal?.kind === "rename-doc"
        ? "重命名文献"
        : modal?.kind === "delete-doc"
          ? "删除文献"
          : "";

  return (
    <div
      className="v5-root v5-library-root v6-library-root"
      data-view="library"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <main className="v5-library-main v6-library-main">
        <div className="v5-library-head">
          <div className="v5-library-heading">
            <h1 id="library-heading">文献库</h1>
            {hasDocuments ? <p className="v5-library-sub">共 {documents.length} 篇　本地保存</p> : null}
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

              {featured ? (
                <section
                  className="v6-featured"
                  id="library-featured"
                  data-hero-source={heroMode}
                  aria-labelledby="library-featured-title"
                >
                  <div className="v6-featured-copy">
                    <h2 className="v6-featured-title" id="library-featured-title">
                      {featured.title || featured.sourceFilename}
                    </h2>
                    <button
                      type="button"
                      id="library-featured-open"
                      className="v6-featured-open"
                      onClick={() => onOpenDocument(featured)}
                      title={`继续阅读《${featured.title}》`}
                      aria-label={`继续阅读《${featured.title}》`}
                    >
                      继续阅读
                      <Icon name="arrow-right" size={15} />
                    </button>
                  </div>
                </section>
              ) : null}

              <div className="v6-collection-head">
                <h2 className="v6-collection-title" id="library-folder-scope" data-folder-scope={activeFolder}>
                  {folderName}
                </h2>
                <span className="v6-collection-count">{visible.length} 篇</span>
              </div>

              {visible.length === 0 ? (
                <div className="v5-docs-empty" role="status">
                  {query.trim() ? (
                    <>
                      <p>没有找到匹配「{query.trim()}」的文献。</p>
                      <button type="button" className="v5-link-button" onClick={() => setQuery("")}>
                        清除搜索
                      </button>
                    </>
                  ) : activeFolder === "all" ? (
                    <p>这里还没有文献。</p>
                  ) : (
                    <>
                      <p>{activeFolder === "unfiled" ? "还没有未分组的文献。" : "这个文件夹里还没有文献。"}</p>
                      <button type="button" className="v5-link-button" onClick={() => onFolderChange("all")}>
                        查看全部文献
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <ul className="v5-doc-list v6-doc-list">
                  {visible.map((doc) => {
                    const menuOpen = menu?.kind === "doc" && menu.id === doc.id;
                    return (
                      <li
                        key={doc.id}
                        className={`v6-doc-item${menuOpen ? " has-menu" : ""}`}
                        data-document-id={doc.id}
                      >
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
                        <button
                          type="button"
                          className="v6-doc-more"
                          data-document-menu={doc.id}
                          aria-label={`更多操作：${doc.title}`}
                          title="更多操作"
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          onClick={() => setMenu(menuOpen ? null : { kind: "doc", id: doc.id })}
                        >
                          <Icon name="more-horizontal" size={17} />
                        </button>
                        {menuOpen ? (
                          <div className="v6-menu v6-doc-menu" role="menu" aria-label={`操作：${doc.title}`}>
                            <button
                              type="button"
                              role="menuitem"
                              className="v6-menu-item"
                              data-doc-action="rename"
                              onClick={() => openModal({ kind: "rename-doc", doc })}
                            >
                              <Icon name="edit" size={14} />
                              重命名
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="v6-menu-item"
                              data-doc-action="move"
                              onClick={() => openModal({ kind: "move-doc", doc })}
                            >
                              <Icon name="folder" size={14} />
                              移动到文件夹…
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="v6-menu-item"
                              data-doc-action="copy-title"
                              onClick={() => void copyTitle(doc)}
                            >
                              <Icon name="copy" size={14} />
                              复制标题
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="v6-menu-item is-danger"
                              data-doc-action="delete"
                              onClick={() => openModal({ kind: "delete-doc", doc })}
                            >
                              <Icon name="trash" size={14} />
                              删除…
                            </button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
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

      {modal ? (
        <div className="v6-modal-backdrop" onMouseDown={closeModal}>
          <div
            className="v6-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="library-dialog-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header className="v6-modal-head">
              <h2 id="library-dialog-title">{dialogTitle}</h2>
              <button
                type="button"
                className="v5-icon-button"
                aria-label="关闭对话框"
                title="关闭"
                onClick={closeModal}
                disabled={dialogBusy}
              >
                <Icon name="x" size={16} />
              </button>
            </header>

            {modal.kind === "move-doc" ? (
              <div className="v6-modal-body">
                <p className="v6-modal-lead">
                  把《{modal.doc.title}》移到：
                </p>
                <div className="v6-move-list" role="group" aria-label="选择文件夹">
                  <button
                    type="button"
                    className="v6-move-option"
                    id="move-option-unfiled"
                    disabled={dialogBusy || !modal.doc.folderId}
                    onClick={() => void submitMoveDoc(null)}
                  >
                    <Icon name="file-text" size={15} />
                    <span>未分组</span>
                    {!modal.doc.folderId ? <span className="v6-move-current">当前位置</span> : null}
                  </button>
                  {folders.map((folder) => (
                    <button
                      key={folder.id}
                      type="button"
                      className="v6-move-option"
                      id={`move-option-${folder.id}`}
                      disabled={dialogBusy || modal.doc.folderId === folder.id}
                      onClick={() => void submitMoveDoc(folder.id)}
                    >
                      <Icon name="folder" size={15} />
                      <span>{folder.name}</span>
                      {modal.doc.folderId === folder.id ? <span className="v6-move-current">当前位置</span> : null}
                    </button>
                  ))}
                </div>
                {folders.length === 0 ? <p className="v5-field-help">还没有文件夹，可先在左侧新建。</p> : null}
                <div className="v6-modal-actions">
                  <button type="button" className="v5-ghost-button" onClick={closeModal} disabled={dialogBusy}>
                    取消
                  </button>
                </div>
              </div>
            ) : null}

            {modal.kind === "rename-doc" ? (
              <div className="v6-modal-body">
                <label className="v5-field" htmlFor="rename-document-input">
                  <span>文献标题</span>
                  <input
                    id="rename-document-input"
                    type="text"
                    value={dialogValue}
                    onChange={(event) => setDialogValue(event.target.value)}
                    autoFocus
                    maxLength={300}
                    disabled={dialogBusy}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void submitRenameDoc();
                      }
                    }}
                  />
                </label>
                <div className="v6-modal-actions">
                  <button type="button" className="v5-ghost-button" onClick={closeModal} disabled={dialogBusy}>
                    取消
                  </button>
                  <button
                    id="rename-document-submit"
                    type="button"
                    className="v5-primary-button"
                    onClick={() => void submitRenameDoc()}
                    disabled={dialogBusy || !dialogValue.trim()}
                  >
                    {dialogBusy ? "正在保存…" : "保存"}
                  </button>
                </div>
              </div>
            ) : null}

            {modal.kind === "delete-doc" ? (
              <div className="v6-modal-body">
                <p>
                  删除《{modal.doc.title}》？
                  <br />
                  此操作不可恢复。PDF 原文、标注与阅读进度也会一并删除。
                </p>
                <div className="v6-modal-actions">
                  <button type="button" className="v5-ghost-button" onClick={closeModal} disabled={dialogBusy}>
                    取消
                  </button>
                  <button
                    id="delete-document-confirm"
                    type="button"
                    className="v5-danger-button"
                    onClick={() => void submitDeleteDoc()}
                    disabled={dialogBusy}
                  >
                    {dialogBusy ? "正在删除…" : "删除文献"}
                  </button>
                </div>
              </div>
            ) : null}

            {dialogError ? (
              <p className="v6-modal-error" role="alert">
                {dialogError}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
