// P3 minimal parse panel E2E through WebView2 CDP using the real OS-vault chat provider.
// Verifies: 精读标记 triggers only hint; layers requested on demand only; paragraph
// comparison requires user label; user label change marks old comparison stale.
import fs from "node:fs";
import path from "node:path";
const EV = path.resolve("..", "docs", "evidence", "phase3", "p3-ui-runtime-evidence.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { schema_version: "p3-ui-runtime-evidence.v1", generated_at: new Date().toISOString(), checks: [], evidence: {} };
let ws; let seq = 0; const pending = new Map();
function send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); }
async function ev(expression) { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || "").slice(0, 200)); return r.result.value; }
async function waitFor(expr, timeout = 130000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { try { if (await ev(`Boolean(${expr})`)) return Date.now() - t0; } catch {} await sleep(250); } throw new Error("waitFor timeout: " + expr); }
function check(id, passed, detail) { out.checks.push({ id, passed: Boolean(passed), detail }); }
try {
  const list = await fetch("http://127.0.0.1:9333/json/list").then((r) => r.json());
  const page = list.find((x) => x.type === "page") || list[0]; out.evidence.cdp_target = { title: page.title, url: page.url };
  ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); } });
  await send("Runtime.enable"); await send("Page.enable");
  await send("Page.reload", { ignoreCache: true }); await sleep(1400);
  await waitFor(`document.querySelector('.phase2-panel')`, 15000);
  const opened = await ev(`(()=>{const b=document.querySelector('button[aria-label="Open two-column"]'); if(!b) return false; b.click(); return true;})()`);
  check("p3_ui_open_two_column_document", opened === true, "clicked existing document button");
  await waitFor(`document.querySelector('.reading-parse-panel')`, 30000);
  await waitFor(`document.querySelectorAll('.anchor-list li').length > 0`, 30000);
  await waitFor(`document.querySelector('.reading-parse-panel select')`, 10000);
  out.evidence.initial_panel = (await ev(`document.querySelector('.reading-parse-panel').innerText.slice(0,1200)`)).slice(0, 1200);

  // 1) Mark synthetic highlight as intensive -> auto hint ONLY (no layers auto)
  const clickedIntensive = await ev(`(()=>{const lis=[...document.querySelectorAll('.anchor-list li')]; const li=lis.find(x=>x.textContent.includes('Statistical significance does not by itself establish practical importance.')); if(!li) return {ok:false,anchors:lis.length}; const b=[...li.querySelectorAll('button')].find(x=>x.textContent.includes('精读标记')); if(!b) return {ok:false,buttons:[...li.querySelectorAll('button')].map(x=>x.textContent)}; b.click(); return {ok:true};})()`);
  out.evidence.intensive_click = clickedIntensive;
  check("p3_ui_intensive_button_found", clickedIntensive.ok === true, JSON.stringify(clickedIntensive));
  await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('reading_parse hint 成功')`, 130000);
  const afterHint = await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); return {text:p.innerText,cards:[...p.querySelectorAll('.parse-card')].map(x=>x.innerText.slice(0,240)),h5:[...p.querySelectorAll('h5')].map(x=>x.textContent)};})()`);
  out.evidence.after_hint = afterHint;
  check("p3_ui_intensive_triggers_hint_success", /有参考依据 · grounded/.test(afterHint.text) && afterHint.text.includes('reading_parse hint 成功'), "intensive mark auto-requested hint; UI shows grounded badge");
  check("p3_ui_hint_shows_citation", afterHint.text.includes('Built-in normative notes') || afterHint.text.includes('ref_builtin_stat_significance_04'), "citation/source present in hint result");
  check("p3_ui_no_layers_auto_open", afterHint.h5.length === 0, "no layer headings after hint; layers require explicit request");
  // 2) on-demand one layer only: difficult_words
  await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const l=[...p.querySelectorAll('.layer-checks label')].find(x=>x.textContent.includes('高难词')); l.querySelector('input').click(); return true;})()`);
  await sleep(250);
  await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const b=[...p.querySelectorAll('button')].find(x=>x.textContent.includes('展开所选层')); b.click(); return true;})()`);
  await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('reading_parse layers 成功') || document.querySelector('.reading-parse-panel').innerText.includes('reading_parse layers 未成功')`, 130000);
  const afterLayer = await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); return {text:p.innerText,h5:[...p.querySelectorAll('h5')].map(x=>x.textContent)};})()`);
  out.evidence.after_layer = afterLayer;
  check("p3_ui_only_requested_layer_rendered", afterLayer.text.includes('reading_parse layers 成功') && afterLayer.h5.includes('高难词') && !afterLayer.h5.includes('进一步解释') && !afterLayer.h5.includes('结构解析'), JSON.stringify(afterLayer.h5));

  // 3) paragraph comparison: user must choose block + label first
  const paraBefore = await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照')); const b=[...c.querySelectorAll('button')].find(x=>x.textContent.includes('AI 对照')); return {disabled:b.disabled, blockOptions:c.querySelectorAll('select')[0].options.length,labelOptions:c.querySelectorAll('select')[1].options.length};})()`);
  out.evidence.paragraph_before = paraBefore;
  check("p3_ui_paragraph_gated_until_user_label", paraBefore.disabled === true, JSON.stringify(paraBefore));
  await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照')); const sels=c.querySelectorAll('select'); const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; const block=sels[0]; set.call(block,[...block.options].find(o=>o.value && o.textContent.includes('The opening paragraph states a question')).value); block.dispatchEvent(new Event('change',{bubbles:true})); const lab=sels[1]; set.call(lab,'purpose_hypothesis'); lab.dispatchEvent(new Event('change',{bubbles:true})); return true;})()`);
  await sleep(300);
  const paraEnabled = await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照')); const b=[...c.querySelectorAll('button')].find(x=>x.textContent.includes('AI 对照')); return {disabled:b.disabled, text:c.innerText.slice(0,500)};})()`);
  out.evidence.paragraph_enabled = paraEnabled;
  check("p3_ui_paragraph_enabled_after_user_label", paraEnabled.disabled === false, "block + user_label chosen by user; compare button enabled");
  await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照')); [...c.querySelectorAll('button')].find(x=>x.textContent.includes('AI 对照')).click(); return true;})()`);
  await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('reading_parse paragraph_comparison 成功') || document.querySelector('.reading-parse-panel').innerText.includes('reading_parse paragraph_comparison 未成功')`, 130000);
  const afterPara = await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照')); return {card:c.innerText,panel:p.innerText};})()`);
  out.evidence.after_paragraph = afterPara;
  check("p3_ui_paragraph_result_echoes_user_label", afterPara.panel.includes('reading_parse paragraph_comparison 成功') && afterPara.card.includes('用户标签（回显，未改写）: purpose_hypothesis'), "paragraph result visible; user label echoed, not rewritten");
  // change user label -> old comparison must be marked stale / removed
  await ev(`(()=>{const p=document.querySelector('.reading-parse-panel'); const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照')); const lab=c.querySelectorAll('select')[1]; const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; set.call(lab,'result'); lab.dispatchEvent(new Event('change',{bubbles:true})); return true;})()`);
  await sleep(400);
  const afterChange = await ev(`document.querySelector('.reading-parse-panel').innerText.slice(-1200)`);
  out.evidence.after_label_change = afterChange;
  check("p3_ui_change_label_stales_old_comparison", afterChange.includes('旧对照已标过期') && !afterChange.includes('用户标签（回显，未改写）: purpose_hypothesis'), "old comparison cleared/marked stale; user label is now result");
  try { const shot = await send("Page.captureScreenshot", { format: "png" }); if (shot?.data) { const p = path.resolve("..", "docs", "evidence", "phase3", "p3-ui-parse-panel.png"); fs.writeFileSync(p, Buffer.from(shot.data, "base64")); out.evidence.screenshot = p; } } catch (e) { out.evidence.screenshot_error = String(e); }
  out.evidence.final_panel = (await ev(`document.querySelector('.reading-parse-panel').innerText.slice(0,1400)`)).slice(0, 1400);
  out.all_checks_pass = out.checks.every((c) => c.passed);
} catch (e) { out.error = String(e).slice(0, 600); out.all_checks_pass = false; }
finally { try { ws?.close(); } catch {} fs.writeFileSync(EV, JSON.stringify(out, null, 2) + "\n"); console.log(JSON.stringify({ checks: out.checks.length, passed: out.checks.filter((c) => c.passed).length, all: out.all_checks_pass, error: out.error || null })); }
