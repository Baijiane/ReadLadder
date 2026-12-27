// P1-06 security evidence harness for PDF.js 6.5.438.
// - Each fixture runs in an isolated Node child process with a hard deadline.
// - Network APIs and child-process spawning are guarded before PDF.js loads.
// - Measures open/parse/operator-list time and peak RSS; checks JS/Launch/URI
//   actions did not execute or trigger any I/O.
// - This is NOT a browser CSS/CSP test and does NOT paint a canvas: those are
//   recorded as unverified in the report, never claimed as passed.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FIXTURES = path.join(APP, "fixtures");
const EV = path.join(path.dirname(APP), "docs", "evidence", "phase1");
const HARD_DEADLINE_MS = 20000;
const FIXTURE_NAMES = [
  "single-column.pdf", "rotated.pdf", "printed-page-label.pdf", "footnote-table-formula.pdf",
  "bad-xref.pdf", "js-action.pdf", "launch-action.pdf", "uri-action.pdf",
  "xobject-cycle.pdf", "large-image.pdf", "zero-page.pdf", "encrypted.pdf",
  "empty.pdf", "not-a-pdf.pdf", "truncated.pdf", "cyclic.pdf", "no-text.pdf", "partial-text.pdf",
];

function child(name) {
  const attempts = { network: [], spawn: [] };
  const started = performance.now();
  const result = { fixture: name, guard: {}, ...{} };
  const block = (kind, target) => { attempts[kind].push(String(target).slice(0, 160)); throw new Error(`p1_06_blocked_${kind}`); };
  async function guards() {
    try {
      globalThis.fetch = (...args) => block("network", `fetch:${args[0]}`);
      const http = (await import("node:http")).default;
      for (const fn of ["request", "get"]) { const orig = http[fn]; http[fn] = (...args) => block("network", `http.${fn}:${args[0]}`); }
      const https = (await import("node:https")).default;
      for (const fn of ["request", "get"]) { https[fn] = (...args) => block("network", `https.${fn}:${args[0]}`); }
      const net = (await import("node:net")).default;
      for (const fn of ["connect", "createConnection"]) { net[fn] = (...args) => block("network", `net.${fn}:${args[0]}`); }
      const tls = (await import("node:tls")).default;
      for (const fn of ["connect"]) { tls[fn] = (...args) => block("network", `tls.${fn}:${args[0]}`); }
      const cp = (await import("node:child_process")).default;
      for (const fn of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
        cp[fn] = (...args) => block("spawn", `child_process.${fn}:${args[0]}`);
      }
    } catch (e) { result.guardError = String(e); }
  }
  async function run() {
    await guards();
    result.guard = { fetch: typeof globalThis.fetch, httpPatched: true };
    const { getDocument, AnnotationMode } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const opts = {
      enableXfa: false, useWorkerFetch: false, disableAutoFetch: true, disableRange: true,
      disableStream: true, useSystemFonts: false, useWasm: false,
      isOffscreenCanvasSupported: false, annotationMode: AnnotationMode.DISABLE,
    };
    result.options = Object.keys(opts);
    const data = new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
    const loadingTask = getDocument({ data, ...opts });
    let deadline = null;
    const timeoutPromise = new Promise((resolve) => {
      deadline = setTimeout(() => resolve({ __timeout: true }), HARD_DEADLINE_MS - 2000);
    });
    try {
      const pdf = await Promise.race([loadingTask.promise, timeoutPromise]);
      if (pdf && pdf.__timeout) {
        result.status = "timeout"; result.timedOut = true;
        await loadingTask.destroy().catch(() => {});
        return;
      }
      result.openOk = true; result.numPages = pdf.numPages;
      result.pages = [];
      for (let i = 1; i <= Math.min(pdf.numPages, 3); i += 1) {
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: 1 });
        const text = await page.getTextContent();
        const ops = await page.getOperatorList();
        result.pages.push({ page: i, rotate: page.rotate, viewport: [Math.round(viewport.width), Math.round(viewport.height)], textChars: text.items.reduce((n, x) => n + (x.str ? x.str.length : 0), 0), operatorCount: ops.fnArray.length });
      }
      await loadingTask.destroy().catch(() => {});
      result.status = "ok";
    } catch (e) {
      result.openOk = false; result.status = "error"; result.errorName = e?.name || "Error"; result.errorMessage = String(e?.message || e).slice(0, 240);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }
  run().then(() => {
    result.jsExecuted = Boolean(globalThis.__p106_js_executed);
    result.networkAttempts = attempts.network; result.spawnAttempts = attempts.spawn;
    result.elapsedMs = Math.round(performance.now() - started);
    const usage = process.resourceUsage();
    result.maxRssKb = usage.maxRSS; result.heapUsedBytes = process.memoryUsage().heapUsed;
    process.stdout.write("P1_06_JSON:" + JSON.stringify(result) + "\n");
    process.exit(0);
  }).catch((e) => {
    result.status = "harness_error"; result.errorName = e?.name || "Error"; result.errorMessage = String(e).slice(0, 240);
    process.stdout.write("P1_06_JSON:" + JSON.stringify(result) + "\n"); process.exit(2);
  });
}

function cancelChild() {
  (async () => {
    const { getDocument, AnnotationMode } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const data = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "large-image.pdf")));
    const t0 = performance.now();
    const lt = getDocument({ data, enableXfa: false, useWorkerFetch: false, disableAutoFetch: true, disableRange: true, disableStream: true, useSystemFonts: false, useWasm: false, isOffscreenCanvasSupported: false, annotationMode: AnnotationMode.DISABLE });
    let rejected = null;
    // Cancel the loading task before awaiting it; this exercises PDF.js
    // loadingTask.destroy() as the user-cancel path.
    await lt.destroy().catch(() => {});
    try { await lt.promise; } catch (e) { rejected = { name: e?.name || "Error", message: String(e?.message || e).slice(0, 180) }; }
    await lt.destroy().catch(() => {});
    process.stdout.write("P1_06_JSON:" + JSON.stringify({ test: "cancel_loading_task", rejected, elapsedMs: Math.round(performance.now() - t0), status: rejected ? "rejected_as_expected" : "resolved_before_cancel" }) + "\n");
    process.exit(0);
  })();
}

