#!/usr/bin/env node
/**
 * v0.3 "first runnable" UI static audit.
 *
 * Read-only checks over the source text (no Tauri, no browser, no network).
 * It complements the real UI audit: it only proves that the required labels,
 * commands and safety gates are present in the right files.
 *
 * Usage:
 *   node scripts/v03-ui-static-audit.mjs
 *   node scripts/v03-ui-static-audit.mjs --json docs/evidence/.../static-audit.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(scriptDir, "..");
const argv = process.argv.slice(2);
let jsonOut = "";
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--json" && argv[i + 1]) {
    jsonOut = path.resolve(process.cwd(), argv[i + 1]);
    i += 1;
  }
}

const FILES = {
  app: "src/App.tsx",
  shell: "src/ui/WorkbenchShell.tsx",
  onboarding: "src/ui/Onboarding.tsx",
  library: "src/ui/LibraryView.tsx",
  info: "src/ui/InfoViews.tsx",
  kb: "src/ui/KnowledgeBaseView.tsx",
  reading: "src/ReadingParsePanel.tsx",
  argument: "src/ArgumentTrio.tsx",
  reader: "src/Reader.tsx",
  css: "src/styles.css",
};

const missingFiles = [];
const src = {};
const fileInfo = {};
for (const [key, rel] of Object.entries(FILES)) {
  const full = path.join(appDir, rel);
  if (!fs.existsSync(full)) {
    missingFiles.push(rel);
    src[key] = "";
    continue;
  }
  const text = fs.readFileSync(full, "utf8");
  src[key] = text;
  fileInfo[rel] = { bytes: Buffer.byteLength(text, "utf8"), lines: text.split(/\r?\n/).length };
}

if (missingFiles.length > 0) {
  process.stderr.write(`v0.3 UI static audit: missing source file(s): ${missingFiles.join(", ")}\n`);
  process.exit(1);
}

const results = [];
let groupName = "files";
function group(name) {
  groupName = name;
}
function check(id, condition, detail = "") {
  results.push({ group: groupName, id, passed: Boolean(condition), detail: String(detail) });
}
function hasAll(id, text, needles) {
  const missing = needles.filter((needle) => !text.includes(needle));
  check(id, missing.length === 0, missing.length ? `missing: ${missing.join(" | ")}` : "");
}
function lacksAll(id, text, needles) {
  const present = needles.filter((needle) => text.includes(needle));
  check(id, present.length === 0, present.length ? `unexpected: ${present.join(" | ")}` : "");
}
function countMatches(text, regex) {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}
function invokedCommands(text) {
  const found = new Set();
  const re = /invoke\s*(?:<[^()]*?>)?\s*\(\s*["']([a-z0-9_]+)["']/g;
  let match;
  while ((match = re.exec(text))) found.add(match[1]);
  return [...found].sort();
}
function urlMatches(text) {
  return [...new Set([...text.matchAll(/https?:\/\/[^\s"'`<>)]+/g)].map((m) => m[0]))].sort();
}

const { app, shell, onboarding, library, info, kb, reading, argument, reader, css } = src;
const allUi = [app, shell, onboarding, library, info, kb, reading, argument, reader].join("\n");

/* ------------------------------------------------------------------ files */
group("files");
check("files.required-present-and-nonempty", Object.values(src).every((text) => text.trim().length > 0));
check("files.kb-size-sanity", kb.length > 20000, `KnowledgeBaseView length=${kb.length}`);
check("files.argument-size-sanity", argument.length > 5000, `ArgumentTrio length=${argument.length}`);
check("files.new-sources-no-secrets", !/(sk-[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]{10,}|api[_-]?key\s*[:=]\s*["'][^"']{8,})/i.test([kb, onboarding, argument, reading].join("\n")));

/* ----------------------------------------------------------- navigation */
group("nav");
check("nav.primary-view-includes-knowledge", /export type PrimaryView\s*=[^;]*"knowledge"/.test(shell));
check("nav.knowledge-nav-item", /view:\s*"knowledge",\s*label:\s*"知识库"/.test(shell));
check("nav.knowledge-icon-branch", /icon:\s*"knowledge"/.test(shell) && /if \(name === "knowledge"\)/.test(shell));
check("nav.knowledge-section-label", shell.includes('return "知识库"'));
check("nav.app-imports-knowledge-view", app.includes('import KnowledgeBaseView from "./ui/KnowledgeBaseView"'));
check("nav.app-renders-knowledge-view", app.includes("<KnowledgeBaseView />"));
check("nav.app-breadcrumb-knowledge", app.includes('view === "knowledge"') && app.includes('label: "知识库"'));
check("nav.app-keeps-other-primary-views", ["library", "reader", "references", "settings"].every((view) => shell.includes(`"${view}"`)));

/* ----------------------------------------------------------- onboarding */
group("onboarding");
check("onboarding.three-steps", countMatches(onboarding, /className="onboarding-step"/g) === 3, `steps=${countMatches(onboarding, /className="onboarding-step"/g)}`);
hasAll("onboarding.step-copy", onboarding, [
  "导入或打开一篇 PDF",
  "在阅读中选中文本，获取提示与高亮",
  "可选：配置 AI Provider 或开启翻译",
]);
hasAll("onboarding.no-api-key-needed", onboarding, ["无需先配置 API Key", "内置知识库和基础阅读（导入、原文、高亮）已经可用"]);
hasAll("onboarding.actions", onboarding, ["导入 PDF", "先看内置知识库", "去配置 Provider（可选）", "跳过引导", "先收起来，下次再说"]);
check("onboarding.storage-key-exported", onboarding.includes('ONBOARDING_STORAGE_KEY = "rr.v03.onboarding.done"'));
check("onboarding.localstorage-read", app.includes('window.localStorage.getItem(ONBOARDING_STORAGE_KEY) !== "1"'));
check("onboarding.localstorage-write-on-skip", app.includes('window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "1")'));
check("onboarding.skip-remembers", /function dismissOnboarding\(\)[\s\S]{0,500}setItem\(ONBOARDING_STORAGE_KEY, "1"\)[\s\S]{0,200}setShowOnboarding\(false\)/.test(app));
check("onboarding.can-hide-for-session-without-remembering", app.includes("onDismissOnboardingSession={() => setShowOnboarding(false)}"));
check("onboarding.library-embeds-card-not-blocking", library.includes("<Onboarding") && library.includes("onImport={openPicker}"));
check("onboarding.library-passed-props", ["showOnboarding={showOnboarding}", "onDismissOnboarding={dismissOnboarding}", "onDismissOnboardingSession=", "onOpenKnowledge=", "onOpenProvider="].every((needle) => app.includes(needle)));
hasAll("onboarding.library-welcome-empty-state", library, ["还没有本地文献，从一篇 PDF 开始", "先看内置知识库", "去配置 AI Provider（可选）", "无需先配置 API Key"]);
check("onboarding.empty-state-import-action", /EmptyState[\s\S]{0,1200}openPicker/.test(library) || /empty-actions[\s\S]{0,400}openPicker/.test(library));
check("onboarding.reopen-from-about", info.includes("重新查看开始引导") && info.includes("onShowOnboarding") && app.includes("onShowOnboarding={reopenOnboarding}"));
check("onboarding.reopen-navigates-library", /function reopenOnboarding\(\)[\s\S]{0,120}navigate\("library"\)/.test(app));
check("onboarding.app-open-knowledge-action", app.includes('onOpenKnowledge={() => navigate("knowledge")}'));
check("onboarding.app-open-provider-action", app.includes('onOpenProvider={() => navigate("settings", "provider")}'));

/* --------------------------------------------------------- knowledge base */
group("knowledge-base");
const kbCommands = invokedCommands(kb);
const kbExpectedCommands = [
  "knowledge_pack_apply_update_cmd",
  "knowledge_pack_check_update_cmd",
  "knowledge_pack_items_cmd",
  "knowledge_pack_rollback_cmd",
  "knowledge_pack_status_cmd",
  "set_reference_enabled_cmd",
];
check(
  "kb.commands-exact",
  JSON.stringify(kbCommands) === JSON.stringify(kbExpectedCommands),
  `actual=${kbCommands.join(",")}`,
);
check("kb.no-other-network-fetch", !/\bfetch\s*\(/.test(kb) && !/XMLHttpRequest/.test(kb));
const nonDoiKbUrls = urlMatches(kb).filter((url) => !url.startsWith("https://doi.org/") && !url.includes("…/knowledge-pack.manifest.json"));
check("kb.no-real-external-urls", nonDoiKbUrls.length === 0, nonDoiKbUrls.join(", "));
check("kb.only-placeholder-manifest-url", kb.includes('placeholder="https://…/knowledge-pack.manifest.json"'));
hasAll("kb.analysis-layer-labels", kb, [
  '["architecture", "字面与含义"]',
  '["wording", "语义与逻辑"]',
  '["expression", "写作动作"]',
  '["template", "可迁移模板"]',
  "analysisJson",
  "argumentJson",
  "wordingFeaturesJson",
]);
hasAll("kb.reference-extended-fields", kb, [
  "licenseId",
  "licenseUrl",
  "attribution",
  "sourceDoi",
  "sourceYear",
  "sourceVenue",
  "quoteVerified",
  "moveCode",
  "sectionCode",
  "knowledgePackVersion",
  "knowledgeArticleId",
  "licenseEvidenceUrl",
  "licenseEvidenceHash",
]);
hasAll("kb.card-fields-rendered", kb, [
  "quoteVerified === true",
  "原句已核验",
  "知识包版本：",
  "sourceTitle",
  "functionTagsJson",
  "applicability",
]);
hasAll("kb.license-and-policy", kb, [
  "CC BY 4.0",
  "CC BY 3.0",
  "CC0 1.0",
  "article-level",
  "不是公共领域",
  "不自动抓取",
  "保留署名",
  "许可证据",
  "署名：",
]);
check("kb.doi-link-built", kb.includes("`https://doi.org/${encodeURI(bare)}`"));
check("kb.quote-verified-states", kb.includes("原句未核验") && kb.includes("核验状态未知"));
hasAll("kb.status-summary", kb, [
  "knowledge_pack_status_cmd",
  "activeVersion",
  "activeCounts",
  "counts?.articles",
  "counts?.items",
  "counts?.enabled",
  "status.licenseSummary",
  "status?.moveLabels",
  "target.initialArticles",
  "target.initialItems",
  "target.targetArticles",
  "target.targetItems",
  "byDiscipline",
  "byPatternKind",
  "byMove",
  "bySection",
  "4 学科",
]);
hasAll("kb.items-loading-includes-disabled", kb, [
  '"knowledge_pack_items_cmd"',
  "filter: { includeDisabled: true }",
  "isEnabled === false",
  "已禁用",
  "从检索池移除",
]);
hasAll("kb.filters-present", kb, [
  'id="kb-filter-discipline"',
  'id="kb-filter-move"',
  'id="kb-filter-pattern"',
  'id="kb-filter-section"',
  "kb-search",
  "全部写作动作",
  "清除筛选",
]);
hasAll("kb.empty-loading-error-states", kb, [
  "知识库状态读取失败",
  "知识库还没有条目",
  "没有符合条件的信息条",
  "重试",
  "正在读取知识库",
]);
check("kb.update-manifest-url-empty-default", kb.includes('const [manifestUrl, setManifestUrl] = useState("");'));
check("kb.update-no-fabricated-url", !/manifestUrl[^\n]{0,80}https?:\/\//i.test(kb) && kb.includes("应用没有预置任何更新地址"));
hasAll("kb.update-flow", kb, [
  "管理员/发布者提供的 knowledge-pack manifest 地址",
  "knowledge_pack_check_update_cmd",
  "manifestUrl: url",
  "updateAvailable === true",
  "已是最新版本",
  "checkedAt",
  "latestVersion",
  "latest?.generatedAt",
  "latest?.counts",
  "latest?.licenseSummary",
  "knowledge_pack_apply_update_cmd",
  "expectedVersion: latestVersion",
  "confirmed: true",
  "updateConfirm",
  "我确认安装更新到",
  "旧版本已保留",
  "检查更新失败",
  "安装更新失败",
  "旧版本仍然生效，未改动",
]);
check("kb.update-apply-guarded-by-checkbox", /if \(!updateConfirm\)[\s\S]{0,200}return;/.test(kb) && /disabled=\{[^}]*!updateConfirm[^}]*\}/.test(kb));
hasAll("kb.rollback-flow", kb, [
  "knowledge_pack_rollback_cmd",
  "回滚到此版本",
  "确认回滚到",
  "确认回滚",
  "rollbackTarget",
  "confirmed: true",
  "未提供",
  "回滚失败",
]);
check("kb.rollback-only-offered-for-non-active", /生效中[\s\S]{0,300}\) : \([\s\S]{0,600}回滚到此版本/.test(kb));
hasAll("kb.version-history-details", kb, [
  "knowledgePackVersion",
  "导入时间：",
  "active",
  "superseded",
  "bundled",
  "generatedAt",
  "importLog",
  "版本历史",
]);
check("kb.error-state-has-retry", /知识库状态读取失败[\s\S]{0,900}onClick=\{\(\) => void refreshAll\(\)\}/.test(kb));

/* ------------------------------------------------------------- argument */
group("argument-trio");
const argCommands = invokedCommands(argument);
check(
  "argument.invocations-exact",
  JSON.stringify(argCommands) === JSON.stringify(["argument_trio_hints_cmd", "get_argument_trio_cmd", "save_argument_trio_cmd"]),
  `actual=${argCommands.join(",")}`,
);
check("argument.no-generation-endpoint", !/generate|rewrite|polish|autocomplete|completion/i.test(argument));
hasAll("argument.three-textareas", argument, [
  'id="argument-claim"',
  'id="argument-evidence"',
  'id="argument-reasoning"',
  "Claim · 主张",
  "Evidence · 证据",
  "Reasoning · 推理",
  "value={claim}",
  "value={evidence}",
  "value={reasoning}",
]);
hasAll("argument.get-and-prefill", argument, [
  '"get_argument_trio_cmd"',
  "documentId,",
  "blockId,",
  "setClaim(next.claim)",
  "setEvidence(next.evidence)",
  "setReasoning(next.reasoning)",
]);
hasAll("argument.save-nullable-fields", argument, [
  '"save_argument_trio_cmd"',
  "blockId: blockId ?? null",
  "sessionId: sessionId ?? null",
  "claim,",
  "evidence,",
  "reasoning,",
]);
hasAll("argument.hints-only-missing-and-questions", argument, [
  '"argument_trio_hints_cmd"',
  "result?.missing",
  "result?.hints",
  "missing",
  "hintQuestions",
  "没有生成任何替代文本",
]);
hasAll("argument.user-authored-disclaimers", argument, [
  "只提示缺失，不替你写",
  "你的文本只保存在本机",
  "自己写 · 只保存在本机",
]);
check("argument.first-visible-and-collapsible", /<details\s+className="parse-card argument-trio"\s+open=\{expanded\}/.test(argument) && argument.includes("useState(true)") && argument.includes("文档级记录（不绑定具体段落）") && argument.includes("检查我的论证") && argument.includes("保存论证三栏"));
check("argument.no-silent-overwrite-after-edit", argument.includes("dirty") && argument.includes("有未保存的修改"));
check("argument.bound-in-reading-panel", reading.includes("import ArgumentTrio from") && reading.includes("<ArgumentTrio") && reading.includes("documentId={documentId}"));
check("argument.reading-panel-nullable-block", reading.includes("blockId={blockId || null}") && reading.includes("sessionId={activeSessionId}"));

/* ------------------------------------------------------- reading parse UI */
group("reading");
hasAll("reading.word-group-copy", reading, [
  "统计/方法词",
  "领域专业词",
  "未分类",
  "基础词（已过滤）",
  '"statistics_general"',
  '"domain_specific"',
  '"basic_filtered"',
  '"unclassified"',
]);
check("reading.word-category-strict-fallback", /category === "statistics_general" \|\| category === "domain_specific" \|\| category === "basic_filtered" \? category : "unclassified"/.test(reading));
check("reading.basic-words-collapsed-by-default", /group\.key === "basic_filtered"[\s\S]{0,300}<details className="word-group word-group-basic"/.test(reading) && reading.includes("通常不必专门记忆，按需展开"));
hasAll("reading.word-card-fields", reading, [
  "word-term",
  "word-surface",
  "word-phonetic",
  "context_meaning_zh",
  "why_hard",
  "evidence_quote",
  "<SupportBadge support={w.support} />",
  "中文释义",
  "为什么难",
  "原文证据",
]);
hasAll("reading.favorite-flow", reading, [
  '"favorite_from_reading_cmd"',
  "documentId,",
  "blockId: blockId || null",
  "sessionId: activeSessionId ?? null",
  "sourceTitle:",
  "locator: options.locator",
  "patternKind,",
  "functionTags:",
  "disciplineCode: null",
  "note: null",
  "已收藏，到参考库查看",
  "收藏失败：",
  "没有可核验的英文原句",
  "收藏到表达库",
]);
check("reading.favorite-quotes-from-evidence-not-chinese", reading.includes("addFavorite(favKey, evidence,") && reading.includes("addFavorite(favKey, span,") && reading.includes("addFavorite(favKey, v.variant || v.evidenceSpan,"));
check("reading.favorite-reads-reference-link", reading.includes("onOpenReferences") && reading.includes("去参考库查看"));
hasAll("reading.variant-canonical-path", reading, [
  "layersPayload.structure",
  "structure?.pattern_variants",
  "layerPayload.pattern_variants",
  "reference_id",
  "evidence_span",
  "pattern_kind",
  "move_code",
  "仅供仿写练习，不可直接投稿",
  "绑定参考 ID",
  "来源证据片段",
  "来源署名",
  "写作动作：",
]);
check("reading.variant-requires-reference-and-evidence", /if \(!referenceId \|\| !evidenceSpan\) return;/.test(reading));
check("reading.variant-requires-citation-binding", /const citation = citationList\.find\(\(c\) => c\.reference_id === referenceId\) \|\| null;[\s\S]{0,120}if \(!citation\) return;/.test(reading));
check("reading.variant-gated-on-validated-result", /const rawVariants: unknown\[\] = layerOutcome\?\.result[\s\S]{0,200}: \[\];/.test(reading) && /if \(layerOutcome\?\.result && !layerOutcome\.comparisonStale\) \{[\s\S]{0,400}citationList/.test(reading));
check("reading.variant-section-only-when-bound-nonempty", reading.includes("{boundVariants.length > 0 ? ("));
check("reading.move-labels-from-status", reading.includes('"knowledge_pack_status_cmd"') && reading.includes("status.moveLabels") && reading.includes("moveLabels[move]"));
hasAll("reading.legacy-api-preserved", reading, [
  '"run_reading_parse_cmd"',
  '"evaluate_trigger_cmd"',
  '"dismiss_hint_cmd"',
  '"save_paragraph_label_cmd"',
  '"list_paragraph_labels_cmd"',
  '"list_document_blocks"',
]);
check("reading.no-raw-json-dump", !reading.includes("JSON.stringify") && !/<pre[\s>]/.test(reading));
check("reading.no-dev-only-English-labels", !/P1-04\s*READER/i.test(reading + reader) && !/P4\s+READING_PARSE\s+SCAFFOLD/i.test(reading + reader));
check("reading.diagnostics-kept-in-details", reading.includes('className="diagnostic-details parse-diagnostics"') && reading.includes("技术信息（开发者诊断）"));
check("reader.diagnostics-kept-in-details", /<details className="diagnostic-details reader-diagnostics">[\s\S]{0,200}开发者诊断：高亮几何校验/.test(reader));
check("reader.safety-copy-kept", reader.includes("本地阅读") || reader.includes("原文"));
check("reader.passes-document-title-and-links", reader.includes("documentTitle={doc.title}") && reader.includes("onOpenReferences={onOpenReferences}"));
hasAll("reader.argument-trio-section", reading, ["<ArgumentTrio", "documentId={documentId}", "blocks={blocks}"]);

/* ------------------------------------------------------------------- css */
group("css");
const cssMust = [
  ".onboarding-card",
  ".onboarding-steps",
  ".argument-trio",
  ".argument-field",
  ".argument-hints",
  ".word-group",
  ".word-card",
  ".variant-warning",
  ".variant-card",
  ".favorite-control",
  ".kb-hero",
  ".kb-toolbar",
  ".kb-list",
  ".kb-update-details",
  ".kb-version-row",
  ".kb-confirm-panel",
  ".parse-result-head",
];
hasAll("css.new-classes-styled", css, cssMust);
check("css.reduced-motion", css.includes("prefers-reduced-motion"));
check("css.responsive-1100", /@media\s*\(max-width:\s*1100px\)/.test(css));
check("css.long-text-wrap", css.includes("overflow-wrap: anywhere") || css.includes("overflow-wrap: break-word"));
check("css.focus-visible", css.includes(":focus-visible"));
check("css.kb-grid-min-zero", /\.kb-hero\b[\s\S]{0,1200}min-width:\s*0/.test(css) || /\.kb-top-grid[\s\S]{0,600}min-width:\s*0/.test(css));
check("css.no-horizontal-overflow-guard", css.includes("@media (max-width: 1100px)") && /\.kb-[a-z-]+\s*\{[^}]*overflow-wrap/.test(css));

/* ------------------------------------------------------------ source scope */
group("discipline");
check("discipline.no-ai-ghostwriting-in-new-views", !/generate_argument|draft_argument|ai_writer/i.test(argument));
check("discipline.do-not-auto-fetch-knowledge", !/fetch\s*\(|axios|XMLHttpRequest/.test(kb));
check("discipline.no-hardcoded-pack-numbers", !/activeVersion\s*[:=]\s*["'][vV]?\d/.test(kb) && !/"articles":\s*\d+/.test(kb));
check("discipline.no-secret-display", !/(apiKey|api_key|secret|token)\s*[:=]\s*["'][^"']{12,}/.test(allUi));
check("discipline.no-fake-config-url", !/https?:\/\/(?!…)[^\s"']*manifest/.test(kb) && !/manifestUrl\s*:\s*["']https?:/.test(kb));

/* ---------------------------------------------------------------- summary */
const passed = results.filter((r) => r.passed).length;
const failed = results.length - passed;
const lines = [];
lines.push("v0.3 first-delivery UI static audit");
lines.push(`app dir: ${appDir}`);
lines.push(`checks: ${results.length} total, ${passed} passed, ${failed} failed`);
lines.push("");
for (const item of results) {
  lines.push(`${item.passed ? "PASS" : "FAIL"}  [${item.group}] ${item.id}${item.passed || !item.detail ? "" : ` — ${item.detail}`}`);
}
lines.push("");
lines.push(`RESULT: ${failed === 0 ? "PASS" : "FAIL"} (${passed}/${results.length})`);
const report = lines.join("\n");
process.stdout.write(`${report}\n`);

if (jsonOut) {
  const payload = {
    schema: "rr.v03.ui-static-audit.v1",
    generatedAt: new Date().toISOString(),
    appDir,
    total: results.length,
    passed,
    failed,
    ok: failed === 0,
    files: fileInfo,
    checks: results,
  };
  fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
  fs.writeFileSync(jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  process.stdout.write(`json report: ${jsonOut}\n`);
}

process.exit(failed === 0 ? 0 : 1);
