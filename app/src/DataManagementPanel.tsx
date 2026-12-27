import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Doc = { id: string; title: string };
const errText = (e: unknown) => e instanceof Error ? e.message : String(e);

export default function DataManagementPanel({ documents, onChanged, section = "export" }: { documents: Doc[]; onChanged: () => void | Promise<void>; section?: "export" | "danger" | "all" }) {
  const [mode, setMode] = useState<"full" | "light">("full");
  const [outPath, setOutPath] = useState("");
  const [ack, setAck] = useState(false);
  const [preview, setPreview] = useState<any | null>(null);
  const [exported, setExported] = useState<any | null>(null);
  const [restorePath, setRestorePath] = useState("");
  const [restorePre, setRestorePre] = useState<any | null>(null);
  const [restored, setRestored] = useState<any | null>(null);
  const [docId, setDocId] = useState("");
  const [docPreview, setDocPreview] = useState<any | null>(null);
  const [impact, setImpact] = useState<any | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void invoke<any>("export_preview_cmd").then(setPreview).catch(() => {}); void invoke<any>("restore_precheck_cmd").then(setRestorePre).catch(() => {}); }, []);
  async function run(action: () => Promise<void>) { setBusy(true); setError(null); try { await action(); } catch (e) { setError(errText(e)); } finally { setBusy(false); } }
  async function doExport() {
    if (!ack) { setError("请先阅读并勾选版权/隐私提示；未确认不会导出。"); return; }
    await run(async () => { const r = await invoke<any>("export_profile_cmd", { mode, outPath: outPath.trim() || null, acknowledged: true }); setExported(r); setMessage(`导出完成：${r.path} · ${r.zip_size} bytes · sha256 ${r.zip_sha256}`); });
  }
  async function doRestore() {
    await run(async () => { if (!restorePath.trim()) throw new Error("请输入导出的 ZIP 路径"); const r = await invoke<any>("restore_profile_cmd", { zipPath: restorePath.trim() }); setRestored(r); setMessage("恢复完成：仅空 profile；凭据需重新填写。请重启或重新打开文档以刷新界面。"); await onChanged(); });
  }
  async function previewDoc() { if (!docId) return; await run(async () => { setDocPreview(await invoke<any>("data_preview_cmd", { kind: "document", id: docId })); }); }
  async function deleteDoc() { await run(async () => { if (confirmText.trim() !== "DELETE") throw new Error("请在确认框输入 DELETE"); const r = await invoke<any>("delete_document_cmd", { documentId: docId, confirmed: true }); setDocPreview(null); setConfirmText(""); setMessage(`已删除文档；残留=${r.residual.total}；PDF 移除=${r.pdf_files_removed}`); await onChanged(); if (r.residual.total !== 0) throw new Error(`残留扫描发现 ${r.residual.total} 处：${JSON.stringify(r.residual.hits)}`); }); }
  async function previewKind(kind: string, id?: string) { await run(async () => { setImpact(await invoke<any>("data_preview_cmd", { kind, id: id ?? null })); }); }
  async function clearTranslations() { await run(async () => { if (confirmText.trim() !== "DELETE") throw new Error("在确认框输入 DELETE"); const r = await invoke<any>("clear_translations_cmd", { documentId: null, confirmed: true }); setImpact(null); setMessage(`已清译文缓存 ${r.translations_deleted} 条；blocks ${r.blocks_after}、highlights ${r.highlights_after} 未变`); }); }
  async function rebuild() { await run(async () => { const r = await invoke<any>("rebuild_search_indexes_cmd", { confirmed: true }); setImpact(null); setMessage(`已重建 FTS ${r.fts_rows} 行；原数据未删；sqlite-vec 未使用/真实向量重建 not_run`); }); }
  async function clearWorkspace() { await run(async () => { if (confirmText.trim() !== "DELETE") throw new Error("在确认框输入 DELETE"); const r = await invoke<any>("clear_workspace_cmd", { confirmed: true }); setImpact(null); setMessage(`工作区已清空；保留 providers=${r.model_providers_preserved} 与 OS 凭据；PDF 移除=${r.pdf_files_removed}`); await onChanged(); }); }
  async function wipeAll() { await run(async () => { if (confirmText.trim() !== "WIPE ALL") throw new Error("在确认框输入 WIPE ALL"); const r = await invoke<any>("wipe_all_cmd", { confirmed: true }); setImpact(null); setMessage(`已彻底清空（含 OS 凭据）；empty=${r.empty}；凭据删除尝试=${r.credentials_delete_attempted}`); await onChanged(); }); }
  async function deleteChatProvider() { await run(async () => { if (confirmText.trim() !== "DELETE") throw new Error("在确认框输入 DELETE"); const r = await invoke<any>("delete_provider_cmd", { role: "chat", confirmed: true }); setMessage(`chat provider 已删除；OS 凭据删除=${r.credential_ref_deleted}`); }); }
  return (
    <div className={`data-view data-view-${section}`} data-data-section={section}>
      {section !== "danger" ? (
        <>
          <header className="v4-panel-head">
            <h2 className="v4-panel-title">导出与恢复</h2>
            <p className="v4-panel-sub">导出不含 API Key，恢复只允许空 profile；校验失败不会改动原库。</p>
            <details className="v4-more">
              <summary>导出与恢复说明</summary>
              <p>导出包含受版权/隐私保护的 PDF、阅读记录、高亮/笔记、参考摘录、译文、Skill 运行快照、自检记录与行为事件，仅保存在你受控的位置。API Key 与凭据引用永不导出，<code>model_providers</code> 去凭据并标 <code>credential_required</code>；恢复只允许空 profile，失败中止且原库不动，恢复后需重填 Key。完整档含 PDF/向量缓存，轻量档不含 PDF/embeddings；保留的 v5 有 16 张业务表，FTS-only 受限版。</p>
            </details>
          </header>

          <section className="parse-card data-card" id="data-export" aria-labelledby="data-export-heading">
            <h3 id="data-export-heading">导出（先勾选确认，再导出）</h3>
            <p className="hint">先阅读上面的隐私/版权说明并勾选，然后选择档位确认；未勾选不会调用导出。</p>
            {preview ? <p className="hint">当前导出预览：{preview.pdf_files_present} 个 PDF；表计数 {Object.entries(preview.tables || {}).filter(([, v]) => Number(v) > 0).map(([k, v]) => `${k}=${v}`).join(" · ")}。</p> : <p className="reader-notice" role="status">正在读取导出预览…</p>}
            <div className="parse-row">
              <label>导出档位<select value={mode} onChange={(e) => setMode(e.target.value as any)} aria-label="导出档位"><option value="full">完整档（PDF + embeddings 缓存）</option><option value="light">轻量档（无 PDF / 无 embeddings）</option></select></label>
              <label>输出 ZIP（留空 = data/exports）<input value={outPath} onChange={(e) => setOutPath(e.target.value)} placeholder="可选绝对路径" aria-label="导出输出路径" style={{ width: 330 }} /></label>
            </div>
            <label className="export-ack"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> 我已阅读版权/隐私提示：导出含受保护原文与个人阅读记录；凭据不导出。</label>
            <div className="parse-row"><button type="button" className="primary-button" disabled={busy || !ack} onClick={() => void doExport()}>{busy ? "正在导出…" : `导出${mode === "full" ? "完整档" : "轻量档"}（确认）`}</button>{!ack ? <span className="hint">勾选隐私提示前不会启用导出。</span> : null}</div>
            {exported ? <div className="status-card status-card-success" role="status"><strong>导出完成</strong><p className="breakable">ZIP：{exported.path}</p><p>{exported.zip_size} bytes · sha256 <code className="breakable">{exported.zip_sha256}</code></p></div> : null}
          </section>

          <section className="parse-card data-card" id="data-restore" aria-labelledby="data-restore-heading">
            <h3 id="data-restore-heading">恢复（仅空 profile）</h3>
            <p className="hint">当前 profile：<strong>{restorePre ? (restorePre.empty ? "空（可恢复）" : "非空（拒绝恢复，原库不动）") : "检查中…"}</strong>。凭据不导出；恢复后 provider 的凭据引用为 NULL，需要你重新填写 API Key。</p>
            {restorePre && !restorePre.empty ? <div className="status-card status-card-warning" role="status"><strong>当前 profile 非空，不能恢复</strong><p>不会覆盖现有数据。请使用空的 profile / 数据目录；原库保持不变。</p></div> : null}
            <div className="parse-row"><input value={restorePath} onChange={(e) => setRestorePath(e.target.value)} placeholder="导出的 ZIP 绝对路径" aria-label="恢复 ZIP 路径" style={{ width: 430 }} /><button type="button" className="secondary-button" disabled={busy || !restorePath.trim() || restorePre?.empty === false} onClick={() => void doRestore()}>{busy ? "正在校验/恢复…" : "恢复到空 profile"}</button></div>
            {restored ? <div className="status-card status-card-success" role="status"><strong>恢复完成</strong><p>mode {restored.mode} · PDF {restored.pdf_files_restored} · 表计数校验通过 · FTS 重建；需重填 Key，请重启或重新打开文档。</p></div> : null}
          </section>
        </>
      ) : null}

      {section !== "export" ? (
        <>
          <header className="v4-panel-head">
            <h2 className="v4-panel-title">删除与清空</h2>
            <p className="v4-panel-sub">不可恢复的破坏性操作：先预览，再输入确认文本执行。默认折叠。</p>
            <details className="v4-more"><summary>危险操作说明</summary><p>所有破坏性操作先预览、再输入确认文本后执行；有些操作会移除本机文件或 Windows Credential Manager 中的凭据，无法撤销。默认折叠，展开后按风险分组；不是普通设置。</p></details>
          </header>

          <details className="danger-zone" id="data-danger">
            <summary>危险操作 · 展开查看（默认折叠）</summary>
            <div className="danger-body">
              <div className="danger-intro" role="note"><strong>操作前请确认：</strong>预览只读；执行按钮在确认文本匹配前会拒绝或不可用。删除文档会级联相关会话/高亮/输出并做残留扫描；彻底清空会删除当前 profile provider 引用的 OS 凭据，真实 Key 需重新输入。当前 FTS-only：重建索引只重建 FTS，不启用向量。</div>

              <div className="danger-group">
                <h3>轻量维护（不删原文/笔记）</h3>
                <div className="danger-actions">
                  <button type="button" className="text-button" disabled={busy} onClick={() => void previewKind("translations")}>预览清译文缓存</button>
                  <button type="button" className="secondary-button" disabled={busy} onClick={() => void clearTranslations()}>清全部译文缓存（需确认）</button>
                  <button type="button" className="secondary-button" disabled={busy} onClick={() => void rebuild()}>重建搜索索引（FTS）</button>
                </div>
                <p className="hint">清译文缓存只删除译文，blocks / highlights 保留；重建 FTS 不删原文/笔记/参考，也不触碰向量（真实向量重建 not_run）。</p>
              </div>

              <div className="danger-group">
                <h3>删除对象</h3>
                <div className="parse-row">
                  <label>选择文档<select value={docId} onChange={(e) => { setDocId(e.target.value); setDocPreview(null); }}><option value="">(选择文档)</option>{documents.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}</select></label>
                  <button type="button" className="secondary-button" disabled={busy || !docId} onClick={() => void previewDoc()}>预览删除影响</button>
                </div>
                {documents.length === 0 ? <p className="hint">文献库为空，当前没有可删除的文档。</p> : null}
                {docPreview ? <div className="status-card"><strong>删除影响预览</strong><p className="breakable">{JSON.stringify(docPreview)}</p></div> : null}
                <div className="parse-row">
                  <label>确认输入<input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="DELETE / WIPE ALL" aria-label="危险操作确认文本" style={{ width: 170 }} /></label>
                  <button type="button" className="danger-button" disabled={busy || !docId} onClick={() => void deleteDoc()}>确认删除文档（含级联与残留扫描）</button>
                </div>
                <div className="danger-actions danger-provider-row">
                  <button type="button" className="text-button" disabled={busy} onClick={() => void previewKind("provider", "chat")}>预览删除 chat 配置</button>
                  <button type="button" className="danger-button danger-button-ghost" disabled={busy} onClick={() => void deleteChatProvider()}>删除 chat 配置与 OS 凭据（需确认）</button>
                </div>
                <p className="hint">删除参考（仅未被历史引用时）与禁用参考在「参考与检索 → 参考库」；删除高亮在「阅读器右侧高亮面板」（轻量确认）。当前无回收站 / 撤销。</p>
              </div>

              <div className="danger-group danger-group-high">
                <h3>清空（影响整个 profile）</h3>
                <div className="danger-actions">
                  <button type="button" className="text-button" disabled={busy} onClick={() => void previewKind("workspace")}>预览清空工作区</button>
                  <button type="button" className="danger-button" disabled={busy} onClick={() => void clearWorkspace()}>清空工作区（保留 Provider 与 OS 凭据；需确认）</button>
                  <button type="button" className="text-button" disabled={busy} onClick={() => void previewKind("wipe")}>预览彻底清空</button>
                  <button type="button" className="danger-button danger-button-strong" disabled={busy} onClick={() => void wipeAll()}>彻底清空（含 OS 凭据；需输入 WIPE ALL）</button>
                </div>
                <p className="hint">清空工作区会移除文献/PDF/高亮/笔记/会话等，保留 model_providers 与 OS 凭据。<strong>彻底清空</strong>还会移除当前 profile provider 引用的 Windows Credential Manager 凭据（不可恢复；真实 Key 需重输）；只删除当前 profile 引用的凭据，不碰其他 profile。</p>
              </div>

              {impact ? <div className="status-card"><strong>操作影响预览</strong><p className="breakable">{JSON.stringify(impact)}</p></div> : null}
            </div>
          </details>
        </>
      ) : null}

      {message ? <p className="reader-notice" role="status">{message}</p> : null}
      {error ? <p className="status error" role="alert">{error}</p> : null}
    </div>
  );
}
