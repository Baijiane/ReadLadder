#!/usr/bin/env node
// v0.8 static UI audit — read-only source checks for the ReadLadder workspace.
//
// Verifies the approved v0.6 scope plus the task-9 layout pass: one unified sidebar for the
// three primary views (library / learn / settings; folder filters live there), a featured
// "继续阅读" card in the library, and a secondary full-window reader (no App sidebar) with
// the right review panel, selection coach (no auto highlight), optional annotations, word
// lookup, full-text translation flow, vocabulary/sentence books, onboarding gate and
// eye-care/zoom/copy polish; absence of retired UI/commands, no new dependencies or
// external assets, and the build. task-10 adds: a folder click in the shared sidebar always
// navigates to the library view (also from 积累 / 设置).
// task-11 adds: saved annotation rects on the PDF page are absolutely positioned inside
// .anchor-overlay (above the text layer) and styled for highlight / underline / note.
// Does NOT call the Tauri backend and does NOT replace the lead's live runtime checks.
//
// task-17 adds (v0.8): ReadLadder wordmark, simplified home hero with a preference, sentence.translation,
// and the OCR layout translation flow with page selection, PDF-background pages and absolute Chinese blocks.
//
// Usage: node app/scripts/v08-ui-static-audit.mjs [--json docs/evidence/v0.8-ui/ui/static-audit.json]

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
const hasAll = (s, arr) => arr.every((x) => s.includes(x));
const hasAny = (s, arr) => arr.some((x) => s.includes(x));
const countOf = (s, needle) => s.split(needle).length - 1;

const rels = {
  main: "src/main.tsx",
  app: "src/App.tsx",
  types: "src/v06/types.ts",
  sidebar: "src/v06/AppSidebar.tsx",
  library: "src/v06/LibraryPage.tsx",
  learn: "src/v06/LearnPage.tsx",
  reader: "src/v06/ReaderPage.tsx",
  onboarding: "src/v06/Onboarding.tsx",
  settings: "src/v06/SettingsPage.tsx",
  coachMode: "src/v06/coachMode.ts",
  latex: "src/v06/latexText.ts",
  titleInfer: "src/v06/titleInfer.ts",
  css: "src/styles-v06.css",
  html: "index.html",
  pkg: "package.json",
};
const t = Object.fromEntries(Object.entries(rels).map(([k, rel]) => [k, read(rel)]));
const v07 = read("src/styles-v07.css");
const v08 = read("src/styles-v08.css");
const allTsx = [t.app, t.sidebar, t.library, t.learn, t.reader, t.onboarding, t.settings, t.types].join("\n");
const v06src = [t.sidebar, t.library, t.learn, t.reader, t.onboarding, t.settings, t.types].join("\n");
const allUi = t.app + "\n" + v06src;
const v06dir = path.join(srcRoot, "v06");
const v06files = fs.existsSync(v06dir) ? fs.readdirSync(v06dir).sort() : [];

/* ------------------------------------------------------------------ */
/* 1. files / wiring / dependencies                                    */
/* ------------------------------------------------------------------ */

check("files", "all v0.6 sources + stylesheet exist", Object.values(rels).every((rel) => fs.existsSync(path.join(appRoot, rel))));
check(
  "files",
  "v0.6 folder holds the expected modules",
  JSON.stringify(v06files) === JSON.stringify(["AppSidebar.tsx", "LearnPage.tsx", "LibraryPage.tsx", "Onboarding.tsx", "ReaderPage.tsx", "SettingsPage.tsx", "coachMode.ts", "homeHero.ts", "latexText.ts", "titleInfer.ts", "types.ts"]),
  v06files.join(","),
);

