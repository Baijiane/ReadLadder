#!/usr/bin/env node
// v0.5 static UI audit — read-only source checks for the simplified three-view UI.
//
// Verifies: three views sharing one quiet rail (no panels/session/argument/postread/translation),
// document-only reader with a selection-triggered walking coach contract,
// minimal Chinese library/settings, no new dependencies or external assets,
// and build artifacts. Does NOT call the Tauri backend and does NOT replace the
// lead's live runtime audit. Usage: node app/scripts/v05-ui-static-audit.mjs [--json out.json]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const srcRoot = path.join(appRoot, "src");

const argv = process.argv.slice(2);
const jsonArg = argv.indexOf("--json");
const jsonPath = jsonArg >= 0 ? argv[jsonArg + 1] : null;

const rows = [];
function check(group, name, ok, detail = "") {
  rows.push({ group, name, ok: Boolean(ok), detail: ok ? "" : String(detail).slice(0, 400) });
}
function read(rel) {
  try {
    return fs.readFileSync(path.join(appRoot, rel), "utf8");
  } catch {
    return "";
  }
}

const rels = {
  main: "src/main.tsx",
  app: "src/App.tsx",
  types: "src/v05/types.ts",
  library: "src/v05/LibraryPage.tsx",
  settings: "src/v05/SettingsPage.tsx",
  reader: "src/v05/ReaderPage.tsx",
  css: "src/styles-v05.css",
  html: "index.html",
  pkg: "package.json",
};
const t = Object.fromEntries(Object.entries(rels).map(([k, rel]) => [k, read(rel)]));
const allTsx = t.app + "\n" + t.library + "\n" + t.settings + "\n" + t.reader + "\n" + t.types;

/* ------------------------------------------------------------------ */
/* 1. files / wiring / dependencies                                    */
/* ------------------------------------------------------------------ */

check("files", "all v0.5 sources exist", Object.values(rels).every((rel) => fs.existsSync(path.join(appRoot, rel))));
check(
  "files",
  "v0.5 folder contains only types + three pages",
  fs.existsSync(path.join(srcRoot, "v05")) &&
    JSON.stringify(fs.readdirSync(path.join(srcRoot, "v05")).sort()) ===
      JSON.stringify(["LibraryPage.tsx", "ReaderPage.tsx", "SettingsPage.tsx", "types.ts"]),
  fs.existsSync(path.join(srcRoot, "v05")) ? fs.readdirSync(path.join(srcRoot, "v05")).join(",") : "missing",
);