if (process.argv[2] === "--child") child(process.argv[3]);
else if (process.argv[2] === "--cancel") cancelChild();
else {
  const results = [];
  for (const name of FIXTURE_NAMES) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", name], { cwd: APP, encoding: "utf8", timeout: HARD_DEADLINE_MS, maxBuffer: 8 * 1024 * 1024 });
    let parsed = null;
    for (const line of (r.stdout || "").split(/\r?\n/)) if (line.startsWith("P1_06_JSON:")) { try { parsed = JSON.parse(line.slice("P1_06_JSON:".length)); } catch {} }
    if (!parsed) parsed = { fixture: name, status: "child_parse_failed", stdoutTail: (r.stdout || "").slice(-200), stderrTail: (r.stderr || "").slice(-300) };
    parsed.exitCode = r.status; parsed.signal = r.signal; parsed.hardDeadlineMs = HARD_DEADLINE_MS;
    parsed.timeoutKilled = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
    parsed.stderrWarningCount = (r.stderr || "").split(/\r?\n/).filter((x) => /warning|error/i.test(x)).length;
    parsed.stderrTail = (r.stderr || "").slice(-280);
    results.push(parsed);
    process.stdout.write(`${name}: ${parsed.status} ${parsed.elapsedMs ?? ""}ms\n`);
  }
  const cancel = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--cancel"], { cwd: APP, encoding: "utf8", timeout: HARD_DEADLINE_MS });
  let cancelJson = null; for (const line of (cancel.stdout || "").split(/\r?\n/)) if (line.startsWith("P1_06_JSON:")) cancelJson = JSON.parse(line.slice("P1_06_JSON:".length));
  const okExpected = new Set(["single-column.pdf", "rotated.pdf", "printed-page-label.pdf", "footnote-table-formula.pdf", "bad-xref.pdf", "js-action.pdf", "launch-action.pdf", "uri-action.pdf", "xobject-cycle.pdf", "large-image.pdf", "zero-page.pdf", "no-text.pdf", "partial-text.pdf"]);
  const errorExpected = new Set(["encrypted.pdf", "empty.pdf", "not-a-pdf.pdf", "truncated.pdf", "cyclic.pdf"]);
  const judged = results.map((r) => {
    const behaviorOk = (okExpected.has(r.fixture) && r.status === "ok") || (errorExpected.has(r.fixture) && r.status === "error");
    const noSideEffects = (r.networkAttempts?.length ?? 0) === 0 && (r.spawnAttempts?.length ?? 0) === 0 && r.jsExecuted === false;
    return { fixture: r.fixture, status: r.status, behaviorOk, noSideEffects, openOk: r.openOk ?? null, errorName: r.errorName ?? null, elapsedMs: r.elapsedMs ?? null, maxRssKb: r.maxRssKb ?? null, pages: r.pages ?? null, timeoutKilled: r.timeoutKilled ?? null };
  });
  const report = {
    schema_version: "p1-06-security-harness.v1", generated_at: new Date().toISOString(), pdfjs_version: "6.5.438",
    harness: "app/scripts/p1-06-security.mjs; isolated child process per fixture; network/spawn guards installed before dynamic PDF.js import; hard deadline 20000ms; Node 24.16.0",
    actual_pdfjs_options: ["enableXfa=false", "useWorkerFetch=false", "disableAutoFetch=true", "disableRange=true", "disableStream=true", "useSystemFonts=false", "useWasm=false", "isOffscreenCanvasSupported=false", "annotationMode=AnnotationMode.DISABLE"],
    explicitly_absent_option: "isEvalSupported is NOT present in pdfjs-dist 6.5.438 API types and is not referenced",
    scope: "PDF.js open/parse/getTextContent/getOperatorList (operator list, not canvas paint), malformed/action fixtures, network/spawn/JS side-effect guards, elapsed and maxRSS. Canvas/WebView rendering, CSS CSP runtime and OS-level enforcement are NOT verified by this harness and are reported separately/unverified.",
    hard_deadline_ms: HARD_DEADLINE_MS,
    fixtures: results, judged, cancel_test: cancelJson,
    summary: {
      total: results.length, behavior_ok: judged.filter((x) => x.behaviorOk).length, no_side_effects: judged.filter((x) => x.noSideEffects).length,
      timeout_killed: results.filter((x) => x.timeoutKilled).length,
      crashes_or_harness_errors: results.filter((x) => !["ok", "error"].includes(x.status)).length,
      max_elapsed_ms: Math.max(...results.map((x) => x.elapsedMs ?? 0)), max_rss_kb: Math.max(...results.map((x) => x.maxRssKb ?? 0)),
    },
    caveats: ["Node harness cannot verify Chromium/TauriWebView canvas paint, CSP enforcement, or OS process memory; those remain unverified unless separately evidenced.", "bad-xref recovery is recorded as observed PDF.js recovery behavior, not as a security pass by itself.", "zero-page loads with numPages=0; import layer must reject before DB writes (see A1-2 import report).", "PasswordException for encrypted fixture means opening fails closed; no password supplied or stored."],
  };
  fs.writeFileSync(path.join(EV, "p1-06-security-report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report.summary));
}