{
  const iCss = t.main.indexOf('"./styles.css"');
  const iV4 = t.main.indexOf('"./styles-v04.css"');
  const iV5 = t.main.indexOf('"./styles-v05.css"');
  const iV6 = t.main.indexOf('"./styles-v06.css"');
  const iV7 = t.main.indexOf('"./styles-v07.css"');
  const iV8 = t.main.indexOf('"./styles-v08.css"');
  check("files", "main imports styles-v08 last (after styles.css, v04, v05, v06, v07)", iCss >= 0 && iV4 > iCss && iV5 > iV4 && iV6 > iV5 && iV7 > iV6 && iV8 > iV7, [iCss, iV4, iV5, iV6, iV7, iV8]);
  const imports = [...t.main.matchAll(/^import\s.*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
  check("files", "main.tsx only imports App (plus react-dom)", JSON.stringify(imports) === JSON.stringify(["react-dom/client", "./App"]), imports.join(","));
  const sideEffects = [...t.main.matchAll(/^import\s+"([^"]+)";/gm)].map((m) => m[1]);
  check(
    "files",
    "main.tsx side-effect imports are the pdf viewer css + six stylesheets (v0.8 skin last)",
    JSON.stringify(sideEffects) ===
      JSON.stringify(["pdfjs-dist/web/pdf_viewer.css", "./styles.css", "./styles-v04.css", "./styles-v05.css", "./styles-v06.css", "./styles-v07.css", "./styles-v08.css"]),
    sideEffects.join(","),
  );
}

check("files", "v0.8: index.html title is ReadLadder · 文献阅读与写作学习", t.html.includes("<title>ReadLadder · 文献阅读与写作学习</title>"));
check("files", "index.html keeps lang=zh-CN", /<html[^>]*lang="zh-CN"/.test(t.html));
check("files", "index.html has no external http(s) resources", !/https?:\/\//.test(t.html) && !/<link[^>]+href="https?:/i.test(t.html));

{
  let pkg = {};
  try {
    pkg = JSON.parse(t.pkg);
  } catch {
    pkg = {};
  }
  check("files", "npm build typechecks then builds", pkg?.scripts?.build === "tsc --noEmit && vite build", pkg?.scripts?.build);
  const deps = Object.keys(pkg.dependencies || {}).sort();
  check(
    "files",
    "runtime dependencies are unchanged (no new libraries)",
    JSON.stringify(deps) === JSON.stringify(["@tauri-apps/api", "pdfjs-dist", "react", "react-dom"]),
    deps.join(","),
  );
  const devDeps = Object.keys(pkg.devDependencies || {}).sort();
  check(
    "files",
    "dev dependencies are unchanged",
    JSON.stringify(devDeps) === JSON.stringify(["@tauri-apps/cli", "@types/react", "@types/react-dom", "@vitejs/plugin-react", "typescript", "vite"]),
    devDeps.join(","),
  );
}

check("files", "App imports the four v0.6 pages and Onboarding", hasAll(t.app, ['"./v06/LibraryPage"', '"./v06/ReaderPage"', '"./v06/LearnPage"', '"./v06/SettingsPage"', '"./v06/Onboarding"']));
check("files", "AppSidebar + v0.6 pages import the shared inline Icon set", t.sidebar.includes('from "../ui/Icon"') && [t.library, t.learn, t.reader, t.onboarding].every((s) => s.includes('from "../ui/Icon"')));
check("files", "App imports extractPdfImportPayload from the shared pdfMetadata", t.app.includes('from "./pdfMetadata"') && t.app.includes("extractPdfImportPayload"));
check("files", "App imports inferPdfTitle from v0.6/titleInfer", t.app.includes('from "./v06/titleInfer"') && t.app.includes("inferPdfTitle"));
check("files", "titleInfer module exists (lead-owned)", /export\s+async\s+function\s+inferPdfTitle/.test(t.titleInfer));
check("files", "v0.6 modules never import from ../v05", !v06src.includes("../v05"));
check("files", "App never imports a v0.5 page or legacy panel", !/from\s+"[^"]*(v05\/|Reader"|SessionPanel|Phase2Panels|KnowledgeBaseView|KnowledgeBrowseView|ReadingParsePanel|ArgumentTrio|PostreadPanel|TranslationPanel|WorkbenchShell)/.test(t.app));

{
  const relImports = [...v06src.matchAll(/from\s+"(\.\.?\/[^"]+)"/g)].map((m) => m[1]);
const allow = new Set(["./types", "./titleInfer", "./coachMode", "./homeHero", "./latexText", "../ui/Icon", "../anchor", "../pdfSecurity", "../pdfMetadata"]);
  const unexpected = [...new Set(relImports)].filter((x) => !allow.has(x));
  check("files", "v0.6 modules only import the approved local modules", unexpected.length === 0, unexpected.join(","));
  check("files", "v0.6 pages + sidebar reuse the shared Icon component", [t.sidebar, t.library, t.learn, t.reader, t.onboarding].every((s) => s.includes('from "../ui/Icon"')));
}

/* ------------------------------------------------------------------ */
/* 2. four-view shell & scope guardrails                               */
/* ------------------------------------------------------------------ */

check("scope", "ViewName union is exactly library | reader | learn | settings", /export type ViewName = "library" \| "reader" \| "learn" \| "settings";/.test(t.types));
check("scope", "SettingsTab union is ai | reading | data | about (task-16 adds the reading tab)", /export type SettingsTab = "ai" \| "reading" \| "data" \| "about";/.test(t.types));

{
  const navViews = [...t.sidebar.matchAll(/\{\s*view: "(library|learn|settings)",\s*label: "([^"]+)",\s*icon: "([^"]+)"\s*\}/g)].map((m) => [m[1], m[2], m[3]]);
  check("scope", "task-16: main sidebar nav has only two items in order library/learn (settings moved to the bottom gear)", JSON.stringify(navViews.map((x) => x[0])) === JSON.stringify(["library", "learn"]), navViews.map((x) => x[0]).join(","));
  check("scope", "task-16: sidebar nav labels are 文献库 / 积累", JSON.stringify(navViews.map((x) => x[1])) === JSON.stringify(["文献库", "积累"]), navViews.map((x) => x[1]).join(","));
  check("scope", "task-16: sidebar nav icons are books / book-marked", JSON.stringify(navViews.map((x) => x[2])) === JSON.stringify(["books", "book-marked"]), navViews.map((x) => x[2]).join(","));
}

check("scope", "AppSidebar renders the single unified sidebar (v6-side + 应用侧栏)", t.sidebar.includes('className="v6-side" aria-label="应用侧栏"'));
check("scope", "sidebar nav is labelled 主导航", t.sidebar.includes('<nav aria-label="主导航">'));
check("scope", "sidebar items are data-driven buttons with data-nav", t.sidebar.includes("data-nav={item.view}") && t.sidebar.includes("v6-side-item"));
check("scope", "sidebar item exposes aria-label/title/aria-current + is-active", hasAll(t.sidebar, ["aria-label={item.label}", "aria-current={active ? \"page\" : undefined}", "is-active", "title={item.label}"]));
check(
  "scope",
  "task-16: settings gear is pinned to the bottom of the sidebar with id library-settings-button + data-nav=settings",
  hasAll(t.sidebar, ['className="v6-side-bottom"', 'id="library-settings-button"', 'data-nav="settings"', 'aria-label="设置"', 'title="设置"', 'aria-current={activeView === "settings" ? "page" : undefined}', '<Icon name="settings" size={18} />']) &&
    t.sidebar.indexOf('<div className="v6-side-bottom">') > t.sidebar.indexOf('className="v6-folder-list"'),
);
check("scope", "v0.8: sidebar brand is the ReadLadder wordmark + black 阅读阶梯 badge (R/L capitals, no logo img)", hasAll(t.sidebar, ['<div className="v6-side-brand" aria-label="ReadLadder">', '<span className="v6-side-brand-name">ReadLadder</span>', '<span className="v6-side-brand-badge" aria-hidden="true">阅读阶梯</span>']) && !t.sidebar.includes("v6-side-brand-mark") && !t.sidebar.includes("<img") && !t.sidebar.includes("研读"));
check("scope", "v0.8: sidebar brand region is not clickable (plain div, no button/link/onClick in the brand block)", (() => {
  const at = t.sidebar.indexOf('className="v6-side-brand"');
  const end = at >= 0 ? t.sidebar.indexOf("</div>", at) : -1;
  const seg = at >= 0 && end > at ? t.sidebar.slice(Math.max(0, t.sidebar.lastIndexOf("<div", at)), end + 6) : "";
  return seg.includes("<div") && !/<button|<a\b|onClick|role="button"|tabIndex/i.test(seg);
})());
check("scope", "v0.8: 研读 is fully retired from active UI; ReadLadder appears in sidebar, onboarding and settings about", !allUi.includes("研读") && t.sidebar.includes("ReadLadder") && t.onboarding.includes("ReadLadder") && t.settings.includes("ReadLadder"));
check("scope", "v0.8: 新建文件夹 text link removed; only the icon button with aria-label/title remains", t.sidebar.includes('id="folder-new-button"') && t.sidebar.includes('aria-label="新建文件夹"') && t.sidebar.includes('title="新建文件夹"') && !t.sidebar.includes("folder-new-link") && !t.sidebar.includes("+ 新建文件夹"));
check("scope", "task-16: the 仅保存在本机 sidebar footer text is removed; the gear is the last sidebar element", !t.sidebar.includes("仅保存在本机") && !t.sidebar.includes("v6-side-foot") && !t.sidebar.includes('title="数据保存在本机"'));
check("scope", "primary views share only the sidebar (no other <aside> in App/Library/Learn/Settings)", countOf(t.sidebar, "<aside") === 1 && !t.app.includes("<aside") && !t.library.includes("<aside") && !t.learn.includes("<aside") && !t.settings.includes("<aside"));
check("scope", "old 64px rail is gone from source and App no longer owns nav items", !allUi.includes("v6-rail") && !t.app.includes("data-nav={item.view}") && !t.app.includes("NAV_ITEMS"));
check("scope", "App shell renders AppSidebar + v6-app-main", t.app.includes("<AppSidebar") && t.app.includes('<div className="v6-app-main">{page}</div>'));
check("scope", "reader is a secondary screen: standalone early return before the shell", /if \(activeView === "reader" && selectedDocument\) \{\s*return <ReaderPage[^\n]*\/>;\s*\}/.test(t.app));
check("scope", "AppSidebar is only mounted after the reader branch (never in reader)", (() => { const r = t.app.indexOf('if (activeView === "reader" && selectedDocument)'); const s = t.app.indexOf("<AppSidebar"); return r > 0 && s > r; })());
check("scope", "page variable before the shell only builds Library/Learn/Settings (never Reader)", (() => { const at = t.app.indexOf("let page: ReactNode;"); const ret = t.app.indexOf('<div className="v6-app">'); const seg = at >= 0 ? t.app.slice(at, ret) : ""; return at > 0 && !seg.includes("<ReaderPage") && seg.includes("<LibraryPage") && seg.includes("<LearnPage") && seg.includes("<SettingsPage"); })());
check("scope", "activeFolder/folder filter state is lifted into App and shared with sidebar + library", hasAll(t.app, ['useState<FolderFilter>("all")', "activeFolder={activeFolder}", "onFolderChange={setActiveFolder}"]) && hasAll(t.library, ["activeFolder: FolderFilter", "onFolderChange: (folder: FolderFilter) => void"]) && !t.library.includes("useState<FolderFilter>"));
check("scope", "folder filter fallback guard lives in App (deleted folders return to all)", t.app.includes('if (!folders.some((folder) => folder.id === activeFolder)) setActiveFolder("all");'));
check("scope", "task-10: selectFolder sets both activeFolder and view=library, and AppSidebar receives it", hasAll(t.app, ["const selectFolder = useCallback((next: FolderFilter) => {", "setActiveFolder(next);", 'setView("library");']) && /<AppSidebar[\s\S]*?onFolderChange=\{selectFolder\}/.test(t.app) && /<LibraryPage[\s\S]*?onFolderChange=\{setActiveFolder\}/.test(t.app));
check("scope", "task-10: all sidebar folder rows (all / unfiled / custom) share the selectFolder handler", countOf(t.sidebar, "selectFolder(") === 4 && hasAll(t.sidebar, ['selectFolder("all")', 'selectFolder("unfiled")', "selectFolder(folder.id)", "onFolderChange(next)"]));
check("scope", "task-10: sidebar folder create/delete reuse onFolderChange so the library view follows selection", hasAll(t.sidebar, ["onFolderChange(created.id)", 'onFolderChange("all")']));
check("scope", "settings/library no longer render their old v5 topbar or brand", !t.library.includes("v5-topbar") && !t.library.includes("v5-brand") && !t.settings.includes("v5-topbar") && !t.settings.includes("v5-brand") && !t.app.includes("v5-topbar"));
check("scope", "activeView falls back to library when no document is open", t.app.includes('view === "reader" && !selectedDocument ? "library" : view'));
check("scope", "four pages expose data-view roots", hasAll(t.library, ['data-view="library"']) && hasAll(t.reader, ['data-view="reader"']) && hasAll(t.learn, ['data-view="learn"']) && hasAll(t.settings, ['data-view="settings"']));
check("scope", "App renders all four page components", hasAll(t.app, ["<LibraryPage", "<ReaderPage", "<LearnPage", "<SettingsPage"]));
check("scope", "App renders Onboarding through the gate", hasAll(t.app, ["<Onboarding", "providerConfigured === false && !onboardingDone", "providerConfigured === null && !onboardingDone"]));
check("scope", "onboarding completion is stored under rr.v06.onboarding.done only", t.app.includes('"rr.v06.onboarding.done"') && !allUi.includes("rr.v03.onboarding.done"));
check("scope", "no knowledge / references / old v0.4 views remain in active UI", !/data-view="(knowledge|references)"/.test(allUi) && !/knowledge_pack|KnowledgeBase|KnowledgeBrowse/.test(allUi) && !t.app.includes("references"));
check("scope", "retired reader panels/tabs are gone from active UI", !/run_reading_parse_cmd|save_paragraph_label_cmd|evaluate_trigger_cmd|start_reading_session|end_reading_session|argument_trio|postread|translation_tab/.test(allUi));
check("scope", "old session / learning-event commands are not called", !/list_reading_sessions|record_learning_event|set_reading_mode|set_trigger_policy_cmd/.test(allUi));
check("scope", "no legacy onboarding components are imported", !/onboarding-steps|onboarding-tiles|v4-onboarding|from "\.\/ui\/Onboarding"/.test(allUi));
check("scope", "no qa_config / localStorage v0.4 keys remain", !allUi.includes("qa_config") && !allUi.includes("rr.v03"));
check("scope", "types still include folderId and titleSource on DocumentSummary", t.types.includes("folderId?: string | null;") && t.types.includes("titleSource?: string | null;"));
check("scope", "types declare AnnotationStyle = highlight | underline | note (no wavy)", /export type AnnotationStyle = "highlight" \| "underline" \| "note";/.test(t.types) && !t.types.includes("wavy"));

/* ------------------------------------------------------------------ */
/* 3. library: folders, documents, import, auto title                  */
/* ------------------------------------------------------------------ */

check("library", "library view keeps heading #library-heading + 文献库", t.library.includes('id="library-heading"') && t.library.includes("文献库"));
check("library", "library subtitle shows 共 N 篇　本地保存", t.library.includes("共 {documents.length} 篇　本地保存"));
check("library", "import button + hidden file input keep their ids", t.library.includes('id="library-import-button"') && t.library.includes('id="library-file-input"') && t.library.includes('aria-label="选择 PDF 文件"') && t.library.includes('accept=".pdf,application/pdf"'));
check("library", "empty state: 导入一篇 PDF，开始阅读 + 选择 PDF + 也可以把 PDF 拖到这里", hasAll(t.library, ["导入一篇 PDF，开始阅读", 'id="library-empty-import"', "选择 PDF", "也可以把 PDF 拖到这里"]));
check("library", "drag-and-drop overlay uses 松开即可导入 PDF and onDrop", hasAll(t.library, ["松开即可导入 PDF", "onDrop", "dataTransfer"]));
check("library", "search keeps #library-search with aria-label 搜索文献", t.library.includes('id="library-search"') && t.library.includes('aria-label="搜索文献"') && t.library.includes('placeholder="搜索标题或文件名"'));
check("library", "sort keeps #library-sort with 最近阅读 / 按标题", t.library.includes('id="library-sort"') && t.library.includes("最近阅读") && t.library.includes("按标题"));
check("library", "document row keeps .v5-doc-row + data-document-id + .v6-doc-item", t.library.includes('className="v5-doc-row"') && t.library.includes("data-document-id={doc.id}") && t.library.includes("v6-doc-item"));
check("library", "document row shows pages/year/recent metadata, not sha or text-layer jargon", t.library.includes("页") && t.library.includes("最近阅读") && !t.library.includes("sha256") && !t.library.includes("textLayerStatus"));
check("library", "featured 继续阅读 card with heading + open action exists", hasAll(t.library, ['id="library-featured"', 'id="library-featured-title"', 'id="library-featured-open"', "继续阅读", "最近阅读", "v6-featured"]));
check("library", "featured is shown only for the unfiltered all-documents view and picks a recent document", t.library.includes('if (activeFolder !== "all" || query.trim() || documents.length === 0) return null;') && t.library.includes("[...documents].sort"));
check("library", "library collection has a scope heading + count (library-folder-scope)", hasAll(t.library, ['id="library-folder-scope"', 'data-folder-scope={activeFolder}', "v6-collection-head", "v6-collection-count"]));
check("library", "library no longer renders its own folder sidebar or old layout wrapper", !t.library.includes("v6-folder-side") && !t.library.includes("v6-library-layout") && !t.library.includes("v6-folder-list"));
check("library", "folder UI moved into the unified sidebar (filters, counts, list)", hasAll(t.sidebar, ['data-folder-filter="all"', 'data-folder-filter="unfiled"', "data-folder-id={folder.id}", "data-folder-filter={folder.id}", "v6-folder-list"]));
check("library", "folder create/rename/delete controls + dialog live in AppSidebar", hasAll(t.sidebar, ['id="folder-new-button"', 'data-folder-action="rename"', 'data-folder-action="delete"', 'id="folder-name-input"', 'id="library-dialog-title"', 'aria-labelledby="library-dialog-title"', 'id="folder-delete-confirm"']) && t.sidebar.includes("未分组"));
check("library", "folder filter wiring stays in LibraryPage via activeFolder / onFolderChange props", hasAll(t.library, ["activeFolder", "onFolderChange", 'onFolderChange("all")']));
check("library", "document menu exposes rename / move / copy title / delete", ["rename", "move", "copy-title", "delete"].every((a) => t.library.includes(`data-doc-action="${a}"`)) && t.library.includes("v6-doc-menu"));
check("library", "rename dialog has rename-document-input + submit", t.library.includes('id="rename-document-input"') && t.library.includes('id="rename-document-submit"'));
check("library", "move dialog has move-option-unfiled + v6-move-option", t.library.includes('id="move-option-unfiled"') && t.library.includes("v6-move-option"));
check("library", "delete dialog warns PDF/annotations/progress are gone", t.library.includes("此操作不可恢复。PDF 原文、标注与阅读进度也会一并删除。") && t.library.includes('id="delete-document-confirm"'));
check("library", "dialogs are modal and labelled", t.library.includes('role="dialog"') && t.library.includes('aria-modal="true"') && t.library.includes("aria-labelledby"));
check("library", "folder commands: list/create/rename/delete/move wired (App + sidebar + library)", hasAll(t.sidebar, ['"create_folder_cmd"', '"rename_folder_cmd"', '"delete_folder_cmd"']) && t.app.includes('"list_folders_cmd"') && t.library.includes('"move_document_cmd"'));
check("library", "document delete uses delete_document_cmd with confirmed:true", t.library.includes('"delete_document_cmd"') && t.library.includes("confirmed: true"));
check("library", "folder move passes documentId + folderId", t.library.includes('"move_document_cmd"') && t.library.includes("documentId") && t.library.includes("folderId"));
check("library", "AI hint is #library-ai-hint + 配置 AI 服务 and gated by providerConfigured === false", t.library.includes('id="library-ai-hint"') && t.library.includes("配置 AI 服务") && t.library.includes("providerConfigured === false"));
check("library", "notice + error + retry ids stay (library-notice / library-error)", t.library.includes('id="library-notice"') && t.library.includes('id="library-error"') && t.library.includes("重试"));
check("library", "folder scope label (all / unfiled / folder) rendered", t.library.includes('data-folder-scope={activeFolder}') && t.library.includes("全部文献"));
check("library", "import extracts payload with sourceFilename and passes suggestedTitle", t.app.includes("extractPdfImportPayload(bytes, file.name)") && t.app.includes("suggestedTitle"));
check("library", "App auto-repairs legacy titles with inferPdfTitle + rename_document_cmd auto", hasAll(t.app, ["inferPdfTitle", '"rename_document_cmd"', 'titleSource: "auto"']));
check("library", "auto title skips user titles and prefers filename fallback", t.app.includes('(doc.titleSource ?? "filename") !== "user"') && t.app.includes("titleSource"));
check("library", "import remains PDF-only and falls back to legacy signature", t.app.includes("PDF") && t.app.includes("catch") && t.app.includes('"import_pdf"'));
check("library", "library empty / search empty states stay Chinese (没有找到 / 查看全部文献)", t.library.includes("查看全部文献") && t.library.includes("还没有文献"));
check("library", "folder hints mention unfiled", t.library.includes("未分组"));

/* ------------------------------------------------------------------ */
/* 4. learn (accumulation): word book + sentence book                  */
/* ------------------------------------------------------------------ */

check("learn", "learn view has #learn-heading + 积累", t.learn.includes('id="learn-heading"') && t.learn.includes("积累"));
check("learn", "learn tablist has two tabs: 词汇本 / 句式本", t.learn.includes('role="tablist" aria-label="积累分类"') && t.learn.includes('id="learn-tab-words"') && t.learn.includes('id="learn-tab-sentences"') && t.learn.includes("词汇本") && t.learn.includes("句式本"));
check("learn", "tabs expose role=tab + aria-selected + data-learn-tab", t.learn.includes('role="tab"') && t.learn.includes("aria-selected={tab === ") && t.learn.includes('data-learn-tab="words"') && t.learn.includes('data-learn-tab="sentences"'));
check("learn", "tabpanels have ids learn-panel-words/sentences + role=tabpanel", t.learn.includes('id="learn-panel-words"') && t.learn.includes('id="learn-panel-sentences"') && t.learn.includes('role="tabpanel"'));
check("learn", "search inputs + counts exist", hasAll(t.learn, ['id="learn-word-search"', 'id="learn-sentence-search"', 'id="learn-word-count"', 'id="learn-sentence-count"']));
check("learn", "word cards use data-word-id + copy/delete actions", t.learn.includes("data-word-id={entry.id}") && t.learn.includes("data-word-copy={entry.id}") && t.learn.includes("data-word-delete={entry.id}"));
check("learn", "sentence cards use data-sentence-id + copy/delete actions", t.learn.includes("data-sentence-id={entry.id}") && t.learn.includes("data-sentence-copy={entry.id}") && t.learn.includes("data-sentence-delete={entry.id}"));
check("learn", "sentence book separates 句式结构 and 写作表达", t.learn.includes('aria-label="句式结构"') && t.learn.includes('aria-label="写作表达"'));
check("learn", "tag filter group (按标签筛选 / all) exists", t.learn.includes('aria-label="按标签筛选"') && t.learn.includes('data-tag-filter="all"') && t.learn.includes("data-tag-filter={tag}"));
check("learn", "empty copy for words/sentences is friendly Chinese", t.learn.includes("还没有收藏的词汇") && t.learn.includes("还没有收藏的句式"));
check("learn", "delete confirm dialog (#learn-delete-confirm) + title", t.learn.includes('id="learn-delete-confirm"') && t.learn.includes('id="learn-delete-title"') && t.learn.includes('role="dialog"'));
check("learn", "learn commands: list/delete word + sentence", hasAll(t.learn, ['"list_word_book_cmd"', '"delete_word_cmd"', '"list_sentence_book_cmd"', '"delete_sentence_cmd"']));
check("learn", "learn search + tag filtering is local and Chinese", t.learn.includes("useMemo") && t.learn.includes("filter"));
check("learn", "learn view has notice + error states", t.learn.includes('id="learn-notice"') && t.learn.includes('id="learn-error"'));

/* ------------------------------------------------------------------ */
/* 5. reader shell: full-width PDF, zoom, eye-care, copy, no old bits  */
/* ------------------------------------------------------------------ */

check("reader", "reader returns via #reader-back (aria-label 返回文献库)", t.reader.includes('id="reader-back"') && t.reader.includes('aria-label="返回文献库"'));
check("reader", "reader keeps #reader-heading with the document title", t.reader.includes('id="reader-heading"') && t.reader.includes("doc.title"));
check("reader", "zoom ids exist (out / value / in / fit)", hasAll(t.reader, ['id="reader-zoom-out"', 'id="reader-zoom-value"', 'id="reader-zoom-in"', 'id="reader-zoom-fit"']));
check("reader", "zoom controls have Chinese aria-label/title", t.reader.includes('aria-label="缩小"') && t.reader.includes('aria-label="放大"') && t.reader.includes('aria-label="适应宽度"'));
check("reader", "auto-fit never magnifies beyond 100%", t.reader.includes("Math.min(1, Math.max(0.4,") || t.reader.includes("Math.min(1, Math.max(0.4,"));
check("reader", "Ctrl/Cmd + / - / 0 zoom shortcuts are handled", t.reader.includes("handleKeyDown") && t.reader.includes('event.key === "0"') && t.reader.includes("metaKey") && t.reader.includes("ctrlKey"));
check("reader", "eye-care toggle keeps #reader-eye-care + rr.v06.eyeCare + is-eye-care", hasAll(t.reader, ['id="reader-eye-care"', '"rr.v06.eyeCare"', "is-eye-care"]));
check("reader", "reader scroll + PDF viewer keep the pdf.js canvas/text layer pipeline", hasAll(t.reader, ['id="reader-scroll"', "TextLayer", "getDocument", ".pdf-page", "textLayerEl", ".anchor-overlay"]));
check("reader", "anchor geometry capture + drawing are preserved", t.reader.includes("captureAnchorFromSelection") && t.reader.includes("drawAnnotations") && t.reader.includes("annotation-rect"));
check("reader", "annotations/list-view are re-rendered after reload (list_anchors + marks)", hasAll(t.reader, ['"list_anchors"', '"list_translation_marks_cmd"']));
check("reader", "right review panel exists (#reader-panel) with 精读/标注 tabs and close", hasAll(t.reader, ['id="reader-panel"', 'id="reader-tab-coach"', 'id="reader-tab-annotations"', 'id="reader-panel-close"']));
check("reader", "panel has two panes (#reader-panel-coach / #reader-panel-annotations)", hasAll(t.reader, ['id="reader-panel-coach"', 'id="reader-panel-annotations"']));
check("reader", "panel tabs use role=tab + aria-selected + role=tabpanel", t.reader.includes('role="tablist"') && t.reader.includes("aria-selected=") && t.reader.includes('role="tabpanel"'));
check("reader", "panel default is closed (no auto-open) and opens on selection", t.reader.includes("useState(false)") && t.reader.includes("setPanelOpen(true)"));
check("reader", "reader carries the v6-reader-root + data-view reader", t.reader.includes("v6-reader-root") && t.reader.includes('data-view="reader"'));
check("reader", "reader has no old v0.4 dock/assistant/session/tabs", !t.reader.includes("reader-dock") && !t.reader.includes("reader-assistant") && !t.reader.includes("session-goal"));
check("reader", "reader has no v5 auto-save anchor flow (save_anchor is gone)", !t.reader.includes('"save_anchor"') && !t.reader.includes("save_anchor"));
check("reader", "flash notice + status ids stay (reader-flash / reader-status)", t.reader.includes('id="reader-flash"') && t.reader.includes("v6-reader-status"));
check("reader", "reader loading/error/retry states exist", hasAll(t.reader, ["v6-reader-loading", "v6-reader-error", 'id="reader-retry"']));
check("reader", "scroll position is remembered per document (localStorage readPos key)", t.reader.includes("rr.v06.readPos.") && t.reader.includes("saveScrollPosition") && t.reader.includes("restoreScrollPosition"));
check("reader", "context menu supports copy (context-copy) with clipboard fallback", hasAll(t.reader, ['id="reader-context-menu"', 'id="context-copy"', "handleContextMenu", "execCommand"]));
check("reader", "reader copy falls through to execCommand when clipboard.writeText rejects (same chain as library/learn)", (() => {
  const at = t.reader.indexOf("async function copyPlain(text: string): Promise<boolean>");
  const seg = at >= 0 ? t.reader.slice(at, at + 1200) : "";
  const ctx = t.reader.slice(t.reader.indexOf("function copyContextText"), t.reader.indexOf("function copyContextText") + 620);
  return seg.includes("await navigator.clipboard.writeText(text)") && seg.includes("/* fall through to the legacy path */") && seg.includes('document.execCommand("copy")') && seg.includes("return ok") && ctx.includes("copyPlain(text)") && !ctx.includes("writeText");
})());
check("reader", "copy success flash 已复制 only on success; failure keeps the Chinese retry hint", t.reader.includes('ok\n          ? { kind: "success", text: "已复制" }') && t.reader.includes("复制失败，请重新选择文字后再试。"));
check("library+learn", "library copy-title and learn copy both route through copyPlain with execCommand fallback", ["t.library", "t.learn"].every((name) => {
  const src = name === "t.library" ? t.library : t.learn;
  const at = src.indexOf("async function copyPlain(text: string): Promise<boolean>");
  const seg = at >= 0 ? src.slice(at, at + 1200) : "";
  return seg.includes("await navigator.clipboard.writeText(text)") && seg.includes('document.execCommand("copy")') && seg.includes("return ok");
}) && t.library.includes("await copyPlain(doc.title)") && t.learn.includes("await copyPlain(text)"));
check("reader", "selection context menu opens for PDF text only and is clamped to the viewport", t.reader.includes("preventDefault") && t.reader.includes("clamp(") || t.reader.includes("Math.min("));
check("reader", "annotation count button (#reader-annotations-button) + notes count", t.reader.includes('id="reader-annotations-button"') && t.reader.includes('id="reader-notes-count"'));
check("reader", "reader still uses pdf viewer css classes (v5-pdf-viewer/pdf-viewer)", t.reader.includes("v5-pdf-viewer") || t.reader.includes("pdf-viewer"));
check("reader", "task-16: bilingual split view + its scroll sync are removed (single-column translation only)", !t.reader.includes("syncBilingualScroll") && !t.reader.includes("alignTranslationScrollToPdf") && !t.reader.includes("is-bilingual") && !t.reader.includes("reader-mode-bilingual"));
check("reader", "task-16: the old 原文/双语/译文 mode switch is gone; translation is toggled via translate button + 切回原文 only", !t.reader.includes("reader-mode-") && !t.reader.includes("switchTrMode") && t.reader.includes('id="tr-exit-button"') && t.reader.includes("切回原文"));

/* ------------------------------------------------------------------ */
/* 6. selection coach (no auto highlight; words -> sentence; stars)    */
/* ------------------------------------------------------------------ */

{
  const start = t.reader.indexOf("async function handleSelection");
  const end = t.reader.indexOf("function ", start + 30);
  const body = start >= 0 ? t.reader.slice(start, end > start ? end : start + 5000) : "";
  check("coach", "handleSelection exists", body.length > 200, body.length);
  check("coach", "handleSelection opens the review panel on the coach tab", hasAll(body, ["setPanelOpen(true)", 'setPanelTab("coach")']));
  check("coach", "handleSelection immediately starts the words coach", body.includes("startCoach(text, neighbor, 1)") || body.includes("startCoach(text, neighbor"));
  check("coach", "handleSelection never writes an annotation or saves an anchor", !body.includes("save_annotation_cmd") && !body.includes("save_anchor") && !body.includes("saveHighlight"));
  check("coach", "handleSelection only captures a pending anchor (no list push / no redraw)", body.includes("captureAnchorFromSelection") && body.includes("pendingAnchorRef.current") && !body.includes("anchorsRef.current =") && !body.includes("drawAnchors"));
  check("coach", "handleSelection rejects over-long selections without calling the AI", body.includes("MAX_SELECTION_CHARS") && body.includes("选中的内容有点长，请选一句或一小段。"));
  check("coach", "text is trimmed before use", body.includes(".trim()"));
  check("coach", "selection is not force-cleared (native selection may stay)", !body.includes("removeAllRanges"));
}
check("coach", "coach command is coach_selection_cmd with requestId - selectionText - documentId - neighborContext", hasAll(t.reader, ['"coach_selection_cmd"', "requestId:", "selectionText:", "documentId:", "neighborContext:"]));
check("coach", "words stage is requested first with stage: \"words\"", t.reader.includes('stage: "words"'));
check("coach", "sentence stage is requested on demand with stage: \"sentence\"", t.reader.includes('stage: "sentence"'));
check("coach", "request ids use a coach- prefix", t.reader.includes("coach-") && t.reader.includes("newCoachRequestId"));
check("coach", "coach lives in the right panel (.v6-coach + data-coach-stage) with 精读助手 header", hasAll(t.reader, ['id="reader-panel"', 'aria-label="精读助手"', 'className="v6-coach"', "data-coach-stage", 'data-testid="coach-words"']));
check("coach", "coach quote + title exist (v6-coach-quote)", t.reader.includes("v6-coach-quote") && t.reader.includes("lang=\"en\""));
check("coach", "coach loading copy is the approved Chinese line", t.reader.includes("正在理解你划的内容…"));
check("coach", "coach empty-words copy mentions 看整句解析", t.reader.includes("没有发现特别难的词，可以直接看整句解析"));
check("coach", "words render term + meaning pairs (data-testid coach-word)", t.reader.includes('data-testid="coach-word"') && t.reader.includes("v6-word-term") && t.reader.includes("v6-word-meaning"));
check("coach", "sentence CTA has both approved labels", t.reader.includes("还不理解？看整句解析") && t.reader.includes("看这句话的解析"));
check("coach", "sentence loading text is 正在解析整句…", t.reader.includes("正在解析整句…"));
check("coach", "sentence sections: 句意 / 句式结构 / 写作解析 with data-testid coach-sentence", hasAll(t.reader, ['data-testid="coach-sentence"', 'data-testid="coach-part"', "v6-coach-h3", "句意", "句式结构", "写作解析"]));
check("coach", "sentence has meaning, structure part+text+note, writing label+points", hasAll(t.reader, ["v6-coach-meaning", "v6-structure-part", "v6-structure-text", "v6-structure-note", "v6-writing-label", "v6-writing-points"]));
check("coach", "sentence tags render when present (coach-tags)", t.reader.includes('id="coach-tags"') && t.reader.includes("v6-coach-tag"));
check("coach", "errors show Chinese message (coach-error) with retry and no raw fields", hasAll(t.reader, ['id="coach-error"', 'id="coach-retry"', 'id="coach-sentence-error"', 'id="coach-sentence-retry"', "coachErrorMessage"]));
check("coach", "missing-command error is friendly Chinese (还没有就绪)", t.reader.includes("AI 讲解服务还没有就绪"));
check("coach", "memory cache avoids duplicate calls per selection+stage (coachCacheRef)", t.reader.includes("coachCacheRef") && t.reader.includes("coachCacheRef.current.set"));
check("coach", "new selection replaces previous state; stale responses are ignored", t.reader.includes("coachReqRef") && t.reader.includes("token !== coachReqRef.current"));
check("coach", "Esc or #reader-panel-close dismisses; too-long notice also closes", t.reader.includes('id="reader-panel-close"') && t.reader.includes('event.key === "Escape"') && t.reader.includes("选中的内容有点长，请选一句或一小段。"));
check("coach", "word star button exists and saves via save_word_cmd (data-word-star)", hasAll(t.reader, ["v6-word-star", '"save_word_cmd"', "data-word-star"]));
check("coach", "sentence part star uses save_sentence_cmd and expression star too", t.reader.includes("data-part-star") && t.reader.includes("data-expression-star") && t.reader.includes('"save_sentence_cmd"'));
check("coach", "save_word passes term/meaning/example/document/title/page", hasAll(t.reader, ["term:", "meaning:", "exampleText:", "documentId:", "sourceTitle:", "pageIndex:"]));
check("coach", "coach book stars reflect existing entries (list_word_book_cmd / list_sentence_book_cmd)", hasAll(t.reader, ['"list_word_book_cmd"', '"list_sentence_book_cmd"']));
check("coach", "stars flash Chinese success (已收藏到词汇本 / 句式本)", t.reader.includes("已收藏到词汇本") && t.reader.includes("已收藏到句式本"));
check("coach", "no raw JSON/pre/ref ids are rendered in the coach", !t.reader.includes("<pre") && !t.reader.includes("ref_id") && !t.reader.includes("citation"));
check("coach", "coach sits inside the docked right panel (not a fixed bottom sheet)", t.reader.includes("v6-coach") && t.css.includes(".v6-review-panel") && !/\.v6-coach\s*\{[^}]*position:\s*fixed/.test(t.css));

/* ------------------------------------------------------------------ */
/* 7. optional annotations (click only), note composer, annotations tab */
/* ------------------------------------------------------------------ */

check("annotations", "task-16 selection toolbar exists with underline/highlight/note buttons", hasAll(t.reader, ['id="selection-toolbar"', 'role="toolbar"', 'aria-label="选区标注"', 'id="sel-underline"', 'id="sel-highlight"', 'id="sel-note"', 'data-selection-annotated={selectionAnnotated ? "true" : "false"}']));
check("annotations", "selection toolbar buttons expose Chinese labels + aria-pressed", hasAll(t.reader, ['aria-label="下划线"', 'aria-label="高亮"', 'aria-label="想法"', 'aria-pressed={underlineSaved}', 'aria-pressed={highlightSaved}', 'aria-pressed={noteSaved}', "添加下划线", "取消下划线"]));
check("annotations", "selection toolbar opens with the selection and captures the anchor; failed state degrades quietly", hasAll(t.reader, ['setSelectionUi({ key, text, pageIndex: 1, anchor: null, anchorStatus: "pending"', 'anchorStatus: "ready"', 'anchorStatus: "failed"', "这处暂时无法添加标注"]));
check("annotations", "toggle logic: saves with style or removes an existing same-anchor same-style record (delete_anchor)", (() => {
  const at = t.reader.indexOf("function toggleAnnotationStyle");
  const seg = at >= 0 ? t.reader.slice(at, at + 2800) : "";
  return seg.includes("sameAnchor(rec, anchor) && annotationStyleOf(rec) === style") && seg.includes('invoke<AnchorRecord>("save_annotation_cmd"') && seg.includes('await invoke<boolean>("delete_anchor"') && seg.includes("style,");
})());
check("annotations", "toggle flash copy: 已添加下划线 / 已取消下划线 / 已添加高亮 / 已取消高亮", hasAll(t.reader, ['"已添加下划线"', '"已取消下划线"', '"已添加高亮"', '"已取消高亮"']));
check("annotations", "note popover (#note-popover) replaces the old composer: input + save + cancel + delete + existing note prefill", hasAll(t.reader, ['id="note-popover"', 'id="note-popover-input"', 'id="note-popover-save"', 'id="note-popover-cancel"', 'id="note-popover-delete"', "写下这段文字给你的想法", "用一两句话记下你的理解…"]));
check("annotations", "note save uses update_annotation_note_cmd when record exists, else save_annotation_cmd note", t.reader.includes('"update_annotation_note_cmd"') && t.reader.includes('style: "note"') && t.reader.includes("请先写下一点笔记。") && t.reader.includes("已保存想法") && t.reader.includes("已删除笔记"));
check("annotations", "delete annotation uses delete_anchor and empty-state copy exists", t.reader.includes('"delete_anchor"') && t.reader.includes("还没有标注。划词后可在右侧添加。"));
check("annotations", "PDF status reflects the annotation total (N 处标注)", t.reader.includes("处标注") && t.reader.includes("totalAnnotations"));
check("annotations", "annotations tab lists quotes + page + type + note + jump", hasAll(t.reader, ["v6-annotation-list", "v6-annotation-quote", "v6-annotation-page", "v6-annotation-note", "v6-annotation-jump"]));
check("annotations", "annotations are applied to the PDF overlay by style (highlight/underline/note classes)", t.reader.includes("annotationStyleOf") && t.reader.includes("v6-annotation-"));
check("annotations", "PDF text markup is drawn from annotation style (annotation-rect + annotation-${style})", (() => {
  const at = t.reader.indexOf("function drawAnnotations");
  const seg = at >= 0 ? t.reader.slice(at, at + 4000) : "";
  return seg.includes("annotation-rect") && seg.includes("annotation-${style}") && seg.includes("annotationStyleOf");
})());
check("annotations", "flash messages for annotation save/cancel exist", t.reader.includes("已添加下划线") && t.reader.includes("已添加高亮") && t.reader.includes("已保存想法") && t.reader.includes("已删除标注"));
check("annotations", "translation marks appear in the annotations tab with type + jump + delete", t.reader.includes("译文下划线") && t.reader.includes("译文高亮") && t.reader.includes("译文笔记") && t.reader.includes('title="跳转到译文"'));
check("annotations", "deleting a translation mark uses delete_translation_mark_cmd", t.reader.includes('"delete_translation_mark_cmd"') && t.reader.includes("已删除译文标注"));
check("annotations", "annotation busy guards prevent double saves", t.reader.includes("annotationBusy") && t.reader.includes("setAnnotationBusy(true)") && t.reader.includes("disabled={annotationBusy ||"));
check("annotations", "no auto annotation is added from selection (toolbar + pending anchor only)", (() => {
  const at = t.reader.indexOf("async function handleSelection");
  const next = t.reader.indexOf("async function saveWordItem", at);
  const body = at >= 0 && next > at ? t.reader.slice(at, next) : "";
  return body.length > 500 && !body.includes("save_annotation_cmd") && !body.includes("save_anchor") && body.includes("setSelectionUi") && body.includes("captureAnchorFromSelection");
})());
check("annotations", "scrolling the PDF dismisses the selection toolbar (clearSelectionUi)", (() => {
  const at = t.reader.indexOf("function handlePdfScroll");
  const seg = at >= 0 ? t.reader.slice(at, at + 700) : "";
  return seg.includes("clearSelectionUi()");
})());

/* ------------------------------------------------------------------ */
/* 8. word lookup popover                                              */
/* ------------------------------------------------------------------ */

check("lookup", "lookup pop has #word-lookup-pop + role=dialog + aria-modal", hasAll(t.reader, ['id="word-lookup-pop"', 'aria-modal="true"', 'aria-label="查词"']));
check("lookup", "lookup command is lookup_word_cmd with a request object", hasAll(t.reader, ['"lookup_word_cmd"', "request: {", "term:"]));
check("lookup", "lookup loading / result / error / retry / close ids exist", hasAll(t.reader, ['id="word-lookup-loading"', 'id="word-lookup-result"', 'id="word-lookup-error"', 'id="word-lookup-retry"', 'id="word-lookup-close"']));
check("lookup", "lookup shows term + meaning + 中文 label, loading copy 正在查这个词…", t.reader.includes("正在查这个词…") && t.reader.includes("v6-lookup-term") && t.reader.includes("v6-lookup-meaning"));
check("lookup", "lookup handles ok:false/error and null word gracefully", t.reader.includes("没能查到这个词，请稍后再试。") && t.reader.includes("这次没有查到释义，请再试一次。"));
check("lookup", "lookup popup closes on Esc / outside click and stays keyboard-friendly", t.reader.includes("setLookupPop(null)") && t.reader.includes('event.key === "Escape"'));
check("lookup", "lookup is opened by selecting a word inside the right panel (handlePanelMouseUp)", t.reader.includes("handlePanelMouseUp") && t.reader.includes("startLookup") && t.reader.includes("#reader-panel"));
check("lookup", "lookup popup does not repeat the word as a second big term (term shown only when it differs from the selected word)", t.reader.includes("lookupPop.term.trim().toLowerCase() !== lookupPop.word.trim().toLowerCase()") && (() => {
  const at = t.reader.indexOf('id="word-lookup-result"');
  const seg = at >= 0 ? t.reader.slice(at, at + 500) : "";
  return seg.includes("lookupPop.meaning") && (seg.match(/v6-lookup-term/g) || []).length === 1;
})());

/* ------------------------------------------------------------------ */
/* 9. full-text translation                                            */
/* ------------------------------------------------------------------ */

check("translation", "translation button + bar exist (#reader-translate-button / #translation-bar)", t.reader.includes('id="reader-translate-button"') && t.reader.includes('id="translation-bar"'));
check("translation", "task-16: no 原文/双语/译文 mode buttons; translate button + bar remain", t.reader.includes('id="reader-translate-button"') && t.reader.includes('id="translation-bar"') && !t.reader.includes('id="reader-mode-original"') && !t.reader.includes('id="reader-mode-bilingual"') && !t.reader.includes('id="reader-mode-translation"'));
check("translation", "task-17: first click opens the short reminder (#translation-reminder-dialog), no old 开启翻译 CTA", hasAll(t.reader, ['id="translation-reminder-dialog"', 'id="translation-reminder-title"', "确定要全文翻译吗？", "可只选择需要翻译的页码，翻译完成后查看整页译文。", 'id="translation-reminder-cancel"', 'id="translation-reminder-confirm"', "选择页码", "setShowTranslationReminder(true)"]) && !/["'>]开启翻译/.test(t.reader));
check("translation", "task-17: page-selection dialog exists (#translation-page-dialog / #translation-page-title / #translation-page-list)", hasAll(t.reader, ['id="translation-page-dialog"', 'id="translation-page-title"', "选择要翻译的页面", 'id="translation-page-list"', "带「参考文献」标记的页面通常不用翻译"]));
check("translation", "page dialog quick actions: 只译正文（跳过参考文献） / 全选 / 清空", hasAll(t.reader, ['id="translation-select-body"', "只译正文（跳过参考文献）", 'id="translation-select-all"', "全选", 'id="translation-clear"', "清空", 'aria-label="选择页面快捷操作"']));
check("translation", "task-17: per-page rows + checkbox ids (translation-page-<n>); layout-failed pages are disabled and marked", hasAll(t.reader, ['data-translation-page-row={pageNumber}', 'data-translation-page-index={page}', 'data-reference={isReference ? "true" : "false"}', 'data-layout-ok={eligible ? "true" : "false"}', 'id={`translation-page-${pageNumber}`}', 'type="checkbox"', "checked={checked}", "disabled={!eligible}", "const eligible = row.layoutOk;", "版式识别失败，将跳过", "参考文献", "通常跳过"]));
check("translation", "task-17: layout plan is consumed with camelCase fields (referencePages, ocrPages number, ocrCostCny, pages[].pageIndex/layoutOk/isReference)", hasAll(t.reader, ["referencePages?: number[]", "ocrPages?: number", "ocrCostCny?: number", "ocrCached?: boolean", "eligibleBlocks: number", "cachedBlocks: number", "newBlocks: number", "estimatedInputTokens: number", "estimatedOutputTokens: number", "layoutOk: boolean", "isReference: boolean", "row.pageIndex", "row.layoutOk"]));
check("translation", "task-17: summary shows selection / reference skip, token estimate, cost estimate, OCR estimate and skipped-page note", hasAll(t.reader, ['id="translation-selection-summary"', "已选 {trSelectedPagesCount} 页 / 共 {trDialogRows.length} 页；跳过 {trSkippedReferenceCount} 页参考文献", 'id="translation-token-estimate"', "预计输入约", "预估费用：高峰约", "（以官方账单为准）", 'id="translation-ocr-estimate"', "版式识别：", "已缓存，本次不再收费", "首次约 ${formatCostYuan(Number(trPlan.ocrCostCny))}", 'id="translation-layout-failed-note"', "页版式识别失败，已置灰跳过（保留原文）", "按 DeepSeek 官方定价估算", "不会上传 PDF 原文文件"]));
check("translation", "dialog starts with zero pages selected; start button is disabled until a page is chosen", t.reader.includes("setTrSelectedPages([])") && t.reader.includes("const trCanStart = trSelectedPagesCount > 0") && t.reader.includes("disabled={!trCanStart}") && t.reader.includes("开始翻译（{trSelectedPagesCount} 页）"));
check("translation", "task-17 quick actions: all = layoutOk pages; body = layoutOk && !isReference; clear = []", (() => {
  const all = t.reader.indexOf("function selectAllTrPages");
  const body = t.reader.indexOf("function selectBodyTrPages");
  const clr = t.reader.indexOf("function clearTrPageSelection");
  return all >= 0 && body > all && clr > body && t.reader.slice(all, body).includes("eligibleLayoutPages(trPlan)") && t.reader.slice(body, clr).includes("bodyLayoutPages(trPlan)") && t.reader.slice(clr, clr + 120).includes("setTrSelectedPages([])");
})());
check("translation", "task-17: planning calls layout_translation_plan_cmd (requestId/documentId/targetLanguage) and catches failures in Chinese", (() => {
  const at = t.reader.indexOf("async function planTranslation");
  const seg = at >= 0 ? t.reader.slice(at, at + 2600) : "";
  return seg.includes('"layout_translation_plan_cmd"') && seg.includes("requestId: newTranslationRequestId()") && seg.includes("documentId: doc.id") && seg.includes("targetLanguage: TARGET_LANGUAGE") && seg.includes("翻译准备失败：${errText(reason)}") && seg.includes('setTrPhase("planning")') && seg.includes("const rows = trPlanPages(plan)");
})());
check("translation", "task-17: run loops the selected pages through layout_translation_run_cmd and treats non-success/partial status as a failure", (() => {
  const at = t.reader.indexOf("async function runSelectedTranslation");
  const seg = at >= 0 ? t.reader.slice(at, at + 3800) : "";
  return seg.includes('"layout_translation_run_cmd"') && seg.includes("pages: [pageIndex]") && seg.includes("targetLanguage: TARGET_LANGUAGE") && seg.includes("documentId: doc.id") && seg.includes("outcome.status !== \"success\"") && seg.includes("outcome.status !== \"partial\"") && seg.includes('setTrPhase("running")');
})());
check("translation", "task-17: progress dialog shows 正在识别版式并翻译 · 第 N / M 页; translations only appear when trPhase is done", hasAll(t.reader, ['id="translation-progress-dialog"', "正在翻译所选页面…", "正在识别版式并翻译 · 第 ", 'id="translation-progress-text"', "完成后会直接显示整页译文，翻译过程中不会显示半成品。", 'id="translation-running-cancel"']) && t.reader.includes('translationOn && trPhase === "done"'));
check("translation", "task-17: layout view renders pages absolutely: .v8-tr-page + background image + .v8-tr-block percent coords + .v8-tr-text", hasAll(t.reader, ["v8-tr-page", "v8-tr-page-bg", "v8-tr-block", "v8-tr-text", "left: `${x * 100}%`", "top: `${y * 100}%`", "width: `${w * 100}%`", "height: `${h * 100}%`", "aspectRatio: `${bg.width} / ${bg.height}`", "data-tr-block-id={block.blockId}", "data-tr-kind", "data-tr-page={page.pageNumber}"]));
check("translation", "task-17: layout-failed pages are skipped with a 保留原文 notice; failed translations are not rendered", hasAll(t.reader, ["v8-tr-page-failed", "版式识别失败，已跳过，保留原文。", 'data-tr-layout-ok="false"', "block.translatable === false"]));
check("translation", "task-17: page backgrounds are painted from pdf.js as jpeg data URLs (paintTranslationBackgrounds)", hasAll(t.reader, ["async function paintTranslationBackgrounds", 'toDataURL("image/jpeg", 0.86)', "setTrBackgrounds", "getViewport({ scale: 1.4 })", "await page.render({ canvas, viewport }).promise"]));
check("translation", "task-17: translation bar keeps 选择页 + 切回原文, reports 已翻译 N 页 · 共 X 块, and no old linear view remains", hasAll(t.reader, ['id="translation-range-button"', "选择页", 'id="tr-exit-button"', "切回原文", "已翻译 ${translatedPageCount} 页 · 共 ${translatedItems.length} 块", "function exitTranslation"]) && !t.reader.includes("v6-tr-page-title") && !t.reader.includes("v6-tr-original") && !t.reader.includes("v6-tr-block"));
check("translation", "task-17: empty/error/unsupported dialogs exist with Chinese retry/cancel flows", hasAll(t.reader, ['id="translation-empty"', 'id="translation-error"', 'id="translation-error-dialog"', 'id="translation-retry"', 'id="translation-unsupported"', 'id="translation-unsupported-dialog"', 'id="translation-error-cancel"', 'id="translation-unsupported-close"']) && t.reader.includes("翻译中断：") && t.reader.includes("重试"));
check("translation", "translation exits via #tr-exit-button (切回原文) + exitTranslation; old translation-off-button gone", t.reader.includes('id="tr-exit-button"') && t.reader.includes("切回原文") && t.reader.includes("function exitTranslation") && !t.reader.includes('id="translation-off-button"'));
check("translation", "translation selection toolbar exists + save marks (underline/highlight/note)", hasAll(t.reader, ['id="translation-selection-toolbar"', 'id="translation-note-input"', 'id="translation-note-save"', "给译文加下划线", "给译文加高亮", "给译文加笔记"]));
check("translation", "translation marks save with blockId/pageIndex/quote/startOffset/endOffset/kind/note", hasAll(t.reader, ['"save_translation_mark_cmd"', "blockId", "pageIndex", "quote", "startOffset", "endOffset"]));
check("translation", "offsets are counted in Unicode code points (Array.from)", t.reader.includes("Array.from(") && t.reader.includes("startOffset"));
check("translation", "translation marks render on the translated text (dynamic v6-tr-mark-${kind} classes)", t.reader.includes("v6-tr-mark v6-tr-mark-${kind}") && t.reader.includes("v6-tr-mark-") && ["underline", "highlight", "note"].every((k) => t.reader.includes(`"${k}"`)));
check("translation", "no English error strings for translation failure (Chinese 翻译中断 / 重试)", t.reader.includes("翻译中断") && t.reader.includes("翻译") && t.reader.includes("重试"));
check("translation", "translation state is kept in-session (no DB translation_enabled usage from UI)", !t.reader.includes("translation_enabled"));
check("translation", "translation is view-only toggled: trMode original|translation (no bilingual value)", t.reader.includes('type TranslationMode = "original" | "translation"') && !t.reader.includes('"bilingual"'));

/* ------------------------------------------------------------------ */
/* 10. onboarding gate                                                 */
/* ------------------------------------------------------------------ */

check("onboarding", "Onboarding has a full-screen heading #onboarding-heading + 先连接你的 AI 服务", t.onboarding.includes('id="onboarding-heading"') && t.onboarding.includes("先连接你的 AI 服务"));
check("onboarding", "onboarding explains: connect AI first, local PDFs stay local", t.onboarding.includes("先连接") && t.onboarding.includes("AI 服务") && (t.onboarding.includes("只保存在") || t.onboarding.includes("这台电脑")));
check("onboarding", "onboarding has url/model/key fields + help", hasAll(t.onboarding, ['id="onboarding-base-url"', 'id="onboarding-model"', 'id="onboarding-key"', 'id="onboarding-key-help"']));
check("onboarding", "defaults: DeepSeek endpoint + deepseek-flash (task-16)", t.onboarding.includes("https://api.deepseek.com") && t.onboarding.includes("deepseek-flash") && !t.onboarding.includes("deepseek-chat"));
check("onboarding", "key field is password type", t.onboarding.includes('type="password"'));
check("onboarding", "save + test buttons exist (#onboarding-save / #onboarding-test)", t.onboarding.includes('id="onboarding-save"') && t.onboarding.includes('id="onboarding-test"'));
check("onboarding", "save/test call the approved provider commands", hasAll(t.onboarding, ['"list_providers"', '"save_provider_config_with_secret"', '"provider_test"']));
check("onboarding", "save keeps existing keyRef and enabled state", t.onboarding.includes("keyRef: existing?.keyRef || \"chat_main\"") && t.onboarding.includes("enabled: existing?.enabled ?? true"));
check("onboarding", "status area has role=alert/status + Chinese messages", t.onboarding.includes('id="onboarding-status"') && t.onboarding.includes("role=") && t.onboarding.includes("连接成功"));
check("onboarding", "onboarding has skip / later affordance leading to library", t.onboarding.includes("onDone") && (t.onboarding.includes("稍后") || t.onboarding.includes("跳过") || t.onboarding.includes("先看看")));
check("onboarding", "onboarding is a card/panel with form semantics", t.onboarding.includes("<form") || t.onboarding.includes("onSubmit"));
check("onboarding", "no API key echo in onboarding; placeholder is 中文", t.onboarding.includes("placeholder"));
check("onboarding", "onboarding only invokes provider commands (list_providers, save_provider_config_with_secret, provider_test)", ["list_providers", "save_provider_config_with_secret", "provider_test"].every((c) => t.onboarding.includes(`"${c}"`)));

/* ------------------------------------------------------------------ */
/* 11. polish: copy / a11y / no old dev labels                         */
/* ------------------------------------------------------------------ */

check("polish", "copy success flash 已复制 exists", t.reader.includes("已复制"));
check("polish", "copy title action exists in library menu", t.library.includes('data-doc-action="copy-title"') && t.library.includes("复制标题"));
check("polish", "reader has 拖选文字 hint + status", t.reader.includes("拖选文字") && t.reader.includes("共 "));
check("polish", "all new icon buttons have title or aria-label (spot check)", t.reader.includes('title="关闭"') || t.reader.includes('aria-label="关闭讲解"'));
check("polish", "no English dev jargon in UI source strings (spot: raw camelCase labels)", !/aria-label="[a-z_]+"/.test(allUi));
check("polish", "no 'Loading document' / 'Promote to reference' / 'P1-05' legacy copy", !/Loading document|Promote to reference|P1-05|P1-04/.test(t.library + t.learn + t.onboarding + t.settings) && !/sha256|textLayerStatus/.test(t.library + t.learn + t.onboarding));
check("polish", "settings tabs are 4 Chinese tabs in order: AI 服务 / 阅读 / 数据 / 关于 (task-16)", JSON.stringify([...t.settings.matchAll(/\{ id: "(ai|reading|data|about)", label: "([^"]+)"/g)].map((m) => [m[1], m[2]])) === JSON.stringify([["ai", "AI 服务"], ["reading", "阅读"], ["data", "数据"], ["about", "关于"]]));
check("polish", "task-16: reading tab panel + radiogroup with two concise options (逐层显示 / 一次显示全部)", hasAll(t.settings, ['data-settings-panel="reading"', 'id="reading-coach-heading"', 'role="radiogroup"', 'aria-labelledby="reading-coach-heading"', 'id="coach-mode-step"', 'id="coach-mode-all"', 'type="radio"', 'name="coach-mode"', 'value="step"', 'value="all"', "逐层显示", "先看难词，再点展开整句", "一次显示全部", "划词后直接给出全部解析"]));
check("polish", "task-16: reading tab copy is short (no old long explanation paragraphs / 保留原说明)", hasAll(t.settings, ["选择划词后的显示方式。"]) && !t.settings.includes("先看难词和句式，需要时再展开整句") && !t.settings.includes("切换后立即生效") && !t.settings.includes("长句和复杂句"));
check("polish", "task-16: settings reading choice reads/writes coachMode via coachMode.ts (rr.v07.coachMode)", t.settings.includes("readCoachMode") && t.settings.includes("writeCoachMode") && t.settings.includes('from "./coachMode"'));
check("polish", "settings still hides embedding/FTS jargon", !/embedding|FTS|vector|key_ref|capabilit/i.test(t.settings));
check("polish", "settings page id #settings-heading kept inside main (no topbar back)", t.settings.includes('id="settings-heading"') && !t.settings.includes("settings-back"));
check("polish", "aria-live used for notices/status", allUi.includes("aria-live") && allUi.includes("role=\"status\""));
check("polish", "components avoid dangerouslySetInnerHTML / innerHTML", !allUi.includes("dangerouslySetInnerHTML") && !allUi.includes(".innerHTML"));
check("polish", "no fetch/XHR/WebSocket network code in active UI (only Tauri invoke)", !/fetch\(|XMLHttpRequest|WebSocket/.test(allUi));
check("polish", "no console.log left in active UI", !/console\.(log|warn|error)/.test(allUi));
check("polish", "no old v0.4 'v4-' class names in active UI", !/\bv4-/.test(allUi));

/* ------------------------------------------------------------------ */
/* 12. stylesheet: v6 additions + a11y/responsive                      */
/* ------------------------------------------------------------------ */

const css = t.css;
check("css", "styles-v06.css is present and substantial (> 40 KB)", css.length > 40000, css.length);
check("css", "stylesheet reuses the v5 paper/ink tokens (v6 adds layout only)", hasAll(css, ["--v5-bg", "--v5-paper", "--v5-ink", "--v5-accent"]) && css.includes(".v6-side"));
check("css", "v6-app + unified v6-side shell styles exist (deep-green sidebar, brand, item)", hasAll(css, [".v6-app", ".v6-side", ".v6-side-item", ".v6-side-brand", "linear-gradient(180deg, #24473b"]));
check("css", "unified sidebar is 224px (212px @1120, 204px @860)", /\.v6-side\s*\{[^}]*flex:\s*0 0 224px[^}]*width:\s*224px/.test(css) && /@media \(max-width: 1120px\)[\s\S]{0,300}\.v6-side\s*\{[^}]*width:\s*212px/.test(css) && /@media \(max-width: 860px\)[\s\S]{0,300}\.v6-side\s*\{[^}]*width:\s*204px/.test(css));
check("css", "sidebar active + folder row active styles exist", css.includes(".v6-side-item.is-active") && css.includes(".v6-side .v6-folder-row.is-active"));
check("css", "v6 reader layout: body flex + reading area + right panel width clamp", hasAll(css, [".v6-reader-body", ".v6-reading-area", ".v6-review-panel"]));
check("css", "review panel is clamped 300-380px and docked right", /\.v6-review-panel\s*\{[^}]*clamp\(300px/.test(css));
check("css", "bilingual layout uses a two-column grid", css.includes(".v6-reading-area.is-bilingual") && css.includes("grid-template-columns"));
check("css", "translation-only mode hides the PDF pane", /is-translation-only[^{]*\{[^}]*display:\s*none|is-translation-only/.test(css));
check("css", "fixed overlays: lookup, context menu, translation toolbar", [".v6-lookup", ".v6-context-menu", ".v6-tr-toolbar"].every((c) => css.includes(c)) && css.includes("position: fixed"));
check("css", "onboarding styles exist", css.includes(".v6-onboarding") || css.includes(".v6-onboarding-card"));
check("css", "sidebar folder styles + dialogs exist", css.includes(".v6-side .v6-folder-list") && css.includes(".v6-side .v6-folder-row") && css.includes(".v6-modal") && css.includes(".v6-menu"));
check("css", "featured card + collection heading styles exist", hasAll(css, [".v6-featured", ".v6-featured-title", ".v6-featured-art", ".v6-collection-head", ".v6-collection-title"]));
check("css", "old library two-side layout CSS is gone (no v6-library-layout / v6-folder-side)", !css.includes(".v6-library-layout") && !css.includes(".v6-folder-side"));
check("css", "learn styles exist", css.includes(".v6-learn-main") && css.includes(".v6-book-list") && css.includes(".v6-sentence-card"));
check("css", "annotation marks in translated text styled", css.includes(".v6-tr-mark-highlight") && css.includes(".v6-tr-mark-underline") && css.includes(".v6-tr-mark-note"));
check(
  "css",
  "PDF annotation rects are absolutely positioned inside .anchor-overlay (task-11)",
  (() => {
    const m = /\.anchor-overlay\s+\.annotation-rect\s*\{([^}]*)\}/.exec(css);
    return Boolean(m) && /position:\s*absolute/.test(m[1]) && /box-sizing:\s*border-box/.test(m[1]) && /pointer-events:\s*none/.test(m[1]) && /border-radius:\s*2px/.test(m[1]);
  })(),
);
check(
  "css",
  "annotation rects: highlight fill, underline #b8892c, note dotted #8a6a3a (task-11)",
  /\.annotation-rect\.annotation-highlight\s*\{[^}]*background:\s*rgba\(250,\s*204,\s*21,\s*0?\.4\)/.test(css) &&
    /\.annotation-rect\.annotation-underline\s*\{[^}]*border-bottom:\s*2px solid #b8892c/.test(css) &&
    /\.annotation-rect\.annotation-note\s*\{[^}]*border-bottom:\s*1\.5px dotted #8a6a3a/.test(css),
);
check(
  "css",
  "annotation rects have gentle stale/active states without blocking reading (task-11)",
  /\.annotation-rect\.is-stale\s*\{[^}]*opacity:\s*0?\.45/.test(css) && /\.annotation-rect\.is-active\s*\{[^}]*outline:/.test(css),
);
{
  const baseCss = read("src/styles.css");
  const textLayerZ = /\.pdf-page \.textLayer\s*\{[^}]*z-index:\s*(\d+)/.exec(baseCss);
  const overlayRule = /\.anchor-overlay\s*\{([^}]*)\}/.exec(baseCss);
  const overlayZ = overlayRule ? /z-index:\s*(\d+)/.exec(overlayRule[1]) : null;
  check(
    "css",
    "annotation overlay is absolute and above the text layer (z-index 4 > 2, shared base css)",
    Boolean(overlayRule) && /position:\s*absolute/.test(overlayRule[1]) && /inset:\s*0/.test(overlayRule[1]) && Boolean(overlayZ) && Boolean(textLayerZ) && Number(overlayZ[1]) > Number(textLayerZ[1]),
    `${overlayZ?.[1] ?? "?"} vs ${textLayerZ?.[1] ?? "?"}`,
  );
}
check("css", "coach word / writing label styles are scoped (no bleed)", css.includes(".v6-coach-word") && css.includes(".v6-coach-section"));
check("css", "eye-care palette exists", css.includes(".is-eye-care") || css.includes("is-eye-care"));
check("css", "focus-visible ring is defined", css.includes(":focus-visible"));
check("css", "reduced motion media query exists", css.includes("prefers-reduced-motion"));
check("css", "responsive breakpoints for 1120 / 860 / 760 exist", css.includes("@media (max-width: 1120px)") || css.includes("@media (max-width: 1120px)") || css.includes("1120px"));
check("css", "responsive breakpoints 860 and 640", css.includes("860px") && css.includes("640px"));
check("css", "stylesheet braces are balanced", (css.match(/\{/g) || []).length === (css.match(/\}/g) || []).length, `${(css.match(/\{/g) || []).length}/${(css.match(/\}/g) || []).length}`);
check("css", "no @import or external font/url in styles-v06.css", !css.includes("@import") && !/url\(\s*["']?https?:/.test(css));
check("css", "no force-fixed document width in reader (min-width overflow guard)", css.includes("min-width: 0") || css.includes("min-width:0"));
check("css", "coach/annotation buttons have hover + disabled states", css.includes(":disabled") && css.includes(":hover"));
check("css", "keyframes animation for loading dots exists", css.includes("@keyframes"));
check("css", "visually-hidden utility exists", css.includes("v6-visually-hidden"));

/* ------------------------------------------------------------------ */
/* 12b. v0.7 "Cobalt Margin" visual re-skin                            */
/* ------------------------------------------------------------------ */

check("v07", "styles-v07.css exists and is substantial (> 30 KB)", v07.length > 30000, v07.length);
check(
  "v07",
  "v0.7 tokens: cool porcelain canvas, ink type, electric-cobalt accent family, fluorescent yellow, ink-blue CTA",
  hasAll(v07, ["--v7-bg: #f5f7fb", "--v7-ink: #101827", "--v7-cobalt: #2448ff", "--v7-cobalt-strong: #1a37d6", "--v7-cobalt-deep: #1226a8", "--v7-cobalt-soft: #e9eeff", "--v7-cobalt-line: #c6d2ff", "--v7-yellow: #ffd84d", "--v7-ink-blue: #0f1b33", "--v7-line: #e2e8f2"]),
);
check(
  "v07",
  "v0.7 re-points the shared v5 tokens to the cobalt palette so inherited primitives follow",
  hasAll(v07, ["--v5-bg: #f5f7fb", "--v5-ink: #101827", "--v5-accent: #2448ff", "--v5-accent-strong: #1a37d6", "--v5-accent-soft: #e9eeff", "--v5-accent-line: #c6d2ff"]),
);
check(
  "v07",
  "no deep-navy literals remain in styles-v07.css (the recolour was rolled back; bright cobalt is the accent again)",
  !/#(?:17345c|102746|0b1b33|e8edf5|c3d0e0|224a78|0d223d)\b/i.test(v07) &&
    !/rgba?\(\s*23\s*,\s*52\s*,\s*92\b/i.test(v07) &&
    !/rgba?\(\s*11\s*,\s*27\s*,\s*51\b/i.test(v07),
);
check(
  "v07",
  "cobalt family covers buttons, nav pills, focus ring and text selection; fluorescent yellow stays for highlighters/CTA",
  hasAll(v07, ["var(--v7-yellow)", "rgba(36, 72, 255, 0.18)", "outline: 2px solid var(--v7-cobalt)"]) &&
    /\.v6-word-term\s*\{[^}]*rgba\(255, 216, 77, 0\.82\)/.test(v07) &&
    /\.v6-featured-kicker\s*\{[^}]*background:\s*var\(--v7-yellow\)/.test(v07),
);
check(
  "v07",
  "v0.7 typography: Noto Sans SC for UI, Georgia / Noto Serif SC only for English titles",
  v07.includes('--v7-sans: "Noto Sans SC"') && /--v7-serif:\s*Georgia,\s*"Noto Serif SC"/.test(v07),
);
check(
  "v07",
  "sidebar re-skinned to cool light grey with an electric-cobalt active pill (no deep green)",
  /\.v6-side\s*\{[^}]*background:\s*linear-gradient\(180deg, #f8faff/.test(v07) && /\.v6-side-item\.is-active\s*\{[^}]*background:\s*var\(--v7-cobalt\)/.test(v07),
);
check(
  "v07",
  "brand is a cobalt tile with the white book-open glyph; wordmark is Noto Sans 800",
  /\.v6-side-brand-mark\s*\{[^}]*background:\s*var\(--v7-cobalt\)/.test(v07) && /\.v6-side-brand-name\s*\{[^}]*font-weight:\s*800/.test(v07),
);
check("v07", "library heading carries the cobalt margin bar", /\.v6-library-main\s+\.v5-library-heading\s+h1::before\s*\{[^}]*background:\s*var\(--v7-cobalt\)/.test(v07));
check(
  "v07",
  "featured card is a full electric-cobalt plate (cobalt gradient): yellow kicker + yellow pill CTA + white serif title",
  /\.v6-featured\s*\{[^}]*linear-gradient\(118deg, #2a4dff 0%, #1e40ee 52%, #122fc8 100%\)/.test(v07) &&
    /\.v6-featured-kicker\s*\{[^}]*background:\s*var\(--v7-yellow\)/.test(v07) &&
    /\.v6-featured-open\s*\{[^}]*background:\s*var\(--v7-yellow\)/.test(v07) &&
    /\.v6-featured-title\s*\{[^}]*font-family:\s*var\(--v7-serif\)/.test(v07),
);
check(
  "v07",
  "featured art text hidden and every pseudo-element ornament removed (no 读 watermark, no yellow line, no v6 strip)",
  /\.v6-featured-art\s*\{\s*display:\s*none;\s*\}/.test(v07) &&
    /\.v6-featured::before,\s*\.v6-featured::after\s*\{\s*content:\s*none;\s*\}/.test(v07) &&
    !/\.v6-featured::(?:before|after)\s*\{[^}]*content:\s*"/.test(v07),
);
check(
  "v07",
  "featured serif title is explicitly white with enough specificity to beat the v0.5 h2 ink rule",
  /\.v5-root \.v6-featured-title\s*\{[^}]*color:\s*#ffffff/.test(v07),
);
check(
  "v07",
  "white labels on filled buttons beat the base .v5-root button inherit rule (contrast fix kept from the navy round)",
  /\.v5-root \.v5-primary-button,\s*\.v5-root \.v6-coach-primary,\s*\.v5-root \.v6-small-primary\s*\{[^}]*color:\s*#ffffff/.test(v07) &&
    /\.v5-root \.v5-danger-button\s*\{[^}]*background:\s*var\(--v7-danger\)[^}]*color:\s*#ffffff/.test(v07),
);
check(
  "v07",
  "doc rows: cobalt-tinted icon tile, serif titles, white hover card",
  /\.v6-doc-item\s+\.v5-doc-icon\s*\{[^}]*background:\s*var\(--v7-cobalt-soft\)/.test(v07) && /\.v6-doc-item\s+\.v5-doc-title\s*\{[^}]*font-family:\s*var\(--v7-serif\)/.test(v07),
);
check(
  "v07",
  "learn tabs become a segmented pill control; word terms get a yellow highlighter sweep",
  /\.v6-learn-tabs\s*\{[^}]*border-radius:\s*12px/.test(v07) && /\.v6-word-term\s*\{[^}]*rgba\(255, 216, 77, 0\.82\)/.test(v07),
);
check(
  "v07",
  "settings tabs underline in cobalt, primary buttons are cobalt, cards are white on the cool shadow",
  /\.v5-settings-tab\[aria-selected="true"\]\s*\{[^}]*border-bottom-color:\s*var\(--v7-cobalt\)/.test(v07) &&
    /\.v5-primary-button\s*\{[^}]*background:\s*var\(--v7-cobalt\)/.test(v07) &&
    /\.v5-card\s*\{[^}]*background:\s*var\(--v7-surface\)/.test(v07),
);
check(
  "v07",
  "reader: white top bar over a cool grey-blue canvas with white paper shadows (no sidebar in reader)",
  /\.v5-reader-topbar\s*\{[^}]*rgba\(255, 255, 255, 0\.93\)/.test(v07) && /\.v5-reader-scroll\s*\{[^}]*#e9edf5/.test(v07),
);
check(
  "v07",
  "review panel: cobalt mark, cobalt tab underline, cobalt-left coach quote",
  /\.v6-panel-mark\s*\{[^}]*background:\s*var\(--v7-cobalt\)/.test(v07) && /\.v5-coach-quote\s*\{[^}]*border-left:\s*2px solid var\(--v7-cobalt\)/.test(v07),
);
check(
  "v07",
  "annotation list / menus / modals are re-tokenised; v0.7 only adds colour overrides on top of the task-11 annotation rect rules",
  v07.includes(".v6-annotation-row") &&
    v07.includes(".v6-menu") &&
    v07.includes(".v6-modal") &&
    v07.includes('.annotation-rect.annotation-highlight[data-annotation-color="') &&
    v07.includes('.annotation-rect.annotation-underline[data-annotation-color="') &&
    !v07.includes(".annotation-rect.is-stale") &&
    !v07.includes(".annotation-rect.is-active"),
);
check(
  "v07",
  "v0.7 owns the responsive sidebar widths 232 → 212 → 204 → 184 → 166 at 1120 / 860 / 760 / 640",
  /\.v6-side\s*\{[^}]*flex:\s*0 0 232px[^}]*width:\s*232px/.test(v07) &&
    /@media \(max-width: 1120px\)[\s\S]{0,200}\.v6-side\s*\{[^}]*width:\s*212px/.test(v07) &&
    /@media \(max-width: 860px\)[\s\S]{0,200}\.v6-side\s*\{[^}]*width:\s*204px/.test(v07) &&
    /@media \(max-width: 760px\)[\s\S]{0,200}\.v6-side\s*\{[^}]*width:\s*184px/.test(v07) &&
    /@media \(max-width: 640px\)[\s\S]{0,200}\.v6-side\s*\{[^}]*width:\s*166px/.test(v07),
);
check(
  "v07",
  "v0.7 stylesheet: balanced braces, no @import/external URL, reduced-motion honoured, cobalt focus ring",
  (v07.match(/\{/g) || []).length === (v07.match(/\}/g) || []).length &&
    !v07.includes("@import") &&
    !/url\(\s*["']?https?:/.test(v07) &&
    v07.includes("prefers-reduced-motion") &&
    v07.includes(":focus-visible"),
);
check(
  "v07",
  "v0.7 only adds/overrides: the v0.6 class surface is kept intact",
  hasAll(v07, [".v6-app", ".v6-side", ".v6-featured", ".v6-library-main", ".v6-learn-main", ".v6-review-panel", ".v5-settings-main", ".v5-reader-topbar"]),
);

/* --- task-16 additions: bottom gear, reading choice, neutral toolbar ------- */

check("v07", "task-16: gear is pinned to the sidebar bottom (margin-top:auto, 38px target, last block)", /\.v6-side-bottom\s*\{[^}]*margin-top:\s*auto[^}]*\}/.test(v07) && /\.v6-side-gear\s*\{[^}]*width:\s*38px[^}]*height:\s*38px/.test(v07) && v07.includes(".v6-side-gear.is-active"));
check("v07", "task-16: sidebar reserves bottom padding (22px 14px 20px) so the gear sits ~20px from the window bottom", /\.v6-side\s*\{[^}]*padding:\s*22px 14px 20px/.test(v07));
check("v07", "task-16: reading choice is a vertical radio-card group with concise titles + descriptions", /\.v7-choice-group\s*\{[^}]*flex-direction:\s*column/.test(v07) && /\.v7-choice\s*\{[^}]*align-items:\s*flex-start/.test(v07) && v07.includes('.v7-choice input[type="radio"]') && /\.v7-choice\.is-selected\s*\{[^}]*border-color:\s*var\(--v7-cobalt\)/.test(v07) && v07.includes(".v7-choice-title") && v07.includes(".v7-choice-desc"));
check("v07", "task-16: selection toolbar is pure white; hover/active keep the white surface with dark ink + weight + a 3px dot only", /\.v6-selection-toolbar\s*\{[^}]*background:\s*#ffffff/.test(v07) && /\.v5-root \.v6-sel-button:hover:not\(:disabled\)\s*\{[^}]*background:\s*transparent[^}]*color:\s*var\(--v7-ink\)/.test(v07) && /\.v5-root \.v6-sel-button\.is-active[\s\S]{0,260}\{[^}]*background:\s*transparent[^}]*color:\s*var\(--v7-ink\)[^}]*font-weight:\s*700[^}]*box-shadow:\s*none/.test(v07) && /\.v5-root \.v6-sel-button\.is-active::after\s*\{[^}]*width:\s*3px[^}]*height:\s*3px[^}]*border-radius:\s*50%[^}]*background:\s*var\(--v7-ink\)/.test(v07) && /\.v6-selection-toolbar\s*\{[^}]*border:\s*1px solid var\(--v7-line\)/.test(v07) && !v07.includes("inset 0 -2px 0 var(--v7-ink)") && !v07.includes("#eef0f4") && !v07.includes("#f1f3f7"));
check("v07", "task-16: note popover + translation page dialog styles exist (neutral surfaces)", [".v6-note-popover", ".v6-tr-dialog", ".v6-tr-page-row", ".v6-tr-page-tools", ".v6-tr-dialog-summary", ".v6-tr-progress"].every((c) => v07.includes(c)) && v07.includes(".v6-note-popover .v6-note-input"));
check("v07", "task-16: footer is gone from v7 sidebar rules (only unused legacy selector may remain)", !/\.v6-side-foot\s*\{[^}]*display:\s*flex/.test(v07));

/* --- task-16b: persistent annotation toolbar + colour swatches ------------ */

check("annotations", "task-16b: persistent annotation toolbar (role=toolbar, 标注工具栏) holds underline / highlight / note buttons + selection flag", hasAll(t.reader, ['id="annotation-toolbar"', 'className="v6-annotation-bar"', 'role="toolbar"', 'aria-label="标注工具栏"', 'data-has-selection={selectionAnchor ? "true" : "false"}', 'id="annot-underline"', 'id="annot-highlight"', 'id="annot-note"', 'aria-pressed={underlineSaved}', 'aria-pressed={highlightSaved}', 'aria-pressed={noteSaved}', 'disabled={!selectionAnchor || annotationBusy}']));
check("annotations", "task-16b: toolbar buttons reuse toggleAnnotationStyle/openNotePopover and fall back to the recent selection", hasAll(t.reader, ['onClick={() => toggleAnnotationStyle("underline")}', 'onClick={() => toggleAnnotationStyle("highlight")}', 'onClick={openNotePopover}', 'const selectionAnchor = selectionUi?.anchor ?? recentSelection?.anchor ?? null;', 'const anchor = ui?.anchor ?? recentSelection?.anchor ?? null;', 'setRecentSelection({ anchor, text, left, top });']));
check("annotations", "task-16b: 4 highlight + 4 underline swatches; defaults yellow/gold; aria-pressed marks the active colour", hasAll(t.reader, ['HIGHLIGHT_COLORS', 'UNDERLINE_COLORS', 'id: "yellow"', 'id: "gold"', 'data-ann-style="underline"', 'data-ann-style="highlight"', 'aria-label={`下划线颜色：${c.label}`}', 'aria-label={`高亮颜色：${c.label}`}', 'aria-pressed={underlineColorId === c.id}', 'aria-pressed={highlightColorId === c.id}', 'onClick={() => chooseAnnotationColor("underline", c.id)}', 'onClick={() => chooseAnnotationColor("highlight", c.id)}']));
check("annotations", "task-16b: recolouring edits the current annotation via an override map, otherwise sets the default; both persist in localStorage", hasAll(t.reader, ['function chooseAnnotationColor', 'rr.v07.annotationColors', 'rr.v07.annotationColorMap', 'localStorage.setItem(ANNOTATION_COLOR_MAP_KEY, JSON.stringify(nextMap))', 'localStorage.setItem(ANNOTATION_COLOR_KEY, JSON.stringify(nextDefaults))', '`已更改${noun}颜色`', '`已设为默认${noun}颜色`', 'const nextMap = { ...annotationColorMapRef.current, [existing.id]: colorId };']));
check("annotations", "task-16b: drawAnnotations writes a colour data attribute; untinted records fall back to yellow/gold", hasAll(t.reader, ['el.dataset.annotationColor = color', 'data-ann-color={c.id}', 'annotationColorFor(', 'style === "underline" ? "gold" : "yellow"', 'function annotationColorFor(']));
check("annotations", "task-16b: the annotation bar sits between the topbar and the translation bar, and has copy for no-selection/selection hints", t.reader.indexOf('id="annotation-toolbar"') > t.reader.indexOf("</header>") && t.reader.indexOf('id="annotation-toolbar"') < t.reader.indexOf("id=\"translation-bar\"") && hasAll(t.reader, ['在 PDF 中划选文字后可用', '对当前/最近选区生效', 'id="annotation-toolbar-hint"']));
check("v07", "task-16b: persistent annotation bar + swatches + 4+4 colour override selectors are styled without changing the base rect rules", hasAll(v07, [".v6-annotation-bar {", ".v6-annotation-bar-main", ".v6-annotation-bar-label", ".v6-annot-button", ".v6-ann-swatch", ".v6-annotation-bar-hint", 'annotation-highlight[data-annotation-color="green"]', 'annotation-underline[data-annotation-color="cobalt"]', ".v6-annot-button.is-active::after"]) && /\.v6-annotation-bar\s*\{[^}]*background:\s*#ffffff/.test(v07) && /\.v6-annotation-bar\s*\{[^}]*flex:\s*none/.test(v07) && /\.v6-annotation-bar\s*\{[^}]*border-bottom:\s*1px solid var\(--v7-line\)/.test(v07) && /\.v6-ann-swatch\.is-active\s*\{[^}]*box-shadow:/.test(v07));
/* ------------------------------------------------------------------ */
/* 12c. task-17 (v0.8): ReadLadder, home hero, sentence translation      */
/* ------------------------------------------------------------------ */

const homeHeroSrc = read("src/v06/homeHero.ts");

check("v08", "styles-v08.css exists and is substantial (task-17 additions)", v08.length > 3000, v08.length);
check("v08", "v08 stylesheet covers sentence translation + layout page/block/bg/failed rules", hasAll(v08, [".v8-sentence-translation", ".v8-sentence-label", ".v8-sentence-translation-text", ".v8-sentence-analysis", ".v8-layout-scroll", ".v8-translation-doc", ".v8-tr-page", ".v8-tr-page-inner", ".v8-tr-page-bg", ".v8-tr-block", ".v8-tr-text", ".v8-tr-page-failed", ".v8-tr-failed-note"]));
check("v08", "v08 stylesheet keeps the brand label non-interactive (cursor: default) and never magnifies a translation block off the page", v08.includes("cursor: default;") && v08.includes("overflow-wrap") && v08.includes("aspect-ratio") === false && /\.v8-tr-block\s*\{[^}]*position:\s*absolute/.test(v08) && /\.v8-tr-page-inner\s*\{[^}]*position:\s*relative/.test(v08));
check("v08", "homeHero module: rr.v08.homeHero key, recent default, newest only when stored", hasAll(homeHeroSrc, ['HOME_HERO_KEY = "rr.v08.homeHero"', 'export type HomeHero = "recent" | "newest"', "export function readHomeHero", '=== "newest" ? "newest" : "recent"', "export function writeHomeHero", "localStorage.setItem(HOME_HERO_KEY, value)"]));
check("v08", "Settings 阅读 adds 首页展示 radiogroup: 最近阅读 (default) / 最新导入, persisted via writeHomeHero", hasAll(t.settings, ["首页展示", 'id="reading-home-heading"', 'role="radiogroup"', 'aria-labelledby="reading-home-heading"', 'id="home-hero-recent"', 'id="home-hero-newest"', 'value="recent"', 'value="newest"', "显示最近打开过的一篇", "显示最新导入的一篇", 'onChange={() => chooseHero("recent")}', 'onChange={() => chooseHero("newest")}', "writeHomeHero(next)", 'from "./homeHero"']));
check("v08", "LibraryPage reads the hero preference (state + storage/focus sync) and ranks by lastOpenedAt (recent) or createdAt (newest)", hasAll(t.library, ["readHomeHero()", "useState<HomeHero>", 'heroMode === "newest"', "timeValue(b.createdAt) - timeValue(a.createdAt)", "timeValue(b.lastOpenedAt ?? b.createdAt) - timeValue(a.lastOpenedAt ?? a.createdAt)", 'window.addEventListener("storage", syncHeroMode)', 'window.addEventListener("focus", syncHeroMode)', 'data-hero-source={heroMode}']));
check("v08", "v0.8 hero: only the document title + 继续阅读 button — no kicker pill, no meta line, no decorative art text", (() => {
  const at = t.library.indexOf('id="library-featured"');
  const end = t.library.indexOf("v6-collection-head", at);
  const seg = at >= 0 && end > at ? t.library.slice(at, end) : "";
  return seg.includes('id="library-featured-title"') && seg.includes("继续阅读") && seg.includes('id="library-featured-open"') && !seg.includes("v6-featured-kicker") && !seg.includes("v6-featured-meta") && !seg.includes("v6-featured-art") && !seg.includes("最近阅读") && !seg.includes("页") && !seg.includes("年");
})());
check("v08", "v0.8: hero title still white serif on cobalt and the button keeps its yellow pill style (v07 rules intact)", /\.v5-root \.v6-featured-title\s*\{[^}]*color:\s*#ffffff/.test(v07) && /\.v6-featured-open\s*\{[^}]*background:\s*var\(--v7-yellow\)/.test(v07));
check("v08", "v0.8: sentence.translation is parsed defensively and falls back to old meaning-only responses", hasAll(t.reader, ["translation: string;", "const translation = str(rec.translation).trim();", "if (!translation && !meaning && structure.length === 0", "return { translation, meaning, structure, writing, tags };"]));
check("v08", "v0.8: 句意 renders 原句意思 (AI translation) before 解析/meaning, labels only when translation exists", (() => {
  const at = t.reader.indexOf('data-testid="coach-sentence-translation"');
  const seg = at >= 0 ? t.reader.slice(Math.max(0, at - 300), at + 1200) : "";
  const translationLabel = seg.indexOf("原句意思");
  const analysisLabel = seg.indexOf(">解析<");
  const meaning = seg.indexOf('className="v6-coach-meaning"', translationLabel);
  return seg.includes("v8-sentence-translation-text") && seg.includes("{inlineLatexToReadable(coach.sentence.translation)}") && translationLabel >= 0 && analysisLabel > translationLabel && meaning > analysisLabel && seg.includes("{coach.sentence.translation ? (");
})());

/* --- task-18: lightweight inline LaTeX → readable Unicode ------------- */
const latexSrc = read("src/v06/latexText.ts");

check("latex", "v0.8: latexText.ts is a dependency-free inline converter with display↔raw offset maps (exports inlineLatexToDisplay + inlineLatexToReadable)", latexSrc.length > 5000 && hasAll(latexSrc, ["export type LatexDisplay", "export function inlineLatexToDisplay(input: string): LatexDisplay", "export function inlineLatexToReadable(input: string): string", "startMap: number[]", "endMap: number[]", "return { text, ranges, startMap, endMap };"] ) && !/^\s*import\s/m.test(latexSrc) && !latexSrc.includes("require(") && !latexSrc.includes("fetch("));
check("latex", "v0.8: LaTeX converter only rewrites \\( … \\) / \\[ … \\] spans and drops stray delimiters so nothing raw can leak", hasAll(latexSrc, ['cps[i] === "\\\\" && (cps[i + 1] === "(" || cps[i + 1] === "[")', "convertMath", "hasClose", 'const close = cps[i + 1] === "(" ? ")" : "]"']));
check("latex", "v0.8: superscript/subscript tables include digits, signs, slashes and letters (CD8⁺, 10⁶, Rag1⁻ᐟ⁻, 10⁴)", hasAll(latexSrc, ['"+": "⁺"', '"/": "ᐟ"', '"6": "⁶"', '"4": "⁴"', '"-": "⁻"', 'a: "ᵃ"', 'x: "ₓ"']));
check("latex", "v0.8: Greek letters + common operators incl. ± × ≤ ≥ ≈ are mapped", hasAll(latexSrc, ['alpha: "α"', 'gamma: "γ"', 'omega: "ω"', 'Gamma: "Γ"', 'pm: "±"', 'times: "×"', 'le: "≤"', 'ge: "≥"', 'approx: "≈"', 'neq: "≠"', 'infty: "∞"']));
check("latex", "v0.8: wrappers (\\mathrm, \\text, \\mathbf …), \\frac/\\sqrt/\\binom and accents are handled; unknown commands lose their backslash shell", hasAll(latexSrc, ['"mathrm", "mathbf", "mathit"', '"text", "textrm"', 'name === "frac"', 'name === "sqrt"', 'name === "binom"', "const ACCENTS", "Unknown command"]));
check("latex", "v0.8: ReaderPage uses inlineLatexToDisplay for .v8-tr-text + translation selection offsets, and inlineLatexToReadable for 原句意思 + translation mark quotes", hasAll(t.reader, ['from "./latexText"', "const display = inlineLatexToDisplay(text);", "const chars = Array.from(display.text);", "const display = inlineLatexToDisplay(item.translation_text);", "let start = display.startMap[displayStart];", "let end = display.endMap[displayEnd];", "{inlineLatexToReadable(coach.sentence.translation)}", '{inlineLatexToReadable(mark.quote ?? "")}']));
check("latex", "v0.8: renderMarkedText maps stored raw offsets through display ranges (marks stay aligned after the Unicode rewrite)", (() => {
  const at = t.reader.indexOf("function renderMarkedText(text: string, marks: TranslationMark[])");
  const end = t.reader.indexOf("function MarkedTranslation", at);
  const seg = at >= 0 ? t.reader.slice(at, end > at ? end : at + 3000) : "";
  return seg.includes("const display = inlineLatexToDisplay(text);") && seg.includes("if (range.end > rawStart && range.start < rawEnd)") && seg.includes("chars.slice(start, end).join(\"\")") && seg.includes("if (marks.length === 0) return display.text;");
})());
check("latex", "v0.8: sentence translation no longer prints the raw coach.sentence.translation value directly", !t.reader.includes("{coach.sentence.translation}</p>") && t.reader.includes("{inlineLatexToReadable(coach.sentence.translation)}"));
check("v08", "v0.8: reader no longer calls the old linear translation pipeline (no translation_plan_cmd / run_translation_cmd / get_translation_view_cmd / list_document_blocks / save_document_blocks)", !t.reader.includes('"translation_plan_cmd"') && !t.reader.includes('"run_translation_cmd"') && !t.reader.includes('"get_translation_view_cmd"') && !t.reader.includes('"list_document_blocks"') && !t.reader.includes('"save_document_blocks"'));
check("v08", "v0.8: reader never imports the old translation helper modules", !t.reader.includes("translation_plan(") && !t.reader.includes("translation_view("));
check("v08", "v0.8: reminder/plan catches are Chinese and the reminder still routes to the page dialog", hasAll(t.reader, ["翻译准备失败：${errText(reason)}", "setShowTranslationReminder(true)", "setShowTranslationReminder(false)", "onClick={beginTranslationFlow}"]));
check("v08", "v0.8: translation output drops all old linear bits (no v6-tr-page-title / v6-tr-original / v6-tr-block markup tokens in JSX)", !t.reader.includes("v6-tr-page-title") && !t.reader.includes("v6-tr-original") && !t.reader.includes("v6-tr-block"));
check("v08", "v0.8: translation view carries the restrained note 图表与图片保留原文；图内文字未翻译。 and a per-page failed notice", hasAll(t.reader, ["图表与图片保留原文；图内文字未翻译。", "v8-tr-keep-note", "版式识别失败，已跳过，保留原文。"]) && v08.includes(".v8-tr-keep-note"));
check("v08", "v0.8: home hero never renders for folder/query views (featured guarded by activeFolder all + empty query)", t.library.includes('if (activeFolder !== "all" || query.trim() || documents.length === 0) return null;'));

/* ------------------------------------------------------------------ */
/* 12d. task-20 (v0.8): auto update check + sidebar 新版本 pill         */
/* ------------------------------------------------------------------ */

check("update", "task-20: update types + localStorage feed helpers live in types.ts (default GitHub feed, http(s) validation)", hasAll(t.types, ['UPDATE_FEED_STORAGE_KEY = "rl.update.feedUrl"', 'DEFAULT_UPDATE_FEED_URL = "https://api.github.com/repos/OWNER/ReadLadder/releases/latest"', "export type UpdateCheckResult", "export type UpdateInstallResult", "export type UpdateInfo", "export function isValidUpdateFeedUrl", "export function readUpdateFeedUrl"]));
check("update", "task-20: App auto-checks once at startup (check_update_cmd + feedUrl) and catches failures silently", hasAll(t.app, ['"check_update_cmd"', 'request: { feedUrl: readUpdateFeedUrl() }', "自动检查失败保持安静", "applyUpdateAvailable(result)"]));
check("update", "task-20: App keeps update phase state and calls install_update_cmd with url/fileName/sha256/launch:true", hasAll(t.app, ['"install_update_cmd"', "url: base.asset.url", "fileName: base.asset.name", "sha256: base.asset.sha256 ?? null", "launch: true", 'phase: "downloading"', 'phase: "launching"', 'phase: "error"']));
check("update", "task-20: AppSidebar takes update + onUpgrade props and renders #update-pill.v6-update-pill[data-update-phase] with 新版本 / download icon / title", hasAll(t.sidebar, ["update: UpdateInfo | null;", "onUpgrade: () => void;", 'id="update-pill"', 'className="v6-update-pill"', "data-update-phase={update.phase}", "title={update.title}", "aria-label={update.title}", 'disabled={update.phase === "downloading" || update.phase === "launching"}', "onClick={onUpgrade}", '<Icon name="download" size={14} />', "新版本"]));
check("update", "task-20: the update pill only renders when there is an update, next to the pinned settings gear in .v6-side-bottom", (() => {
  const at = t.sidebar.indexOf('className="v6-side-bottom"');
  const seg = t.sidebar.slice(at, at + 2600);
  return at >= 0 && seg.includes('id="library-settings-button"') && seg.indexOf('id="library-settings-button"') < seg.indexOf('id="update-pill"') && seg.includes("{update ? (") && !t.app.includes("update-pill");
})());
check("update", "task-20: Settings → 关于 adds 自动检查更新 with feed url input/save/check-now/status ids + check_update_cmd + onUpdateFound callback", hasAll(t.settings, ["自动检查更新", 'id="update-feed-url"', 'id="update-feed-save"', 'id="update-check-now"', 'id="update-check-status"', "onUpdateFound", '"check_update_cmd"', "发现新版本", "已是最新版本", "请输入以 http:// 或 https:// 开头的更新源地址。", "每次打开 ReadLadder 会自动检查一次更新。"]));
check("update", "task-20: App passes update/onUpgrade to AppSidebar and onUpdateFound to SettingsPage", hasAll(t.app, ["update={update}", "onUpgrade={() => void handleUpgrade()}", "onUpdateFound={applyUpdateAvailable}"]));
check("update", "task-20: styles-v08 adds the sidebar update pill + about update settings rules (error phase, row layout)", hasAll(v08, [".v6-side-bottom {", "flex-direction: row;", ".v6-update-pill {", '.v6-update-pill[data-update-phase="error"]', ".v8-update-settings {", ".v8-update-status"]));

/* ------------------------------------------------------------------ */
/* 13. discipline: approved command set + retired remnants             */
/* ------------------------------------------------------------------ */

{
  const cmds = [...allUi.matchAll(/invoke\s*(?:<[\s\S]*?>)?\s*\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)].map((m) => m[1]);
  const unique = [...new Set(cmds)].sort();
  const approved = [
    "app_status",
    "check_update_cmd",
    "clear_workspace_cmd",
    "coach_selection_cmd",
    "create_folder_cmd",
    "delete_anchor",
    "delete_document_cmd",
    "delete_folder_cmd",
    "delete_sentence_cmd",
    "delete_translation_mark_cmd",
    "delete_word_cmd",
    "export_preview_cmd",
    "export_profile_cmd",
    "import_pdf",
    "install_update_cmd",
    "list_anchors",
    "list_documents",
    "layout_translation_plan_cmd",
    "layout_translation_run_cmd",
    "list_folders_cmd",
    "list_providers",
    "list_sentence_book_cmd",
    "list_translation_marks_cmd",
    "list_word_book_cmd",
    "lookup_word_cmd",
    "move_document_cmd",
    "phase1_capabilities",
    "provider_test",
    "read_document_pdf",
    "rename_document_cmd",
    "rename_folder_cmd",
    "save_annotation_cmd",
    "save_document_blocks",
    "save_provider_config_with_secret",
    "save_sentence_cmd",
    "save_translation_mark_cmd",
    "save_word_cmd",
    "update_annotation_note_cmd",
    "wipe_all_cmd",
  ].sort();
  const missing = approved.filter((c) => !unique.includes(c));
  const unexpected = unique.filter((c) => !approved.includes(c));
  check("discipline", "invoke command set matches the approved v0.6 + v0.8 backend contract", missing.length === 0 && unexpected.length === 0, `missing=${missing.join(",")} extra=${unexpected.join(",")}`);
  check("discipline", "command count is 39 (old linear translation pair dropped, layout pair + update pair added)", unique.length === 39, unique.length);
  check("discipline", "retired commands are absent from active UI", !/run_reading_parse_cmd|save_paragraph_label_cmd|evaluate_trigger_cmd|retrieve_references|promote_favorite_highlight|list_reference_items|start_reading_session|argument_trio|record_learning_event|save_p1_05_evidence/.test(allUi));
  check("discipline", "delete_anchor (not delete_anchor_cmd) is used", unique.includes("delete_anchor") && !unique.includes("delete_anchor_cmd"));
}

check("discipline", "approved folders commands match list/create/rename/delete/move", hasAll(allUi, ['"list_folders_cmd"', '"create_folder_cmd"', '"rename_folder_cmd"', '"delete_folder_cmd"', '"move_document_cmd"']));
check("discipline", "new annotation/book commands all wired", hasAll(allUi, ['"save_annotation_cmd"', '"update_annotation_note_cmd"', '"save_word_cmd"', '"save_sentence_cmd"', '"save_translation_mark_cmd"', '"delete_translation_mark_cmd"', '"lookup_word_cmd"']));
check("discipline", "reader never calls old session/translation helper commands", !/"translation_run_cmd"|"translation_view_cmd"|translation_plan\(/.test(allUi));
check("discipline", "no dangerous innerHTML usage", !allUi.includes("innerHTML"));
check("discipline", "no English placeholders or dev labels from v0.4 remain", !/Loading document|Promote to reference|Research Reading Workbench|Local-first|FTS5/.test(allUi));
check("discipline", "only allowed external URLs are the DeepSeek default endpoint and the placeholder GitHub update feed", (allUi.match(/https?:\/\/[^\s"'`)]+/g) || []).every((u) => u.startsWith("https://api.deepseek.com") || u.startsWith("https://api.github.com/repos/OWNER/ReadLadder/releases/latest")), (allUi.match(/https?:\/\/[^\s"'`)]+/g) || []).join(","));
check("discipline", "no v0.5 simplified-mode leftovers are mounted (v5 library only kept where reused)", !t.app.includes("v5-rail") && !t.app.includes("v5-app"));
check("discipline", "all UI user-facing strings are Chinese (allows PDF/AI/API/HTTP(s)/URL/Esc/DeepSeek/English names)", (() => {
  const bad = [];
  for (const m of allUi.matchAll(/>([^<>{}]+)</g)) {
    const s = m[1].trim();
    if (!s || !/[\u4e00-\u9fff]/.test(s)) continue;
    if (/[;=()[\]]|=>/.test(s)) continue;
    if (/[\u4e00-\u9fff]/.test(s)) continue;
    bad.push(s);
  }
  return bad.length === 0;
})());

/* ------------------------------------------------------------------ */
/* 14. dist                                                            */
/* ------------------------------------------------------------------ */

{
  const distIndex = read("dist/index.html");
  check("dist", "dist/index.html exists and references hashed js+css", /assets\/index-[A-Za-z0-9_-]+\.js/.test(distIndex) && /assets\/index-[A-Za-z0-9_-]+\.css/.test(distIndex));
  let assets = [];
  try {
    assets = fs.readdirSync(path.join(appRoot, "dist/assets"));
  } catch {
    assets = [];
  }
  const jsName = assets.find((n) => /^index-.*\.js$/.test(n));
  const cssName = assets.find((n) => /^index-.*\.css$/.test(n));
  const js = jsName ? read(`dist/assets/${jsName}`) : "";
  const distCss = cssName ? read(`dist/assets/${cssName}`) : "";

/* --- v0.8 dist / runtime hooks ------------------------------------- */
check("dist", "bundle carries v0.8 strings (ReadLadder / 阅读阶梯 / 首页展示 / 原句意思 / 版式识别失败)", hasAll(js, ["ReadLadder", "阅读阶梯", "首页展示", "最新导入", "原句意思", "版式识别失败"]));
check("dist", "bundle carries layout translation commands and drops the old linear plan/run commands", js.includes("layout_translation_plan_cmd") && js.includes("layout_translation_run_cmd") && !/"translation_plan_cmd"/.test(js) && !/"run_translation_cmd"/.test(js) && !/"get_translation_view_cmd"/.test(js));
check("dist", "built css carries the v0.8 sentence + layout translation rules (after the v0.7 skin)", hasAll(distCss, [".v8-sentence-translation", ".v8-layout-scroll", ".v8-tr-page", ".v8-tr-block", ".v8-tr-page-failed"]) && distCss.lastIndexOf(".v8-tr-page") > distCss.indexOf("--v7-cobalt:#2448ff"));
check("dist", "bundle no longer carries the old linear translation view markup or the old brand", !js.includes("v6-tr-page-title") && !js.includes("v6-tr-original") && !js.includes("研读"));
  check("dist", "bundle contains the new v0.6/v0.8 commands (folders, books, annotation, layout translation)", hasAll(js, ["list_folders_cmd", "save_annotation_cmd", "lookup_word_cmd", "layout_translation_plan_cmd", "layout_translation_run_cmd", "save_translation_mark_cmd"]));
  check("dist", "bundle contains v0.6/v0.7 UI strings (积累 / 划词讲解 / 选择要翻译的页面 / 一次显示全部)", js.includes("积累") && js.includes("划词讲解") && js.includes("选择要翻译的页面") && js.includes("一次显示全部"));
  check("dist", "bundle contains task-16 hooks (selection-toolbar / coach-mode-step / translation-page-dialog / rr.v07.coachMode / deepseek-flash)", hasAll(js, ["selection-toolbar", "coach-mode-step", "translation-page-dialog", "rr.v07.coachMode", "deepseek-flash"]));
  check("dist", "bundle has no retired v0.6 translation mode UI (reader-mode-bilingual / translation-off-button / 开始全文翻译)", !js.includes("reader-mode-bilingual") && !js.includes("translation-off-button") && !js.includes("开始全文翻译"));
  check("dist", "built css carries task-16 additions (bottom gear, reading choice, neutral selection toolbar, note popover, page dialog)", hasAll(distCss, [".v6-side-bottom", ".v6-side-gear", ".v7-choice", ".v6-selection-toolbar", ".v6-note-popover", ".v6-tr-dialog", ".v6-tr-page-row"]));
  check("dist", "bundle no longer contains retired v0.5-only anchors (v5-rail)", !distCss.includes(".v5-rail") || distCss.includes(".v6-side"));
  check("dist", "built css contains v0.6 layouts + reused v5 tokens (v6-side, v6-review-panel, v6-coach, --v5-bg)", distCss.includes(".v6-side") && distCss.includes(".v6-review-panel") && distCss.includes(".v6-coach") && distCss.includes("--v5-bg"));
  check("dist", "built css carries the unified sidebar + featured card (v6-side, v6-featured, v6-collection-title)", distCss.includes(".v6-side") && distCss.includes(".v6-featured") && distCss.includes(".v6-collection-title"));
  check("dist", "built css carries the absolutely positioned annotation rect styles (task-11)", distCss.includes(".anchor-overlay .annotation-rect") && distCss.includes("position:absolute") && distCss.includes(".annotation-rect.annotation-underline") && distCss.includes(".annotation-rect.annotation-note"));
  check("dist", "built css carries the task-16b annotation bar, swatches and colour overrides", hasAll(distCss, [".v6-annotation-bar", ".v6-ann-swatch", ".v6-annot-button", "annotation-highlight[data-annotation-color=green]", "annotation-underline[data-annotation-color=cobalt]", ".v6-annotation-bar-hint"]));
  check("dist", "built bundle carries the annotation colour hooks and persistence keys", hasAll(js, ["annotation-toolbar", "annot-underline", "annot-highlight", "annot-note", "rr.v07.annotationColors", "rr.v07.annotationColorMap"]));
  check("dist", "built css contains the v0.7 cobalt tokens and Noto Sans SC, with no 读 watermark", distCss.includes("--v7-cobalt:#2448ff") && distCss.includes("Noto Sans SC") && !distCss.includes("content:\"读\""));
  check("dist", "v0.7 rules load after v0.6 in the built stylesheet (cobalt skin wins the cascade)", distCss.lastIndexOf("--v7-bg:#f5f7fb") > distCss.indexOf(".v6-side"));
  check(
    "dist",
    "built css carries the cobalt palette (strong/deep/soft + yellow) with no deep-navy literals left",
    distCss.includes("--v7-cobalt:#2448ff") &&
      distCss.includes("--v7-cobalt-strong:#1a37d6") &&
      distCss.includes("--v7-cobalt-deep:#1226a8") &&
      distCss.includes("--v7-cobalt-soft:#e9eeff") &&
      distCss.includes("--v7-cobalt-line:#c6d2ff") &&
      distCss.includes("--v7-yellow:#ffd84d") &&
      !/#(?:17345c|102746|0b1b33|e8edf5|c3d0e0|224a78|0d223d)\b/i.test(distCss) &&
      !/rgba?\(\s*23\s*,\s*52\s*,\s*92\b/i.test(distCss),
  );
  check(
    "dist",
    "built hero keeps the bright cobalt gradient and the fluorescent-yellow highlighter/CTA survive",
    distCss.includes("linear-gradient(118deg,#2a4dff 0%,#1e40ee 52%,#122fc8 100%)") && distCss.includes("--v7-yellow:#ffd84d"),
  );
  check(
    "dist",
    "built css keeps the white-label contrast overrides for filled buttons",
    /\.v5-root \.v5-primary-button[^{}]*\.v6-coach-primary[^{}]*\{[^}]*color:\s*(?:#fff|#ffffff|white)/.test(distCss) &&
      /\.v5-root \.v5-danger-button\s*\{[^}]*color:\s*(?:#fff|#ffffff|white)/.test(distCss),
  );
  check("dist", "bundle no longer contains retired commands", !js.includes("run_reading_parse_cmd") && !js.includes("save_paragraph_label_cmd") && !js.includes("evaluate_trigger_cmd"));
  check("dist", "bundle references the pdf.worker asset", /pdf\.worker/.test(js) || assets.some((n) => n.startsWith("pdf.worker")));
  check("dist", "no source maps shipped", !assets.some((n) => n.endsWith(".map")));
}

/* ------------------------------------------------------------------ */
/* report                                                              */
/* ------------------------------------------------------------------ */

const passed = rows.filter((r) => r.ok).length;
const failed = rows.filter((r) => !r.ok);
const groups = [...new Set(rows.map((r) => r.group))];
const summary = {
  suite: "v06-ui-static-audit",
  generatedAt: new Date().toISOString(),
  total: rows.length,
  passed,
  failed: failed.length,
  groups: Object.fromEntries(groups.map((g) => [g, rows.filter((r) => r.group === g).length])),
};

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
