import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon, { type IconName } from "../ui/Icon";
import { readCoachMode, writeCoachMode, type CoachMode } from "./coachMode";
import { readHomeHero, writeHomeHero, type HomeHero } from "./homeHero";
import {
  DEFAULT_UPDATE_FEED_URL,
  UPDATE_FEED_STORAGE_KEY,
  isValidUpdateFeedUrl,
  readUpdateFeedUrl,
  type AppStatus,
  type SettingsTab,
  type UpdateCheckResult,
} from "./types";

type ProviderRow = {
  id?: string;
  role?: string;
  label?: string;
  baseUrl?: string;
  model?: string;
  keyRef?: string | null;
  dimension?: number | null;
  enabled?: boolean;
  lastTestStatus?: string;
};

type ProviderTestResult = {
  role?: string;
  status?: string;
  httpStatus?: number | null;
  latencyMs?: number;
  detail?: string;
};

type ExportPreview = {
  pdf_files_present?: number;
};

type ExportResult = {
  path?: string;
  zip_size?: number;
  zip_sha256?: string;
};

type Message = { kind: "success" | "error"; text: string };

type SettingsPageProps = {
  status: AppStatus | null;
  documents: { id: string; title: string }[];
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onProviderConfigured: () => void;
  onDataChanged: () => void | Promise<void>;
  onUpdateFound: (result: UpdateCheckResult) => void;
};

const TABS: { id: SettingsTab; label: string; icon: IconName }[] = [
  { id: "ai", label: "AI 服务", icon: "sparkles" },
  { id: "reading", label: "阅读", icon: "book-open" },
  { id: "data", label: "数据", icon: "hard-drive" },
  { id: "about", label: "关于", icon: "info" },
];

function errText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function isOkStatus(status: string | undefined): boolean {
  const value = (status ?? "").trim().toLowerCase();
  return ["ok", "success", "passed", "ready"].includes(value);
}

function formatSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/* ------------------------------------------------------------------ */
/* AI 服务                                                             */
/* ------------------------------------------------------------------ */