{
  const iCss = t.main.indexOf('"./styles.css"');
  const iV4 = t.main.indexOf('"./styles-v04.css"');
  const iV5 = t.main.indexOf('"./styles-v05.css"');
  check("files", "main imports styles-v05 after styles.css and styles-v04", iCss >= 0 && iV4 > iCss && iV5 > iV4, [iCss, iV4, iV5]);
  const imports = [...t.main.matchAll(/^import\s.*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
  check("files", "main.tsx only imports App (plus react-dom)", JSON.stringify(imports) === JSON.stringify(["react-dom/client", "./App"]), imports.join(","));
  check("files", "main.tsx has no other side-effect imports than stylesheets", (t.main.match(/^import\s+"[^"]+";/gm) || []).length === 4);
}

{
  check("files", "index.html title is Chinese", t.html.includes("<title>研读 · 本地阅读工作台</title>"), t.html.match(/<title>[^<]*<\/title>/)?.[0]);
  check("files", "index.html has no external URL", !/https?:\/\//i.test(t.html));
  check("files", "index.html has no external script/font tags", !/<script[^>]+src=["']https?:/i.test(t.html));
}

{
  let pkg = {};
  try {
    pkg = JSON.parse(t.pkg);
  } catch {
    /* handled by the checks below */
  }
  check("deps", "build script is tsc --noEmit && vite build", String(pkg.scripts?.build || "").includes("tsc --noEmit") && String(pkg.scripts?.build || "").includes("vite build"));
  check(
    "deps",
    "runtime dependencies unchanged (no new packages)",
    JSON.stringify(Object.keys(pkg.dependencies || {}).sort()) === JSON.stringify(["@tauri-apps/api", "pdfjs-dist", "react", "react-dom"]),
    Object.keys(pkg.dependencies || {}).join(","),
  );
  check(
    "deps",
    "dev dependencies unchanged (no icon/font/UI libraries)",
    JSON.stringify(Object.keys(pkg.devDependencies || {}).sort()) ===
      JSON.stringify(["@tauri-apps/cli", "@types/react", "@types/react-dom", "@vitejs/plugin-react", "typescript", "vite"]),
    Object.keys(pkg.devDependencies || {}).join(","),
  );
  check("deps", "no css/icon/styling package added", !/lucide|heroicons|fontawesome|tailwind|antd|mui|bootstrap|iconify/i.test(t.pkg));
}

/* ------------------------------------------------------------------ */
/* 2. three views only — old shell / panels must not be mounted        */
/* ------------------------------------------------------------------ */

{
  check("scope", "ViewName is exactly library | reader | settings", /export type ViewName\s*=\s*"library"\s*\|\s*"reader"\s*\|\s*"settings";/.test(t.types));
  check("scope", "SettingsTab is exactly ai | data | about", /export type SettingsTab\s*=\s*"ai"\s*\|\s*"data"\s*\|\s*"about";/.test(t.types));
  check("scope", "App default view is library", /useState<ViewName>\("library"\)/.test(t.app));
  check("scope", "App renders exactly the three pages", ["<LibraryPage", "<ReaderPage", "<SettingsPage"].every((s) => t.app.includes(s)));
  check("scope", "App imports only the three v05 pages", (t.app.match(/from "\.\/v05\/(LibraryPage|ReaderPage|SettingsPage)"/g) || []).length === 3, (t.app.match(/from "[^"]+"/g) || []).join(" "));
  check(
    "scope",
    "App never imports old shell/panel components",
    !/(from\s+"\.\/(Reader|ReadingParsePanel|ArgumentTrio|SessionPanel|PostreadPanel|TranslationPanel|Phase2Panels|DataManagementPanel|ui\/(?!Icon))|\/ui\/WorkbenchShell|\/ui\/Knowledge)/.test(t.app),
  );
  check("scope", "App has no knowledge/references/onboarding/qa_config remnants", !/knowledge|references|onboarding|qa_config/i.test(t.app));
  check("scope", "App has no old v4 classes", !/v4-/.test(t.app));
  check("scope", "App has no localStorage / onboarding storage", !/localStorage/.test(t.app) && !/rr\.v03\.onboarding\.done/.test(allTsx));
  check("scope", "no old multi-section shell / rail markup in App or v05 pages", !/nav-rail|v4-rail|primary-nav|rail-nav|v5-rail-nav|data-view="knowledge"/.test(allTsx));
  check("scope", "shared shell: v5-app wraps the rail and main column", t.app.includes('<div className="v5-app">') && t.app.includes('<nav className="v5-rail" aria-label="主导航">') && t.app.includes('<div className="v5-app-main">{page}</div>'));
  check("scope", "rail has exactly the three data-nav entries (library / reader / settings)", ["library", "reader", "settings"].every((n) => t.app.includes(`data-nav="${n}"`)) && (t.app.match(/data-nav="/g) || []).length === 3);
  check("scope", "rail items use aria-current for the active view", (t.app.match(/aria-current=\{activeNav === "(library|reader|settings)" \? "page" : undefined\}/g) || []).length === 3);
  check("scope", "rail labels are Chinese with aria-label + title (文献库 / 阅读 / 设置)", ["文献库", "阅读", "设置"].every((label) => t.app.includes(`aria-label="${label}"`)) && t.app.includes('title="文献库"') && t.app.includes('title="设置"') && t.app.includes('title={selectedDocument ? "阅读" : "先打开一篇文献"}') && t.app.includes("v5-rail-label"));
  check("scope", "rail reader item is disabled until a document is open", t.app.includes('data-nav="reader"') && t.app.includes("disabled={!selectedDocument}") && t.app.includes('title={selectedDocument ? "阅读" : "先打开一篇文献"}'));
  check("scope", "rail brand returns to the library (no duplicate topbar brand)", t.app.includes('className="v5-rail-brand"') && t.app.includes('aria-label="研读 · 返回文献库"') && t.app.includes('v5-rail-brand-mark'));
  check("scope", "settings entry lives in the shared rail with the kept #library-settings-button id", t.app.includes('id="library-settings-button"') && /data-nav="settings"/.test(t.app) && !t.library.includes("library-settings-button"));
  check("scope", "pages do not render their own rail/topbar (rail comes only from App)", !/v5-rail|v5-topbar/.test(t.library + t.settings) && !t.library.includes('name="settings"'));
  check("scope", "library and settings no longer have a topbar; settings heading is in main", t.settings.includes('className="v5-settings-head"') && t.settings.includes('id="settings-heading"') && t.settings.includes("v5-settings-title") && !t.settings.includes('id="settings-back"') && !t.settings.includes("v5-topbar"));
  check("scope", "reader keeps its own document topbar with the back arrow", t.reader.includes('id="reader-back"') && t.reader.includes("v5-reader-topbar") && !t.settings.includes("settings-back"));
  check("scope", "no old panel markup classes in App/v05", !/highlights-panel|reading-parse-panel|v4-reader|v4-dock|v4-assistant|parse-card|session-panel|argument-trio|reader-tabs-wrap/.test(allTsx + t.app));
  check("scope", "no old v4 classes in App/v05", !/v4-/.test(allTsx + t.app));
  check("scope", "v05 pages use only local/known imports", !/from\s+"\.\.\/(Reader|ReadingParsePanel|ArgumentTrio|SessionPanel|PostreadPanel|TranslationPanel|Phase2Panels|DataManagementPanel)"/.test(allTsx));
  check("scope", "four views are impossible: data-view attrs are only the three", new Set([...(allTsx.matchAll(/data-view="([a-z-]+)"/g) || [])].map((m) => m[1])).size === 3);
  check("scope", "settings has exactly three tabs (AI 服务 / 数据 / 关于)", (t.settings.match(/id: "(ai|data|about)", label:/g) || []).length === 3 && t.settings.includes('label: "AI 服务"') && t.settings.includes('label: "数据"') && t.settings.includes('label: "关于"'));
}

/* ------------------------------------------------------------------ */
/* 3. library — clean, spacious, minimal                                    */
/* ------------------------------------------------------------------ */

{
  const s = t.library;
  check("library", "root data-view=library", s.includes('data-view="library"'));
  check("library", "heading 文献库", s.includes('id="library-heading"') && s.includes("文献库"));
  check("library", "count line does not leak SHA/text-layer jargon", s.includes("共 {documents.length} 篇") && s.includes("仅保存在本机"));
  check("library", "no sha256 / textLayer / metadata jargon rendered", !/sha256|textLayer|text-layer|metadataOrigin|storedPath|文本层|元数据/i.test(s));
  check("library", "primary import button present (导入 PDF)", s.includes('id="library-import-button"') && s.includes("导入 PDF") && s.includes('Icon name="upload"'));
  check("library", "file input has id, accept, aria-label, change handler", s.includes('id="library-file-input"') && s.includes('accept=".pdf,application/pdf"') && s.includes('aria-label="选择 PDF 文件"') && s.includes("handleInputChange"));
  check("library", "hidden input opens via openPicker", s.includes("inputRef.current") && s.includes("input.click()"));
  check("library", "empty state title exact", s.includes("导入一篇 PDF，开始阅读"));
  check("library", "empty state has 选择 PDF button", s.includes('id="library-empty-import"') && s.includes("选择 PDF"));
  check("library", "empty drop hint", s.includes("也可以把 PDF 拖到这里"));
  check("library", "drag and drop handlers present", s.includes("onDragOver={handleDragOver}") && s.includes("onDragLeave={handleDragLeave}") && s.includes("onDrop={handleDrop}") && s.includes("v5-drop-overlay"));
  check("library", "drop overlay has 松开即可导入 PDF", s.includes("松开即可导入 PDF"));
  check("library", "search field present", s.includes('id="library-search"') && s.includes('type="search"') && s.includes('placeholder="搜索标题或文件名"') && s.includes('aria-label="搜索文献"'));
  check("library", "search filters title / sourceFilename", s.includes("doc.title") && s.includes("doc.sourceFilename") && s.includes(".toLowerCase().includes(needle)"));
  check("library", "sort options 最近阅读 / 按标题", s.includes('<option value="recent">最近阅读</option>') && s.includes('<option value="title">按标题</option>') && s.includes('id="library-sort"'));
  check("library", "sort compares title with zh-CN locale and recency timestamps", s.includes('localeCompare') && s.includes("lastOpenedAt") && s.includes("createdAt"));
  check("library", "document rows are buttons with data-document-id", s.includes("v5-doc-row") && s.includes("data-document-id={doc.id}"));
  check("library", "doc meta is N 页 + optional year/date only", s.includes("`${doc.pageCount} 页`") && !/authorsJson|venue|doi/.test(s));
  check("library", "row click calls onOpenDocument", s.includes("onOpenDocument(doc)"));
  check("library", "no duplicate gear/topbar in the library page (settings entry is in the shared rail)", !s.includes("library-settings-button") && !s.includes('name="settings"') && !s.includes("v5-topbar") && !s.includes('aria-label="设置"'));
  check("library", "AI hint only when providerConfigured === false", s.includes("providerConfigured === false") && s.includes('id="library-ai-hint"') && s.includes("配置 AI 服务"));
  check("library", "AI hint opens AI settings", s.includes('onOpenSettings("ai")'));
  check("library", "error state has retry", s.includes('id="library-error"') && s.includes("onRetry"));
  check("library", "import progress notice", s.includes("正在导入并解析 PDF…") && s.includes("v5-spinner"));
  check("library", "no onboarding banner/multi-tile welcome", !/onboarding|onboarding-card|v4-onboarding/i.test(s));
  check("library", "no giant instruction copy blocks", !/import-panel|import-instructions|library-card|metadata-grid|diagnostic/i.test(s));
  check("library", "search empty state exists", s.includes("没有找到匹配") && s.includes("清除搜索"));
}

/* ------------------------------------------------------------------ */
/* 4. settings — AI / data / about only, minimal Chinese                  */
/* ------------------------------------------------------------------ */

{
  const s = t.settings;
  check("settings", "root data-view=settings", s.includes('data-view="settings"'));
  check("settings", "settings heading lives in the main column (no own topbar/back button)", s.includes('className="v5-settings-head"') && s.includes('id="settings-heading"') && s.includes("v5-settings-title") && s.includes("设置") && !s.includes('id="settings-back"') && !s.includes("v5-topbar"));
  check("settings", "tablist with three tabs and tab semantics", s.includes('role="tablist"') && (s.match(/role="tab"/g) || []).length === 1 && s.includes("aria-selected={selected}") && s.includes("aria-controls={`settings-panel-${item.id}`}"));
  check("settings", "tabpanel + keyboard roving", s.includes('role="tabpanel"') && s.includes("ArrowRight") && s.includes('event.key === "Home"'));
  check("settings", "AI: fields use expected ids and types", s.includes('id="ai-base-url"') && s.includes('id="ai-model"') && s.includes('id="ai-api-key"') && s.includes('type="password"'));
  check("settings", "AI: defaults are DeepSeek URL + deepseek-chat", s.includes('useState("https://api.deepseek.com")') && s.includes('useState("deepseek-chat")') && s.includes('placeholder="https://api.deepseek.com"'));
  check("settings", "AI: secret placeholder depends on existing key", s.includes('existing?.keyRef ? "已保存，留空则不修改" : "粘贴你的 API 密钥"'));
  check("settings", "AI: key help is 密钥只保存在这台电脑", s.includes("密钥只保存在这台电脑。"));
  check("settings", "AI: buttons 保存 / 测试连接", s.includes('id="ai-save"') && s.includes('id="ai-test"') && s.includes("保存") && s.includes("测试连接"));
  check("settings", "AI: initializes from list_providers chat row", s.includes('invoke<ProviderRow[]>("list_providers")') && s.includes('row.role === "chat"'));
  check("settings", "AI: save keeps existing keyRef/role (chat_main only for fresh install)", s.includes('keyRef: existing?.keyRef || "chat_main"') && s.includes('role: "chat"') && s.includes('label: existing?.label || "对话模型"'));
  check("settings", "AI: save with save_provider_config_with_secret (secret null when empty)", s.includes('invoke("save_provider_config_with_secret"') && s.includes("secret: newSecret ? newSecret : null"));
  check("settings", "AI: test uses provider_test role chat", s.includes('invoke<ProviderTestResult>("provider_test", { role: "chat" })'));
  check("settings", "AI: Chinese status messages (已保存 / 已连接)", s.includes("已连接：AI 服务可用") && s.includes("已保存。"));
  check("settings", "AI: no embedding / FTS / vector rows", !/embedding|Embedding|FTS|vector|向量|维度|Embedding 模型|检索/i.test(s));
  check("settings", "AI: no key_ref / capability jargon in visible strings", !/key_ref|keyRef=|capabilit|phase1_capabilities/i.test(s));
  check("settings", "data: preview + export flow", s.includes('invoke<ExportPreview>("export_preview_cmd")') && s.includes('invoke<ExportResult>("export_profile_cmd"') && s.includes("acknowledged: true"));
  check("settings", "data: export modes full/light", s.includes('id="data-export-mode"') && s.includes("完整备份（含 PDF 原文）") && s.includes("仅阅读记录（不含 PDF）"));
  check("settings", "data: export ack checkbox text", s.includes('id="data-export-ack"') && s.includes("我了解：备份包含本地 PDF 原文与阅读记录，不包含 API 密钥。"));
  check("settings", "data: export button disabled until ack", s.includes('id="data-export"') && s.includes("disabled={!ack || exportBusy}"));
  check("settings", "data: danger actions present with ids", s.includes('id="data-clear-workspace"') && s.includes('id="data-wipe-all"') && s.includes('id="data-danger-input"') && s.includes('id="data-danger-confirm"') && s.includes('id="data-danger-cancel"'));
  check("settings", "data: confirmation phrase for both scopes", s.includes('"彻底清空"') && s.includes('"确认清空"') && s.includes("confirmText.trim() === expected"));
  check("settings", "data: clear_workspace_cmd and wipe_all_cmd calls", s.includes('invoke("clear_workspace_cmd", { confirmed: true })') && s.includes('invoke("wipe_all_cmd", { confirmed: true })'));
  check("settings", "data: no restore / per-document / provider delete remnants in visible UI", !/restore_profile|delete_document|delete_provider|恢复备份/.test(s));
  check("settings", "about: minimal title, tagline, version, privacy line", s.includes("本地文献阅读与写作学习工具") && s.includes('id="settings-heading"') && s.includes("版本") && s.includes("文献、笔记与阅读记录只保存在这台电脑") && s.includes("仅供学习参考"));
  check("settings", "about: no diagnostics/dev blocks", !/诊断|迁移|Schema|schema|applied_migrations|data_dir|db_file/i.test(s));
}

/* ------------------------------------------------------------------ */
/* 5. reader — document only + coach flow                                 */
/* ------------------------------------------------------------------ */

{
  const s = t.reader;
  check("reader", "root data-view=reader", s.includes('data-view="reader"'));
  check("reader", "imports only pdfjs/anchor/icon/types — no session/parse/argument UI", !/SessionPanel|ReadingParsePanel|ArgumentTrio|PostreadPanel|TranslationPanel/.test(s));
  check("reader", "no right-hand dock / assistant / tabs in reader", !/v5-dock|v5-assistant|v4-dock|v4-assistant|session-panel|reader-tabs-wrap|role="tablist"/.test(s));
  check("reader", "top bar: back icon with 返回文献库", s.includes('id="reader-back"') && s.includes('aria-label="返回文献库"') && s.includes("onBack"));
  check("reader", "top bar: title heading", s.includes('id="reader-heading"') && s.includes("v5-reader-title"));
  check("reader", "zoom controls: − / value / + / fit-width", ["reader-zoom-out", "reader-zoom-value", "reader-zoom-in", "reader-zoom-fit"].every((id) => s.includes(`id="${id}"`)));
  check("reader", "zoom aria labels in Chinese (缩小/放大/适应宽度)", s.includes('aria-label="缩小"') && s.includes('aria-label="放大"') && s.includes('aria-label="适应宽度"'));
  check("reader", "fit-width never magnifies past 100%", s.includes("Math.min(1, Math.max(0.4, Math.floor((available / baseWidth) * 100) / 100))"));
  check("reader", "resize re-fits when auto-fit is on", s.includes('window.addEventListener("resize", handleResize)') && s.includes("fitToWidth()"));
  check("reader", "pdf.js rendering preserved (canvas + TextLayer)", s.includes("page.render({") && s.includes("new TextLayer(") && s.includes("page.getTextContent({ disableNormalization: true })"));
  const handleStart = s.indexOf("async function handleSelection()");
  const saveStart = s.indexOf("async function saveHighlight()");
  const handleSlice = handleStart >= 0 && saveStart > handleStart ? s.slice(handleStart, saveStart) : "";
  const saveSlice = saveStart >= 0 ? s.slice(saveStart, s.indexOf("const wordsReady", saveStart)) : "";
  check(
    "reader",
    "selecting text only opens the coach — handleSelection never saves, draws or updates the count",
    handleSlice.length > 100 && ["save_anchor", "drawAnchors(", "setStatus(", "activeAnchorRef"].every((needle) => !handleSlice.includes(needle)) && !/anchorsRef\.current\s*=/.test(handleSlice),
    handleSlice.slice(0, 200),
  );
  check(
    "reader",
    "handleSelection captures anchor geometry and stages an optional pending highlight",
    handleSlice.includes("captureAnchorFromSelection(") && handleSlice.includes("pendingAnchorRef.current = { key, anchor }") && handleSlice.includes('highlight: existing ? "saved" : "idle"') && handleSlice.includes('highlight: "unavailable"') && handleSlice.includes("startCoach(text, neighbor);"),
  );
  check(
    "reader",
    "optional highlighter saves via save_anchor only on an explicit click",
    saveSlice.length > 100 && saveSlice.includes('invoke<AnchorRecord>("save_anchor"') && saveSlice.includes('if (!coach || coach.highlight !== "idle"') && saveSlice.includes("anchorsRef.current = [...anchorsRef.current, saved]") && saveSlice.includes("drawAnchors()") && saveSlice.includes("处高亮") && saveSlice.includes('highlight: "saved"') && saveSlice.includes('highlight: "unavailable"'),
  );
  check("reader", "highlight dedupe reuses page_index + quote_hash (capture + save)", (s.match(/quote_hash === anchor\.quote_hash/g) || []).length >= 2 && saveSlice.includes("sameAnchor"));
  check(
    "reader",
    "coach header: optional highlighter button before the close button",
    s.includes('id="coach-highlight"') && s.indexOf('id="coach-highlight"') < s.indexOf('id="coach-close"') && s.includes('aria-label="高亮这句"') && s.includes('<Icon name="highlighter"') && s.includes("aria-pressed={highlightSaved}") && s.includes("data-highlight-state={highlightState}") && s.includes("disabled={highlightDisabled}") && s.includes("onClick={() => void saveHighlight()}") && s.includes("v5-coach-highlight-note") && s.includes("已高亮"),
  );
  check(
    "reader",
    "highlight state machine: capturing → idle/saved/unavailable, saving on click",
    s.includes('type HighlightStatus = "capturing" | "idle" | "saving" | "saved" | "unavailable";') && s.includes("highlight: HighlightStatus;") && s.includes('highlight: "capturing"') && s.includes('highlight: "saving"'),
  );
  check("reader", "history highlights still load via list_anchors and draw", s.includes('invoke<AnchorRecord[]>("list_anchors"') && s.includes("anchorsRef.current = Array.isArray(loadedAnchors)") && s.includes("drawAnchors()"));
  check("reader", "drag selection handled on mouseup", s.includes("onMouseUp={() => void handleSelection()}") && s.includes("function handleSelection()"));
  check("reader", "selection cleared only after capture attempt (finally)", /finally\s*\{\s*window\.getSelection\(\)\?\.removeAllRanges\(\);\s*\}/.test(s));
  check("reader", "reader region aria-label PDF 正文", s.includes('aria-label="PDF 正文"') && s.includes('role="region"'));
  check("reader", "reader has no old dev diagnostics/geometry", !/runGeometryGate|P1-05|几何校验|diagnostic-details|save_p1_05_evidence|geometry-toolbar/i.test(s));
  check("reader", "reader has no old highlight/parse tabs", !/原文与高亮|精读脚手架|读后与自检|翻译（默认关闭）/.test(s));
  check("reader", "coach command called for both stages", (s.match(/"coach_selection_cmd"/g) || []).length === 2 && s.includes('stage: "words"') && s.includes('stage: "sentence"'));
  check("reader", "coach request contract keys", s.includes("requestId: newCoachRequestId()") && s.includes("selectionText: text") && s.includes("documentId: doc.id") && s.includes("neighborContext: neighbor"));
  check("reader", "requestId prefix coach-", s.includes("`coach-${"));
  check("reader", "coach overlay is a bottom sheet (fixed, no right column)", s.includes('id="coach-card"') && s.includes("v5-coach") && !/v4-assistant/.test(s));
  check("reader", "words loading text exact", s.includes("正在理解你划的内容…"));
  check("reader", "sentence loading text exact", s.includes("正在解析整句…"));
  check("reader", "empty-words text exact", s.includes("没有发现特别难的词，可以直接看整句解析"));
  check("reader", "words rendered as term + meaning list", s.includes('id="coach-words"') && s.includes("v5-word-term") && s.includes("v5-word-meaning") && s.includes("data-testid=\"coach-word\""));
  check("reader", "sentence sections 句意 / 句式结构 / 写作解析", s.includes(">句意<") && s.includes(">句式结构<") && s.includes(">写作解析<") && s.includes('data-coach-section="meaning"') && s.includes('data-coach-section="structure"') && s.includes('data-coach-section="writing"'));
  check("reader", "primary button labels: 还不理解？看整句解析 / 看这句话的解析", s.includes("还不理解？看整句解析") && s.includes("看这句话的解析") && s.includes("正在解析整句…") && s.includes('id="coach-sentence-button"'));
  check("reader", "words stay visible while sentence loads", s.includes('sentenceStatus === "loading"') && s.includes('wordsReady ?'));
  check("reader", "errors expose backend message + retry", s.includes('id="coach-error"') && s.includes('id="coach-retry"') && s.includes('id="coach-sentence-error"') && s.includes('id="coach-sentence-retry"') && s.includes("response?.error?.message"));
  check("reader", "missing command fallback message", s.includes("AI 讲解服务还没有就绪，请稍后再试。"));
  check("reader", "Esc dismisses coach", s.includes('event.key === "Escape"') && s.includes("dismissCoach()"));
  check("reader", "close buttons have 关闭讲解 aria-label", s.includes('id="coach-close"') && s.includes('aria-label="关闭讲解"'));
  check("reader", "selection trimmed; >2000 chars shows exact message and no call", s.includes("MAX_SELECTION_CHARS = 2000") && s.includes("text.length > MAX_SELECTION_CHARS") && s.includes("选中的内容有点长，请选一句或一小段。") && s.includes('id="coach-too-long"'));
  check("reader", "per-document coach cache for words and sentence", s.includes("coachCacheRef") && s.includes("entry.words = { words }") && s.includes("entry.sentence = sentence") && s.includes("cached?.words") && s.includes("cached?.sentence"));
  check("reader", "new selection replaces coach state", s.includes("setCoach({") && s.includes("++coachReqRef.current"));
  check("reader", "stale responses ignored by token", (s.match(/token !== coachReqRef\.current/g) || []).length >= 4);
  check("reader", "loading state has subtle dots animation class", s.includes("v5-dots"));
  check("reader", "no raw English field names rendered as labels", !/>\s*(words|sentence|structure|writing|meaning|neighborContext|requestId)\s*</.test(s));
  check("reader", "no raw JSON / <pre> dumps", !/JSON\.stringify|<pre/.test(s));
  check("reader", "no raw reference ids/citations/grounding in reader", !/reference_id|referenceId|grounding|citation|allowedReferenceIds/i.test(s));
  check("reader", "reader retry state preserved for PDF load errors", s.includes('id="reader-retry"') && s.includes("文档没能打开"));
  check("reader", "no external URL or fetch in reader", !/fetch\(|XMLHttpRequest|https?:\/\//i.test(s));
}

/* ------------------------------------------------------------------ */
/* 6. global discipline — Chinese UI, no network, no raw dumps          */
/* ------------------------------------------------------------------ */

{
  const sources = { app: t.app, library: t.library, settings: t.settings, reader: t.reader };
  for (const [name, s] of Object.entries(sources)) {
    check("discipline", `${name}: no fetch/XHR/websocket`, !/\bfetch\s*\(|XMLHttpRequest|new WebSocket/.test(s));
    check("discipline", `${name}: no dangerouslySetInnerHTML / eval`, !/dangerouslySetInnerHTML|\beval\s*\(/.test(s));
    check("discipline", `${name}: no console.log left`, !/console\.(log|warn|error)/.test(s));
  }
  const badLabels = [
    "Claim", "Evidence", "Reasoning", "Embedding", "embedding", "FTS", "key_ref", "pattern_variants", "reference_id",
    "grounding", "citations", "知识库", "参考库", "阅读会话", "论证三栏", "读后与自检", "精读脚手架", "原文与高亮",
    "检索与策展", "本地优先", "FTS-only", "P1-04", "P4 READING", "promote_favorite", "session", "argument", "postread", "translation",
  ];
  for (const label of badLabels) {
    const hit = Object.entries(sources).find(([, s]) => s.includes(label));
    check("discipline", `visible English/old label removed: ${label}`, !hit, hit ? hit[0] : "");
  }
  // JSX text heuristic: only allow PDF / AI / API / HTTP(S) / URL / Esc and version-ish tokens.
  const allow = /\b(PDF|AI|API|HTTP|HTTPS|URL|Esc|v5|DeepSeek|English)\b/g;
  const englishChunks = [];
  for (const [name, s] of Object.entries(sources)) {
    const re = />([^<>{}]*[A-Za-z\u4e00-\u9fff][^<>{}]*)</g;
    let m;
    while ((m = re.exec(s))) {
      const chunk = m[1].replace(/\s+/g, " ").trim();
      if (!chunk) continue;
      // Only inspect natural-language chunks that contain Chinese; source code
      // between arrow functions ("=>") also matches the ">...<" shape.
      if (!/[\u4e00-\u9fff]/.test(chunk)) continue;
      if (/[;=()[\]]|=>/.test(chunk)) continue;
      const stripped = chunk.replace(allow, "").replace(/[\s\d\p{P}\p{S}]+/gu, "");
      if (/[A-Za-z]{2,}/.test(stripped)) englishChunks.push(`${name}: ${chunk} → ${stripped}`);
    }
  }
  check("discipline", "visible JSX text has no stray English (allow PDF/AI/API/Esc)", englishChunks.length === 0, englishChunks.slice(0, 12).join(" | "));
  check("discipline", "only allowed external URL is the default DeepSeek API base", (allTsx.match(/https?:\/\/[^\s"'`]+/g) || []).every((u) => u.startsWith("https://api.deepseek.com")));
  check("discipline", "no stale onboarding storage key", !allTsx.includes("rr.v03.onboarding.done"));
  check("discipline", "no references to old knowledge / session UI from App or v05", !/KnowledgeBaseView|KnowledgeBrowseView|SessionPanel|ReadingParsePanel/.test(t.app + allTsx));
  const invokeNames = new Set();
  for (const s of Object.values(sources)) {
    for (const m of s.matchAll(/invoke(?:<[^(\n]*?>)?\(\s*"([a-z0-9_]+)"/g)) invokeNames.add(m[1]);
  }
  const expectedInvokes = [
    "app_status", "clear_workspace_cmd", "coach_selection_cmd", "export_preview_cmd", "export_profile_cmd",
    "import_pdf", "list_anchors", "list_documents", "list_providers", "phase1_capabilities", "provider_test",
    "read_document_pdf", "save_anchor", "save_document_blocks", "save_provider_config_with_secret", "wipe_all_cmd",
  ].sort();
  const gotInvokes = [...invokeNames].sort();
  check("discipline", "invoke surface is exactly the approved 16 commands", JSON.stringify(gotInvokes) === JSON.stringify(expectedInvokes), gotInvokes.join(","));
}

/* ------------------------------------------------------------------ */
/* 7. styles — full v0.5 system, no external fonts, responsive           */
/* ------------------------------------------------------------------ */

{
  const c = t.css;
  check("css", "styles-v05.css exists and is substantial", c.length > 20000, `${c.length} chars`);
  check("css", "v5 palette tokens defined", ["--v5-bg", "--v5-paper", "--v5-ink", "--v5-accent", "--v5-line", "--v5-danger"].every((v) => c.includes(v)));
  check("css", "warm paper body override", /body\s*\{[^}]*background:\s*var\(--v5-bg\)/.test(c));
  check("css", "library/empty/doc-row/search styles", [".v5-library-empty", ".v5-doc-row", ".v5-search", ".v5-drop-overlay"].every((x) => c.includes(x)));
  check("css", "settings card/tab/danger styles", [".v5-settings-tabs", ".v5-card", ".v5-danger-block", ".v5-about-hero"].every((x) => c.includes(x)));
  check("css", "reader topbar/zoom/scroll/pdf styles", [".v5-reader-topbar", ".v5-zoom", ".v5-reader-scroll", ".v5-pdf-viewer.pdf-viewer"].every((x) => c.includes(x)));
  check("css", "coach bottom sheet styles + rise/dots animations", c.includes(".v5-coach") && c.includes("@keyframes v5-rise") && c.includes("@keyframes v5-dot"));
  check("css", "app shell + 64px rail styles (active, disabled, brand, foot)", [".v5-app", ".v5-app-main", ".v5-rail", ".v5-rail-brand-mark", ".v5-rail-item.is-active", ".v5-rail-item:disabled", ".v5-rail-label", ".v5-rail-foot"].every((x) => c.includes(x)) && /\.v5-rail\s*\{[^}]*width:\s*64px/.test(c));
  check("css", "settings heading styles for the in-main title", c.includes(".v5-settings-head") && c.includes(".v5-settings-title"));
  check("css", "optional highlighter styles (pressed, quiet disabled, note)", ['.v5-coach-actions', '.v5-coach-highlight[aria-pressed="true"]', '.v5-coach-highlight-note', '.v5-coach-highlight[data-highlight-state="unavailable"]:disabled'].every((x) => c.includes(x)));
  check("css", "responsive rules for narrow windows", c.includes("@media (max-width: 860px)") && c.includes("@media (max-width: 640px)") && c.includes("@media (max-height: 640px)"));
  check("css", "reduced-motion support", c.includes("prefers-reduced-motion: reduce"));
  check("css", "focus-visible styling", c.includes(":focus-visible"));
  check("css", "reader scroll suppresses mouse-focus outline but keeps button rings", /\.v5-reader-scroll:focus-visible\s*\{[^}]*outline:\s*none/.test(c) && /\.v5-root :where\(button[^)]*\):focus-visible\s*\{[^}]*outline:\s*2px solid/.test(c));
  check("css", "no @import or external URL in styles-v05", !/@import|url\(\s*["']?https?:/i.test(c));
  check("css", "no external font-family URL usage", !/@font-face/i.test(c));
  check("css", "balanced braces", (c.match(/{/g) || []).length === (c.match(/}/g) || []).length, `${(c.match(/{/g) || []).length}/${(c.match(/}/g) || []).length}`);
  check("css", "text sizes not tiny (base 15px, reader footer >= 0.7rem)", c.includes("font-size: 15px") && /v5-reader-foot\s*\{[^}]*font-size:\s*0\.73rem/.test(c));
  check("css", "no fixed pixel widths that force horizontal overflow", !/width:\s*(1[0-9]{3}|[2-9][0-9]{2})px/.test(c.replace(/max-width:\s*\d+px/g, "")));
}

/* ------------------------------------------------------------------ */
/* 8. build artifacts                                                    */
/* ------------------------------------------------------------------ */

{
  const distIndex = read("dist/index.html");
  check("dist", "dist/index.html exists and references hashed assets", /assets\/index-[A-Za-z0-9_-]+\.js/.test(distIndex) && /assets\/index-[A-Za-z0-9_-]+\.css/.test(distIndex));
  let assets = [];
  try {
    assets = fs.readdirSync(path.join(appRoot, "dist/assets"));
  } catch {
    assets = [];
  }
  const jsName = assets.find((n) => /^index-.*\.js$/.test(n));
  const cssName = assets.find((n) => /^index-.*\.css$/.test(n));
  const js = jsName ? read(`dist/assets/${jsName}`) : "";
  const css = cssName ? read(`dist/assets/${cssName}`) : "";
  check("dist", "bundle contains coach_selection_cmd", js.includes("coach_selection_cmd"));
  check("dist", "bundle contains new v5 strings (划词讲解)", js.includes("划词讲解"));
  check("dist", "bundle includes the rail and optional highlighter strings", css.includes(".v5-rail") && css.includes(".v5-coach-highlight") && js.includes("高亮这句"));
  check("dist", "bundle no longer contains old reading/session UI", !js.includes("run_reading_parse_cmd") && !js.includes("save_paragraph_label_cmd") && !js.includes("evaluate_trigger_cmd"));
  check("dist", "built css contains v5 tokens + coach sheet", css.includes("--v5-bg") && css.includes(".v5-coach") && css.includes(".v5-library-empty"));
  check("dist", "bundle references pdf.worker asset", /pdf\.worker/.test(js) || assets.some((n) => n.startsWith("pdf.worker")));
  check("dist", "no source maps shipped", !assets.some((n) => n.endsWith(".map")));
}

/* ------------------------------------------------------------------ */
/* report                                                                */
/* ------------------------------------------------------------------ */

const passed = rows.filter((r) => r.ok).length;
const failed = rows.filter((r) => !r.ok);
const groups = [...new Set(rows.map((r) => r.group))];
const summary = { suite: "v05-ui-static-audit", generatedAt: new Date().toISOString(), total: rows.length, passed, failed: failed.length, groups: Object.fromEntries(groups.map((g) => [g, rows.filter((r) => r.group === g).length])) };

for (const group of groups) {
  console.log(`\n## ${group}`);
  for (const row of rows.filter((r) => r.group === group)) {
    console.log(`  ${row.ok ? "PASS" : "FAIL"}  ${row.name}${row.ok ? "" : `  ::  ${row.detail}`}`);
  }
}
console.log(`\n${summary.total} checks, ${passed} passed, ${failed.length} failed.`);
if (failed.length === 0) console.log("RESULT: PASS");
else console.log(`RESULT: FAIL (${failed.length})`);

if (jsonPath) {
  const out = path.isAbsolute(jsonPath) ? jsonPath : path.resolve(process.cwd(), jsonPath);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ ...summary, checks: rows }, null, 2) + "\n", "utf8");
  console.log(`json: ${out}`);
}
process.exit(failed.length === 0 ? 0 : 1);
