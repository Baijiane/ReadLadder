// Runtime backlog audit through WebView2 CDP (remote-debugging-port=9333).
// Covers: real PDF reader load/render timing + canvas paint sample + heap;
// SessionPanel clicks (A1-5/6/9) via real DOM events; dev CSP behavior for
// injected eval/external script/fetch with a local request counter.
// OS-level packet capture is NOT performed; devCsp allows eval by design.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const CDP = "http://127.0.0.1:9333/json/list";
const EV = path.resolve("..", "docs", "evidence", "phase2", "phase1-backlog-runtime-evidence.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { schema_version: "p1-backlog-runtime-cdp.v1", generated_at: new Date().toISOString(), method: "WebView2 CDP Runtime.evaluate + real DOM events; localhost request counter", checks: [], evidence: {} };
let cdp; let ws; let seq = 0; const pending = new Map(); const consoleMessages = [];
async function connect() {
  const list = await fetch(CDP).then((r) => r.json());
  const page = list.find((x) => x.type === "page") || list[0];
  out.evidence.cdp_target = { title: page.title, url: page.url };
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
    if (m.method === "Runtime.consoleAPICalled") consoleMessages.push({ type: m.params.type, text: m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 240) });
    if (m.method === "Log.entryAdded") consoleMessages.push({ level: m.params.entry.level, text: String(m.params.entry.text).slice(0, 240) });
  });
  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
}
function send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); }
async function ev(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || "").slice(0, 200));
  return r.result.value;
}
async function waitFor(pred, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { try { if (await ev(`Boolean(${pred})`)) return Date.now() - t0; } catch {} await sleep(120); }
  throw new Error("waitFor timeout: " + pred);
}
function check(id, passed, detail) { out.checks.push({ id, passed: Boolean(passed), detail }); }

