import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type ProviderRow = { id: string; role: string; label: string; baseUrl: string; model: string; keyRef: string | null; dimension: number | null; enabled: boolean; lastTestStatus: string };
type CapabilityPlan = { chatReady: boolean; embeddingReady: boolean; retrievalMode: string; vectorSearchEnabled: boolean };
type ProviderTestResult = { role: string; status: string; httpStatus: number | null; latencyMs: number; detail: string };
type ReferenceItem = { id: string; quote: string; provenance: string; verificationStatus: string; sourceTitle: string; locator: string; authorsJson: string; year: number | null; venue: string | null; doiOrUrl: string | null; pageIndex: number | null; functionTagsJson: string; disciplineCode: string | null; builtinCatalogId: string | null; builtinVersion: string | null; isEnabled: boolean };
type Candidate = { candidateId: string; rank: number; referenceId: string; quote: string; sourceTitle: string; locator: string; corpusType: string; verificationStatus: string; functionTagsJson: string[]; disciplineCode: string | null; authors: string[]; year: number | null; venue: string | null; doiOrUrl: string | null; pageIndex: number | null; isLocalPdf?: boolean };
type RetrievalResult = { requestId: string; query: string; candidateSetHash: string; allowedReferenceIds: string[]; candidates: Candidate[]; retrievalMode: string };
type CuratedResult = { requestId: string; query: string; candidateSetHash: string; groundingStatus: string; referenceIds: string[]; noUsableCandidate: boolean; items: Array<{ candidateId: string; rank: number; relevance: string; functionTags: string[]; whyUseful: string; evidenceSpan: string; reference: { referenceId: string; quote: string; sourceTitle: string; authors: string[]; year: number | null; venue: string | null; locator: string; doiOrUrl: string | null; pageIndex: number | null; provenance: string; verificationStatus: string; isLocalPdf: boolean } }> };
type RunOutcome = { runId: string; status: string; attemptCount: number; modelCalled: boolean; result: CuratedResult | null; validationErrors: string[]; error: { class: string; message?: string; httpStatus?: number | null } | null };
type Favorite = { id: string; documentId: string; quote: string; title: string };

function errText(reason: unknown) { return reason instanceof Error ? reason.message : String(reason); }

function testStatusText(raw: string | null | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) return "未测试";
  return ["ok", "success", "passed", "ready"].includes(value) ? "通过" : value;
}

const REF_PROVENANCE_LABELS: Record<string, string> = {
  builtin_normative: "内置规范注释",
  manual_entry: "手动录入",
  pdf_favorite: "本地高亮晋升",
  open_license: "开放许可摘录",
  builtin_open_license: "开放许可摘录",
};

const REF_VERIFY_LABELS: Record<string, string> = {
  quote_verified: "原句已核验",
  user_supplied_unverified: "用户提供 · 未核验",
  builtin_normative: "内置规范",
  builtin_open_license_verified: "开放许可已核验",
};

