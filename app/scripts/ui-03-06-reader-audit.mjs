// UI-03..UI-06 checkpoint audit on an isolated copy of the dev profile.
// Exercises Reader tabs/ARIA/keep-alive, session strip, highlight confirm/cancel,
// scaffold/postread/translation IA. Does NOT click any model-calling action.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","v0.2-ui");const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"v0.2-ui-03-06-reader-audit.v1",generated_at:new Date().toISOString(),profile:"isolated copy D:\\ResearchReaderData\\v02-reader-profile",checks:[],screenshots:{},evidence:{},model_calling_actions_clicked:[]};
let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=30000,interval=80){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return true;}catch{}await sleep(interval);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
async function click(sel){const ok=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("click missing: "+sel);}
async function clickText(sel,text){const ok=await ev(`(()=>{const el=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.textContent.includes(${JSON.stringify(text)}));if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("clickText missing: "+text);}
async function setVal(sel,val){return await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const s=Object.getOwnPropertyDescriptor(proto,'value').set;s.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);}
async function shot(name){try{await ev("document.activeElement?.blur?.()");}catch{}const r=await send("Page.captureScreenshot",{format:"png"});if(r?.data){const p=path.join(EV,name);fs.writeFileSync(p,Buffer.from(r.data,"base64"));out.screenshots[name]=p;return true;}return false;}
try{
 let list;for(let i=0;i<100;i++){try{list=await fetch("http://127.0.0.1:9339/json/list").then(r=>r.json());if(list.length)break;}catch{}await sleep(500);}
 if(!list)throw new Error("dev CDP not available on 9339");const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Emulation.setDeviceMetricsOverride",{width:1280,height:860,deviceScaleFactor:1,mobile:false});
 await send("Page.reload",{ignoreCache:true});await sleep(1700);await waitFor(`document.querySelector('[data-view="library"]')`,25000);await waitFor(`document.querySelector('.doc-button')`,10000);
 await click('.doc-button');await waitFor(`document.querySelector('.reader-panel')`,20000);await sleep(1400);
 const base=await ev(`(()=>{const h1=[...document.querySelectorAll('h1')].map(x=>x.textContent.trim());const tabs=[...document.querySelectorAll('.reader-workspace [role=tab]')].map(x=>({id:x.getAttribute('data-tab-id'),sel:x.getAttribute('aria-selected'),controls:x.getAttribute('aria-controls')}));const panels=[...document.querySelectorAll('.reader-workspace [role=tabpanel]')].map(x=>({id:x.id,hidden:x.hidden}));return {h1,tabs,panels,session:document.querySelector('.session-panel')?.innerText.slice(0,250)||'',highlightCount:document.querySelectorAll('.anchor-item').length,pdfChildren:document.querySelector('.pdf-viewer')?.children.length||0,eyebrows:{reader:document.querySelector('.reader-heading-block .eyebrow')?.textContent||'',scaffold:document.querySelector('.reading-parse-panel .eyebrow')?.textContent||'',postread:document.querySelector('.postread-panel:not(.translation-panel) .eyebrow')?.textContent||'',translation:document.querySelector('.translation-panel .eyebrow')?.textContent||''},diagnosticsOpen:document.querySelector('.reader-diagnostics')?.open??null,dialogOpen:document.querySelector('.session-advanced')?.open??null};})()`);
 out.evidence.base=base;
 check("ui03_reader_single_h1_document_title_and_four_tabs",base.h1.length===1&&base.tabs.length===4&&base.tabs[0].id==="original"&&base.tabs[0].sel==="true"&&base.panels.length===4&&base.panels.filter(x=>!x.hidden).length===1&&base.panels[0].id==="reader-panel-original"&&base.panels[0].hidden===false,"Reader has one document-title h1, four ARIA tabs, exactly one visible tabpanel");
 check("ui03_reader_no_old_p1_p4_p5_p6_section_eyebrows",!base.eyebrows.reader.includes("P1-04")&&!base.eyebrows.scaffold.includes("P4 ")&&!base.eyebrows.postread.includes("P5 ")&&!base.eyebrows.translation.includes("P6 "),"Reader/tab section eyebrows no longer start with P1/P4/P5/P6 phase labels: "+JSON.stringify(base.eyebrows));
 check("ui03_reader_two_column_pdf_highlights_and_geometry_diagnostics",base.highlightCount>=1&&base.pdfChildren>0&&base.diagnosticsOpen===false,"PDF viewer rendered, highlight rail present ("+base.highlightCount+" highlights), P1-05 geometry gate collapsed under diagnostics");
 await ev("window.scrollTo(0,0)");await sleep(200);await shot("ui-03-reader-original-1280.png");
 // reader tab keyboard: original -> scaffold
 await ev(`document.querySelector('[role=tab][aria-selected="true"]')?.focus()`);await send("Input.dispatchKeyEvent",{type:"keyDown",key:"ArrowRight",code:"ArrowRight",windowsVirtualKeyCode:39,nativeVirtualKeyCode:39});await send("Input.dispatchKeyEvent",{type:"keyUp",key:"ArrowRight",code:"ArrowRight",windowsVirtualKeyCode:39,nativeVirtualKeyCode:39});await sleep(450);
 const kb=await ev(`({tab:document.querySelector('.reader-workspace [role=tab][aria-selected="true"]')?.getAttribute('data-tab-id'),focus:document.activeElement?.getAttribute('data-tab-id')||null,panel:document.querySelector('.reader-workspace [role=tabpanel]:not([hidden])')?.id||null,side:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav')||null})`);
 out.evidence.tab_keyboard=kb;
 check("ui03_reader_tabs_keyboard_and_sidebar_sync",kb.tab==="scaffold"&&kb.focus==="scaffold"&&kb.panel==="reader-panel-scaffold"&&kb.side==="reader:scaffold","ArrowRight selects/focuses scaffold tab; panel + sidebar aria-current follow");
 await ev("window.scrollTo(0,0)");await sleep(200);
 const scaf=await ev(`(()=>({heading:document.querySelector('#reading-parse-heading')?.textContent||'',desc:document.querySelector('.reading-parse-panel .page-description')?.textContent||'',chips:document.querySelector('.policy-chips')?.innerText||'',hasGuess:!!document.querySelector('textarea[aria-label="写下你的猜测（仅本面板）"]'),selector:document.querySelector('.reading-parse-panel select')?.options.length||0,h4:[...document.querySelectorAll('.reading-parse-panel h4')].map(x=>x.textContent)}))()`);
 out.evidence.scaffold=scaf;await shot("ui-04-scaffold-1280.png");
 check("ui04_scaffold_ia_policy_three_sections",scaf.heading==="精读脚手架"&&scaf.desc.includes("不代写")&&scaf.chips.includes("不自动重开")===false&&scaf.chips.includes("三层按需勾选")&&scaf.hasGuess&&scaf.h4.some(x=>x.includes("1 · 当前高亮与最小提示"))&&scaf.h4.some(x=>x.includes("三层解析"))&&scaf.h4.some(x=>x.includes("段落功能对照")),"scaffold header, policy chips, guess field and numbered hint/layers/paragraph sections present");
 // keep-alive draft across tabs
 await setVal('textarea[aria-label="写下你的猜测（仅本面板）"]','我的猜测：这一段在对比两种解释。');await sleep(200);
 await click('[data-tab-id="postread"]');await sleep(350);await click('[data-tab-id="scaffold"]');await sleep(350);
 const keep=await ev(`({val:document.querySelector('textarea[aria-label="写下你的猜测（仅本面板）"]')?.value||'',pdf:!!document.querySelector('.pdf-viewer'),hidden:document.querySelector('#reader-panel-scaffold')?.hidden})`);
 out.evidence.keepalive=keep;
 check("ui03_tab_switch_keeps_scaffold_draft_and_pdf_dom",keep.val.includes("我的猜测")&&keep.pdf===true&&keep.hidden===false,"switching scaffold→postread→scaffold preserves unsaved guess and PDF viewer DOM");
 // session strip: start session if not active, then inspect advanced settings
 if(await ev(`!!document.querySelector('input[aria-label="本次阅读目标"]')`)){
  await setVal('input[aria-label="本次阅读目标"]','理解作者的论证结构');await sleep(200);
  await clickText('.session-strip button','开始会话');
  await waitFor(`document.querySelector('.session-goal')?.textContent.includes('理解作者的论证结构')`,8000);
 }
 await sleep(650);
 const sess=await ev(`(()=>{const d=document.querySelector('.session-advanced');if(d&&!d.open)d.querySelector('summary')?.click();return {goal:document.querySelector('.session-goal')?.textContent||'',pill:document.querySelector('.session-pill')?.textContent||'',adv:d?.innerText.slice(0,600)||'',active:!!document.querySelector('#session-goal-edit')};})()`);
 out.evidence.session=sess;await sleep(250);
 check("ui03_session_strip_compact_active_and_advanced_preserved",sess.goal.includes("理解作者")&&sess.active&&sess.adv.includes("提示触发策略")&&sess.adv.includes("阅读与安全默认")&&!sess.adv.includes("永久关闭自检"),"session strip starts a session; advanced retains trigger policies; global self-check/next-mode moved to Settings (UI-08), with pointer text");
 await ev(`(()=>{const d=document.querySelector('.session-advanced');if(d&&d.open)d.querySelector('summary')?.click();return true;})()`);await sleep(250);
 // postread IA
 await click('[data-tab-id="postread"]');await waitFor(`document.querySelector('#reader-panel-postread')?.hidden===false`);await sleep(450);
 const scr=await ev(`(()=>({heading:document.querySelector('#postread-heading')?.textContent||'',desc:document.querySelector('.postread-panel .page-description')?.textContent||'',steps:document.querySelector('.postread-panel .step-strip')?.innerText||'',cards:[...document.querySelectorAll('#reader-panel-postread .parse-card h3')].map(x=>x.textContent),hasDraftBtn:[...document.querySelectorAll('#reader-panel-postread button')].some(x=>x.textContent.includes('保存草稿')),moreOpen:document.querySelector('.postread-more')?.open??null,moreText:document.querySelector('.postread-more')?.innerText.slice(0,220)||'',sessionActive:!document.querySelector('input[aria-label="本次阅读目标"]')}))()`);
 out.evidence.postread=scr;await shot("ui-05-postread-1280.png");
 check("ui05_postread_ia_and_optional_sections",scr.heading==="读后与可选自检"&&scr.steps.includes("读后三选一")&&scr.steps.includes("可选 3 分钟自检")&&scr.cards.some(x=>x.includes("读后三选一"))&&scr.cards.some(x=>x.includes("可选 3 分钟自检"))&&scr.hasDraftBtn&&scr.moreOpen===false,"postread header/steps/three sections; profile+vector boundary collapsed by default");
 // open profile/vector details and verify no-score/FTS-only text
 await ev(`document.querySelector('.postread-more summary')?.click()`);await sleep(250);
 const more=await ev(`({text:document.querySelector('.postread-more')?.innerText||'',open:document.querySelector('.postread-more')?.open||false})`);out.evidence.postread_more=more;
 check("ui05_postread_profile_no_score_and_fts_only_boundary",more.open&&more.text.includes("只看行为")&&more.text.includes("不显示分数")&&more.text.includes("FTS-only")&&more.text.includes("not_run"),"profile suggestion states behavior-only/no score; vector gate stays FTS-only/not_run");
 // ensure no auto AI: self-check section shows optional prompt (not auto generating)
 const scText=await ev(`document.querySelector('#reader-panel-postread')?.innerText||''`);
 check("ui05_postread_selfcheck_not_auto_started",scText.includes("可选 3 分钟自检")&&scText.includes("开始 3 分钟自检")&&!scText.includes("生成 2–4 道开放自检题"),"self-check is optional; no question generation auto-started");
 // postread draft save is local; verify state works
 await setVal('textarea[aria-label="读后正文（用户输入）"]','审计用读后草稿：用自己的话复述作者的论证结构。');await sleep(200);
 await clickText('#reader-panel-postread button','保存草稿');await waitFor(`[...document.querySelectorAll('#reader-panel-postread .reader-notice')].some(x=>x.textContent.includes('草稿已保存'))`,8000);await sleep(300);
 const savedDraft=await ev(`({msg:[...document.querySelectorAll('#reader-panel-postread .reader-notice')].map(x=>x.textContent).join(' | '),textarea:document.querySelector('textarea[aria-label="读后正文（用户输入）"]')?.value||''})`);
 out.evidence.postread_draft=savedDraft;
 check("ui05_postread_draft_save_still_works",savedDraft.msg.includes("草稿已保存")&&savedDraft.textarea.includes("审计用读后草稿"),"save draft (local command) still works in restructured postread");
 // Translation
 await click('[data-tab-id="translation"]');await waitFor(`document.querySelector('#reader-panel-translation')?.hidden===false`);await sleep(400);
 const trBefore=await ev(`({heading:document.querySelector('#translation-heading')?.textContent||'',hasPlan:!!document.querySelector('#translation-plan-heading'),steps:document.querySelector('.translation-view .step-strip')?.innerText||'',confirmBtn:[...document.querySelectorAll('.translation-view button')].some(x=>x.textContent.includes('确认开始翻译')),text:document.querySelector('#reader-panel-translation')?.innerText.slice(0,300)||''})`);
 out.evidence.translation_before=trBefore;
 check("ui06_translation_default_off_no_plan_auto_requested",trBefore.heading==="块级翻译"&&trBefore.hasPlan===false&&!trBefore.confirmBtn&&trBefore.steps.includes("选择范围")&&trBefore.text.includes("默认关闭"),"translation tab opens with default-off copy and no auto plan/confirmation (no request sent on entry)");
 await ev("window.scrollTo(0,0)");await sleep(150);await shot("ui-06-translation-closed-1280.png");
 await clickText('.translation-view button','开启全文翻译（准备页）');await waitFor(`document.querySelector('#translation-plan-heading')`,10000);await sleep(350);
 const trPlan=await ev(`(()=>{const b=[...document.querySelectorAll('.translation-view button')].find(x=>x.textContent.includes('确认开始翻译'));return {hasPlan:!!document.querySelector('#translation-plan-heading'),planText:document.querySelector('#translation-plan-heading')?.parentElement?.innerText.slice(0,500)||'',confirmDisabled:b?.disabled??null,ack:document.querySelector('.translation-ack input')?.checked??null,outcome:!!document.querySelector('.translation-outcome'),msg:document.querySelector('#reader-panel-translation .reader-notice')?.textContent||''};})()`);
 out.evidence.translation_plan=trPlan;await ev("window.scrollTo(0,0)");await sleep(150);await shot("ui-06-translation-prepare-1280.png");
 check("ui06_translation_two_step_prepare_and_ack_required",trPlan.hasPlan&&trPlan.confirmDisabled===true&&trPlan.ack===false&&trPlan.outcome===false&&trPlan.msg.includes("尚未发送任何翻译请求")&&trPlan.planText.includes("Token 估算")&&trPlan.planText.includes("费用"),"prepare page shows range/token/cost; confirm disabled until ack; no outcome / no request yet");
 await ev(`document.querySelector('.translation-ack input')?.click()`);await sleep(250);
 const trAck=await ev(`(()=>{const b=[...document.querySelectorAll('.translation-view button')].find(x=>x.textContent.includes('确认开始翻译'));return {ack:document.querySelector('.translation-ack input')?.checked??null,confirmDisabled:b?.disabled??null,outcome:!!document.querySelector('.translation-outcome')};})()`);
 out.evidence.translation_ack=trAck;
 check("ui06_translation_ack_enables_confirm_without_running",trAck.ack===true&&trAck.confirmDisabled===false&&trAck.outcome===false,"checking acknowledgement enables the second-step button; audit does NOT click it / does not send translation request");
 // sidebar sync: click sidebar postread then reader tab original (without destructive actions)
 await click('[data-nav="reader:postread"]');await sleep(350);
 const side1=await ev(`({tab:document.querySelector('.reader-workspace [role=tab][aria-selected="true"]')?.getAttribute('data-tab-id'),panel:document.querySelector('.reader-workspace [role=tabpanel]:not([hidden])')?.id||null})`);
 check("ui03_sidebar_secondary_switches_reader_tab",side1.tab==="postread"&&side1.panel==="reader-panel-postread","sidebar 读后与自检 switches Reader tab/panel");
 await click('[data-tab-id="original"]');await sleep(350);
 const hc=await ev(`document.querySelectorAll('.anchor-item').length`);await click('.anchor-danger-ghost');await waitFor(`!!document.querySelector('.anchor-danger')`,3000);await sleep(150);
 const conf=await ev(`({count:document.querySelectorAll('.anchor-item').length,text:document.querySelector('.anchor-danger')?.textContent||'',cancel:!![...document.querySelectorAll('.anchor-actions button')].find(x=>x.textContent.trim()==='取消')})`);
 await clickText('.anchor-actions button','取消');await sleep(200);
 const cancel=await ev(`({count:document.querySelectorAll('.anchor-item').length,confirmGone:!document.querySelector('.anchor-danger')})`);
 out.evidence.highlight_confirm=conf;
 check("ui03_highlights_lightweight_confirm_and_cancel_no_delete",conf.count===hc&&conf.text.includes("确认删除")&&conf.cancel&&cancel.count===hc&&cancel.confirmGone,"delete shows inline confirm; cancel keeps highlight list unchanged (no deletion performed)");
 // responsive original
 await ev(`(()=>{const d=document.querySelector('.session-advanced');if(d&&d.open)d.querySelector('summary')?.click();return true;})()`);await ev("window.scrollTo(0,0)");await sleep(200);
 for(const [w,h,name] of [[1100,720,"ui-03-reader-original-1100.png"],[1920,1080,"ui-03-reader-original-1920.png"]]){
  await send("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:false});await sleep(450);
  const m=await ev(`(()=>{const v=document.querySelector('.pdf-viewer');const r=document.querySelector('.highlights-panel')?.getBoundingClientRect();return {innerW:window.innerWidth,clientW:document.documentElement.clientWidth,scrollW:document.documentElement.scrollWidth,bodyW:document.body.scrollWidth,pdfClient:v?.clientWidth||0,pdfScroll:v?.scrollWidth||0,railW:r?.width||0,h1:[...document.querySelectorAll('h1')].length};})()`);
  out.evidence["reader_viewport_"+w]=m;await shot(name);
  if(w===1100) check("ui03_reader_1100_single_column_readable_pdf_and_highlights_below",m.scrollW<=m.clientW+1&&m.bodyW<=m.clientW+1&&m.railW>0&&m.pdfScroll<=m.pdfClient+1&&m.h1===1,`innerW=${m.innerW} clientW=${m.clientW} scrollW=${m.scrollW} pdfColumn=${m.pdfClient}/${m.pdfScroll} (no internal clip) railBelowWidth=${Math.round(m.railW)} screenshot=${name}`);
  else check("ui03_reader_1920_no_document_overflow_two_columns",m.scrollW<=m.clientW+1&&m.bodyW<=m.clientW+1&&m.railW>0&&m.pdfScroll<=m.pdfClient+1&&m.h1===1,`innerW=${m.innerW} clientW=${m.clientW} scrollW=${m.scrollW} pdfColumn=${m.pdfClient}/${m.pdfScroll} rail=${Math.round(m.railW)} screenshot=${name}`);
 }
 await send("Emulation.clearDeviceMetricsOverride");await sleep(250);
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,800);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(path.join(EV,"ui-03-06-reader-audit.json"),JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