const cspServer = http.createServer((req, res) => { out.evidence.external_csp_probe_hits = (out.evidence.external_csp_probe_hits || 0) + 1; res.writeHead(200, { "content-type": "application/javascript" }); res.end("window.__p1_csp_pwned = true;"); });
await new Promise((r) => cspServer.listen(9334, "127.0.0.1", r));
try {
  await connect();
  await send("Page.reload", { ignoreCache: true });
  await sleep(1200);
  await waitFor(`document.querySelector('.phase2-panel')`, 15000);
  out.evidence.initial_body_excerpt = (await ev("document.body.innerText.slice(0,1500)")).slice(0, 1500);

  // ---- Open a real PDF in the reader (dev mode render timing + canvas paint) ----
  const openBtn = await ev(`(() => { const b = document.querySelector('button[aria-label="Open single-column"]'); if (!b) return false; b.click(); return true; })()`);
  check("reader_open_click_dispatched", openBtn === true, "clicked existing Open single-column document button");
  let openMs = null; try { openMs = await waitFor(`document.body.innerText.includes('2 pages rendered')`, 20000); } catch (e) { out.evidence.reader_error = String(e); }
  await sleep(1000);
  const readerState = await ev(`(() => { const text = document.body.innerText; const canvases = [...document.querySelectorAll('canvas')]; const samples = canvases.map(c => { try { const ctx=c.getContext('2d'); const pts=[[0.25,0.25],[0.5,0.5],[0.75,0.75]]; let nonblank=0; for (const [x,y] of pts) { const d=ctx.getImageData(Math.floor(c.width*x),Math.floor(c.height*y),1,1).data; if (d[3]>0 && (d[0]<250||d[1]<250||d[2]<250)) nonblank++; } return {w:c.width,h:c.height,nonblankSamples:nonblank}; } catch(e) { return {w:c.width,h:c.height,error:String(e)}; } }); return { hasTwoPages: text.includes('2 pages rendered'), canvasCount: canvases.length, canvases: samples, memory: performance.memory ? {usedJSHeapSize:performance.memory.usedJSHeapSize,totalJSHeapSize:performance.memory.totalJSHeapSize} : null, statusLine: (text.match(/[0-9]+ pages\\(s\\) rendered[^\\n]*/)||[''])[0] }; })()`);
  out.evidence.reader = { openMs, ...readerState };
  check("reader_rendered_2_pages", readerState.hasTwoPages === true && readerState.canvasCount >= 2, JSON.stringify({openMs, canvases: readerState.canvases}));
  check("reader_canvas_has_nonblank_paint_samples", readerState.canvases.some((c) => c.nonblankSamples > 0), JSON.stringify(readerState.canvases.slice(0, 4)));
  check("reader_render_within_20s", openMs !== null && openMs < 20000, String(openMs));

  // ---- SessionPanel E2E via real DOM events ----
  const beforeText = await ev(`document.querySelector('.session-panel')?.innerText || ''`);
  out.evidence.session_before = beforeText.slice(0, 500);
  if (beforeText.includes("No in-progress session")) {
    await ev(`(() => { const p=document.querySelector('.session-panel'); const input=p.querySelector('input[aria-label="Session goal"]'); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(input,'Runtime walkthrough: what is the evidence?'); input.dispatchEvent(new Event('input',{bubbles:true})); return input.value; })()`);
    await sleep(200);
    await ev(`(() => { const b=[...document.querySelectorAll('.session-panel button')].find(x=>x.textContent.includes('Start session')); if(!b) return false; b.click(); return true; })()`);
    await waitFor(`(document.querySelector('.session-panel')?.innerText || '').includes('Active: Runtime walkthrough')`, 6000);
    const activeText = await ev(`document.querySelector('.session-panel').innerText.slice(0,700)`);
    out.evidence.session_started = activeText;
    check("p1_07_ui_start_session", activeText.includes("Active: Runtime walkthrough") && activeText.includes("current mode: Learning"), "goal + start through real DOM input/click");
    await ev(`(() => { const b=[...document.querySelectorAll('.session-panel button')].find(x=>x.textContent.includes('Switch to Checking')); b.click(); return true; })()`);
    await waitFor(`(document.querySelector('.session-panel')?.innerText || '').includes('current mode: Checking')`, 5000);
    const modeText = await ev(`document.querySelector('.session-panel').innerText.slice(0,700)`);
    out.evidence.session_mode_changed = modeText;
    check("p1_07_ui_mode_change_preserves_initial", modeText.includes("Initial mode: Learning") && modeText.includes("current mode: Checking"), "initial stays Learning while current becomes Checking");
    await ev(`(() => { const b=[...document.querySelectorAll('.session-panel button')].find(x=>x.textContent.includes('Record hint event')); b.click(); return true; })()`);
    await sleep(700);
    await ev(`(() => { const b=[...document.querySelectorAll('.session-panel button')].find(x=>x.textContent.includes('Record hint event')); b.click(); return true; })()`);
    await sleep(700);
    const dedupeText = await ev(`document.querySelector('.session-panel').innerText.slice(0,900)`);
    out.evidence.session_dedupe = dedupeText;
    check("p1_07_ui_hint_dedupe", dedupeText.includes("Duplicate dedupe_key ignored") && (dedupeText.match(/hint_triggered/g) || []).length >= 1, "hint clicked twice -> second is duplicate ignored");
    await ev(`(() => { const b=[...document.querySelectorAll('.session-panel button')].find(x=>x.textContent.includes('Complete session')); b.click(); return true; })()`);
    await waitFor(`(document.querySelector('.session-panel')?.innerText || '').includes('No in-progress session')`, 5000);
    const completedText = await ev(`document.querySelector('.session-panel').innerText.slice(0,600)`);
    out.evidence.session_completed = completedText;
    check("p1_07_ui_complete_session", completedText.includes("No in-progress session"), "complete via real click and active session cleared");
  } else { check("p1_07_ui_start_session", false, "existing active session in dev DB; skipped start"); }

  // ---- dev CSP: external script/fetch blocked; eval allowed by devCsp (documented) ----
  const cspProbe = await ev(`(async () => {
    const result = {};
    try { result.evalResult = eval('6*7'); } catch (e) { result.evalError = String(e); }
    try { result.inlineResult = new Function('return 40+2')(); } catch (e) { result.inlineError = String(e); }
    result.scriptPromise = new Promise((resolve) => { const s=document.createElement('script'); s.src='http://127.0.0.1:9334/pwn.js'; s.onload=()=>resolve('script_loaded'); s.onerror=()=>resolve('script_error_blocked'); setTimeout(()=>resolve('script_timeout'), 900); document.head.appendChild(s); });
    result.scriptResult = await result.scriptPromise;
    try { await fetch('http://127.0.0.1:9334/fetch'); result.fetchResult='allowed'; } catch(e) { result.fetchResult='blocked:'+String(e).slice(0,120); }
    try { const im=new Image(); result.imagePromise=new Promise(resolve=>{im.onload=()=>resolve('img_loaded'); im.onerror=()=>resolve('img_error_blocked'); setTimeout(()=>resolve('img_timeout'),800);}); im.src='http://127.0.0.1:9334/pixel.png'; result.imageResult=await result.imagePromise; } catch(e){result.imageResult='err:'+String(e);}
    return result;
  })()`);
  await sleep(1000);
  out.evidence.csp_probe = cspProbe;
  out.evidence.external_csp_probe_hits = out.evidence.external_csp_probe_hits || 0;
  out.evidence.console_messages = consoleMessages.slice(-30);
  out.evidence.dev_csp_note = "devCsp intentionally includes 'unsafe-eval' and 'unsafe-inline' for Vite dev; eval/new Function are expected to work in dev. External script/fetch/image to non-Vite origin should be blocked and produce zero request hits. Production CSP is stricter (script-src 'self'); its runtime negative test was not run.";
  check("p1_06_dev_csp_blocks_external_script", cspProbe.scriptResult === "script_error_blocked" && out.evidence.external_csp_probe_hits === 0, JSON.stringify({script: cspProbe.scriptResult, hits: out.evidence.external_csp_probe_hits}));
  check("p1_06_dev_csp_blocks_external_fetch", String(cspProbe.fetchResult).startsWith("blocked") && out.evidence.external_csp_probe_hits === 0, String(cspProbe.fetchResult));
  check("p1_06_dev_eval_allowed_by_devcsp_recorded", cspProbe.evalResult === 42, "devCsp includes unsafe-eval by design; recorded, not claimed as production behavior");
  out.evidence.performance_memory = readerState.memory;
  out.all_checks_pass = out.checks.every((c) => c.passed);
} catch (e) {
  out.error = String(e).slice(0, 500); out.all_checks_pass = false;
} finally {
  try { ws?.close(); } catch {}
  cspServer.close();
  fs.writeFileSync(EV, JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify({ checks: out.checks.length, passed: out.checks.filter((c) => c.passed).length, all: out.all_checks_pass, error: out.error || null, out: EV }));
}
