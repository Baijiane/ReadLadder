import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getDocument } from "pdfjs-dist";
import { extractPdfImportPayload } from "./pdfMetadata";
import { inferPdfTitle } from "./v06/titleInfer";
import AppSidebar from "./v06/AppSidebar";
import Onboarding from "./v06/Onboarding";
import LibraryPage from "./v06/LibraryPage";
import ReaderPage from "./v06/ReaderPage";
import LearnPage from "./v06/LearnPage";
import SettingsPage from "./v06/SettingsPage";
import { PDF_SECURITY_OPTIONS } from "./pdfSecurity";
import type {
  AppStatus,
  BlockWriteOutcome,
  DocumentSummary,
  FlashNotice,
  FolderFilter,
  FolderRecord,
  ImportOutcome,
  SettingsTab,
  UpdateCheckResult,
  UpdateInfo,
  UpdateInstallResult,
  ViewName,
} from "./v06/types";
import { readUpdateFeedUrl } from "./v06/types";

const ONBOARDING_KEY = "rr.v06.onboarding.done";

type ProviderRow = { role?: string; keyRef?: string | null };
type CapabilityPlan = { chatReady?: boolean };

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

function readOnboardingDone(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_KEY) === "1";
  } catch {
    return false;
  }
}

// The sidebar pill's tooltip: version, the release note's first line and what a click does.
function updateTitleFor(result: UpdateCheckResult): string {
  const version = (result.latestVersion ?? "").trim();
  const notes = (result.notes ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
  return [`新版本 ${version || "可用"}`, notes, "点击下载并安装"].filter(Boolean).join(" · ");
}

export default function App() {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [folders, setFolders] = useState<FolderRecord[]>([]);
  const [docsLoading, setDocsLoading] = useState(true);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<FlashNotice | null>(null);
  const [selectedDocument, setSelectedDocument] = useState<DocumentSummary | null>(null);
  const [view, setView] = useState<ViewName>("library");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("ai");
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [providerConfigured, setProviderConfigured] = useState<boolean | null>(null);
  const [onboardingDone, setOnboardingDone] = useState<boolean>(readOnboardingDone);
  const [activeFolder, setActiveFolder] = useState<FolderFilter>("all");
  const autoTitleTriedRef = useRef<Set<string>>(new Set());
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const updateRef = useRef<UpdateInfo | null>(null);
  const upgradingRef = useRef(false);

  const applyUpdateAvailable = useCallback((result: UpdateCheckResult | null | undefined): boolean => {
    if (!result || result.status !== "update_available" || !result.asset || !result.asset.url) return false;
    setUpdate((prev) => {
      // Never downgrade an in-flight download to "available" if a check returns late.
      if (prev && (prev.phase === "downloading" || prev.phase === "launching")) return prev;
      const next: UpdateInfo = {
        phase: "available",
        version: (result.latestVersion ?? "").trim(),
        title: updateTitleFor(result),
        asset: result.asset as UpdateInfo["asset"],
      };
      updateRef.current = next;
      return next;
    });
    return true;
  }, []);

  const handleUpgrade = useCallback(async () => {
    const current = updateRef.current;
    if (!current || upgradingRef.current) return;
    if (current.phase === "downloading" || current.phase === "launching") return;
    const base = { ...current };
    upgradingRef.current = true;
    const downloading: UpdateInfo = {
      ...base,
      phase: "downloading",
      title: `正在下载新版本 ${current.version || ""}…`.replace(" …", "…"),
    };
    updateRef.current = downloading;
    setUpdate(downloading);
    try {
      const result = await invoke<UpdateInstallResult>("install_update_cmd", {
        request: {
          url: base.asset.url,
          fileName: base.asset.name,
          sha256: base.asset.sha256 ?? null,
          launch: true,
        },
      });
      if (!result || result.status === "error" || (result.status === "downloaded" && !result.launched)) {
        const reason = (result?.message ?? "").trim() || "安装程序没有启动成功。";
        const failed: UpdateInfo = { ...base, phase: "error", title: `升级失败：${reason} 点击重试。` };
        updateRef.current = failed;
        setUpdate(failed);
        return;
      }
      // Success normally ends here: the backend exits the app and launches the installer.
      const launching: UpdateInfo = {
        ...base,
        phase: "launching",
        title: `新版本 ${current.version || ""} 已下载，正在启动安装程序…`.replace(" ，", "，"),
      };
      updateRef.current = launching;
      setUpdate(launching);
    } catch (reason) {
      const failed: UpdateInfo = { ...base, phase: "error", title: `升级失败：${errText(reason)} 点击重试。` };
      updateRef.current = failed;
      setUpdate(failed);
    } finally {
      upgradingRef.current = false;
    }
  }, []);

  const refreshDocuments = useCallback(async (): Promise<DocumentSummary[]> => {
    try {
      const list = await invoke<DocumentSummary[]>("list_documents");
      setDocuments(list);
      setDocsError(null);
      setSelectedDocument((prev) => (prev ? list.find((item) => item.id === prev.id) ?? null : prev));
      return list;
    } catch (reason) {
      setDocsError(errText(reason));
      return [];
    } finally {
      setDocsLoading(false);
    }
  }, []);

  const refreshFolders = useCallback(async (): Promise<void> => {
    try {
      const list = await invoke<FolderRecord[]>("list_folders_cmd");
      setFolders(Array.isArray(list) ? list : []);
    } catch {
      // Folders are optional on older builds; the library still works without them.
      setFolders([]);
    }
  }, []);

  const refreshProviderState = useCallback(async (): Promise<void> => {
    try {
      const [providers, plan] = await Promise.all([
        invoke<ProviderRow[]>("list_providers"),
        invoke<CapabilityPlan>("phase1_capabilities"),
      ]);
      const chat = Array.isArray(providers) ? providers.find((row) => row.role === "chat") : undefined;
      setProviderConfigured(Boolean(plan?.chatReady) || Boolean(chat?.keyRef));
    } catch {
      setProviderConfigured((prev) => prev ?? false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        setStatus(await invoke<AppStatus>("app_status"));
      } catch {
        /* status is informational only */
      }
    })();
    void refreshDocuments();
    void refreshFolders();
    void refreshProviderState();
  }, [refreshDocuments, refreshFolders, refreshProviderState]);

  // Auto-check once per launch. The check is fire-and-forget: a missing network,
  // a bad feed URL or an unsupported endpoint must never interrupt reading.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await invoke<UpdateCheckResult>("check_update_cmd", {
          request: { feedUrl: readUpdateFeedUrl() },
        });
        if (!cancelled) applyUpdateAvailable(result);
      } catch {
        /* 自动检查失败保持安静，用户仍可在 设置 → 关于 手动检查。 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyUpdateAvailable]);

  useEffect(() => {
    if (!notice || notice.kind === "error") return;
    const timer = window.setTimeout(() => setNotice(null), 6500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Keep the shared folder filter valid when a folder disappears (deleted or renamed).
  useEffect(() => {
    if (activeFolder === "all" || activeFolder === "unfiled") return;
    if (!folders.some((folder) => folder.id === activeFolder)) setActiveFolder("all");
  }, [folders, activeFolder]);

  // v0.6: automatically repair filename-derived titles by reading the PDF's own
  // title metadata. User-chosen titles are never touched.
  useEffect(() => {
    const candidates = documents.filter(
      (doc) => (doc.titleSource ?? "filename") !== "user" && !autoTitleTriedRef.current.has(doc.id),
    );
    if (candidates.length === 0) return;
    let cancelled = false;
    void (async () => {
      let changed = false;
      for (const doc of candidates) {
        if (cancelled) return;
        autoTitleTriedRef.current.add(doc.id);
        try {
          const raw = await invoke<number[] | ArrayBuffer>("read_document_pdf", { documentId: doc.id });
          const data = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
          const task = getDocument({ data, ...PDF_SECURITY_OPTIONS });
          let nextTitle: string | null = null;
          try {
            const pdf = await task.promise;
            nextTitle = await inferPdfTitle(pdf, doc.sourceFilename);
          } finally {
            try {
              await task.destroy();
            } catch {
              /* ignore */
            }
          }
          const candidate = (nextTitle ?? "").trim();
          if (candidate && candidate !== doc.title) {
            await invoke("rename_document_cmd", {
              documentId: doc.id,
              title: candidate,
              titleSource: "auto",
            });
            changed = true;
          }
        } catch {
          // Keep the filename-derived title when the PDF cannot be re-read.
        }
      }
      if (changed && !cancelled) await refreshDocuments();
    })();
    return () => {
      cancelled = true;
    };
  }, [documents, refreshDocuments]);

  const importFile = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith(".pdf") && file.type !== "application/pdf") {
        setNotice({ kind: "error", text: "请选择 PDF 文件。" });
        return;
      }
      setImporting(true);
      setNotice(null);
      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const payload = await extractPdfImportPayload(bytes, file.name);
        let outcome: ImportOutcome;
        try {
          outcome = await invoke<ImportOutcome>("import_pdf", {
            fileName: file.name,
            data: Array.from(bytes),
            pages: payload.metadata.pages,
            suggestedTitle: payload.suggestedTitle ?? null,
          });
        } catch {
          // Older backend: retry the previous argument set without suggestedTitle.
          outcome = await invoke<ImportOutcome>("import_pdf", {
            fileName: file.name,
            data: Array.from(bytes),
            pages: payload.metadata.pages,
          });
        }
        try {
          await invoke<BlockWriteOutcome>("save_document_blocks", {
            documentId: outcome.document.id,
            extractorVersion: payload.extractorVersion,
            blocks: payload.blocks,
          });
        } catch (reason) {
          await refreshDocuments();
          setNotice({ kind: "error", text: `PDF 已导入，但文本块提取失败：${errText(reason)}` });
          return;
        }
        await refreshDocuments();
        if (outcome.status === "duplicate") {
          setNotice({ kind: "info", text: `这份 PDF 已经在文献库里了：《${outcome.document.title}》` });
        } else {
          setNotice({ kind: "success", text: `已导入《${outcome.document.title}》，点击即可开始阅读。` });
        }
      } catch (reason) {
        setNotice({ kind: "error", text: `导入失败：${errText(reason)}` });
      } finally {
        setImporting(false);
      }
    },
    [refreshDocuments],
  );

  const handleDataChanged = useCallback(async () => {
    const list = await refreshDocuments();
    await refreshFolders();
    await refreshProviderState();
    const stillThere = selectedDocument ? list.some((item) => item.id === selectedDocument.id) : false;
    if (view === "reader" && !stillThere) setView("library");
  }, [refreshDocuments, refreshFolders, refreshProviderState, selectedDocument, view]);

  const reloadLibrary = useCallback(async () => {
    await refreshDocuments();
    await refreshFolders();
  }, [refreshDocuments, refreshFolders]);

  // A folder click in the shared sidebar always lands on the library view, even
  // when the click comes from 积累 or 设置. Selecting a folder is a navigation
  // action; the folder filter state stays where it is.
  const selectFolder = useCallback((next: FolderFilter) => {
    setActiveFolder(next);
    setView("library");
  }, []);

  const openDocument = useCallback((doc: DocumentSummary) => {
    setSelectedDocument(doc);
    setView("reader");
    setNotice(null);
  }, []);

  const openSettings = useCallback((tab?: SettingsTab) => {
    if (tab) setSettingsTab(tab);
    setView("settings");
  }, []);

  const handleOnboardingDone = useCallback(() => {
    try {
      localStorage.setItem(ONBOARDING_KEY, "1");
    } catch {
      /* private mode: session-only onboarding */
    }
    setOnboardingDone(true);
    setView("library");
    void refreshProviderState();
  }, [refreshProviderState]);

  const activeView: ViewName = view === "reader" && !selectedDocument ? "library" : view;

  if (providerConfigured === null && !onboardingDone) {
    return (
      <div className="v6-boot" role="status" aria-live="polite">
        <span className="v5-spinner" aria-hidden="true" />
        正在准备…
      </div>
    );
  }

  if (providerConfigured === false && !onboardingDone) {
    return (
      <div className="v6-app v6-app-onboarding">
        <Onboarding onDone={handleOnboardingDone} />
      </div>
    );
  }

  // The reader is a secondary screen: it takes over the whole window and has
  // no app sidebar. The three primary views share the unified AppSidebar.
  if (activeView === "reader" && selectedDocument) {
    return <ReaderPage key={selectedDocument.id} document={selectedDocument} onBack={() => setView("library")} />;
  }

  let page: ReactNode;
  if (activeView === "learn") {
    page = <LearnPage />;
  } else if (activeView === "settings") {
    page = (
      <SettingsPage
        status={status}
        documents={documents.map((doc) => ({ id: doc.id, title: doc.title }))}
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onProviderConfigured={() => void refreshProviderState()}
        onDataChanged={handleDataChanged}
        onUpdateFound={applyUpdateAvailable}
      />
    );
  } else {
    page = (
      <LibraryPage
        documents={documents}
        folders={folders}
        loading={docsLoading}
        error={docsError}
        importing={importing}
        notice={notice}
        providerConfigured={providerConfigured}
        onDismissNotice={() => setNotice(null)}
        onImportFile={importFile}
        onRetry={() => {
          setDocsLoading(true);
          void refreshDocuments();
          void refreshFolders();
        }}
        onOpenDocument={openDocument}
        onOpenSettings={openSettings}
        onReload={reloadLibrary}
        onNotify={setNotice}
        activeFolder={activeFolder}
        onFolderChange={setActiveFolder}
      />
    );
  }

  return (
    <div className="v6-app">
      <AppSidebar
        activeView={activeView === "learn" ? "learn" : activeView === "settings" ? "settings" : "library"}
        onNavigate={(next) => setView(next)}
        folders={folders}
        documents={documents}
        activeFolder={activeFolder}
        onFolderChange={selectFolder}
        onReload={reloadLibrary}
        onNotify={setNotice}
        update={update}
        onUpgrade={() => void handleUpgrade()}
      />
      <div className="v6-app-main">{page}</div>
    </div>
  );
}
