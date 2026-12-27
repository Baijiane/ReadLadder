#!/usr/bin/env node
/**
 * v0.4 UI redesign — static audit.
 *
 * Read-only: inspects app/src sources, package.json, index.html and dist output.
 * No network, no browser, no process spawning. Exits 0 when every assertion
 * passes, 1 otherwise. Optional: --json <path> writes the full machine report.
 *
 * Usage:
 *   node scripts/v04-ui-static-audit.mjs
 *   node scripts/v04-ui-static-audit.mjs --json docs/evidence/v0.4-ui-redesign/ui/static-audit.json
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const jsonArg = argv.indexOf("--json");
const jsonOut = jsonArg >= 0 ? argv[jsonArg + 1] : null;

const checks = [];
const check = (id, ok, detail = "") =>
  checks.push({ id, group: id.split(".")[0], ok: Boolean(ok), detail: ok ? "" : String(detail || "assertion failed") });
const has = (id, src, needle) => check(id, src.includes(needle), `missing ${JSON.stringify(needle)}`);
const lacks = (id, src, needle) => check(id, !src.includes(needle), `unexpected ${JSON.stringify(needle)}`);
const rx = (id, src, regex, label = String(regex)) => check(id, regex.test(src), `pattern not found: ${label}`);
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => existsSync(path.join(ROOT, rel));

/* ------------------------------------------------------------------ files */
const REQUIRED = [
  "src/App.tsx",
  "src/Reader.tsx",
  "src/ReadingParsePanel.tsx",
  "src/ArgumentTrio.tsx",
  "src/Phase2Panels.tsx",
  "src/DataManagementPanel.tsx",
  "src/SessionPanel.tsx",
  "src/PostreadPanel.tsx",
  "src/TranslationPanel.tsx",
  "src/styles.css",
  "src/styles-v04.css",
  "src/main.tsx",
  "src/ui/Icon.tsx",
  "src/ui/WorkbenchShell.tsx",
  "src/ui/LibraryView.tsx",
  "src/ui/Onboarding.tsx",
  "src/ui/InfoViews.tsx",
  "src/ui/KnowledgeBrowseView.tsx",
  "src/ui/KnowledgeBaseView.tsx",
  "scripts/v04-ui-visual-probe.mjs",
];
check(
  "files.required",
  REQUIRED.every(exists),
  `missing: ${REQUIRED.filter((rel) => !exists(rel)).join(", ")}`,
);
// Make sure dist output was produced by a real build (not hand-created).
const distDir = path.join(ROOT, "dist");
const distAssets = exists("dist/assets") ? readdirSync(path.join(distDir, "assets")) : [];
check(
  "files.dist",
  exists("dist/index.html") &&
    distAssets.some((name) => name.endsWith(".css")) &&
    distAssets.some((name) => name.endsWith(".js")) &&
    statSync(path.join(distDir, "index.html")).size > 200,
  "dist/index.html or dist/assets/*.css|js missing — run npm run build",
);

const app = read("src/App.tsx");
const reader = read("src/Reader.tsx");
const rpp = read("src/ReadingParsePanel.tsx");
const trio = read("src/ArgumentTrio.tsx");
const p2 = read("src/Phase2Panels.tsx");
const dm = read("src/DataManagementPanel.tsx");
const session = read("src/SessionPanel.tsx");
const postread = read("src/PostreadPanel.tsx");
const translation = read("src/TranslationPanel.tsx");
const main = read("src/main.tsx");
const icon = read("src/ui/Icon.tsx");
const shell = read("src/ui/WorkbenchShell.tsx");
const lib = read("src/ui/LibraryView.tsx");
const ob = read("src/ui/Onboarding.tsx");
const info = read("src/ui/InfoViews.tsx");
const kb = read("src/ui/KnowledgeBrowseView.tsx");
const kbadm = read("src/ui/KnowledgeBaseView.tsx");
const css = read("src/styles-v04.css");
const cssOld = read("src/styles.css");
const pkg = JSON.parse(read("package.json"));
const indexHtml = read("index.html");

const UISrc = { app, reader, rpp, trio, p2, dm, session, postread, translation, icon, shell, lib, ob, info, kb, kbadm, main };

