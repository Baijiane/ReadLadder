import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type TVItem = { block_id: string; page_index: number; order_index: number; kind: string; original_text: string; status: string; reason: string | null; translation_text: string | null };
type TView = { items: TVItem[]; coverage: any; missing_text_pages: number[]; note: string; ocr_supported: boolean };
type TOutcome = { status: string; acceptedBlockIds: string[]; cachedBlockIds: string[]; rejected: any[]; skillRunIds: string[]; attemptedCalls: number; inputTokens: number; outputTokens: number; latencyMs: number; modelCalled: boolean; originalUnchanged: boolean };
const rid = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
const errText = (e: unknown) => e instanceof Error ? e.message : String(e);

export default function TranslationPanel({ documentId }: { documentId: string }) {
  const [view, setView] = useState<TView | null>(null);
  const [plan, setPlan] = useState<any | null>(null);
  const [ack, setAck] = useState(false);
  const [outcome, setOutcome] = useState<TOutcome | null>(null);
  const [pageFrom, setPageFrom] = useState("");
  const [pageTo, setPageTo] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function refreshView() { try { setView(await invoke<TView>("get_translation_view_cmd", { documentId, targetLanguage: "zh-Hans" })); } catch (e) { setError(errText(e)); } }
  useEffect(() => { void refreshView(); setPlan(null); setOutcome(null); setAck(false); }, [documentId]);
  async function run(fn: () => Promise<void>) { setBusy(true); setError(null); try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(false); } }
  async function prepare() {
    await run(async () => {
      const p = await invoke<any>("translation_plan_cmd", { documentId, targetLanguage: "zh-Hans", pageFrom: pageFrom.trim() ? Number(pageFrom) : null, pageTo: pageTo.trim() ? Number(pageTo) : null });
      setPlan(p); setAck(false); setOutcome(null); setMessage("已进入准备页：尚未发送任何翻译请求。请核对范围、token 估算与费用（未知）；勾选后再点“确认开始翻译”。");
    });
  }
  async function confirm() {
    if (!plan) return;
    if (!ack) { setError("请先核对并勾选确认；未过第二步不会发送翻译请求。"); return; }
    await run(async () => {
      const r = await invoke<TOutcome>("run_translation_cmd", { request: { requestId: rid("req_p6_trans"), documentId, targetLanguage: "zh-Hans", pageFrom: plan.page_from, pageTo: plan.page_to, planHash: plan.plan_hash, acknowledged: true, batchSize: 4 } });
      setOutcome(r); setMessage(r.modelCalled ? `翻译运行结束：${r.status}（新译 ${r.acceptedBlockIds.length} 块，缓存 ${r.cachedBlockIds.length} 块）` : `翻译运行结束：${r.status}（全部命中缓存，未发模型请求）`);
      await refreshView();
      try { setPlan(await invoke<any>("translation_plan_cmd", { documentId, targetLanguage: "zh-Hans", pageFrom: plan.page_from, pageTo: plan.page_to })); } catch {}
      setAck(false);
    });
  }
  const stage = outcome ? 3 : plan ? 2 : 1;
  return (
    <section className="postread-panel translation-panel translation-view" aria-labelledby="translation-heading">
      <header className="tab-view-header">
        <div>
          <p className="eyebrow">翻译 · 默认关闭 · 块级只读对照</p>
          <h2 id="translation-heading">块级翻译</h2>
          <p className="page-description">
            只有你主动开始并完成两步确认后才会发送请求。译文按块单独缓存，<strong>绝不覆盖原文</strong>，不进入参考库/向量/grounding，不支持 OCR，也不生成全文摘要。
          </p>
        </div>
      </header>
      <ol className="step-strip" aria-label="翻译步骤">
        <li className={stage === 1 ? "active" : stage > 1 ? "done" : ""} aria-current={stage === 1 ? "step" : undefined}>1 · 选择范围</li>
        <li className={stage === 2 ? "active" : stage > 2 ? "done" : ""} aria-current={stage === 2 ? "step" : undefined}>2 · 准备页并勾选确认</li>
        <li className={stage === 3 ? "active" : ""} aria-current={stage === 3 ? "step" : undefined}>3 · 查看块级结果</li>
      </ol>
      <div className="parse-card translation-controls">
        <div className="parse-row translation-range">
          <label>起始页（可空 = 全篇）<input value={pageFrom} onChange={(e) => setPageFrom(e.target.value)} placeholder="1" aria-label="翻译起始页" style={{ width: 90 }} /></label>
          <label>结束页（可空 = 末页）<input value={pageTo} onChange={(e) => setPageTo(e.target.value)} placeholder="末页" aria-label="翻译结束页" style={{ width: 90 }} /></label>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void prepare()}>
            {busy && !plan ? "正在准备…" : "开启全文翻译（准备页）"}
          </button>
        </div>
        <p className="hint">第一步只生成本地准备页，<strong>不会发送任何翻译请求</strong>。默认保持关闭。</p>
      </div>

      {plan ? (
        <section className="parse-card" aria-labelledby="translation-plan-heading">
          <h3 id="translation-plan-heading">准备页（第二步，未确认前不发送）</h3>
          <p className="hint">第一步：核对范围与估算；勾选下方确认后才可点击“确认开始翻译（第二步）”。</p>
          <dl className="translation-plan-grid">
            <div><dt>目标语言</dt><dd>{plan.target_language}</dd></div>
            <div><dt>页范围</dt><dd>{plan.page_from}–{plan.page_to} / 共 {plan.page_count} 页</dd></div>
            <div><dt>范围内块</dt><dd>共 {plan.total_blocks} · 可译 {plan.translatable_blocks} · 已缓存 {plan.cached_blocks} · 新译 {plan.new_blocks}</dd></div>
            <div><dt>模型 / Provider</dt><dd>{plan.provider?.model ?? plan.provider_model} @ {plan.provider?.base_url ?? "未配置"}（{plan.provider?.last_test_status ?? "未配置"}）</dd></div>
            <div><dt>缓存</dt><dd>使用缓存；已有 {plan.cache_hit_blocks} 块命中</dd></div>
            <div><dt>Token 估算</dt><dd>input {plan.estimated_input_tokens} / output {plan.estimated_output_tokens}（{plan.estimate_method}）</dd></div>
            <div><dt>费用</dt><dd>{plan.cost}（{plan.pricing}）</dd></div>
            <div><dt>将发送的文本类型</dt><dd>{plan.text_types?.join(", ") || "无"}；只发送可译块原文，不发参考/范围外块</dd></div>
            <div><dt>覆盖与未译</dt><dd>覆盖率 {Math.round((plan.coverage_ratio || 0) * 100)}% · 未翻译原因：{Object.entries(plan.skipped_reasons || {}).map(([k, v]) => `${k}=${v}`).join(" · ") || "无"} · 缺文本页：{plan.missing_text_pages?.join(", ") || "无"}</dd></div>
            <div><dt>OCR</dt><dd>不支持；缺文本页不会假装成功</dd></div>
          </dl>
          {plan.supported ? (
            <>
              <label className="translation-ack">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                <span>我已核对页范围、块数、将发送文本类型、模型/provider、缓存、input/output token 估算与费用（未知）；确认开始翻译。</span>
              </label>
              <div className="parse-row">
                <button type="button" className="primary-button" disabled={busy || !ack} onClick={() => void confirm()}>
                  {busy ? "正在翻译…" : "确认开始翻译（第二步）"}
                </button>
                {!ack ? <span className="hint">未勾选确认前，该按钮不可用，也不会发送请求。</span> : null}
              </div>
            </>
          ) : (
            <div className="status-card status-card-warning" role="status">
              <strong>该范围没有可翻译文本</strong>
              <p>可能没有文本层或范围为空：不支持 OCR，不假装成功。请调整页码范围或换一份含文本层的 PDF。</p>
            </div>
          )}
        </section>
      ) : null}

      {outcome ? (
        <section className="parse-card translation-outcome" aria-labelledby="translation-outcome-heading">
          <h3 id="translation-outcome-heading">运行结果</h3>
          <dl className="translation-plan-grid">
            <div><dt>状态</dt><dd>{outcome.status}</dd></div>
            <div><dt>是否调用模型</dt><dd>{outcome.modelCalled ? "是" : "否（全部命中缓存）"}</dd></div>
            <div><dt>调用次数 / 耗时</dt><dd>{outcome.attemptedCalls} 次 · {outcome.latencyMs} ms</dd></div>
            <div><dt>块数</dt><dd>新译 {outcome.acceptedBlockIds.length} · 缓存 {outcome.cachedBlockIds.length} · rejected {outcome.rejected.length}</dd></div>
            <div><dt>Token</dt><dd>input {outcome.inputTokens} / output {outcome.outputTokens}</dd></div>
            <div><dt>原文</dt><dd>{outcome.originalUnchanged ? "前后一致，未覆盖原文" : "请检查原文校验"}</dd></div>
          </dl>
          {outcome.rejected.length > 0 ? <p className="status error" role="alert">部分块未接受：{outcome.rejected.length} 块；不显示为成功块，原文保持不变。</p> : null}
        </section>
      ) : null}

      {view ? (
        <section className="parse-card translation-blocks-card" aria-labelledby="translation-blocks-heading">
          <h3 id="translation-blocks-heading">块级原文 / 译文对照（只读原文）</h3>
          <p className="hint">
            覆盖率 {Math.round((view.coverage.coverage_ratio || 0) * 100)}% · 已译 {view.coverage.translated} · stale {view.coverage.stale} · 未译 {view.coverage.not_translated} · 总块 {view.coverage.total_blocks} · 缺文本页 {view.missing_text_pages?.join(", ") || "无"} · {view.note}
          </p>
          {(view.items || []).length === 0 ? (
            <div className="status-card"><strong>当前没有可显示的块</strong><p>该文档可能没有文本层；不支持 OCR。</p></div>
          ) : (
            <ul className="translation-block-list">
              {(view.items || []).map((it) => (
                <li key={it.block_id} className={`translation-block-item status-${it.status}`}>
                  <div className="translation-block-meta">
                    第 {it.page_index} 页 · {it.kind} · <code>{it.block_id}</code> · <strong>{it.status}</strong>
                    {it.reason ? `（${it.reason}）` : ""}
                  </div>
                  <div className="translation-pair original"><span className="translation-label">原文</span><p>{it.original_text}</p></div>
                  <div className="translation-pair translated"><span className="translation-label">译文</span>
                    {it.translation_text ? <p>{it.translation_text}</p> : <p className="hint">暂无译文（{it.reason || it.status}）；原文保持只读。</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {message ? <p className="reader-notice" role="status">{message}</p> : null}
      {error ? <p className="status error" role="alert">{error}</p> : null}
    </section>
  );
}