export function ProviderPanel() {
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [plan, setPlan] = useState<CapabilityPlan | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<Record<string, string>>({});
  const [forms, setForms] = useState({
    chat: { label: "Chat provider", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", keyRef: "chat_main", enabled: true, dimension: "" },
    embedding: { label: "Embedding provider", baseUrl: "https://api.deepseek.com", model: "", keyRef: "embedding_main", enabled: true, dimension: "1024" },
  });
  const refresh = useCallback(async () => {
    const [list, p] = await Promise.all([invoke<ProviderRow[]>("list_providers"), invoke<CapabilityPlan>("phase1_capabilities")]);
    setProviders(list); setPlan(p);
  }, []);
  useEffect(() => { void refresh().catch((e) => setMessage(errText(e))); }, [refresh]);
  async function save(role: "chat" | "embedding") {
    setBusy(true); setMessage(null);
    try {
      const f = forms[role];
      const config = role === "chat"
        ? { role, label: f.label, baseUrl: f.baseUrl, model: f.model, keyRef: f.keyRef || null, dimension: null, enabled: f.enabled }
        : { role, label: f.label, baseUrl: f.baseUrl, model: f.model, keyRef: f.keyRef || null, dimension: Number(f.dimension) || null, enabled: f.enabled };
      await invoke("save_provider_config_with_secret", { config, secret: secret[role]?.trim() ? secret[role] : null });
      setSecret((s) => ({ ...s, [role]: "" }));
      await refresh();
      setMessage(role === "chat"
        ? "模型服务已保存。API Key 已写入系统凭据管理器，输入框已清空，界面不会回显。"
        : "向量模型配置已保存。本版检索仍使用 FTS 关键词，不会启用语义检索。");
    } catch (e) { setMessage(errText(e)); } finally { setBusy(false); }
  }
  async function test(role: "chat" | "embedding") {
    setBusy(true); setMessage(null);
    try {
      const r = await invoke<ProviderTestResult>("provider_test", { role });
      await refresh();
      const statusText = testStatusText(r.status);
      setMessage(`${role === "chat" ? "模型服务" : "向量模型"}测试：${statusText}${r.httpStatus ? ` · HTTP ${r.httpStatus}` : ""} · ${r.latencyMs}ms${r.detail ? ` · ${r.detail}` : ""}（未返回密钥）`);
    } catch (e) { setMessage(errText(e)); } finally { setBusy(false); }
  }
  const chatExisting = providers.find((p) => p.role === "chat");
  const embeddingExisting = providers.find((p) => p.role === "embedding");
  const chatForm = forms.chat;
  const embeddingForm = forms.embedding;
  return (
    <section className="phase2-panel" aria-labelledby="byok-heading">
      <div className="v4-panel-head">
        <h2 id="byok-heading" className="v4-panel-title">模型服务</h2>
        <p className="v4-panel-sub">连接你自己的模型（自带 API Key）。不配置也能阅读、做高亮和使用知识库；配置后可使用精读提示、段落对照与翻译。</p>
      </div>

      {plan ? (
        <p className="v4-provider-state" role="status">
          <span className={`v4-status-dot${plan.chatReady ? " is-ready" : ""}`} aria-hidden="true" />
          <span>{plan.chatReady ? "模型服务已就绪" : "还没有配置模型服务"}</span>
          <span className="v4-provider-state-note">
            {plan.chatReady ? "可以用精读助手了。" : "填入下方 API Key 即可启用；也可以继续只读原文与知识库。"}
          </span>
        </p>
      ) : (
        <p className="reader-notice" role="status">正在读取模型状态…</p>
      )}

      <div className="provider-card v4-provider-card">
        <div className="v4-provider-card-head">
          <div>
            <h3>对话模型</h3>
            <p className="v4-provider-card-sub">用于精读助手、段落功能对照与翻译。支持 OpenAI 兼容的 chat 接口。</p>
          </div>
          <span className={`v4-provider-badge${chatExisting ? " is-saved" : ""}`}>
            {chatExisting ? "已保存" : "未配置"}
          </span>
        </div>
        <div className="form-grid v4-form-grid">
          <label>
            API 地址
            <input
              value={chatForm.baseUrl}
              onChange={(e) => setForms({ ...forms, chat: { ...chatForm, baseUrl: e.target.value } })}
              placeholder="https://api.deepseek.com"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label>
            模型名称
            <input
              value={chatForm.model}
              onChange={(e) => setForms({ ...forms, chat: { ...chatForm, model: e.target.value } })}
              placeholder="deepseek-chat"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="v4-form-wide">
            API Key（只写不回显）
            <input
              type="password"
              autoComplete="off"
              value={secret.chat ?? ""}
              onChange={(e) => setSecret({ ...secret, chat: e.target.value })}
              placeholder={chatExisting?.keyRef ? "已保存 · 留空保持不变" : "粘贴你的 API Key"}
              aria-describedby="secret-help-chat"
            />
          </label>
        </div>
        <p className="hint" id="secret-help-chat">API Key 只写入系统凭据管理器；保存后输入框清空，界面不会回显，也不会进入导出或日志。</p>
        <div className="session-actions">
          <button type="button" className="primary-button" disabled={busy} onClick={() => void save("chat")}>
            {busy ? "保存中…" : "保存"}
          </button>
          <button type="button" className="text-button" disabled={busy || !chatExisting} onClick={() => void test("chat")}>
            测试连接
          </button>
          {chatExisting ? (
            <span className="v4-provider-saved">
              已保存：{chatExisting.model || chatExisting.label} · 最近测试{" "}
              {testStatusText(chatExisting.lastTestStatus)}
            </span>
          ) : null}
        </div>
      </div>

      {message ? <p className="reader-notice" role="status">{message}</p> : null}

      <details className="v4-more v4-provider-advanced">
        <summary>高级 · 连接、检索与安全说明</summary>
        <div className="v4-advanced-body">
          {plan ? (
            <div className="provider-status-strip" role="status">
              <span className={plan.chatReady ? "pill" : "pill session-pill-idle"}>chat：{plan.chatReady ? "就绪" : "未就绪"}</span>
              <span className={plan.embeddingReady ? "pill" : "pill session-pill-idle"}>embedding：{plan.embeddingReady ? "已配置（本版仍仅 FTS）" : "未配置"}</span>
              <span className="pill session-pill-idle">检索：FTS 关键词（{plan.retrievalMode}）</span>
              <span className="pill session-pill-idle">语义/向量检索：{plan.vectorSearchEnabled ? "开启" : "未启用"}</span>
            </div>
          ) : null}
          <p className="hint">密钥只写入 Windows Credential Manager：界面不回显、不写入 SQLite、不进入导出或日志。SQLite 仅保存凭据引用名（key_ref，不是密钥）。当前版本只支持 FTS 关键词检索，即使配置了 embedding 也不会启用语义/向量检索。</p>

          <div className="v4-advanced-section">
            <h4>Chat 连接细节</h4>
            <div className="form-grid v4-form-grid">
              <label>
                凭据引用名（key_ref，仅引用不是密钥）
                <input value={chatForm.keyRef} onChange={(e) => setForms({ ...forms, chat: { ...chatForm, keyRef: e.target.value } })} />
              </label>
              <label className="check-label">
                <input type="checkbox" checked={chatForm.enabled} onChange={(e) => setForms({ ...forms, chat: { ...chatForm, enabled: e.target.checked } })} /> 启用此 Provider
              </label>
            </div>
            {chatExisting ? (
              <p className="hint">已保存：{chatExisting.label} · {chatExisting.baseUrl} · 模型 {chatExisting.model} · 凭据引用 {chatExisting.keyRef ?? "（无）"}（不是密钥） · 最近测试 {testStatusText(chatExisting.lastTestStatus)}</p>
            ) : null}
          </div>

          <div className="v4-advanced-section">
            <h4>向量模型（本版仍为 FTS，暂不启用）</h4>
            <p className="hint">可先保存配置供后续版本使用；当前检索路径不会调用向量模型。</p>
            <div className="form-grid v4-form-grid">
              <label>
                服务地址
                <input value={embeddingForm.baseUrl} onChange={(e) => setForms({ ...forms, embedding: { ...embeddingForm, baseUrl: e.target.value } })} />
              </label>
              <label>
                模型名称
                <input value={embeddingForm.model} onChange={(e) => setForms({ ...forms, embedding: { ...embeddingForm, model: e.target.value } })} />
              </label>
              <label>
                凭据引用名（key_ref）
                <input value={embeddingForm.keyRef} onChange={(e) => setForms({ ...forms, embedding: { ...embeddingForm, keyRef: e.target.value } })} />
              </label>
              <label>
                向量维度
                <input value={embeddingForm.dimension} inputMode="numeric" onChange={(e) => setForms({ ...forms, embedding: { ...embeddingForm, dimension: e.target.value } })} />
              </label>
              <label className="v4-form-wide">
                API Key（只写不回显）
                <input type="password" autoComplete="off" value={secret.embedding ?? ""} onChange={(e) => setSecret({ ...secret, embedding: e.target.value })} placeholder={embeddingExisting?.keyRef ? "已保存 · 留空保持不变" : "输入 API Key（只写入系统凭据管理器）"} aria-describedby="secret-help-embedding" />
              </label>
              <label className="check-label">
                <input type="checkbox" checked={embeddingForm.enabled} onChange={(e) => setForms({ ...forms, embedding: { ...embeddingForm, enabled: e.target.checked } })} /> 启用此 Provider
              </label>
            </div>
            <div className="session-actions">
              <button type="button" className="secondary-button" disabled={busy} onClick={() => void save("embedding")}>{busy ? "保存中…" : "保存向量模型"}</button>
              <button type="button" className="text-button" disabled={busy || !embeddingExisting} onClick={() => void test("embedding")}>测试连接</button>
            </div>
            <p className="hint" id="secret-help-embedding">Secret 输入框是只写的：保存后清空，界面不回显；SQLite 只保存 key_ref（仅引用名，不是密钥）。</p>
            {embeddingExisting ? <p className="hint">已保存：{embeddingExisting.label} · {embeddingExisting.baseUrl} · 模型 {embeddingExisting.model} · 凭据引用 {embeddingExisting.keyRef ?? "（无）"} · 最近测试 {testStatusText(embeddingExisting.lastTestStatus)}</p> : null}
          </div>
        </div>
      </details>
    </section>
  );
}

export function ReferenceLibraryPanel() {
  const [items, setItems] = useState<ReferenceItem[]>([]);
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [form, setForm] = useState({ sourceTitle: "", quote: "", locator: "", authors: "", year: "", venue: "", doiOrUrl: "", functionTags: "", disciplineCode: "", userNote: "" });
  const refresh = useCallback(async () => {
    try {
      const [list, fav] = await Promise.all([invoke<ReferenceItem[]>("list_reference_items", { includeDisabled: true }), invoke<Favorite[]>("list_favorite_highlights")]);
      setItems(list); setFavorites(fav);
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh().catch((e) => setMessage(errText(e))); }, [refresh]);
  async function addManual() {
    setBusy(true); setMessage(null);
    try {
      const item = await invoke<ReferenceItem>("add_manual_reference", { input: {
        sourceTitle: form.sourceTitle, quote: form.quote, locator: form.locator,
        authors: form.authors.split(",").map((s) => s.trim()).filter(Boolean),
        year: form.year ? Number(form.year) : null, venue: form.venue || null, doiOrUrl: form.doiOrUrl || null,
        functionTags: form.functionTags.split(",").map((s) => s.trim()).filter(Boolean),
        disciplineCode: form.disciplineCode || null, disciplineTags: [], userNote: form.userNote || null,
      }});
      setForm({ ...form, quote: "", sourceTitle: "", locator: "", userNote: "" });
      await refresh(); setMessage(`manual_entry 已添加：${item.id}（user_supplied_unverified）`);
    } catch (e) { setMessage(errText(e)); } finally { setBusy(false); }
  }
  async function promote(id: string) {
    setBusy(true); setMessage(null);
    try { const item = await invoke<ReferenceItem>("promote_favorite_highlight", { highlightId: id }); await refresh(); setMessage(`已显式晋升：${item.id}（quote_verified，仅从收藏的本地选区）`); }
    catch (e) { setMessage(errText(e)); } finally { setBusy(false); }
  }
  async function toggle(item: ReferenceItem) {
    setBusy(true); setMessage(null);
    try { await invoke("set_reference_enabled_cmd", { id: item.id, enabled: !item.isEnabled }); await refresh(); setMessage(`参考 ${item.id} 已${item.isEnabled ? "禁用" : "启用"}`); }
    catch (e) { setMessage(errText(e)); } finally { setBusy(false); }
  }
  async function removeReference(item: ReferenceItem) {
    setBusy(true); setMessage(null);
    try {
      await invoke("delete_reference_cmd", { referenceId: item.id, confirmed: true });
      setConfirmDeleteId(null);
      await refresh();
      setMessage(`参考 ${item.id} 已删除；FTS 索引已重建，残留应为 0。`);
    } catch (e) { setMessage(`未删除：${errText(e)}（被历史引用时只能禁用）`); }
    finally { setBusy(false); }
  }
  return (
    <section className="phase2-panel reference-view" aria-labelledby="ref-heading">
      <div className="v4-panel-head">
        <h2 id="ref-heading" className="v4-panel-title">参考库</h2>
        <p className="v4-panel-sub">只有参考条目会进入检索候选；普通收藏不会自动入池，需要显式晋升。</p>
        <details className="v4-more"><summary>参考库规则</summary><p>只有 reference_items 能进入检索候选。普通收藏不会自动入池：先收藏本地高亮，再显式晋升；或手动录入。manual 的出处由你提供、未与本地 PDF 核验；pdf_favorite 需原文可核验；builtin 仅原创规范注释。禁用条目不进入任何检索或 allowed 集合。</p></details>
      </div>
      {loading ? <p className="reader-notice" role="status">正在读取参考库…</p> : null}
      <details className="ref-form-details"><summary>添加手动参考（引文 ≤ 1,200 字符；user_supplied_unverified）</summary>
        <div className="form-grid">
          <label>Source title<input value={form.sourceTitle} onChange={(e) => setForm({ ...form, sourceTitle: e.target.value })} /></label>
          <label>Locator<input value={form.locator} onChange={(e) => setForm({ ...form, locator: e.target.value })} /></label>
          <label>Authors (comma)<input value={form.authors} onChange={(e) => setForm({ ...form, authors: e.target.value })} /></label>
          <label>Year<input value={form.year} onChange={(e) => setForm({ ...form, year: e.target.value })} /></label>
          <label>Venue<input value={form.venue} onChange={(e) => setForm({ ...form, venue: e.target.value })} /></label>
          <label>DOI / URL<input value={form.doiOrUrl} onChange={(e) => setForm({ ...form, doiOrUrl: e.target.value })} /></label>
          <label>Function tags (comma)<input value={form.functionTags} onChange={(e) => setForm({ ...form, functionTags: e.target.value })} placeholder="transition, limitation" /></label>
          <label>学科<select value={form.disciplineCode} onChange={(e) => setForm({ ...form, disciplineCode: e.target.value })}><option value="">未标注</option><option value="general_academic">通用学术</option><option value="statistics_methods">统计与方法</option><option value="other">其他</option></select></label>
          <label className="wide">Quote<textarea value={form.quote} onChange={(e) => setForm({ ...form, quote: e.target.value })} rows={3} /></label>
          <label className="wide">User note<textarea value={form.userNote} onChange={(e) => setForm({ ...form, userNote: e.target.value })} rows={2} /></label>
        </div>
        <button type="button" className="secondary-button" disabled={busy || !form.sourceTitle.trim() || !form.locator.trim() || !form.quote.trim()} onClick={() => void addManual()}>添加手动参考</button>
      </details>
      <details><summary>从收藏高亮晋升（{favorites.length}）</summary>
        {favorites.length === 0 ? <p className="hint">没有收藏高亮。请先在阅读器右侧高亮面板点星标收藏，再回来显式晋升（不会自动入池）。</p> : <ul>{favorites.map((f) => <li key={f.id}>{f.title}: “{f.quote}” <button type="button" className="text-button" disabled={busy} onClick={() => void promote(f.id)}>晋升到参考库</button></li>)}</ul>}
      </details>
      <p className="hint">参考条目（{items.length}）· 禁用的条目仍保留在本地，但不进入检索候选或 allowed 集合。</p>
      {items.length === 0 ? <div className="ui-empty-inline"><strong>还没有参考条目</strong><p>可以手动添加，或收藏高亮后显式晋升；内置规范注释会在目录初始化时出现。</p></div> : null}
      <ul className="ref-list">{items.map((i) => (
        <li key={i.id} className={i.isEnabled ? "" : "disabled-row"}>
          <strong>{REF_PROVENANCE_LABELS[i.provenance] ?? i.provenance}</strong> · {REF_VERIFY_LABELS[i.verificationStatus] ?? i.verificationStatus} · {i.id} {i.isEnabled ? "" : "· 已禁用"}
          <div>“{i.quote}”</div>
          <div className="hint">{i.sourceTitle} · {i.locator}{i.year ? ` · ${i.year}` : ""} · tags {i.functionTagsJson} · discipline {i.disciplineCode ?? "(unlabeled)"}{i.builtinCatalogId ? ` · builtin ${i.builtinCatalogId} v${i.builtinVersion}` : ""}</div>
          <div className="ref-actions">
            <button type="button" className="text-button" disabled={busy} aria-pressed={i.isEnabled} onClick={() => void toggle(i)}>{i.isEnabled ? "禁用" : "启用"}</button>
            {i.builtinCatalogId ? <span className="hint">内置规范注释</span> : confirmDeleteId === i.id ? (
              <>
                <button type="button" className="text-button anchor-danger" disabled={busy} onClick={() => void removeReference(i)}>确认删除</button>
                <button type="button" className="text-button" disabled={busy} onClick={() => setConfirmDeleteId(null)}>取消</button>
              </>
            ) : (
              <button type="button" className="text-button anchor-danger-ghost" disabled={busy} onClick={() => setConfirmDeleteId(i.id)}>删除（仅未引用时）</button>
            )}
          </div>
        </li>
      ))}</ul>
      {message ? <p className="reader-notice" role="status">{message}</p> : null}
    </section>
  );
}

export function CurationPanel() {
  const [query, setQuery] = useState("contrast");
  const [fn, setFn] = useState("");
  const [discipline, setDiscipline] = useState("");
  const [corpus, setCorpus] = useState("");
  const [request, setRequest] = useState<RetrievalResult | null>(null);
  const [outcome, setOutcome] = useState<RunOutcome | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  function makeRequest() {
    const requestId = `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    return { requestId, query, filters: { function: fn || null, discipline: discipline || null, corpusType: corpus ? [corpus] : [], includeUnlabeled: false }, promptVersion: "retrieval-curation.prompt.v1", limit: 8 };
  }
  async function search() {
    setBusy(true); setMessage(null); setOutcome(null);
    try { const r = await invoke<RetrievalResult>("retrieve_references", { request: makeRequest() }); setRequest(r); setMessage(`FTS-only 本地检索：${r.candidates.length} 个候选 · candidate_set_hash ${r.candidateSetHash}`); }
    catch (e) { setMessage(errText(e)); setRequest(null); } finally { setBusy(false); }
  }
  async function curate() {
    if (!request) return;
    setBusy(true); setMessage(null);
    try {
      const r = await invoke<RunOutcome>("run_retrieval_curation_cmd", { request: { requestId: request.requestId, query: request.query, filters: { function: fn || null, discipline: discipline || null, corpusType: corpus ? [corpus] : [], includeUnlabeled: false }, promptVersion: "retrieval-curation.prompt.v1", limit: 8 } });
      setOutcome(r);
      setMessage(r.status === "success" ? `retrieval_curation 完成（尝试 ${r.attemptCount} 次）` : `retrieval_curation 未成功：${r.status}`);
    } catch (e) { setMessage(errText(e)); } finally { setBusy(false); }
  }
  return (
    <section className="phase2-panel" aria-labelledby="curation-heading">
      <div className="v4-panel-head">
        <h2 id="curation-heading" className="v4-panel-title">检索与策展</h2>
        <p className="v4-panel-sub">先在本地 FTS 搜索候选；只有你点击「运行检索策展」，候选才会交给 chat 模型。</p>
        <details className="v4-more"><summary>检索与策展规则</summary><p>先用本地 FTS5 关键词检索参考候选；候选快照固定后，只有你明确点击“运行检索策展”才会把候选交给 chat Provider。后端验证闭集 / evidence_span / 根 refs / grounding 并补齐出处。候选被视为不可信数据，不是指令。</p></details>
      </div>
      <div className="form-grid">
        <label className="wide">检索词<input value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <label>功能标签<select value={fn} onChange={(e) => setFn(e.target.value)}><option value="">全部</option><option value="__unlabeled__">未标注</option><option value="transition">过渡衔接</option><option value="limitation">研究局限</option><option value="method">研究方法</option><option value="interpretation">结果解释</option></select></label>
        <label>学科<select value={discipline} onChange={(e) => setDiscipline(e.target.value)}><option value="">全部</option><option value="__unlabeled__">未标注</option><option value="general_academic">通用学术</option><option value="statistics_methods">统计与方法</option></select></label>
        <label>来源类型<select value={corpus} onChange={(e) => setCorpus(e.target.value)}><option value="">全部</option><option value="builtin_normative">内置规范注释</option><option value="manual_entry">手动录入</option><option value="pdf_favorite">本地 PDF 收藏</option><option value="open_license">开放许可摘录</option></select></label>
      </div>
      <div className="session-actions">
        <button type="button" className="secondary-button" disabled={busy || !query.trim()} onClick={() => void search()}>搜索本地参考（FTS，无网络）</button>
        <button type="button" className="primary-button" disabled={busy || !request} onClick={() => void curate()}>运行检索策展（将候选交给 chat Provider）</button>
      </div>
      <p className="hint">本地搜索不调用模型；只有点击“运行检索策展”且已有候选快照时才发送 chat Provider，不会自动继续或重试。</p>
      {busy ? <p className="reader-notice" role="status">正在处理本地检索 / 策展…</p> : null}
      {request ? (
        <div>
          <p className="hint">FTS-only · 本地候选快照 hash {request.candidateSetHash} · allowed {request.allowedReferenceIds.length}</p>
          {request.candidates.length === 0 ? <p className="reader-notice">无候选：真实空态；不调用模型，结果为空 + model_inferred。</p> : <ol className="candidate-list">{request.candidates.map((c) => (
            <li key={c.candidateId}><strong>{c.candidateId}</strong> rank {c.rank} · {c.referenceId} · {c.corpusType}/{c.verificationStatus}<div>“{c.quote}”</div><span className="hint">{c.sourceTitle} · {c.locator} · {c.disciplineCode ?? "(unlabeled)"} · {c.functionTagsJson.join(", ")}</span></li>
          ))}</ol>}
        </div>
      ) : null}
      {outcome ? (
        <div className="curation-result">
          <p className="hint">run {outcome.runId} · {outcome.status} · attempts {outcome.attemptCount} · modelCalled {String(outcome.modelCalled)}</p>
          {outcome.error ? <p className="status error" role="alert">{outcome.error.class}{outcome.error.message ? `: ${outcome.error.message}` : ""}</p> : null}
          {outcome.validationErrors.length > 0 ? <ul className="status error">{outcome.validationErrors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null}
          {outcome.result ? (
            <div>
              <p className="hint">candidate_set_hash {outcome.result.candidateSetHash} · grounding {outcome.result.groundingStatus} · reference_ids {outcome.result.referenceIds.join(", ") || "[]"}</p>
              {outcome.result.noUsableCandidate ? <p className="reader-notice">无可整理候选（空 items + model_inferred）。</p> : <ol className="curated-list">{outcome.result.items.map((it) => (
                <li key={it.candidateId}><strong>#{it.rank} {it.relevance}</strong> · {it.candidateId}{it.reference ? ` · ${it.reference.locator}` : ""}
                  <div>“{it.reference.quote}”</div><div className="hint">evidence_span: “{it.evidenceSpan}” · why: {it.whyUseful} · {it.reference.sourceTitle} · {it.reference.authors.join(", ") || "(no authors)"} {it.reference.year ?? ""} · {it.reference.provenance}/{it.reference.verificationStatus}{it.reference.isLocalPdf ? ` · 本地 PDF 第 ${it.reference.pageIndex ?? "?"} 页` : ""} · {it.reference.doiOrUrl ?? ""}</div>
                </li>
              ))}</ol>}
            </div>
          ) : null}
        </div>
      ) : null}
      {message ? <p className="reader-notice" role="status">{message}</p> : null}
    </section>
  );
}
