import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Postread = { id: string; sessionId: string; kind: string; content: string; status: "draft" | "final"; sourceRefsJson: string; createdAt: string; updatedAt: string };
type Ref = { id: string; quote: string; sourceTitle: string };
type Attempt = { id: string; sessionId: string; questionsRunId: string | null; answersJson: string; checklistRunId: string | null; selfMarksJson: string; status: string; startedAt: string; completedAt: string | null };
type SCState = { enabled: boolean; attempt: Attempt | null; questions: any[]; checklist: any[]; answers: Record<string, string>; selfMarks: Record<string, boolean>; nextStep: string | null };
type Profile = { available: boolean; suggested_mode: string | null; from_mode: string | null; basis_summary: string; consecutive_valid_sessions: number; required_consecutive: number; reason: string; accepted_pending: boolean; next_session_mode: string | null; rule_version: string; cooldown_remaining: number; completed_count: number };
type ReadingOutcome = { status: string; attemptCount: number; validationErrors: string[]; error: { class: string; message?: string } | null; result: { output: any; groundingStatus: string } | null };
const KINDS = [["retell", "复述 retell"], ["imitation", "仿写 imitation（只能你写）"], ["critical_note", "批判性笔记 critical_note"]];
const rid = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
const errText = (e: unknown) => e instanceof Error ? e.message : String(e);