function invokes(src) {
  const out = new Set();
  const re = /invoke\s*(?:<[\s\S]*?>)?\s*\(\s*["'`]([A-Za-z0-9_]+)["'`]/g;
  let m;
  while ((m = re.exec(src))) out.add(m[1]);
  return [...out].sort();
}
function sameSet(actual, expected) {
  const a = [...actual].sort();
  const e = [...expected].sort();
  return a.length === e.length && a.every((v, i) => v === e[i]);
}
function invokeCheck(id, src, expected) {
  const actual = invokes(src);
  check(id, sameSet(actual, expected), `expected [${expected.join(", ")}] got [${actual.join(", ")}]`);
}

/* ---------------------------------------------------------------- main/cfg */
const mainCssOld = main.indexOf("styles.css");
const mainCssNew = main.indexOf("styles-v04.css");
check(
  "files.main-css",
  mainCssOld >= 0 && mainCssNew > mainCssOld,
  "main.tsx must import styles.css and then styles-v04.css",
);
check(
  "files.main-css-is-import",
  /import\s+["']\.\/styles\.css["']/.test(main) && /import\s+["']\.\/styles-v04\.css["']/.test(main),
  "expected side-effect imports in main.tsx",
);
check(
  "files.no-external-assets",
  !/@import\s+url|fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr|cdnjs\.cloudflare|unpkg\.com|http:\/\/|https:\/\/[^\s"']+\.(?:css|js|woff2?)/i.test(
    css + "\n" + indexHtml + "\n" + main,
  ),
  "external fonts/CDN references found in CSS/index/main",
);
check(
  "files.index-lang-title",
  indexHtml.includes('lang="zh-CN"') && indexHtml.includes("<title>研读 · 本地阅读工作台</title>"),
  "index.html lang or title not the v0.4 values",
);
const depNames = Object.keys(pkg.dependencies || {}).sort();
check(
  "files.deps-unchanged",
  JSON.stringify(depNames) === JSON.stringify(["@tauri-apps/api", "pdfjs-dist", "react", "react-dom"]),
  `unexpected dependencies: ${depNames.join(", ")}`,
);
const devNames = Object.keys(pkg.devDependencies || {}).sort();
check(
  "files.dev-deps-unchanged",
  JSON.stringify(devNames) ===
    JSON.stringify(["@tauri-apps/cli", "@types/react", "@types/react-dom", "@vitejs/plugin-react", "typescript", "vite"]),
  `unexpected devDependencies: ${devNames.join(", ")}`,
);
check(
  "files.no-icon-or-font-packages",
  !/lucide|react-icons|fontawesome|fortawesome|heroicons|material-icons|ionicons/i.test(
    JSON.stringify(pkg.dependencies || {}) + JSON.stringify(pkg.devDependencies || {}),
  ),
  "icon or font package added — icon set must stay inline SVG",
);
check(
  "files.build-script",
  pkg.scripts && pkg.scripts.build === "tsc --noEmit && vite build",
  `build script: ${pkg.scripts && pkg.scripts.build}`,
);
check("files.icon-inline-svg", icon.includes("<svg") && icon.includes("aria-hidden") && !icon.includes("<use"), "Icon.tsx is not an inline SVG set");
const iconNames = [...icon.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
check(
  "files.icon-set",
  ["books", "book-open", "book-marked", "search", "settings", "upload", "key", "hard-drive", "info", "sparkles", "highlighter", "panel-right"].every(
    (name) => iconNames.includes(name),
  ),
  "required icon names missing from Icon.tsx",
);

/* -------------------------------------------------------------------- shell */
check(
  "shell.primary-view",
  /export type PrimaryView\s*=\s*"library"\s*\|\s*"reader"\s*\|\s*"knowledge"\s*\|\s*"references"\s*\|\s*"settings"/.test(shell),
  "PrimaryView must list all five views",
);
const navStart = shell.indexOf("const NAV");
const navEnd = shell.indexOf("];", navStart);
const navSrc = navStart >= 0 ? shell.slice(navStart, navEnd) : "";
const navOrder = ["library", "reader", "knowledge", "references", "settings"].map((v) => navSrc.indexOf(`view: "${v}"`));
check(
  "shell.nav-order",
  navOrder.every((n, i) => n >= 0 && (i === 0 || n > navOrder[i - 1])),
  `NAV order wrong: ${JSON.stringify(navOrder)}`,
);
check(
  "shell.nav-labels",
  ["文献库", "阅读", "知识库", "参考与检索", "设置"].every((label) => navSrc.includes(`label: "${label}"`)),
  "NAV labels missing",
);
check(
  "shell.nav-icons",
  ['icon: "books"', 'icon: "book-open"', 'icon: "book-marked"', 'icon: "search"', 'icon: "settings"'].every((s) =>
    navSrc.includes(s),
  ),
  "NAV icons missing",
);
const railSrc = shell.slice(shell.indexOf("v4-rail-nav"), shell.indexOf("</nav>", shell.indexOf("v4-rail-nav")));
check("shell.rail-aria-label", /<nav aria-label="主导航" className="v4-rail-nav">/.test(shell), "nav rail aria-label missing");
check(
  "shell.rail-item-a11y",
  railSrc.includes("aria-current={active ? \"page\" : undefined}") &&
    railSrc.includes("aria-label={item.label}") &&
    railSrc.includes("title={item.label}") &&
    railSrc.includes("data-nav={item.view}"),
  "rail buttons need aria-current, aria-label, title and data-nav",
);
check(
  "shell.no-legacy-nav",
  !/nav-children|nav-primary|primary-nav|topbar-crumbs/.test(shell),
  "legacy v0.3 navigation markup still present",
);
check(
  "shell.no-status-pills",
  !/topbar-status|status-pill|FTS-only 受限版|翻译默认关闭|本地数据 · 默认不出网/.test(shell),
  "v0.3 status pills still present in shell",
);
check(
  "shell.local-badge",
  shell.includes("本地优先") && shell.includes('title="数据保存在本机，默认不联网"') && shell.includes("v4-local-badge"),
  "local-first badge missing",
);
check(
  "shell.brand",
  shell.includes('aria-label="研读 · 返回文献库"') &&
    shell.includes("本地阅读工作台") &&
    shell.includes("v4-brand-mark") &&
    shell.includes("Icon name=\"book-open\""),
  "brand block missing",
);
check(
  "shell.skip-link",
  shell.includes("v4-skip-link") && shell.includes('href="#main-content"') && shell.includes('id="main-content"'),
  "skip link / main landmark missing",
);
check(
  "shell.tabs-a11y",
  shell.includes('role="tablist"') &&
    shell.includes('role="tab"') &&
    shell.includes("aria-controls={`${idPrefix}-panel-${item.id}`}") &&
    shell.includes("aria-selected") &&
    shell.includes("data-tab-id") &&
    ["ArrowLeft", "ArrowRight", "Home", "End"].every((k) => shell.includes(`"${k}"`)),
  "Tabs a11y/keyboard contract incomplete",
);
check(
  "shell.reader-sections",
  ['id: "scaffold", label: "精读"', 'id: "postread", label: "复述"', 'id: "translation", label: "翻译"'].every((s) =>
    shell.includes(s),
  ),
  "assistant tabs must be 精读/复述/翻译",
);
check(
  "shell.reference-sections",
  ['id: "library", label: "参考库"', 'id: "curation", label: "检索与策展"'].every((s) => shell.includes(s)),
  "reference sections missing",
);
check(
  "shell.settings-sections",
  [
    'id: "provider", label: "模型与 API", icon: "key"',
    'id: "reading", label: "阅读与欢迎", icon: "book-open"',
    'id: "knowledge", label: "知识库管理", icon: "book-marked"',
    'id: "data", label: "数据与备份", icon: "hard-drive"',
    'id: "about", label: "关于", icon: "info"',
  ].every((s) => shell.includes(s)),
  "settings sections are not the five consolidated entries",
);

/* --------------------------------------------------------------- onboarding */
check("ob.key", ob.includes('ONBOARDING_STORAGE_KEY = "rr.v03.onboarding.done"'), "onboarding key changed");
check(
  "ob.structure",
  ob.includes('data-onboarding="true"') && ob.includes('aria-labelledby="onboarding-heading"') && ob.includes("v4-onboarding"),
  "compact onboarding root missing",
);
check("ob.no-dialog", !/role="dialog"|aria-modal/.test(ob), "onboarding must stay non-blocking (no modal dialog)");
check(
  "ob.tiles",
  ob.includes("导入 PDF") && ob.includes("逛知识库") && ob.includes("配置模型"),
  "three onboarding tiles missing",
);
check("ob.no-key-needed", ob.includes("无需先配置 API Key"), "no-key message missing");
check(
  "ob.dismiss",
  ob.includes("onDismissSession") && ob.includes("onDismiss") && ob.includes("先收起来"),
  "session dismiss / permanent skip missing",
);
check(
  "ob.app-state",
  app.includes("ONBOARDING_STORAGE_KEY") &&
    app.includes('window.localStorage.getItem(ONBOARDING_STORAGE_KEY) !== "1"') &&
    app.includes('window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "1")'),
  "App must read/write rr.v03.onboarding.done",
);
check(
  "ob.never-show-again",
  app.includes("onDismissOnboarding={dismissOnboarding}") && app.includes("onDismissOnboardingSession={() => setShowOnboarding(false)}"),
  "LibraryView dismiss wiring incomplete",
);
check(
  "ob.reopen-about",
  info.includes("重新查看开始引导") && info.includes("onShowOnboarding") && app.includes("<AboutView status={status} onShowOnboarding={reopenOnboarding} />"),
  "AboutView reopen wiring missing",
);
check("ob.reopen-library", app.includes("function reopenOnboarding()") && app.includes("setShowOnboarding(true)"), "reopenOnboarding missing");
check(
  "ob.reading-reopen",
  info.includes("重新查看欢迎引导") && app.includes("<SafetyDefaultsView onShowOnboarding={reopenOnboarding} />"),
  "reading settings must expose welcome reopen",
);

/* ------------------------------------------------------------------- library */
check(
  "lib.head",
  lib.includes("v4-lib-head") && lib.includes("<h1>文献库</h1>") && lib.includes("v4-lib-sub"),
  "minimal library header missing",
);
check(
  "lib.import-cta",
  lib.includes("import-trigger") && lib.includes('Icon name="upload"') && lib.includes("导入 PDF"),
  "primary Import PDF button missing",
);
check(
  "lib.file-input",
  lib.includes("library-file-input") && lib.includes("onChange={onChoosePdf}") && lib.includes('accept=".pdf,application/pdf"'),
  "hidden PDF input wiring missing",
);
check(
  "lib.search-sort",
  lib.includes("docQuery") &&
    lib.includes("docSort") &&
    lib.includes("搜索标题或文件名") &&
    lib.includes("最近打开") &&
    lib.includes("最近导入") &&
    lib.includes("按标题"),
  "local search/sort controls missing",
);
check(
  "lib.progress",
  lib.includes("v4-import-progress") && lib.includes("正在导入并解析 PDF"),
  "compact import progress notice missing",
);
check("lib.alert", lib.includes("v4-alert is-error") && lib.includes("重试"), "compact import error alert missing");
check("lib.import-result", lib.includes("v4-import-result") && lib.includes("导入详情"), "compact import result missing");
check(
  "lib.welcome",
  lib.includes('className="v4-welcome"') &&
    lib.includes("从一篇 PDF 开始") &&
    lib.includes("浏览知识库") &&
    lib.includes("配置模型（可选）"),
  "welcome empty state incomplete",
);
check(
  "lib.welcome-conditional",
  lib.includes("showOnboarding ?") && lib.includes("v4-welcome-inline") && lib.includes("library-welcome-heading"),
  "welcome should collapse to one line while onboarding is shown",
);
check(
  "lib.welcome-no-key",
  lib.includes("无需先配置 API Key") && lib.includes("仅保存在本机") && lib.includes("拖选即高亮"),
  "welcome copy missing reassuring points",
);
check(
  "lib.no-legacy-import-card",
  !/library-card|library-import-card|import-panel|document-list/.test(lib),
  "v0.3 big import/document cards still in LibraryView",
);
check("lib.doc-glyph", lib.includes("v4-doc-glyph") && lib.includes('Icon name="file-text"'), "document row glyph missing");
check(
  "lib.empty-search",
  lib.includes("v4-docs-empty") && lib.includes("清除搜索"),
  "empty search state missing",
);
check("lib.skeleton", lib.includes("LibrarySkeleton") && lib.includes("v4-skeleton-row"), "loading skeleton missing");

/* -------------------------------------------------------------- knowledge browse */
invokeCheck("kbb.invokes", kb, ["knowledge_pack_items_cmd", "knowledge_pack_status_cmd", "set_reference_enabled_cmd"]);
check("kbb.root", kb.includes("v4-page v4-kb view-knowledge") && kb.includes('data-view="knowledge"'), "knowledge browse root/classes missing");
check("kbb.heading", kb.includes('id="kb-browse-heading"') && kb.includes("<h1") && kb.includes("v4-kb-mark"), "browse heading missing");
check("kbb.refresh-manage", kb.includes('aria-label="刷新知识库"') && kb.includes("v4-kb-manage") && kb.includes("知识包管理") && kb.includes("onOpenAdmin"), "refresh/manage header actions missing");
check(
  "kbb.search",
  kb.includes('id="kb-browse-search"') && kb.includes('placeholder="搜索英文原句、中文解析或主题…"') && kb.includes('aria-label="搜索知识库"'),
  "explorer search input missing",
);
check(
  "kbb.chips",
  kb.includes('className="v4-kb-chiprow" role="group" aria-label="按学科筛选"') &&
    kb.includes("aria-pressed={discipline === code}") &&
    kb.includes("data-discipline={code}") &&
    kb.includes("aria-pressed={discipline === \"\"}"),
  "discipline chips missing (aria-pressed/data-discipline)",
);
check(
  "kbb.filters",
  ["按写作动作筛选", "按句型类型筛选", "按论文章节筛选"].every((s) => kb.includes(s)) && kb.includes("更多筛选"),
  "compact filters missing",
);
check(
  "kbb.master-detail",
  kb.includes('className="v4-kb-layout"') && kb.includes('className="v4-kb-list"') && kb.includes('className="v4-kb-detail"'),
  "master-detail layout missing",
);
check("kbb.result-card", kb.includes("<KnowledgeItemCard") && kb.includes("compact"), "KnowledgeItemCard compact not mounted");
check("kbb.quote-lang", kb.includes('lang="en"'), "quote must keep lang=en");
check("kbb.toggle", kb.includes("isEnabled === false") && kb.includes("set_reference_enabled_cmd"), "enable toggle missing");
check("kbb.empty", kb.includes("没有找到符合条件的知识条目") && kb.includes("清除筛选，查看全部"), "empty state missing");
check("kbb.error-retry", kb.includes("重试") && kb.includes("v4-kb-empty-error"), "error state with retry missing");
check("kbb.loading", kb.includes("v4-kb-skeleton") || kb.includes("v4-kb-skeleton-row"), "loading skeleton missing");
check(
  "kbb.no-admin-artifacts",
  !/TargetMeter|kb-hero|kb-versions|kb-update-details|kb-importlog|importLog|knowledge_pack_check_update_cmd|knowledge_pack_apply_update_cmd|knowledge_pack_rollback_cmd/.test(
    kb,
  ) && !kb.includes("PageHeader"),
  "admin widgets (targets/versions/update/log) leaked into the browse view",
);
check("kbb.narrow-scroll", kb.includes("scrollIntoView"), "narrow-screen selection scroll missing");
check("kbb.disabled-shown", kb.includes("已禁用") && kb.includes("is-disabled"), "disabled marker missing");

/* ---------------------------------------------------------------- knowledge admin */
check(
  "kba.signature",
  /export default function KnowledgeBaseView\(\{ onOpenBrowse \}: \{ onOpenBrowse\?: \(\) => void;? \} = \{\}\)/.test(kbadm),
  "admin component must accept onOpenBrowse",
);
invokeCheck("kba.invokes", kbadm, [
  "knowledge_pack_apply_update_cmd",
  "knowledge_pack_check_update_cmd",
  "knowledge_pack_items_cmd",
  "knowledge_pack_rollback_cmd",
  "knowledge_pack_status_cmd",
  "set_reference_enabled_cmd",
]);
check("kba.head", kbadm.includes("v4-kbadmin-head") && kbadm.includes("知识库管理") && kbadm.includes("去浏览知识库"), "admin compact header missing");
check("kba.attr", kbadm.includes('data-kb-admin="true"'), "admin root data attribute missing");
check(
  "kba.admin-sections",
  ["已交付与目标", "许可摘要与来源政策", "分布概览", "版本历史与更新", "导入日志"].every((s) => kbadm.includes(s)),
  "admin sections incomplete (targets/license/distribution/versions/log)",
);
check("kba.targets", kbadm.includes("TargetMeter") && kbadm.includes("kb-hero-metrics"), "target meters missing from admin");
check("kba.import-log", kbadm.includes("kb-importlog") || kbadm.includes("kb-log-list"), "import log missing from admin");
check(
  "kba.update-url",
  kbadm.includes('id="kb-manifest-url"') && kbadm.includes("knowledge-pack.manifest.json") && kbadm.includes("管理员"),
  "manual update URL field missing or not a placeholder",
);
check("kba.check-update", kbadm.includes("检查更新") && kbadm.includes("knowledge_pack_check_update_cmd"), "check update action missing");
check("kba.apply-update", kbadm.includes("安装更新") && kbadm.includes("knowledge_pack_apply_update_cmd"), "apply update action missing");
check("kba.confirm-gate", kbadm.includes("updateConfirm") && kbadm.includes("confirmed: true") && kbadm.includes("expectedVersion"), "update confirmation gate missing");
check("kba.apply-error-copy", kbadm.includes("旧版本仍然生效，未改动"), "apply failure must promise old version intact");
check("kba.rollback", kbadm.includes("回滚到此版本") && kbadm.includes("确认回滚到") && kbadm.includes("knowledge_pack_rollback_cmd"), "rollback flow missing");
check("kba.rollback-confirm", /knowledge_pack_rollback_cmd[\s\S]{0,200}confirmed: true/.test(kbadm) || /confirmed: true[\s\S]{0,200}knowledge_pack_rollback_cmd/.test(kbadm), "rollback lacks confirmed:true");
check("kba.old-version-copy", kbadm.includes("旧版本已保留") && kbadm.includes("当前版本仍然生效，未改动"), "version-safety copy missing");
check("kba.empty-pack", kbadm.includes("尚未载入知识包") || kbadm.includes("暂无版本记录"), "empty pack state missing");
check("kba.toggle", kbadm.includes("set_reference_enabled_cmd") && kbadm.includes("禁用（移出检索池）"), "admin item toggle missing");

/* -------------------------------------------------------- settings/info views */
for (const needle of [
  'settingsSection === "provider" ? <ProviderPanel />',
  'settingsSection === "reading" ? <SafetyDefaultsView onShowOnboarding={reopenOnboarding} />',
  "settingsSection === \"knowledge\" ? (",
  "settingsSection === \"data\" ? (",
  'settingsSection === "about" ? (',
]) {
  check(`set.branch.${needle.slice(0, 22)}`, app.includes(needle), `missing settings branch: ${needle}`);
}
check(
  "set.head",
  app.includes("v4-settings-head") &&
    app.includes("v4-settings-layout") &&
    app.includes('aria-label="设置分类"') &&
    app.includes("data-settings-nav={item.id}") &&
    app.includes("v4-settings-navitem"),
  "settings shell/nav markup incomplete",
);
check("set.panel-id", app.includes("id={`settings-panel-${settingsSection}`}"), "settings panel id missing");
check(
  "set.info-panels",
  info.includes('data-settings-panel="reading"') && info.includes('data-settings-panel="about"'),
  "InfoViews panels missing data attributes",
);
invokeCheck("set.info-invokes", info, ["get_phase1_settings", "set_next_session_mode_pref", "set_self_check_enabled_cmd"]);
check(
  "set.reading-panel",
  info.includes("阅读与欢迎") && info.includes("可选 3 分钟自检") && info.includes("下次会话默认模式") && info.includes("始终生效的安全边界"),
  "reading settings content missing",
);
check("set.about-limits", info.includes("当前边界与已知限制") && info.includes("v4-more"), "about limits should be collapsed in details");
check("set.about-version", info.includes("版本与本地数据") && info.includes("app_version"), "about version block missing");
check(
  "set.data-two-panels",
  app.includes('section="export"') && app.includes('section="danger"') && app.includes('data-settings-panel="data"'),
  "data settings must mount export + danger panels",
);
check(
  "set.provider-one-form",
  p2.includes('id="byok-heading"') && p2.includes("模型服务") && p2.includes("对话模型") && p2.includes("API Key（只写不回显）") && p2.includes("高级 · 连接、检索与安全说明"),
  "provider simplified layout missing",
);
check(
  "set.provider-advanced",
  p2.includes("向量模型（本版仍为 FTS，暂不启用）") && p2.includes("key_ref"),
  "embedding/key_ref details must stay under Advanced",
);
check("set.provider-status-cn", p2.includes("testStatusText") && p2.includes('"ready"') && p2.includes("未测试"), "provider test status must be localized");
check("set.provider-details-count", (p2.match(/className="v4-more/g) || []).length >= 3, "provider/reference/curation rule details missing");
check("set.data-heads", dm.includes("导出与恢复") && dm.includes("删除与清空") && dm.includes("v4-panel-head"), "data management compact heads missing");

/* ---------------------------------------------------------------------- reader */
check("rd.root", reader.includes('className="reader-panel reader-workspace v4-reader"') && reader.includes('aria-labelledby="reader-heading"'), "reader root missing");
check("rd.toolbar", reader.includes("v4-reader-toolbar") && reader.includes('aria-label="返回文献库"') && reader.includes("v4-reader-titlebar"), "slim reader toolbar missing");
check("rd.title", reader.includes('id="reader-heading"') && reader.includes("v4-reader-doc-title") && reader.includes("v4-reader-meta"), "reader title/meta missing");
check("rd.zoom", reader.includes("zoom-bar v4-zoom-bar") && reader.includes('aria-label="PDF 缩放"') && reader.includes('aria-label="缩小"') && reader.includes('aria-label="放大"') && reader.includes('aria-label="适应宽度"') && reader.includes("aria-pressed={autoFit}"), "zoom controls a11y incomplete");
check("rd.zoom-steps", reader.includes("ZOOM_STEPS = [0.4, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2]"), "zoom steps missing");
check(
  "rd.zoom-fit-rounding",
  reader.includes("parseFloat(scrollerStyle.paddingLeft)") && reader.includes("Math.floor((available / baseWidth) * 100) / 100"),
  "fit-to-width must subtract computed padding and floor the zoom",
);
check("rd.zoom-fit-threshold", reader.includes("< 0.005"), "fit tolerance should be 0.005");
check("rd.autofit", reader.includes("autoFitRef") && reader.includes("}, [dockOpen, assistantOpen]);") && (reader.match(/fitToWidth/g) || []).length >= 4, "auto-fit effect wiring missing");
check("rd.dock-default", /const \[dockOpen, setDockOpen\] = useState<boolean>\(\(\) => \{[\s\S]{0,200}window\.innerWidth >= 1280/.test(reader), "dock default should be open only on wide screens");
check("rd.dock-resize", reader.includes("window.innerWidth < 1280 && !dockPinnedRef.current") && reader.includes('addEventListener("resize"'), "dock auto-collapse on resize missing");
check("rd.dock-pin", reader.includes("dockPinnedRef.current = next;") && reader.includes("dockPinnedRef.current = false;"), "dock pin/reset wiring missing");
check("rd.body", reader.includes("v4-reader-body${assistantOpen ? \" has-assistant\" : \"\"}") && reader.includes("has-assistant"), "has-assistant class missing");
check("rd.controls", reader.includes('aria-controls="reader-dock"') && reader.includes('aria-controls="reader-assistant"'), "panel toggle aria-controls missing");
check("rd.aside-ids", reader.includes('id="reader-dock"') && reader.includes('id="reader-assistant"') && reader.includes("hidden={!dockOpen}") && reader.includes("hidden={!assistantOpen}"), "dock/assistant asides missing");
check("rd.dock-a11y", reader.includes('aria-label="高亮与信息"') && reader.includes('aria-label="高亮列表"') && reader.includes("aria-pressed={Boolean(anchor.isFavorite)}") && reader.includes("确认删除高亮"), "dock a11y missing");
check("rd.persistent-pdf", reader.indexOf("v4-pdf-scroll") > 0 && reader.indexOf("v4-pdf-scroll") < reader.indexOf("v4-dock"), "PDF scroll must be outside the collapsed tabs");
check(
  "rd.assistant-tabs",
  reader.includes("v4-assistant-tabs") &&
    reader.includes("v4-assistant-panels") &&
    reader.includes('id="reader-panel-scaffold"') &&
    reader.includes('id="reader-panel-postread"') &&
    reader.includes('id="reader-panel-translation"'),
  "assistant tab panels missing",
);
check("rd.session-before-tabs", reader.indexOf("<SessionPanel") > 0 && reader.indexOf("<SessionPanel") < reader.indexOf("v4-assistant-tabs"), "SessionPanel should sit above assistant tabs");
check("rd.session-panel", reader.includes("onActiveSessionChange={setActiveSessionId}"), "session wiring missing");
check(
  "rd.parse-props",
  reader.includes("documentTitle={doc.title}") && reader.includes("onOpenReferences={onOpenReferences}") && reader.includes("triggerAnchorId={parseTrigger?.anchorId ?? null}") && reader.includes("triggerNonce={parseTrigger?.nonce}"),
  "ReadingParsePanel props missing",
);
invokeCheck("rd.invokes", reader, [
  "delete_anchor",
  "list_anchors",
  "qa_config",
  "read_document_pdf",
  "save_anchor",
  "save_p1_05_evidence",
  "set_highlight_favorite",
  "set_highlight_intensive",
]);
check("rd.no-dev-labels", !/P1-04|P4 READING|原文与高亮/.test(reader), "old dev labels still visible in Reader");
check("rd.geometry-diagnostics", reader.includes("开发者诊断：高亮几何校验") && reader.includes("runGeometryGate") && reader.includes("运行几何校验"), "geometry gate should stay under developer diagnostics");
check("rd.gesture-hint", reader.includes("在 PDF 文字上拖选即可保存高亮"), "gesture hint copy missing");
check("rd.error-alert", reader.includes('className="v4-reader-alert is-error" role="alert"') && reader.includes('aria-label="关闭错误提示"'), "reader error alert missing");

/* ---------------------------------------------------------- reading parse + trio */
invokeCheck("ps.invokes", rpp, [
  "dismiss_hint_cmd",
  "evaluate_trigger_cmd",
  "favorite_from_reading_cmd",
  "knowledge_pack_status_cmd",
  "list_document_blocks",
  "list_paragraph_labels_cmd",
  "run_reading_parse_cmd",
  "save_paragraph_label_cmd",
]);
check("ps.favorite", rpp.includes("favorite_from_reading_cmd") && rpp.includes("已收藏，到参考库查看") && rpp.includes("收藏到表达库"), "favorite flow missing");
check("ps.favorite-request", /request:\s*\{[\s\S]{0,400}documentId[\s\S]{0,200}quote/.test(rpp) && rpp.includes("patternKind"), "favorite request shape changed");
check("ps.warning", rpp.includes("仅供仿写练习，不可直接投稿"), "pattern-variant warning missing");
check("ps.variants-read", (rpp.match(/pattern_variants/g) || []).length >= 2, "pattern_variants canonical/fallback reads missing");
check("ps.variants-gate", rpp.includes("evidence_span") && rpp.includes("reference_id") && rpp.includes("boundVariants"), "variant binding gate missing");
check("ps.word-groups", ["statistics_general", "domain_specific", "basic_filtered", "统计/方法词", "领域专业词", "基础词（已过滤）", "未分类"].every((s) => rpp.includes(s)), "word grouping labels missing");
check("ps.no-json-dump", !rpp.includes("<pre") && !rpp.includes("JSON.stringify"), "reading parse still dumps raw JSON/pre");
check("ps.trio-mounted", rpp.includes("<ArgumentTrio") && rpp.includes("blocks={blocks}") && rpp.includes("onBlockChange={changeBlock}") && rpp.includes("sessionId={activeSessionId}"), "ArgumentTrio mount incomplete");
check("ps.trio-first", rpp.indexOf("<ArgumentTrio") > 0 && rpp.indexOf("<ArgumentTrio") < rpp.indexOf("onClick={() => void runHint(anchorId)}"), "ArgumentTrio should appear before hint card");
check("ps.hint-copy", rpp.includes("给我最小提示") && rpp.includes("论证提示"), "hint actions missing");
check("ps.paragraph", rpp.includes("paragraph_comparison") && rpp.includes("保存我的标签") && rpp.includes("AI 对照我的标注"), "paragraph comparison flow missing");
check("ps.trigger", rpp.includes("evaluate_trigger_cmd") && rpp.includes("dismiss_hint_cmd"), "hint trigger/dismiss wiring missing");
check("ps.error-box", rpp.includes("没有可展示的已校验结果"), "validated-only error copy missing");
check("ps.no-dev-labels", !/P1-04|P4 READING|READING_PARSE SCAFFOLD/.test(rpp), "dev labels in ReadingParsePanel");

invokeCheck("trio.invokes", trio, ["argument_trio_hints_cmd", "get_argument_trio_cmd", "save_argument_trio_cmd"]);
check("trio.open-default", trio.includes("useState(true)") && trio.includes('className="parse-card argument-trio"') && trio.includes("open={expanded}"), "ArgumentTrio should default expanded");
check("trio.fields", trio.includes('id="argument-claim"') && trio.includes('id="argument-evidence"') && trio.includes('id="argument-reasoning"'), "argument trio textareas missing");
check("trio.copy", trio.includes("只提示缺失，不替你写") && trio.includes("你的文本只保存在本机"), "user-authored/rules copy missing");
check("trio.actions", trio.includes("保存论证三栏") && trio.includes("检查我的论证"), "argument trio actions missing");
check("trio.hints", trio.includes("missing") && trio.includes("hints"), "hints shape missing");
check("trio.no-model-call", !/run_reading_parse_cmd|provider|chat/i.test(trio), "ArgumentTrio must not trigger a model");

/* ---------------------------------------------------------- references + legacy */
check("refs.root", app.includes("v4-page v4-refs") && app.includes("v4-refs-head") && app.includes('label="参考视图"'), "references header/segmented control missing");
check("refs.tabs", app.includes('idPrefix="references"') && app.includes('id={`references-panel-${referenceSection}`}'), "references tab wiring missing");
check("refs.panels", app.includes("<ReferenceLibraryPanel />") && app.includes("<CurationPanel />"), "both reference panels must stay mounted by section");
check("refs.phase2-heads", (p2.match(/v4-panel-head/g) || []).length === 3, `expected 3 compact heads, got ${(p2.match(/v4-panel-head/g) || []).length}`);
lacks("refs.phase2-legacy-head", p2, "tab-view-header");
lacks("refs.dm-legacy-head", dm, "tab-view-header");
check("refs.labels", p2.includes("REF_PROVENANCE_LABELS") && p2.includes("REF_VERIFY_LABELS") && p2.includes("晋升到参考库"), "reference label maps/promote copy missing");
lacks("refs.no-english-promote", p2, "Promote to reference");
invokeCheck("refs.phase2-invokes", p2, [
  "add_manual_reference",
  "delete_reference_cmd",
  "list_favorite_highlights",
  "list_providers",
  "list_reference_items",
  "phase1_capabilities",
  "promote_favorite_highlight",
  "provider_test",
  "retrieve_references",
  "run_retrieval_curation_cmd",
  "save_provider_config_with_secret",
  "set_reference_enabled_cmd",
]);
invokeCheck("refs.dm-invokes", dm, [
  "clear_translations_cmd",
  "clear_workspace_cmd",
  "data_preview_cmd",
  "delete_document_cmd",
  "delete_provider_cmd",
  "export_preview_cmd",
  "export_profile_cmd",
  "rebuild_search_indexes_cmd",
  "restore_precheck_cmd",
  "restore_profile_cmd",
  "wipe_all_cmd",
]);
check("refs.danger", dm.includes('id="data-danger"') && dm.includes("DELETE") && dm.includes("WIPE ALL") && dm.includes("danger-zone"), "danger confirmations changed");
check("refs.data-heads", dm.includes("导出与恢复") && dm.includes("删除与清空"), "data compact heads missing");

/* ------------------------------------------------------------------------ CSS */
check("css.exists", css.length > 30000, `styles-v04.css too small (${css.length} chars)`);
check(
  "css.tokens",
  [":root", "--v4-bg", "--v4-surface", "--v4-ink", "--v4-line", "--v4-accent", "--v4-danger", "--v4-radius", "--v4-shadow"].every((t) =>
    css.includes(t),
  ),
  "v4 design tokens missing",
);
check("css.topbar", /\.v4-topbar \{[\s\S]{0,400}height: 56px/.test(css) && css.includes("position: sticky"), "slim 56px topbar missing");
check("css.rail", /\.v4-rail \{[\s\S]{0,300}width: 68px/.test(css), "icon rail width missing");
check("css.page", /\.v4-page \{[\s\S]{0,200}max-width: 1240px[\s\S]{0,120}padding: 26px 36px 56px/.test(css), "page padding/max-width missing");
check("css.reader-view", css.includes(".v4-reader-view") && css.includes("height: calc(100vh - 56px)"), "full-height reader missing");
check("css.reader-columns", css.includes(".v4-pdf-scroll") && css.includes(".v4-dock") && css.includes(".v4-assistant"), "reader column styles missing");
check("css.dock-overlay", /@media \(max-width: 1120px\) \{[\s\S]{0,400}?\.v4-dock \{[\s\S]{0,500}?position: absolute/.test(css) && css.includes(".v4-reader-body.has-assistant .v4-dock"), "narrow-screen dock overlay missing");
check("css.mobile-stack", css.includes("@media (max-width: 760px)") && /@media \(max-width: 760px\) \{[\s\S]{0,1500}?\.v4-reader-body \{[\s\S]{0,200}?flex-direction: column/.test(css), "small-screen stacking breakpoint missing");
check("css.form-grid", css.includes(".v4-app .v4-form-grid,") && /\.v4-app \.v4-form-grid \{[\s\S]{0,200}grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(css), "provider form grid hardening missing");
check("css.kb-layout", /\.v4-kb-layout \{[\s\S]{0,200}grid-template-columns: minmax\(290px, 356px\) minmax\(0, 1fr\)/.test(css), "KB master-detail columns missing");
check("css.settings-layout", /\.v4-settings-layout \{[\s\S]{0,200}grid-template-columns: 196px minmax\(0, 1fr\)/.test(css), "settings nav/body grid missing");
check("css.focus", css.includes(":focus-visible"), "focus-visible styles missing");
check("css.reduced-motion", css.includes("prefers-reduced-motion: reduce"), "reduced-motion support missing");
check("css.no-import", !css.includes("@import"), "styles-v04.css must not use @import");
check("css.no-external-url", !/url\(\s*['"]?https?:/i.test(css), "external url() in styles-v04.css");
check("css.pdf-fit-padding", /\n  \.v4-pdf-scroll \{\n    padding: 16px 14px 32px;\n  \}/.test(css), "narrow-screen pdf scroll padding missing");

/* ------------------------------------------------------------------- global */
const allSrc = Object.values(UISrc).join("\n");
check("global.no-network", !/\bfetch\s*\(|XMLHttpRequest|new WebSocket|EventSource/.test(allSrc), "direct network calls found in UI source");
const allowedLocalStorage = Object.entries(UISrc).filter(([, src]) => /localStorage\.(getItem|setItem|removeItem|clear)/.test(src)).map(([k]) => k);
check("global.localstorage-only-app", allowedLocalStorage.length === 1 && allowedLocalStorage[0] === "app", `localStorage used by: ${allowedLocalStorage.join(", ")}`);
check("global.no-dev-labels", !/P1-04|P4 READING|原文与高亮/.test([shell, lib, ob, info, kb, kbadm, p2, dm, reader, rpp, app].join("\n")), "old dev labels remain in v0.4 views");
check("global.no-old-import-error", !app.includes("PDF imported, but block extraction failed"), "old English import error still in App");
check("global.no-status-pill-copy", !/FTS-only 受限版|翻译默认关闭/.test([shell, lib, ob, kb].join("\n")), "v0.3 corner status copy remains");
check("global.single-kb-view", (app.match(/<KnowledgeBaseView/g) || []).length === 1 && app.includes("onOpenBrowse={() => navigate(\"knowledge\")}"), "KB admin must only mount under settings");
check("global.nav-targets", ["navigate(\"knowledge\")", "navigate(\"settings\", \"knowledge\")", "navigate(\"settings\", \"provider\")", "navigate(\"references\", \"library\")"].every((s) => app.includes(s)), "view navigation wiring incomplete");

/* ------------------------------------------------------------------ include css */
check("css.legacy-compat", cssOld.includes("--rr-accent") && cssOld.length > 50000, "legacy styles.css missing/changed unexpectedly");

/* ------------------------------------------------------------------ reporting */
const failed = checks.filter((c) => !c.ok);
const passed = checks.length - failed.length;
const groups = {};
for (const c of checks) {
  const g = (groups[c.group] ||= { total: 0, passed: 0 });
  g.total += 1;
  if (c.ok) g.passed += 1;
}
const report = {
  audit: "v0.4 UI redesign static audit",
  generatedAt: new Date().toISOString(),
  appRoot: ROOT,
  node: process.version,
  total: checks.length,
  passed,
  failed: failed.length,
  groups,
  checks,
};
if (jsonOut) {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const target = path.resolve(ROOT, jsonOut);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2), "utf8");
  console.log(`json report written: ${target}`);
}
console.log("v0.4 UI static audit");
console.log("=====================");
for (const [name, g] of Object.entries(groups)) {
  console.log(`  ${name.padEnd(10)} ${g.passed}/${g.total}`);
}
if (failed.length) {
  console.log(`\nFAILURES (${failed.length}):`);
  for (const c of failed) console.log(`  FAIL ${c.id} :: ${c.detail}`);
} else {
  console.log("\nAll checks passed.");
}
console.log(`\nchecks: ${checks.length}, passed: ${passed}, failed: ${failed.length}`);
console.log(`RESULT: ${failed.length === 0 ? "PASS" : "FAIL"}`);
process.exitCode = failed.length === 0 ? 0 : 1;