function AiSection({ onProviderConfigured }: { onProviderConfigured: () => void }) {
  const [existing, setExisting] = useState<ProviderRow | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [model, setModel] = useState("deepseek-flash");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await invoke<ProviderRow[]>("list_providers");
      if (!aliveRef.current) return;
      const rows = Array.isArray(list) ? list : [];
      const chat = rows.find((row) => row && row.role === "chat") ?? null;
      setExisting(chat);
      if (chat) {
        if (typeof chat.baseUrl === "string" && chat.baseUrl) setBaseUrl(chat.baseUrl);
        if (typeof chat.model === "string" && chat.model) setModel(chat.model);
      }
      setLoadError(null);
    } catch (reason) {
      if (!aliveRef.current) return;
      setLoadError(errText(reason));
    } finally {
      if (aliveRef.current) setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleSave() {
    if (busy) return;
    const base = baseUrl.trim();
    const name = model.trim();
    const newSecret = secret.trim();
    const hasStoredKey = Boolean(existing?.keyRef);
    if (!base) {
      setMessage({ kind: "error", text: "请填写接口地址。" });
      return;
    }
    if (!/^https?:\/\//i.test(base)) {
      setMessage({ kind: "error", text: "接口地址需要以 http:// 或 https:// 开头。" });
      return;
    }
    if (!name) {
      setMessage({ kind: "error", text: "请填写模型名称。" });
      return;
    }
    if (!newSecret && !hasStoredKey) {
      setMessage({ kind: "error", text: "请填写 API 密钥。" });
      return;
    }
    setBusy("save");
    setMessage(null);
    try {
      const config = {
        role: "chat",
        label: existing?.label || "对话模型",
        baseUrl: base,
        model: name,
        keyRef: existing?.keyRef || "chat_main",
        dimension: null,
        enabled: existing?.enabled ?? true,
      };
      await invoke("save_provider_config_with_secret", {
        config,
        secret: newSecret ? newSecret : null,
      });
      setSecret("");
      await refresh();
      if (!aliveRef.current) return;
      setMessage({ kind: "success", text: "已保存。" });
      onProviderConfigured();
    } catch (reason) {
      if (!aliveRef.current) return;
      setMessage({ kind: "error", text: `保存失败：${errText(reason)}` });
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }

  async function handleTest() {
    if (busy) return;
    setBusy("test");
    setMessage(null);
    try {
      const result = await invoke<ProviderTestResult>("provider_test", { role: "chat" });
      if (!aliveRef.current) return;
      if (isOkStatus(result?.status)) {
        const latency =
          typeof result?.latencyMs === "number" && result.latencyMs > 0
            ? `（${Math.round(result.latencyMs)} 毫秒）`
            : "";
        setMessage({ kind: "success", text: `已连接：AI 服务可用${latency}。` });
      } else {
        const detail = (result?.detail || "").trim();
        setMessage({
          kind: "error",
          text: `连接未通过：${detail || result?.status || "请检查配置后重试"}`,
        });
      }
      void refresh();
    } catch (reason) {
      if (!aliveRef.current) return;
      setMessage({ kind: "error", text: `连接失败：${errText(reason)}` });
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }

  const statusKind = message?.kind ?? (loadError ? "error" : "neutral");
  const statusText = message?.text
    ? message.text
    : loadError
      ? `读取当前配置失败：${loadError}`
      : !loaded
        ? "正在读取…"
        : existing
          ? "已保存配置。"
          : "还没有配置。";

  return (
    <div className="v5-settings-panel" data-settings-panel="ai">
      <p className="v5-settings-lead">配置后，在 PDF 中划选文字即可获得中文讲解。</p>
      <section className="v5-card v5-ai-card" aria-labelledby="ai-heading">
        <div className="v5-ai-top">
          <div>
            <h2 id="ai-heading" className="v5-card-title">
              AI 服务
            </h2>
            <p className="v5-card-sub">填写一个可用的 AI 模型服务，用于划词讲解。</p>
          </div>
          <span className="v5-ai-badge" data-configured={existing ? "true" : "false"}>
            {existing ? "已保存" : "未配置"}
          </span>
        </div>

        <div className="v5-form-row">
          <label className="v5-field" htmlFor="ai-base-url">
            <span>接口地址</span>
            <input
              id="ai-base-url"
              type="url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://api.deepseek.com"
              autoComplete="off"
              spellCheck={false}
              disabled={!loaded || busy !== null}
            />
          </label>
          <label className="v5-field" htmlFor="ai-model">
            <span>模型</span>
            <input
              id="ai-model"
              type="text"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="deepseek-flash"
              aria-describedby="ai-model-help"
              autoComplete="off"
              spellCheck={false}
              disabled={!loaded || busy !== null}
            />
          </label>
        </div>
        <p id="ai-model-help" className="v5-field-help v7-model-hint">
          支持图片理解请用 deepseek-flash。
        </p>

        <label className="v5-field" htmlFor="ai-api-key">
          <span>API 密钥</span>
          <input
            id="ai-api-key"
            type="password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            placeholder={existing?.keyRef ? "已保存，留空则不修改" : "粘贴你的 API 密钥"}
            autoComplete="new-password"
            spellCheck={false}
            aria-describedby="ai-key-help"
            disabled={!loaded || busy !== null}
          />
        </label>
        <p id="ai-key-help" className="v5-field-help">
          密钥只保存在这台电脑。
        </p>

        <div className="v5-form-actions">
          <button
            id="ai-save"
            type="button"
            className="v5-primary-button"
            onClick={() => void handleSave()}
            disabled={busy !== null || !loaded}
          >
            {busy === "save" ? "正在保存…" : "保存"}
          </button>
          <button
            id="ai-test"
            type="button"
            className="v5-ghost-button"
            onClick={() => void handleTest()}
            disabled={busy !== null || !loaded}
          >
            {busy === "test" ? "正在测试…" : "测试连接"}
          </button>
        </div>

        <p
          id="ai-status"
          className={`v5-form-msg${statusKind === "success" ? " is-success" : statusKind === "error" ? " is-error" : ""}`}
          role={statusKind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {statusText}
        </p>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 数据                                                               */
/* ------------------------------------------------------------------ */

function ReadingSection() {
  const [mode, setMode] = useState<CoachMode>(() => readCoachMode());
  const [heroMode, setHeroMode] = useState<HomeHero>(() => readHomeHero());

  function choose(next: CoachMode) {
    setMode(next);
    writeCoachMode(next);
  }

  function chooseHero(next: HomeHero) {
    setHeroMode(next);
    writeHomeHero(next);
  }

  return (
    <div className="v5-settings-panel v7-reading-panel" data-settings-panel="reading">
      <section className="v5-card v7-reading-card" aria-labelledby="reading-coach-heading">
        <h2 id="reading-coach-heading" className="v5-card-title">
          划词讲解
        </h2>
        <p className="v5-card-sub">选择划词后的显示方式。</p>
        <div className="v7-choice-group" role="radiogroup" aria-labelledby="reading-coach-heading">
          <label className={`v7-choice${mode === "step" ? " is-selected" : ""}`} htmlFor="coach-mode-step">
            <input
              id="coach-mode-step"
              type="radio"
              name="coach-mode"
              value="step"
              checked={mode === "step"}
              onChange={() => choose("step")}
            />
            <span className="v7-choice-body">
              <span className="v7-choice-title">逐层显示</span>
              <span className="v7-choice-desc">先看难词，再点展开整句</span>
            </span>
            <span className="v7-choice-mark" aria-hidden="true">
              <Icon name="check" size={13} />
            </span>
          </label>
          <label className={`v7-choice${mode === "all" ? " is-selected" : ""}`} htmlFor="coach-mode-all">
            <input
              id="coach-mode-all"
              type="radio"
              name="coach-mode"
              value="all"
              checked={mode === "all"}
              onChange={() => choose("all")}
            />
            <span className="v7-choice-body">
              <span className="v7-choice-title">一次显示全部</span>
              <span className="v7-choice-desc">划词后直接给出全部解析</span>
            </span>
            <span className="v7-choice-mark" aria-hidden="true">
              <Icon name="check" size={13} />
            </span>
          </label>
        </div>
      </section>
      <section className="v5-card v7-reading-card" aria-labelledby="reading-home-heading">
        <h2 id="reading-home-heading" className="v5-card-title">
          首页展示
        </h2>
        <p className="v5-card-sub">选择文献库顶部大卡片展示哪一篇。</p>
        <div className="v7-choice-group" role="radiogroup" aria-labelledby="reading-home-heading">
          <label className={`v7-choice${heroMode === "recent" ? " is-selected" : ""}`} htmlFor="home-hero-recent">
            <input
              id="home-hero-recent"
              type="radio"
              name="home-hero"
              value="recent"
              checked={heroMode === "recent"}
              onChange={() => chooseHero("recent")}
            />
            <span className="v7-choice-body">
              <span className="v7-choice-title">最近阅读</span>
              <span className="v7-choice-desc">显示最近打开过的一篇</span>
            </span>
            <span className="v7-choice-mark" aria-hidden="true">
              <Icon name="check" size={13} />
            </span>
          </label>
          <label className={`v7-choice${heroMode === "newest" ? " is-selected" : ""}`} htmlFor="home-hero-newest">
            <input
              id="home-hero-newest"
              type="radio"
              name="home-hero"
              value="newest"
              checked={heroMode === "newest"}
              onChange={() => chooseHero("newest")}
            />
            <span className="v7-choice-body">
              <span className="v7-choice-title">最新导入</span>
              <span className="v7-choice-desc">显示最新导入的一篇</span>
            </span>
            <span className="v7-choice-mark" aria-hidden="true">
              <Icon name="check" size={13} />
            </span>
          </label>
        </div>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 数据                                                               */
/* ------------------------------------------------------------------ */

function DataSection({
  documents,
  onDataChanged,
}: {
  documents: { id: string; title: string }[];
  onDataChanged: () => void | Promise<void>;
}) {
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [mode, setMode] = useState<"full" | "light">("full");
  const [ack, setAck] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportedPath, setExportedPath] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [danger, setDanger] = useState<"workspace" | "wipe" | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [dangerBusy, setDangerBusy] = useState(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    invoke<ExportPreview>("export_preview_cmd")
      .then((result) => {
        if (alive) setPreview(result ?? null);
      })
      .catch(() => {
        /* preview is optional */
      });
    return () => {
      alive = false;
    };
  }, [documents.length]);

  async function handleExport() {
    if (!ack || exportBusy) return;
    setExportBusy(true);
    setMessage(null);
    try {
      const result = await invoke<ExportResult>("export_profile_cmd", {
        mode,
        outPath: null,
        acknowledged: true,
      });
      if (!aliveRef.current) return;
      const path = (result?.path || "").trim();
      setExportedPath(path || null);
      const size = formatSize(result?.zip_size);
      setMessage({ kind: "success", text: size ? `备份已导出（${size}）。` : "备份已导出。" });
      setAck(false);
    } catch (reason) {
      if (!aliveRef.current) return;
      setMessage({ kind: "error", text: `导出失败：${errText(reason)}` });
    } finally {
      if (aliveRef.current) setExportBusy(false);
    }
  }

  function startDanger(next: "workspace" | "wipe") {
    setDanger(next);
    setConfirmText("");
    setMessage(null);
  }

  const expected = danger === "wipe" ? "彻底清空" : "确认清空";
  const confirmMatches = confirmText.trim() === expected;

  async function runDanger() {
    if (!danger || !confirmMatches || dangerBusy) return;
    setDangerBusy(true);
    setMessage(null);
    try {
      if (danger === "workspace") {
        await invoke("clear_workspace_cmd", { confirmed: true });
      } else {
        await invoke("wipe_all_cmd", { confirmed: true });
      }
      if (!aliveRef.current) return;
      setDanger(null);
      setConfirmText("");
      setMessage({
        kind: "success",
        text:
          danger === "wipe"
            ? "已清空全部数据。"
            : "已清空文献与阅读记录，AI 服务配置保留。",
      });
      await onDataChanged();
    } catch (reason) {
      if (!aliveRef.current) return;
      setMessage({ kind: "error", text: `清空失败：${errText(reason)}` });
    } finally {
      if (aliveRef.current) setDangerBusy(false);
    }
  }

  const docCount = typeof preview?.pdf_files_present === "number" ? preview.pdf_files_present : documents.length;

  return (
    <div className="v5-settings-panel" data-settings-panel="data">
      <section className="v5-card v5-data-card" aria-labelledby="data-export-heading">
        <h2 id="data-export-heading" className="v5-card-title">
          备份与导出
        </h2>
        <p className="v5-card-sub">把文献与阅读记录打包成一个压缩文件，保存到你选择的位置。</p>

        <div className="v5-form-row v5-data-row">
          <label className="v5-field" htmlFor="data-export-mode">
            <span>备份内容</span>
            <span className="v5-select-wrap v5-select-block">
              <select
                id="data-export-mode"
                value={mode}
                onChange={(event) => setMode(event.target.value as "full" | "light")}
                disabled={exportBusy}
              >
                <option value="full">完整备份（含 PDF 原文）</option>
                <option value="light">仅阅读记录（不含 PDF）</option>
              </select>
              <Icon name="chevron-down" size={14} />
            </span>
          </label>
          <div className="v5-data-summary">
            <span className="v5-data-summary-label">当前数据</span>
            <span>{docCount} 篇文献</span>
          </div>
        </div>

        <label className="v5-ack" htmlFor="data-export-ack">
          <input
            id="data-export-ack"
            type="checkbox"
            checked={ack}
            onChange={(event) => setAck(event.target.checked)}
            disabled={exportBusy}
          />
          <span>我了解：备份包含本地 PDF 原文与阅读记录，不包含 API 密钥。</span>
        </label>

        <div className="v5-form-actions">
          <button
            id="data-export"
            type="button"
            className="v5-primary-button"
            onClick={() => void handleExport()}
            disabled={!ack || exportBusy}
          >
            {exportBusy ? "正在导出…" : "导出备份"}
          </button>
        </div>

        {exportedPath ? (
          <p id="data-export-result" className="v5-form-msg is-success" role="status">
            已保存到：<code className="v5-path">{exportedPath}</code>
          </p>
        ) : null}
      </section>

      <section className="v5-danger-block" id="data-danger" aria-labelledby="data-danger-heading">
        <h2 id="data-danger-heading" className="v5-danger-title">
          清空数据
        </h2>
        <p className="v5-danger-desc">此操作不可恢复。清空前会再次请你确认。</p>
        <div className="v5-danger-actions">
          <button
            id="data-clear-workspace"
            type="button"
            className="v5-danger-outline"
            onClick={() => startDanger("workspace")}
            disabled={dangerBusy}
          >
            清空文献与阅读记录
          </button>
          <button
            id="data-wipe-all"
            type="button"
            className="v5-danger-outline"
            onClick={() => startDanger("wipe")}
            disabled={dangerBusy}
          >
            彻底清空全部数据
          </button>
        </div>
        <p className="v5-danger-note">
          「清空文献与阅读记录」会保留 AI 服务配置；「彻底清空全部数据」还会删除 AI 服务配置与密钥。
        </p>

        {danger ? (
          <div className="v5-danger-confirm" id="data-danger-confirm-panel">
            <p className="v5-danger-confirm-title">
              {danger === "wipe" ? "彻底清空全部数据？" : "清空文献与阅读记录？"}
            </p>
            <p className="v5-danger-confirm-desc">
              {danger === "wipe"
                ? "将删除全部文献、阅读记录与 AI 服务配置，包括已保存的密钥。此操作不可恢复。"
                : "将删除全部文献与阅读记录，保留 AI 服务配置。此操作不可恢复。"}
            </p>
            <label className="v5-field" htmlFor="data-danger-input">
              <span>
                请输入「{expected}」以确认
              </span>
              <input
                id="data-danger-input"
                type="text"
                value={confirmText}
                onChange={(event) => setConfirmText(event.target.value)}
                placeholder={expected}
                autoComplete="off"
                spellCheck={false}
                disabled={dangerBusy}
              />
            </label>
            <div className="v5-danger-confirm-actions">
              <button
                id="data-danger-confirm"
                type="button"
                className="v5-danger-button"
                onClick={() => void runDanger()}
                disabled={!confirmMatches || dangerBusy}
              >
                {dangerBusy ? "正在清空…" : danger === "wipe" ? "确认彻底清空" : "确认清空"}
              </button>
              <button
                id="data-danger-cancel"
                type="button"
                className="v5-ghost-button"
                onClick={() => {
                  setDanger(null);
                  setConfirmText("");
                }}
                disabled={dangerBusy}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {message ? (
        <p
          id="data-status"
          className={`v5-form-msg${message.kind === "success" ? " is-success" : " is-error"}`}
          role={message.kind === "error" ? "alert" : "status"}
        >
          {message.text}
        </p>
      ) : (
        <p id="data-status" className="v5-form-msg" role="status" aria-live="polite" />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 关于                                                               */
/* ------------------------------------------------------------------ */

function AboutSection({
  status,
  onUpdateFound,
}: {
  status: AppStatus | null;
  onUpdateFound: (result: UpdateCheckResult) => void;
}) {
  const version = (status?.app_version || "").trim() || "—";
  const [feedUrl, setFeedUrl] = useState(readUpdateFeedUrl);
  const [checking, setChecking] = useState(false);
  const [checkStatus, setCheckStatus] = useState<{ kind: "info" | "success" | "error"; text: string }>({
    kind: "info",
    text: "每次打开 ReadLadder 会自动检查一次更新。",
  });

  function handleSaveFeed() {
    const next = feedUrl.trim();
    if (!isValidUpdateFeedUrl(next)) {
      setCheckStatus({ kind: "error", text: "请输入以 http:// 或 https:// 开头的更新源地址。" });
      return;
    }
    try {
      localStorage.setItem(UPDATE_FEED_STORAGE_KEY, next);
      setFeedUrl(next);
      setCheckStatus({ kind: "success", text: "已保存更新源，下次启动时生效。" });
    } catch {
      setCheckStatus({ kind: "error", text: "保存失败：无法写入本机设置。" });
    }
  }

  async function handleCheckNow() {
    const feed = feedUrl.trim();
    if (!isValidUpdateFeedUrl(feed)) {
      setCheckStatus({ kind: "error", text: "请输入以 http:// 或 https:// 开头的更新源地址。" });
      return;
    }
    setChecking(true);
    setCheckStatus({ kind: "info", text: "正在检查更新…" });
    try {
      const result = await invoke<UpdateCheckResult>("check_update_cmd", { request: { feedUrl: feed } });
      if (result && result.status === "update_available" && result.asset && result.asset.url) {
        const latest = (result.latestVersion ?? "").trim();
        setCheckStatus({ kind: "success", text: `发现新版本 ${latest || "可用"}。` });
        onUpdateFound(result);
      } else if (result && result.status === "up_to_date") {
        const current = (result.currentVersion ?? "").trim();
        setCheckStatus({ kind: "success", text: current ? `已是最新版本（${current}）。` : "已是最新版本。" });
      } else {
        const detail = (result?.message ?? "").trim() || "暂时无法连接更新服务。";
        setCheckStatus({ kind: "error", text: `检查失败：${detail}` });
      }
    } catch (reason) {
      setCheckStatus({ kind: "error", text: `检查失败：${errText(reason)}` });
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="v5-settings-panel v5-about" data-settings-panel="about">
      <div className="v5-about-hero">
        <span className="v5-about-mark" aria-hidden="true">
          <Icon name="book-open" size={22} />
        </span>
        <div>
          <h2>ReadLadder</h2>
          <p>本地文献阅读与写作学习工具</p>
        </div>
      </div>
      <p className="v5-about-copy">
        在 PDF 中划选不认识的词或想学的句子，用中文看懂它。
        <br />
        文献、笔记与阅读记录只保存在这台电脑；只有你划词时，选中的文字才会发给你配置的 AI 服务。
      </p>
      <dl className="v5-about-meta">
        <div>
          <dt>版本</dt>
          <dd>{version}</dd>
        </div>
        <div>
          <dt>说明</dt>
          <dd>讲解由 AI 生成，仅供学习参考。</dd>
        </div>
      </dl>
      <section className="v8-update-settings" aria-labelledby="update-settings-heading">
        <h3 id="update-settings-heading" className="v8-update-title">
          自动检查更新
        </h3>
        <p className="v8-update-desc">
          每次打开 ReadLadder 自动检查一次；有新版本时会在这里的左侧栏显示「新版本」按钮。
        </p>
        <label className="v5-field v8-update-field" htmlFor="update-feed-url">
          <span>更新源地址</span>
          <input
            id="update-feed-url"
            type="url"
            value={feedUrl}
            onChange={(event) => setFeedUrl(event.target.value)}
            placeholder={DEFAULT_UPDATE_FEED_URL}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <div className="v8-update-actions">
          <button type="button" id="update-feed-save" className="v5-ghost-button v5-small-button" onClick={handleSaveFeed}>
            保存
          </button>
          <button
            type="button"
            id="update-check-now"
            className="v5-primary-button v5-small-button"
            disabled={checking}
            onClick={() => void handleCheckNow()}
          >
            {checking ? "正在检查…" : "立即检查"}
          </button>
        </div>
        <p
          id="update-check-status"
          className={`v8-update-status is-${checkStatus.kind}`}
          role="status"
          aria-live="polite"
        >
          {checkStatus.text}
        </p>
      </section>
      <p className="v5-about-foot">数据与隐私由你掌控。</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* SettingsPage                                                        */
/* ------------------------------------------------------------------ */

export default function SettingsPage({
  status,
  documents,
  tab,
  onTabChange,
  onProviderConfigured,
  onDataChanged,
  onUpdateFound,
}: SettingsPageProps) {
  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const next = TABS[nextIndex];
    onTabChange(next.id);
    window.setTimeout(() => {
      document.getElementById(`settings-tab-${next.id}`)?.focus();
    }, 0);
  }

  return (
    <div className="v5-root v5-settings-root" data-view="settings">
      <main className="v5-settings-main">
        <header className="v5-settings-head">
          <h1 id="settings-heading" className="v5-settings-title">
            设置
          </h1>
        </header>
        <div className="v5-settings-tabs" role="tablist" aria-label="设置分类">
          {TABS.map((item, index) => {
            const selected = tab === item.id;
            return (
              <button
                key={item.id}
                id={`settings-tab-${item.id}`}
                type="button"
                role="tab"
                className="v5-settings-tab"
                data-settings-tab={item.id}
                aria-selected={selected}
                aria-controls={`settings-panel-${item.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => onTabChange(item.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                <Icon name={item.icon} size={15} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div
          id={`settings-panel-${tab}`}
          className="v5-settings-body"
          role="tabpanel"
          aria-labelledby={`settings-tab-${tab}`}
          tabIndex={-1}
        >
          {tab === "ai" ? (
            <AiSection onProviderConfigured={onProviderConfigured} />
          ) : tab === "reading" ? (
            <ReadingSection />
          ) : tab === "data" ? (
            <DataSection documents={documents} onDataChanged={onDataChanged} />
          ) : (
            <AboutSection status={status} onUpdateFound={onUpdateFound} />
          )}
        </div>
      </main>
    </div>
  );
}
