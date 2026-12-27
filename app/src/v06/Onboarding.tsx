import { useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "../ui/Icon";

type ProviderRow = {
  role?: string;
  label?: string;
  keyRef?: string | null;
  enabled?: boolean;
};

type ProviderTestResult = {
  status?: string;
  latencyMs?: number;
  detail?: string;
};

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

function isOkStatus(status: string | undefined): boolean {
  return ["ok", "success", "passed", "ready"].includes((status ?? "").toLowerCase());
}

export default function Onboarding({ onDone }: { onDone: () => void }) {
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [model, setModel] = useState("deepseek-flash");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [status, setStatus] = useState<{ kind: "success" | "error" | "info"; text: string } | null>(null);

  async function saveProvider(): Promise<boolean> {
    const url = baseUrl.trim();
    const name = model.trim();
    if (!url) {
      setStatus({ kind: "error", text: "请填写接口地址。" });
      return false;
    }
    if (!/^https?:\/\//i.test(url)) {
      setStatus({ kind: "error", text: "接口地址需要以 http:// 或 https:// 开头。" });
      return false;
    }
    if (!name) {
      setStatus({ kind: "error", text: "请填写模型名称。" });
      return false;
    }
    if (!secret.trim()) {
      setStatus({ kind: "error", text: "请填写 API 密钥。" });
      return false;
    }
    let existing: ProviderRow | undefined;
    try {
      const rows = await invoke<ProviderRow[]>("list_providers");
      existing = Array.isArray(rows) ? rows.find((row) => row.role === "chat") : undefined;
    } catch {
      existing = undefined;
    }
    const config = {
      role: "chat",
      label: existing?.label || "对话模型",
      baseUrl: url,
      model: name,
      keyRef: existing?.keyRef || "chat_main",
      dimension: null,
      enabled: existing?.enabled ?? true,
    };
    await invoke("save_provider_config_with_secret", { config, secret: secret.trim() });
    return true;
  }

  async function handleSave(event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    setBusy("save");
    setStatus(null);
    try {
      const ok = await saveProvider();
      if (ok) onDone();
    } catch (reason) {
      setStatus({ kind: "error", text: `保存失败：${errText(reason)}` });
    } finally {
      setBusy(null);
    }
  }

  async function handleTest() {
    if (busy) return;
    setBusy("test");
    setStatus({ kind: "info", text: "正在测试连接…" });
    try {
      const ok = await saveProvider();
      if (!ok) return;
      const result = await invoke<ProviderTestResult>("provider_test", { role: "chat" });
      if (isOkStatus(result?.status)) {
        const ms = typeof result?.latencyMs === "number" ? `（${Math.round(result.latencyMs)} 毫秒）` : "";
        setStatus({ kind: "success", text: `连接成功：AI 服务可用${ms}。现在可以点「保存并开始」。` });
      } else {
        setStatus({
          kind: "error",
          text: `连接未通过：${result?.detail || result?.status || "请检查地址、模型和密钥后重试。"}`,
        });
      }
    } catch (reason) {
      setStatus({ kind: "error", text: `连接失败：${errText(reason)}` });
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="v6-onboarding" id="onboarding-main">
      <div className="v6-onboarding-panel">
        <div className="v6-onboarding-brand">
          <span className="v6-onboarding-mark" aria-hidden="true">
            <Icon name="book-open" size={24} />
          </span>
          <span className="v6-onboarding-brand-name">ReadLadder</span>
        </div>
        <h1 id="onboarding-heading" className="v6-onboarding-title">
          先连接你的 AI 服务
        </h1>
        <p className="v6-onboarding-copy">
          ReadLadder 用你自己的 AI 来讲解文献。密钥只保存在这台电脑，不会上传到别处。
        </p>
        <form className="v6-onboarding-form" onSubmit={(event) => void handleSave(event)}>
          <div className="v6-onboarding-row">
            <label className="v5-field" htmlFor="onboarding-base-url">
              <span>接口地址</span>
              <input
                id="onboarding-base-url"
                type="url"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="https://api.deepseek.com"
                spellCheck={false}
                autoComplete="off"
                disabled={busy !== null}
              />
            </label>
            <label className="v5-field" htmlFor="onboarding-model">
              <span>模型名称</span>
              <input
                id="onboarding-model"
                type="text"
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder="deepseek-flash"
                spellCheck={false}
                autoComplete="off"
                disabled={busy !== null}
              />
            </label>
          </div>
          <label className="v5-field" htmlFor="onboarding-key">
            <span>密钥</span>
            <input
              id="onboarding-key"
              type="password"
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder="粘贴你的密钥"
              autoComplete="off"
              spellCheck={false}
              aria-describedby="onboarding-key-help"
              disabled={busy !== null}
            />
          </label>
          <p id="onboarding-key-help" className="v5-field-help">
            <Icon name="shield" size={13} /> 密钥只保存在这台电脑。
          </p>
          {status && (
            <p
              id="onboarding-status"
              className={`v6-onboarding-status is-${status.kind}`}
              role={status.kind === "error" ? "alert" : "status"}
              aria-live="polite"
            >
              {status.text}
            </p>
          )}
          <div className="v6-onboarding-actions">
            <button id="onboarding-save" type="submit" className="v5-primary-button v5-button-lg" disabled={busy !== null}>
              {busy === "save" ? "正在保存…" : "保存并开始"}
            </button>
            <button
              id="onboarding-test"
              type="button"
              className="v5-ghost-button v5-button-lg"
              onClick={() => void handleTest()}
              disabled={busy !== null}
            >
              {busy === "test" ? "正在测试…" : "测试连接"}
            </button>
          </div>
          <p className="v6-onboarding-foot">也可以稍后在「设置」里更换服务。开始使用前需要先连接一次。</p>
        </form>
      </div>
    </main>
  );
}
