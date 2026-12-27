// P1-06 CSP / PDF.js option static audit. It reads the actual config, actual
// PDF.js 6.5.438 type declarations, and (when available) the built executable.
// It records static facts; it does NOT pretend to be a runtime CSP negative test.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EV = path.join(path.dirname(APP), "docs", "evidence", "phase1");
const conf = JSON.parse(fs.readFileSync(path.join(APP, "src-tauri", "tauri.conf.json"), "utf8"));
const security = conf.app?.security ?? {};
const csp = security.csp ?? "";
const devCsp = security.devCsp ?? "";
const apiDts = fs.readFileSync(path.join(APP, "node_modules", "pdfjs-dist", "types", "src", "display", "api.d.ts"), "utf8");
const pdfSecuritySrc = fs.readFileSync(path.join(APP, "src", "pdfSecurity.ts"), "utf8");
const optionNames = ["enableXfa", "useWorkerFetch", "disableAutoFetch", "disableRange", "disableStream", "useSystemFonts", "useWasm", "isOffscreenCanvasSupported", "annotationMode"];
const parse = (s) => Object.fromEntries(s.split(";").map((x) => x.trim()).filter(Boolean).map((x) => { const [k, ...v] = x.split(/\s+/); return [k, v.join(" ")]; }));
const p = parse(csp); const d = parse(devCsp);
const prodScript = p["script-src"] ?? "";
const prodConnect = p["connect-src"] ?? "";
const checks = [
  ["csp_present", csp.length > 0],
  ["csp_default_self", p["default-src"] === "'self'"],
  ["csp_script_self_only_no_unsafe", prodScript === "'self'"],
  ["csp_object_none", p["object-src"] === "'none'"],
  ["csp_base_uri_self", p["base-uri"] === "'self'"],
  ["csp_form_action_none", p["form-action"] === "'none'"],
  ["csp_connect_only_self_ipc", prodConnect === "'self' ipc: http://ipc.localhost"],
  ["csp_worker_self_blob", p["worker-src"] === "'self' blob:"],
  ["csp_no_wildcard", !csp.includes("*")],
  ["dev_csp_limited_to_localhost_vite", (d["script-src"] ?? "").includes("http://localhost:1420") && (d["connect-src"] ?? "").includes("ws://localhost:1420")],
  ["dev_csp_keeps_object_base_form_hardening", d["object-src"] === "'none'" && d["base-uri"] === "'self'" && d["form-action"] === "'none'"],
  ["pdfjs_option_annotationMode_enabled", optionNames.every((name) => apiDts.includes(`${name}?:`) || apiDts.includes(`${name}?: number`) || apiDts.includes(`${name}?: boolean`))],
  ["pdfjs_option_isEvalSupported_absent", !apiDts.includes("isEvalSupported")],
  ["pdfSecurity_has_no_isEvalSupported", !pdfSecuritySrc.includes("isEvalSupported")],
  ["pdfSecurity_sets_all_expected_options", optionNames.every((name) => pdfSecuritySrc.includes(name))],
];
let built = { checked: false };
const exeCandidates = [
  process.argv[2],
  path.join(path.parse(APP).root, "ResearchReaderData", "cargo-target", "release", "research-reader.exe"),
  path.join(process.env.LOCALAPPDATA ?? "", "ResearchReader", "cargo-target", "release", "research-reader.exe"),
  path.join(APP, "src-tauri", "target", "release", "research-reader.exe"),
].filter(Boolean);
for (const exe of exeCandidates) {
  if (!fs.existsSync(exe)) continue;
  const stat = fs.statSync(exe);
  if (!stat.isFile() || stat.size < 500000) continue;
  const buf = fs.readFileSync(exe); const hay = buf.toString("latin1");
  const prodMatches = hay.includes("default-src 'self'; script-src 'self'");
  const devMatches = hay.includes("unsafe-eval");
  built = { checked: true, path: exe, bytes: stat.size, builtAt: stat.mtime.toISOString(), contains_production_csp: prodMatches, contains_unsafe_eval_string: devMatches, extracted_prod_directives: prodMatches ? "matched production CSP prefix" : null };
  checks.push(["build_contains_production_csp", prodMatches]);
  break;
}
const passed = checks.filter(([, ok]) => ok).length;
const report = {
  schema_version: "p1-06-csp-audit.v1", generated_at: new Date().toISOString(),
  csp: { production: csp, development: devCsp, production_directives: p, development_directives: d },
  pdfjs: { version: "6.5.438", options: optionNames, isEvalSupported_in_api_dts: apiDts.includes("isEvalSupported"), isEvalSupported_in_source: pdfSecuritySrc.includes("isEvalSupported") },
  built_executable: built,
  checks: checks.map(([id, ok]) => ({ id, passed: Boolean(ok) })),
  summary: { total: checks.length, passed, failed: checks.length - passed, all_static_checks_pass: passed === checks.length },
  caveats: [
    "Static config/type/binary-string audit only. It does not prove Chromium CSP enforcement at runtime.",
    "Runtime dev load + UI smoke is recorded separately (dev log/screenshot). A true runtime CSP negative test (blocking an injected external/eval request) is NOT yet performed and is not claimed as passed.",
    "Production build CSP string in the executable plus config is build-artifact verification; runtime network block remains unverified unless separately recorded.",
    "devCsp permits unsafe-eval/unsafe-inline and localhost/ws for Vite dev/HMR only; production csp is strict.",
  ],
};
fs.writeFileSync(path.join(EV, "p1-06-csp-audit.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report.summary), JSON.stringify(built));
