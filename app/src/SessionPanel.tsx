import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "./ui/Icon";

type Mode = "learning" | "checking" | "independent";
type Session = {
  id: string; documentId: string; goalText: string; goalSavedAt: string;
  initialMode: Mode; currentMode: Mode; status: "in_progress" | "completed" | "abandoned";
  startedAt: string; endedAt: string | null;
};
type LearningEvent = {
  id: string; sessionId: string | null; documentId: string | null; blockId: string | null;
  eventType: string; dedupeKey: string | null; payloadJson: string; createdAt: string;
};

const MODE_LABELS: Record<Mode, string> = {
  learning: "学习", checking: "检查", independent: "独立",
};
const SESSION_STATUS_LABELS: Record<string, string> = {
  in_progress: "进行中", completed: "已完成", abandoned: "已放弃",
};

export default function SessionPanel({ documentId, onActiveSessionChange }: { documentId: string; onActiveSessionChange?: (id: string | null) => void }) {
  const [active, setActive] = useState<Session | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [events, setEvents] = useState<LearningEvent[]>([]);
  const [goal, setGoal] = useState("");
  const [goalDraft, setGoalDraft] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadEvents = useCallback(async (sessionId: string) => {
    try { setEvents(await invoke<LearningEvent[]>("list_learning_events", { sessionId })); }
    catch (reason) { setError(String(reason)); }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [current, list, st] = await Promise.all([
        invoke<Session | null>("get_active_reading_session", { documentId }),
        invoke<Session[]>("list_reading_sessions", { documentId }),
        invoke<Record<string, unknown>>("get_phase1_settings"),
      ]);
      setActive(current); setSessions(list); setSettings(st);
      if (current) await loadEvents(current.id); else setEvents([]);
    } catch (reason) { setError(String(reason)); }
  }, [documentId, loadEvents]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { setGoalDraft(active?.goalText ?? ""); onActiveSessionChange?.(active?.id ?? null); }, [active, onActiveSessionChange]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(null); setMessage(null);
    try { await action(); } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }

  const start = () => run(async () => {
    const created = await invoke<Session>("start_reading_session", {
      documentId, goalText: goal, modeOverride: null,
    });
    setGoal("");
    await refresh();
    await loadEvents(created.id);
    setMessage(`已开始阅读会话（${MODE_LABELS[created.currentMode]}模式）。`);
  });

  const changeMode = (mode: Mode) => run(async () => {
    if (!active) return;
    await invoke<Session>("set_reading_mode", { sessionId: active.id, mode });
    await refresh();
    setMessage(`当前模式已切换为「${MODE_LABELS[mode]}」；不会改变下次会话的默认模式。`);
  });

  const finish = () => run(async () => {
    if (!active) return;
    await invoke<Session>("end_reading_session", { sessionId: active.id, outcome: "completed" });
    await refresh();
    setMessage("本次会话已完成。");
  });

  const saveGoal = () => run(async () => {
    if (!active) return;
    await invoke<Session>("update_goal_cmd", { sessionId: active.id, goalText: goalDraft });
    await refresh();
    setMessage("阅读目标已保存。");
  });

  const saveTriggerPolicy = (mode: Mode, policy: string) => run(async () => {
    await invoke("set_trigger_policy_cmd", { mode, policy });
    await refresh();
    setMessage(`提示触发策略已保存（${MODE_LABELS[mode]}：${policy}）。`);
  });

  const recordHint = () => run(async () => {
    if (!active) return;
    const inserted = await invoke<boolean>("record_learning_event", {
      event: {
        sessionId: active.id, documentId, blockId: null, eventType: "hint_triggered",
        dedupeKey: `hint_triggered:${active.id}:panel-demo`, payload: { source: "panel" },
      },
    });
    await loadEvents(active.id);
    setMessage(inserted ? "已记录提示事件。" : "重复的提示事件已被去重忽略。");
  });

  return (
    <section className={`session-panel session-strip v4-session${active ? " is-active" : ""}`} aria-label="阅读会话">
      <div className="v4-session-line">
        <span className="v4-session-icon" aria-hidden="true">
          <Icon name="clock" size={14} />
        </span>
        <span className="v4-session-label">阅读会话</span>
        {active ? (
          <span className="v4-session-state">
            <span className="v4-pill v4-pill-soft">{MODE_LABELS[active.currentMode]}模式</span>
            <span className="v4-session-state-text">进行中</span>
          </span>
        ) : (
          <span className="v4-session-state is-idle">未开始</span>
        )}
        {active ? (
          <button type="button" className="v4-link-button v4-session-finish" disabled={busy} onClick={() => void finish()}>
            完成会话
          </button>
        ) : null}
      </div>

      {active ? (
        <div className="session-controls v4-session-controls">
          <div className="session-goal-edit v4-session-goal">
            <label className="session-field-label sr-only" htmlFor="session-goal-edit">本次阅读目标</label>
            <input
              id="session-goal-edit"
              value={goalDraft}
              onChange={(e) => setGoalDraft(e.target.value)}
              placeholder="本次阅读目标（可修改）"
            />
            <button type="button" className="v4-ghost-button" disabled={busy || !goalDraft.trim()} onClick={() => void saveGoal()}>
              保存
            </button>
          </div>
          <div className="session-mode-row v4-session-mode">
            <span className="session-field-label sr-only">当前模式</span>
            <div className="segmented v4-segmented" role="group" aria-label="当前阅读模式">
              {(Object.keys(MODE_LABELS) as Mode[]).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  className={`segment-button${active.currentMode === mode ? " active" : ""}`}
                  disabled={busy || active.currentMode === mode}
                  aria-pressed={active.currentMode === mode}
                  onClick={() => void changeMode(mode)}
                >
                  {MODE_LABELS[mode]}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="session-start v4-session-start">
          <input
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="这次阅读想弄懂什么？"
            aria-label="本次阅读目标"
          />
          <button type="button" className="v4-primary-button" disabled={busy || !goal.trim()} onClick={() => void start()}>
            开始会话
          </button>
        </div>
      )}

      <details className="session-advanced v4-session-advanced">
        <summary>会话设置与诊断</summary>
        <div className="session-advanced-body">
          <p className="hint">下次会话默认与自检可在「设置 → 阅读与欢迎」调整；当前会话的模式与触发策略仍在这里管理。</p>
          <div className="session-pref session-trigger-pref">
            <span className="v4-session-trigger-label">提示触发策略（按模式）</span>
            {(Object.keys(MODE_LABELS) as Mode[]).map((mode) => (
              <label key={mode}>
                {MODE_LABELS[mode]}
                <select
                  aria-label={`提示触发策略：${MODE_LABELS[mode]}`}
                  disabled={busy}
                  value={String(settings[`mode.trigger_policy.${mode}`] ?? (mode === "learning" ? "first_or_mark" : mode === "checking" ? "mark_only" : "off"))}
                  onChange={(e) => void saveTriggerPolicy(mode, e.target.value)}
                >
                  <option value="first_or_mark">首次或标记（first_or_mark）</option>
                  <option value="mark_only">仅标记（mark_only）</option>
                  <option value="off">关闭（off）</option>
                  <option value="every">每次（every，显式）</option>
                </select>
              </label>
            ))}
          </div>
          <div className="session-diagnostics">
            <button type="button" className="text-button" disabled={busy || !active} onClick={() => void recordHint()}>
              记录提示事件（诊断）
            </button>
            <span className="hint">事件（{events.length}）：{events.map((e) => e.eventType).join(", ") || "无"}</span>
          </div>
          {sessions.length > 0 ? (
            <p className="hint">
              历史会话：{sessions.map((s) => `${SESSION_STATUS_LABELS[s.status] ?? s.status}（${MODE_LABELS[s.initialMode]}→${MODE_LABELS[s.currentMode]}）`).join(" · ")}
            </p>
          ) : null}
        </div>
      </details>

      {message ? (
        <p className="v4-session-msg" role="status">{message}</p>
      ) : null}
      {error ? (
        <p className="v4-session-msg is-error" role="alert">{error}</p>
      ) : null}
    </section>
  );
}
