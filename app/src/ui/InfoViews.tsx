import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "./Icon";

type AppStatusLike = {
  app_version: string;
  schema_version: number;
  data_dir: string;
  db_file: string;
  applied_migrations: string[];
};

const MODE_LABELS: Record<string, string> = {
  learning: "学习",
  checking: "检查",
  independent: "独立",
};

/**
 * 设置 → 阅读与欢迎：只读安全默认、下次会话默认模式，以及重新打开欢迎引导。
 * 业务调用与优先级保持不变（get_phase1_settings / set_self_check_enabled_cmd /
 * set_next_session_mode_pref），仅重排为更紧凑的设置行。
 */
export function SafetyDefaultsView({ onShowOnboarding }: { onShowOnboarding?: () => void } = {}) {
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [nextMode, setNextMode] = useState<"" | "learning" | "checking" | "independent">("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const s = await invoke<Record<string, unknown>>("get_phase1_settings");
      setSettings(s);
      const pref = s.next_session_mode;
      setNextMode(pref === "learning" || pref === "checking" || pref === "independent" ? pref : "");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const selfCheckEnabled = settings ? settings.self_check_enabled !== false : true;
  function toggleSelfCheck() {
    void run(async () => {
      await invoke("set_self_check_enabled_cmd", { enabled: !selfCheckEnabled });
      await refresh();
      setMessage(
        !selfCheckEnabled
          ? "自检已由你明确重新开启。"
          : "自检已永久关闭（重启仍关闭）；完成会话不受影响；只有你明确重新开启才恢复。",
      );
    });
  }
  function saveNextMode() {
    void run(async () => {
      await invoke("set_next_session_mode_pref", { mode: nextMode || null });
      await refresh();
      setMessage(
        nextMode
          ? `下次会话默认模式已保存为「${MODE_LABELS[nextMode] ?? nextMode}」；不会改变当前活动会话。`
          : "已清除下次会话默认模式；新会话默认「学习」。",
      );
    });
  }

  return (
    <div className="v4-settings-panel" data-settings-panel="reading">
      <header className="v4-section-head">
        <h2>阅读与欢迎</h2>
        <p>阅读默认只影响之后的新会话；欢迎引导随时可以重新查看。</p>
      </header>

      <section className="v4-card" aria-labelledby="reading-defaults-heading">
        <div className="v4-card-head">
          <h3 id="reading-defaults-heading">阅读默认</h3>
          <span className="v4-pill">仅影响新会话</span>
        </div>
        {settings ? (
          <div className="v4-setting-list">
            <div className="v4-setting-row">
              <div className="v4-setting-copy">
                <strong>可选 3 分钟自检</strong>
                <p>只出 2–4 道开放题与自查清单，不打分、不判对错、无标准答案。开启后每次仍由你手动开始。</p>
              </div>
              <div className="v4-setting-control">
                <span className="v4-pill v4-pill-soft">{selfCheckEnabled ? "可用（可选）" : "已永久关闭"}</span>
                <button type="button" className="v4-ghost-button" disabled={busy} onClick={() => void toggleSelfCheck()}>
                  {selfCheckEnabled ? "永久关闭自检" : "重新开启自检"}
                </button>
              </div>
            </div>
            <div className="v4-setting-row">
              <div className="v4-setting-copy">
                <strong>下次会话默认模式</strong>
                <p>只在下一次创建新会话时生效，不改变当前活动会话。当前会话的模式与触发策略仍在阅读器的「精读助手」里调整。</p>
              </div>
              <div className="v4-setting-control">
                <span className="v4-select-wrap">
                  <select
                    aria-label="下次会话默认模式"
                    disabled={busy}
                    value={nextMode}
                    onChange={(e) => setNextMode(e.target.value as typeof nextMode)}
                  >
                    <option value="">默认（学习）</option>
                    <option value="learning">学习</option>
                    <option value="checking">检查</option>
                    <option value="independent">独立</option>
                  </select>
                  <Icon name="chevron-down" size={13} />
                </span>
                <button type="button" className="v4-ghost-button" disabled={busy} onClick={() => void saveNextMode()}>
                  保存默认模式
                </button>
              </div>
            </div>
          </div>
        ) : (
          <p className="v4-inline-msg" role="status">
            正在读取阅读默认设置…
          </p>
        )}
        {message ? (
          <p className="v4-inline-msg is-success" role="status">
            <Icon name="check" size={15} />
            {message}
          </p>
        ) : null}
        {error ? (
          <p className="v4-inline-msg is-error" role="alert">
            <Icon name="alert" size={15} />
            读取/保存阅读默认失败：{error}
          </p>
        ) : null}
      </section>

      {onShowOnboarding ? (
        <section className="v4-card v4-setting-row-card" aria-labelledby="welcome-reopen-heading">
          <div className="v4-setting-copy">
            <h3 id="welcome-reopen-heading">欢迎引导</h3>
            <p>3 步了解如何导入 PDF、拖选高亮与按需连接模型。首次打开时自动显示；跳过或收起后可随时重新查看。</p>
          </div>
          <button type="button" className="v4-ghost-button" onClick={onShowOnboarding}>
            <Icon name="sparkles" size={15} />
            重新查看欢迎引导
          </button>
        </section>
      ) : null}

      <details className="v4-more v4-policy-more">
        <summary>始终生效的安全边界</summary>
        <dl className="v4-policy-list">
          <div>
            <dt>翻译默认关闭</dt>
            <dd>进入翻译标签不会发请求；必须确认阅读范围与估算后才可能发送，不提供全局开启翻译的开关。</dd>
          </div>
          <div>
            <dt>本地优先、默认不出网</dt>
            <dd>启动和常规阅读不请求 Provider。只有你明确点击的测试、提示、自检、翻译或策展才会发送；不自动重试。</dd>
          </div>
          <div>
            <dt>只给脚手架，不代写</dt>
            <dd>不替用户写笔记、完整答案或全文总结；自检只出开放题和自查清单，不打分、不给标准答案。</dd>
          </div>
          <div>
            <dt>不显示画像分数</dt>
            <dd>阅读画像只显示行为描述与模式建议，不显示分数、等级或正确率；接受建议只影响下一次新会话。</dd>
          </div>
          <div>
            <dt>FTS-only 受限版</dt>
            <dd>检索只使用本地 FTS 关键词，不默认向量检索；embedding 配置不会改变本版检索路径。</dd>
          </div>
          <div>
            <dt>Key 不回显</dt>
            <dd>Secret 只写入 Windows Credential Manager；输入框只写、保存后清空；应用不读取或展示密钥本身，导出不包含密钥。</dd>
          </div>
        </dl>
      </details>
    </div>
  );
}

export function AboutView({
  status,
  onShowOnboarding,
}: {
  status: AppStatusLike | null;
  onShowOnboarding?: () => void;
}) {
  return (
    <div className="v4-settings-panel" data-settings-panel="about">
      <header className="v4-section-head">
        <h2>关于</h2>
        <p>ReadLadder · 本地优先的文献阅读工作台</p>
      </header>

      <section className="v4-card v4-about-hero" aria-labelledby="about-brand-heading">
        <span className="v4-brand-mark v4-about-mark" aria-hidden="true">
          <Icon name="book-open" size={22} />
        </span>
        <div>
          <h3 id="about-brand-heading">ReadLadder</h3>
          <p>把文献留在本机，把高亮、知识库和精读助手放在同一个阅读工作台里。模型调用只在你明确操作时发生。</p>
        </div>
      </section>

      {onShowOnboarding ? (
        <section className="v4-card v4-setting-row-card" aria-labelledby="about-onboarding-heading">
          <div className="v4-setting-copy">
            <h3 id="about-onboarding-heading">开始引导</h3>
            <p>首次打开时会显示 3 步欢迎卡：导入 PDF、拖选收藏好句、可选配置模型。跳过或收起后可以在这里重新打开。</p>
          </div>
          <button type="button" className="v4-ghost-button" onClick={onShowOnboarding}>
            <Icon name="sparkles" size={15} />
            重新查看开始引导
          </button>
        </section>
      ) : null}

      <section className="v4-card" aria-labelledby="about-version-heading">
        <div className="v4-card-head">
          <h3 id="about-version-heading">版本与本地数据</h3>
        </div>
        {status ? (
          <>
            <dl className="v4-about-grid">
              <div>
                <dt>应用版本</dt>
                <dd>{status.app_version}</dd>
              </div>
              <div>
                <dt>Schema</dt>
                <dd>v{status.schema_version}</dd>
              </div>
              <div>
                <dt>数据目录</dt>
                <dd className="breakable">{status.data_dir}</dd>
              </div>
              <div>
                <dt>数据库</dt>
                <dd className="breakable">{status.db_file}</dd>
              </div>
            </dl>
            <details className="v4-more">
              <summary>已应用的数据库迁移（诊断）</summary>
              <p className="v4-mono">{status.applied_migrations.join(" · ") || "（无）"}</p>
            </details>
          </>
        ) : (
          <p className="v4-inline-msg">应用状态尚未读取。若持续失败，请查看页面顶部的错误提示并重试。</p>
        )}
      </section>

      <details className="v4-more v4-about-limits">
        <summary>当前边界与已知限制</summary>
        <ul className="v4-limits-list">
          <li>
            <strong>检索：</strong>仅本地 FTS 关键词；不默认 sqlite-vec，真实 embedding / 向量 / hybrid gate 仍为 <code>not_run</code>。
          </li>
          <li>
            <strong>翻译：</strong>默认关闭，逐次确认，块级只读对照；不覆盖原文，不进入参考库，不支持 OCR，不提供全文摘要。
          </li>
          <li>
            <strong>AI 边界：</strong>只给脚手架，不代写、不总结全文、不显示画像分数或标准答案；自检只作自查，不评分。
          </li>
          <li>
            <strong>知识库：</strong>仅收录开放许可论文的短摘录并保留署名与许可证据；不自动抓取网络，也不代表公有领域。
          </li>
          <li>
            <strong>发布与安装：</strong>发布状态以发布记录为准；本页不表示任何发布门槛已通过。
          </li>
          <li>
            <strong>无障碍：</strong>PDF 文本拖选高亮依赖指针，本版不提供键盘选词替代；其余入口与表单按键盘 / 读屏基线设计。
          </li>
        </ul>
      </details>

      <p className="v4-fineprint">详细发布记录与验收证据见项目发布文档。</p>
    </div>
  );
}
