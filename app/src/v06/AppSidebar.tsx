import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "../ui/Icon";
import type { DocumentSummary, FlashNotice, FolderFilter, FolderRecord, UpdateInfo } from "./types";

type SidebarView = "library" | "learn" | "settings";

type AppSidebarProps = {
  activeView: SidebarView;
  onNavigate: (view: SidebarView) => void;
  folders: FolderRecord[];
  documents: DocumentSummary[];
  activeFolder: FolderFilter;
  onFolderChange: (next: FolderFilter) => void;
  onReload: () => Promise<void>;
  onNotify: (notice: FlashNotice) => void;
  update: UpdateInfo | null;
  onUpgrade: () => void;
};

type FolderModal =
  | { kind: "new" }
  | { kind: "rename"; folder: FolderRecord }
  | { kind: "delete"; folder: FolderRecord }
  | null;

const NAV_ITEMS: Array<{ view: SidebarView; label: string; icon: "books" | "book-marked" }> = [
  { view: "library", label: "文献库", icon: "books" },
  { view: "learn", label: "积累", icon: "book-marked" },
];

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

/**
 * One unified sidebar for the three primary views (library / learn / settings).
 * The reader is a secondary screen: App renders it without this sidebar.
 */
export default function AppSidebar({
  activeView,
  onNavigate,
  folders,
  documents,
  activeFolder,
  onFolderChange,
  onReload,
  onNotify,
  update,
  onUpgrade,
}: AppSidebarProps) {
  const [folderMenuId, setFolderMenuId] = useState<string | null>(null);
  const [modal, setModal] = useState<FolderModal>(null);
  const [dialogValue, setDialogValue] = useState("");
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const unfiledCount = useMemo(() => documents.filter((doc) => !doc.folderId).length, [documents]);
  const folderCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const doc of documents) {
      if (doc.folderId) counts[doc.folderId] = (counts[doc.folderId] ?? 0) + 1;
    }
    return counts;
  }, [documents]);

  useEffect(() => {
    if (!folderMenuId) return;
    function handlePointer(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".v6-menu, .v6-folder-more")) return;
      setFolderMenuId(null);
    }
    document.addEventListener("mousedown", handlePointer);
    return () => document.removeEventListener("mousedown", handlePointer);
  }, [folderMenuId]);

  useEffect(() => {
    if (!modal) return;
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !dialogBusy) setModal(null);
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [modal, dialogBusy]);

  function selectFolder(next: FolderFilter) {
    setFolderMenuId(null);
    onFolderChange(next);
  }

  function openModal(next: FolderModal) {
    setFolderMenuId(null);
    setDialogError(null);
    setDialogBusy(false);
    setDialogValue(next?.kind === "rename" ? next.folder.name : "");
    setModal(next);
  }

  function closeModal() {
    if (dialogBusy) return;
    setModal(null);
    setDialogError(null);
  }

  async function submitNewFolder() {
    const name = dialogValue.trim();
    if (!name) {
      setDialogError("请填写文件夹名称。");
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      const created = await invoke<FolderRecord | null>("create_folder_cmd", { name });
      await onReload();
      if (created?.id) onFolderChange(created.id);
      setModal(null);
      onNotify({ kind: "success", text: `已新建文件夹《${name}》。` });
    } catch (reason) {
      setDialogError(`新建失败：${errText(reason)}`);
    } finally {
      setDialogBusy(false);
    }
  }

  async function submitRenameFolder() {
    if (modal?.kind !== "rename") return;
    const name = dialogValue.trim();
    if (!name) {
      setDialogError("请填写文件夹名称。");
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      await invoke("rename_folder_cmd", { id: modal.folder.id, name });
      await onReload();
      setModal(null);
      onNotify({ kind: "success", text: `已重命名为《${name}》。` });
    } catch (reason) {
      setDialogError(`重命名失败：${errText(reason)}`);
    } finally {
      setDialogBusy(false);
    }
  }

  async function submitDeleteFolder() {
    if (modal?.kind !== "delete") return;
    const count = folderCounts[modal.folder.id] ?? 0;
    setDialogBusy(true);
    setDialogError(null);
    try {
      await invoke("delete_folder_cmd", { id: modal.folder.id });
      if (activeFolder === modal.folder.id) onFolderChange("all");
      await onReload();
      setModal(null);
      onNotify({
        kind: "success",
        text: `已删除文件夹《${modal.folder.name}》，${count} 篇文献已移到「未分组」。`,
      });
    } catch (reason) {
      setDialogError(`删除失败：${errText(reason)}`);
    } finally {
      setDialogBusy(false);
    }
  }

  const dialogTitle =
    modal?.kind === "new" ? "新建文件夹" : modal?.kind === "rename" ? "重命名文件夹" : modal?.kind === "delete" ? "删除文件夹" : "";

  return (
    <aside className="v6-side" aria-label="应用侧栏">
      <div className="v6-side-brand" aria-label="ReadLadder">
        <span className="v6-side-brand-name">ReadLadder</span>
        <span className="v6-side-brand-badge" aria-hidden="true">阅读阶梯</span>
      </div>

      <nav aria-label="主导航">
        <ul className="v6-side-nav">
          {NAV_ITEMS.map((item) => {
            const active = activeView === item.view;
            return (
              <li key={item.view}>
                <button
                  type="button"
                  className={`v6-side-item${active ? " is-active" : ""}`}
                  data-nav={item.view}
                  aria-label={item.label}
                  title={item.label}
                  aria-current={active ? "page" : undefined}
                  onClick={() => onNavigate(item.view)}
                >
                  <Icon name={item.icon} size={18} />
                  <span className="v6-side-label">{item.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <nav className="v6-side-folders" aria-label="文件夹">
        <div className="v6-side-folders-head">
          <h2 className="v6-side-folders-title">文件夹</h2>
          <button
            id="folder-new-button"
            type="button"
            className="v6-folder-add"
            aria-label="新建文件夹"
            title="新建文件夹"
            onClick={() => openModal({ kind: "new" })}
          >
            <Icon name="folder-plus" size={16} />
          </button>
        </div>
        <ul className="v6-folder-list">
          <li>
            <button
              type="button"
              className={`v6-folder-row${activeFolder === "all" ? " is-active" : ""}`}
              data-folder-filter="all"
              aria-current={activeFolder === "all" ? "true" : undefined}
              onClick={() => selectFolder("all")}
            >
              <span className="v6-folder-row-main">
                <Icon name="books" size={15} />
                <span className="v6-folder-name">全部</span>
              </span>
              <span className="v6-folder-count">{documents.length}</span>
            </button>
          </li>
          <li>
            <button
              type="button"
              className={`v6-folder-row${activeFolder === "unfiled" ? " is-active" : ""}`}
              data-folder-filter="unfiled"
              aria-current={activeFolder === "unfiled" ? "true" : undefined}
              onClick={() => selectFolder("unfiled")}
            >
              <span className="v6-folder-row-main">
                <Icon name="file-text" size={15} />
                <span className="v6-folder-name">未分组</span>
              </span>
              <span className="v6-folder-count">{unfiledCount}</span>
            </button>
          </li>
          {folders.map((folder) => (
            <li key={folder.id} className="v6-folder-item">
              <button
                type="button"
                className={`v6-folder-row${activeFolder === folder.id ? " is-active" : ""}`}
                data-folder-id={folder.id}
                data-folder-filter={folder.id}
                aria-current={activeFolder === folder.id ? "true" : undefined}
                onClick={() => selectFolder(folder.id)}
              >
                <span className="v6-folder-row-main">
                  <Icon name="folder" size={15} />
                  <span className="v6-folder-name">{folder.name}</span>
                </span>
                <span className="v6-folder-count">{folderCounts[folder.id] ?? 0}</span>
              </button>
              <button
                type="button"
                className="v6-folder-more"
                data-folder-menu={folder.id}
                aria-label={`文件夹操作：${folder.name}`}
                title="更多操作"
                aria-haspopup="menu"
                aria-expanded={folderMenuId === folder.id}
                onClick={() => setFolderMenuId(folderMenuId === folder.id ? null : folder.id)}
              >
                <Icon name="more-horizontal" size={15} />
              </button>
              {folderMenuId === folder.id ? (
                <div className="v6-menu v6-folder-menu" role="menu" aria-label={`文件夹操作：${folder.name}`}>
                  <button
                    type="button"
                    role="menuitem"
                    className="v6-menu-item"
                    data-folder-action="rename"
                    onClick={() => openModal({ kind: "rename", folder })}
                  >
                    <Icon name="edit" size={14} />
                    重命名
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="v6-menu-item is-danger"
                    data-folder-action="delete"
                    onClick={() => openModal({ kind: "delete", folder })}
                  >
                    <Icon name="trash" size={14} />
                    删除
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </nav>

      <div className="v6-side-bottom">
        <button
          type="button"
          id="library-settings-button"
          className={`v6-side-gear${activeView === "settings" ? " is-active" : ""}`}
          data-nav="settings"
          aria-label="设置"
          title="设置"
          aria-current={activeView === "settings" ? "page" : undefined}
          onClick={() => onNavigate("settings")}
        >
          <Icon name="settings" size={18} />
        </button>
        {update ? (
          <button
            type="button"
            id="update-pill"
            className="v6-update-pill"
            data-update-phase={update.phase}
            title={update.title}
            aria-label={update.title}
            aria-busy={update.phase === "downloading" || update.phase === "launching"}
            disabled={update.phase === "downloading" || update.phase === "launching"}
            onClick={onUpgrade}
          >
            <Icon name="download" size={14} />
            <span className="v6-update-pill-label">
              {update.phase === "downloading"
                ? "下载中…"
                : update.phase === "launching"
                  ? "启动中…"
                  : update.phase === "error"
                    ? "重试升级"
                    : "新版本"}
            </span>
            {update.phase === "available" && update.version ? (
              <span className="v6-update-pill-version">{update.version}</span>
            ) : null}
          </button>
        ) : null}
      </div>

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

            {modal.kind === "new" || modal.kind === "rename" ? (
              <div className="v6-modal-body">
                <label className="v5-field" htmlFor="folder-name-input">
                  <span>文件夹名称</span>
                  <input
                    id="folder-name-input"
                    type="text"
                    value={dialogValue}
                    onChange={(event) => setDialogValue(event.target.value)}
                    placeholder="例如：乳腺癌专题"
                    autoFocus
                    maxLength={80}
                    disabled={dialogBusy}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        if (modal.kind === "new") void submitNewFolder();
                        else void submitRenameFolder();
                      }
                    }}
                  />
                </label>
                <div className="v6-modal-actions">
                  <button type="button" className="v5-ghost-button" onClick={closeModal} disabled={dialogBusy}>
                    取消
                  </button>
                  <button
                    id={modal.kind === "new" ? "folder-create-submit" : "folder-rename-submit"}
                    type="button"
                    className="v5-primary-button"
                    onClick={() => void (modal.kind === "new" ? submitNewFolder() : submitRenameFolder())}
                    disabled={dialogBusy || !dialogValue.trim()}
                  >
                    {dialogBusy ? "正在保存…" : modal.kind === "new" ? "创建" : "保存"}
                  </button>
                </div>
              </div>
            ) : null}

            {modal.kind === "delete" ? (
              <div className="v6-modal-body">
                <p>
                  删除文件夹《{modal.folder.name}》？
                  <br />
                  其中的 {folderCounts[modal.folder.id] ?? 0} 篇文献会移到「未分组」，不会被删除。
                </p>
                <div className="v6-modal-actions">
                  <button type="button" className="v5-ghost-button" onClick={closeModal} disabled={dialogBusy}>
                    取消
                  </button>
                  <button
                    id="folder-delete-confirm"
                    type="button"
                    className="v5-danger-button"
                    onClick={() => void submitDeleteFolder()}
                    disabled={dialogBusy}
                  >
                    {dialogBusy ? "正在删除…" : "删除文件夹"}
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
    </aside>
  );
}