export default function PostreadPanel({ documentId, activeSessionId }: { documentId: string; activeSessionId: string | null }) {
  const [outputs, setOutputs] = useState<Postread[]>([]);
  const [refs, setRefs] = useState<Ref[]>([]);
  const [kind, setKind] = useState("retell");
  const [content, setContent] = useState("");
  const [sourceRefs, setSourceRefs] = useState<string[]>([]);
  const [sc, setSc] = useState<SCState | null>(null);
  const [answersDraft, setAnswersDraft] = useState<Record<string, string>>({});
  const [marksDraft, setMarksDraft] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<string | null>(null);
  const [fbError, setFbError] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [plan, setPlan] = useState<any | null>(null);
  const [planAck, setPlanAck] = useState(false);
  const [vectorMsg, setVectorMsg] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [p, r, pr, pf] = await Promise.all([
        invoke<Postread[]>("list_postread_outputs_cmd", { sessionId: activeSessionId ?? "" }).catch(() => []),
        invoke<Ref[]>("list_reference_items", { includeDisabled: false }).catch(() => []),
        invoke<SCState>("get_self_check_state_cmd", { sessionId: activeSessionId ?? "" }).catch(() => ({ enabled: true, attempt: null, questions: [], checklist: [], answers: {}, selfMarks: {}, nextStep: null })),
        invoke<Profile>("profile_suggestion_cmd").catch(() => null),
      ]);
      setOutputs(p); setRefs(r); setSc(pr); setProfile(pf);
      if (p.length) { const first = p[0]; if (!content) { setKind(first.kind as any); setContent(first.content); try { setSourceRefs(JSON.parse(first.sourceRefsJson)); } catch { setSourceRefs([]); } } }
      const a = (pr as SCState).answers || {}; setAnswersDraft((old) => Object.keys(old).length ? old : a);
      const m = (pr as SCState).selfMarks || {}; setMarksDraft((old) => Object.keys(old).length ? old : m);
    } catch (e) { setError(errText(e)); }
  }, [activeSessionId]);
  useEffect(() => { void load(); }, [load]);

  async function run(action: () => Promise<void>) { setBusy(true); setError(null); try { await action(); } catch (e) { setError(errText(e)); } finally { setBusy(false); } }
  async function saveOutput(finalize: boolean) {
    if (!activeSessionId) { setError("先开始 in_progress 会话才能保存读后输出。"); return; }
    await run(async () => {
      const saved = await invoke<Postread>("save_postread_output_cmd", { sessionId: activeSessionId, kind, content, sourceRefs, finalize });
      setMessage(finalize ? `已保存为最终稿（${saved.id}）。本会话只允许一个 final。` : `草稿已保存（${saved.id}）；可继续修改。`);
      await load();
    });
  }
  async function requestFeedback() {
    if (!content.trim()) { setError("先自己写下读后文本，再请求可选 AI 反馈。"); return; }
    setBusy(true); setError(null); setFeedback(null); setFbError(null);
    try {
      const requestId = rid("req_p5_feedback");
      const r = await invoke<ReadingOutcome>("run_reading_parse_cmd", { request: { requestId, kind: "hint", sessionId: activeSessionId, selectionText: content, postreadFeedback: true } });
      if (r.status === "success" && r.result) setFeedback(r.result.output?.payload?.hint?.text ?? "(无提示文本)");
      else setFbError(`未展示反馈：${r.status} ${r.error?.class ?? ""} ${r.validationErrors.slice(0, 3).join("; ")}`);
    } catch (e) { setFbError(errText(e)); } finally { setBusy(false); }
  }
  async function refreshSc() { if (activeSessionId) { const s = await invoke<SCState>("get_self_check_state_cmd", { sessionId: activeSessionId }); setSc(s); setAnswersDraft(s.answers || {}); setMarksDraft(s.selfMarks || {}); } }
  async function startSc() { await run(async () => { await invoke("start_self_check_cmd", { sessionId: activeSessionId }); await refreshSc(); setMessage("自检已开始；可随时跳过，不影响完成会话。"); }); }
  async function genQuestions() { await run(async () => {
    if (!sc?.attempt) return; const r = await invoke<any>("run_self_check_questions_cmd", { attemptId: sc.attempt.id, requestId: rid("req_p5_scq") });
    if (r.status === "success") { setMessage(`已生成 ${r.output?.payload?.questions?.length ?? 0} 个开放题；没有标准答案，不评分。`); await refreshSc(); } else setError(`自检题目未成功：${r.status} ${(r.validationErrors || []).slice(0, 3).join("；")}`);
  }); }
  async function saveAnswersAndChecklist() { await run(async () => {
    if (!sc?.attempt) return;
    const qs = sc.questions || []; const answers = qs.map((q) => ({ questionId: q.id, answer: answersDraft[q.id] ?? "" }));
    if (answers.some((a) => !a.answer.trim())) { setError("请先回答所有题目，再生成检查清单。"); return; }
    await invoke("save_self_check_answers_cmd", { attemptId: sc.attempt.id, answers });
    const r = await invoke<any>("run_self_check_checklist_cmd", { attemptId: sc.attempt.id, requestId: rid("req_p5_scc") });
    if (r.status === "success") { setMessage("检查清单已生成：只供你自查，不打分、不判对错、无标准答案。"); await refreshSc(); } else setError(`检查清单未成功：${r.status} ${(r.validationErrors || []).slice(0, 3).join("；")}`);
  }); }
  async function saveMarksAndComplete(complete: boolean) { await run(async () => {
    if (!sc?.attempt) return; const cs = sc.checklist || []; const marks: Record<string, boolean> = {}; for (const c of cs) marks[c.id] = Boolean(marksDraft[c.id]);
    await invoke("save_self_check_marks_cmd", { attemptId: sc.attempt.id, marks });
    if (complete) { await invoke("complete_self_check_attempt_cmd", { attemptId: sc.attempt.id }); setMessage("自检完成（仅你的自查勾选，无分数/等级/正确率）。"); } else setMessage("自查勾选已保存，无分数。");
    await refreshSc();
  }); }
  async function skipSc() { await run(async () => { await invoke("skip_self_check_cmd", { sessionId: activeSessionId }); await refreshSc(); setMessage("已跳过本次自检；不影响完成会话。"); }); }
  async function disableSc() { await run(async () => { await invoke("set_self_check_enabled_cmd", { enabled: false }); await refreshSc(); setMessage("自检已永久关闭（重启仍关闭）；可在 Session 设置中由你明确重新开启。"); }); }
  async function decideProfile(action: "accept" | "decline") { await run(async () => {
    if (!profile?.suggested_mode) return; const cmd = action === "accept" ? "accept_mode_suggestion_cmd" : "decline_mode_suggestion_cmd";
    const r = await invoke<any>(cmd, { suggestedMode: profile.suggested_mode }); setMessage(action === "accept" ? `已接受：下一会话将使用 ${r.next_session_mode}；当前会话不会自动切换。` : "已暂不建议；完成至少 2 个会话后再重新评估。"); setProfile(await invoke<Profile>("profile_suggestion_cmd"));
  }); }
  async function makePlan() { await run(async () => { const p = await invoke<any>("fulltext_vector_plan_cmd", { documentId }); setPlan(p); setPlanAck(false); setVectorMsg(null); }); }
  async function confirmPlan() { await run(async () => {
    if (!plan) return; try {
      const r = await invoke<any>("confirm_fulltext_vectorization_cmd", { documentId, expectedBlocks: plan.block_count, expectedTokens: plan.estimated_input_tokens, acknowledged: planAck });
      setVectorMsg(`已确认并排队 job ${r.job_id}（估 ${r.estimated_input_tokens} tokens；费用 unknown）；真实 embedding/向量 gate 仍需正向服务，当前保持 FTS-only。`);
    } catch (e) { setVectorMsg(`未开启：${errText(e)}`); }
    const p = await invoke<any>("fulltext_vector_plan_cmd", { documentId }); setPlan(p);
  }); }

  const attempt = sc?.attempt; const inProg = attempt?.status === "in_progress"; const hasQs = (sc?.questions?.length ?? 0) > 0; const hasCl = (sc?.checklist?.length ?? 0) > 0;
  const currentFinal = outputs.find((o) => o.status === "final");

  return (
    <section className="postread-panel" aria-labelledby="postread-heading">
      <div className="tab-view-header">
        <p className="eyebrow">读后与自检 · 可选 · 不打分</p>
        <h2 id="postread-heading">读后与可选自检</h2>
        <p className="page-description">读后内容只有你能写：没有 AI 生成、重写或替换文本的入口。“可选 AI 反馈”只返回一条提问式提示，不会写入或覆盖你的笔记。自检不打分、不判对错、无标准答案；可随时跳过或永久关闭。</p>
      </div>
      <ol className="step-strip" aria-label="读后与自检步骤">
        <li>1 · 读后三选一（你自己的文字）</li>
        <li>2 · 可选 3 分钟自检（开放题）</li>
        <li>3 · 画像建议与高级边界</li>
      </ol>
      {!activeSessionId ? <p className="hint">先开始 in_progress 会话并填写目标，才能保存读后草稿/定稿与自检。</p> : (
        <>
          <div className="parse-card">
            <h3>1 · 读后三选一（只有你能写）</h3>
            <div className="parse-row">
              <label>类型<select value={kind} onChange={(e) => { setKind(e.target.value); setMessage(null); }}>{KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
              <span className="hint">当前最终稿：{currentFinal ? `${currentFinal.kind} (${currentFinal.id})` : "尚无（完成会话前必须保存一个 final）"}</span>
            </div>
            <textarea aria-label="读后正文（用户输入）" value={content} onChange={(e) => { setContent(e.target.value); setMessage(null); }} rows={5} placeholder="用你自己的话写：复述 / 仿写（只写你自己的句子） / 批判性笔记…（草稿/定稿只保存你的文字）" style={{ width: "100%", boxSizing: "border-box" }} />
            <details className="citations"><summary>可选：引用已有本地参考 ID（source_refs，不生成新句；{sourceRefs.length} 已选）</summary><div style={{ maxHeight: 150, overflow: "auto" }}>{refs.map((r) => <label key={r.id} style={{ display: "block", fontSize: "0.78rem" }}><input type="checkbox" checked={sourceRefs.includes(r.id)} onChange={(e) => setSourceRefs((x) => e.target.checked ? [...x, r.id] : x.filter((v) => v !== r.id))} /> {r.id} · “{r.quote.slice(0, 110)}…”</label>)}</div></details>
            <div className="parse-row">
              <button type="button" className="text-button" disabled={busy || !content.trim()} onClick={() => void saveOutput(false)}>保存草稿</button>
              <button type="button" className="text-button" disabled={busy || !content.trim()} onClick={() => void saveOutput(true)}>保存为最终稿</button>
              <button type="button" className="text-button" disabled={busy || !content.trim()} onClick={() => void requestFeedback()}>可选 AI 反馈（不代写）</button>
            </div>
            {feedback ? <div className="parse-card"><h5>可选 AI 反馈（仅提示，不会写入你的笔记）</h5><p><strong>{feedback}</strong></p></div> : null}
            {fbError ? <p className="status error" role="alert">{fbError}</p> : null}
            {outputs.length > 0 ? <p className="hint">本会话记录：{outputs.map((o) => `${o.kind}/${o.status}(${o.id.slice(-8)})`).join(" · ")}</p> : null}
          </div>

          <div className="parse-card">
            <h3>2 · 可选 3 分钟自检（开放题 → 你的回答 → 自查清单）</h3>
            {!sc?.enabled ? <p className="hint">自检已永久关闭；不影响保存读后定稿或完成会话。只有用户在设置中明确重新开启才会恢复。</p> : !attempt || !inProg ? (
              <>
                {attempt ? <p className="hint">上次自检状态：{attempt.status}（可重新开始一次；不是必须）。</p> : null}
                <button type="button" className="text-button" disabled={busy} onClick={() => void startSc()}>开始 3 分钟自检（可选）</button>
              </>
            ) : (
              <>
                {!hasQs ? <><p className="hint">自检是开放的：先让 AI 出 2–4 道题，不给答案、不打分。</p><button type="button" className="text-button" disabled={busy} onClick={() => void genQuestions()}>生成 2–4 道开放自检题</button></> : null}
                {hasQs ? <div><h5>题目（开放文本，无选项/无标准答案）</h5>{sc!.questions.map((q: any) => <label key={q.id} style={{ display: "block", margin: "0.5rem 0" }}><span>{q.id} · {q.prompt}</span><textarea aria-label={`Self-check answer ${q.id}`} value={answersDraft[q.id] ?? ""} onChange={(e) => setAnswersDraft((x) => ({ ...x, [q.id]: e.target.value }))} rows={3} style={{ width: "100%", boxSizing: "border-box" }} placeholder="先写下你自己的回答（不是评分）" /></label>)}</div> : null}
                {hasQs && !hasCl ? <button type="button" className="text-button" disabled={busy || sc!.questions.some((q: any) => !(answersDraft[q.id] ?? "").trim())} onClick={() => void saveAnswersAndChecklist()}>保存回答并生成检查清单（不打分）</button> : null}
                {hasCl ? <div><h5>检查清单（只供你自查，不是评分/答案判定）</h5>{(sc!.checklist || []).map((c: any) => <label key={c.id} style={{ display: "block", margin: "0.3rem 0" }}><input type="checkbox" checked={Boolean(marksDraft[c.id])} onChange={(e) => setMarksDraft((x) => ({ ...x, [c.id]: e.target.checked }))} /> {c.criterion}</label>)}{sc!.nextStep ? <p className="hint">next: {sc!.nextStep}</p> : null}<div className="parse-row"><button type="button" className="text-button" disabled={busy} onClick={() => void saveMarksAndComplete(false)}>保存自查勾选</button><button type="button" className="text-button" disabled={busy} onClick={() => void saveMarksAndComplete(true)}>完成自检</button></div></div> : null}
                <div className="parse-row"><button type="button" className="text-button" disabled={busy} onClick={() => void skipSc()}>跳过本次自检</button><button type="button" className="text-button" disabled={busy} onClick={() => void disableSc()}>永久关闭自检</button></div>
              </>
            )}
          </div>
        </>
      )}

      <details className="postread-more">
        <summary>画像与高级边界（只看行为、不显示分数 · FTS-only）</summary>
        <div className="postread-more-body">
      <div className="parse-card">
        <h3>3 · 阅读模式建议（只看行为，不显示分数）</h3>
        <p className="hint">规则版本 {profile?.rule_version ?? "support-profile-v1"} · 自检答案与勾选、字数、用时均不参与；只在下一会话前建议，接受后下一会话生效；当前会话不自动切换；可随时手动切回。</p>
        {profile ? <p className="hint">{profile.basis_summary}</p> : null}
        {profile?.available && profile.suggested_mode ? <div className="parse-row"><strong>建议下一会话尝试 {profile.suggested_mode}（依据：最近 {profile.consecutive_valid_sessions} 次先尝试后求助的完成会话；不是分数）</strong><button type="button" className="text-button" disabled={busy} onClick={() => void decideProfile("accept")}>接受建议（下一会话生效）</button><button type="button" className="text-button" disabled={busy} onClick={() => void decideProfile("decline")}>暂不建议</button></div> : null}
        {profile && !profile.available ? <p className="hint">当前没有可接受建议：{profile.reason}（{profile.basis_summary}）</p> : null}
      </div>

      <div className="parse-card">
        <h3>高级 · 向量增强 gate（FTS-only，只读说明）</h3>
        <p className="hint">默认关闭；当前检索必须保持 FTS-only（关键词）直到有真实正向 embedding 服务。无正向服务时真实 embedding/向量检索 gate = not_run；BLOB 为默认存储，不启用 sqlite-vec；不会用合成向量冒充真实 embedding。</p>
        {!plan ? <button type="button" className="text-button" disabled={busy} onClick={() => void makePlan()}>查看全文向量化范围与 token 估算</button> : <div><p className="hint">范围：{plan.block_count} 个非页眉块（上限 1500）· 预估 {plan.estimated_input_tokens} tokens（chars/4 粗估）· 费用 {plan.estimated_cost}；embedding provider={plan.embedding_provider?.model ?? "未配置"} / {plan.embedding_provider?.last_test_status ?? "not_configured"}；检索模式 {plan.search_mode}；高级开关 {plan.advanced_switch_enabled ? "开" : "关"}。</p><label><input type="checkbox" checked={planAck} onChange={(e) => setPlanAck(e.target.checked)} /> 我已确认上述范围、预估 token 与费用未知，仍要确认开启全文向量化。</label><div className="parse-row"><button type="button" className="text-button" disabled={busy || !planAck} onClick={() => void confirmPlan()}>确认开启全文向量化</button><button type="button" className="text-button" disabled={busy} onClick={() => void makePlan()}>重新估算</button></div>{vectorMsg ? <p className="status error" role="alert">{vectorMsg}</p> : null}</div>}
      </div>
        </div>
      </details>
      {busy ? <p className="reader-notice" role="status">正在处理…（不会自动重试或轮询）</p> : null}
      {message ? <p className="reader-notice" role="status">{message}</p> : null}
      {error ? <p className="status error" role="alert">{error}</p> : null}
    </section>
  );
}
