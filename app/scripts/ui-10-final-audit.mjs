// UI-10 final cross-view audit: DOM a11y basics, unique ids, accessible names,
// one-h1 views, no phase labels, no horizontal overflow at 1100 for every view.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","v0.2-ui");const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"v0.2-ui-10-final-audit.v1",generated_at:new Date().toISOString(),checks:[],screenshots:{},evidence:{},exceptions:[]};
let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=30000,interval=80){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return true;}catch{}await sleep(interval);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
async function click(sel){const ok=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("click missing: "+sel);}
async function clickText(sel,text){const ok=await ev(`(()=>{const el=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.textContent.includes(${JSON.stringify(text)}));if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("clickText missing: "+text);}
async function shot(name){try{await ev("document.activeElement?.blur?.()");}catch{}const r=await send("Page.captureScreenshot",{format:"png"});if(r?.data){const p=path.join(EV,name);fs.writeFileSync(p,Buffer.from(r.data,"base64"));out.screenshots[name]=p;return true;}return false;}
async function auditView(name){
 const a=await ev(`(()=>{
  const vis=e=>!!(e.offsetWidth||e.offsetHeight||e.getClientRects().length);
  const ids=[...document.querySelectorAll('[id]')].map(e=>e.id);const dups=[...new Set(ids.filter((x,i)=>ids.indexOf(x)!==i))];
  const unlabeled=[];
  for(const el of document.querySelectorAll('input,textarea,select')){if(!vis(el))continue;const has=!!(el.getAttribute('aria-label')||el.getAttribute('aria-labelledby')||(el.labels&&el.labels.length)||el.getAttribute('title'));if(!has)unlabeled.push((el.tagName+':'+(el.id||el.name||el.getAttribute('type')||'')));}
  for(const el of document.querySelectorAll('button,a')){if(!vis(el))continue;const has=!!((el.textContent||'').trim()||el.getAttribute('aria-label')||el.getAttribute('title'));if(!has)unlabeled.push(el.tagName+':'+(el.id||el.className||''));}
  const main=document.querySelectorAll('main').length, nav=document.querySelectorAll('nav').length, h1=[...document.querySelectorAll('h1')].map(x=>x.textContent.trim());
  const cur=document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav')||null;
  const text=document.body.innerText;const badPhase=['P1-04','P4 reading_parse','P5 postread','P6 translation','P2-REF','P2-BYK'].filter(x=>text.includes(x));
  return {h1,dups,unlabeled,main,nav,cur,badPhase,clientW:document.documentElement.clientWidth,scrollW:document.documentElement.scrollWidth,bodyW:document.body.scrollWidth};
 })()`);
 out.evidence[name]=a;
 check(`ui10_${name}_single_h1_landmarks_no_overflow`,a.h1.length===1&&a.main===1&&a.nav>=1&&a.scrollW<=a.clientW+1&&a.bodyW<=a.clientW+1,`h1=${JSON.stringify(a.h1)} main=${a.main} nav=${a.nav} clientW=${a.clientW} scrollW=${a.scrollW}`);
 check(`ui10_${name}_unique_ids_and_accessible_names`,a.dups.length===0&&a.unlabeled.length===0,`dupIds=${JSON.stringify(a.dups)} unlabeled=${JSON.stringify(a.unlabeled.slice(0,6))}`);
 check(`ui10_${name}_no_legacy_phase_labels`,a.badPhase.length===0,`legacyPhaseLabels=${JSON.stringify(a.badPhase)}`);
 return a;
}
try{
 let list;for(let i=0;i<100;i++){try{list=await fetch("http://127.0.0.1:9339/json/list").then(r=>r.json());if(list.length)break;}catch{}await sleep(500);}
 if(!list)throw new Error("dev CDP not available on 9339");const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}else if(m.method==="Runtime.exceptionThrown"){out.exceptions.push((m.params.exceptionDetails.text||'')+' '+((m.params.exceptionDetails.exception||{}).description||'').slice(0,200));}});
 await send("Runtime.enable");await send("Page.enable");await send("Emulation.setDeviceMetricsOverride",{width:1100,height:720,deviceScaleFactor:1,mobile:false});
 await send("Page.reload",{ignoreCache:true});await sleep(1700);await waitFor(`document.querySelector('[data-view="library"]')`,25000);await sleep(400);
 // skip link first Tab
 await ev("document.body.focus()");await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Tab",code:"Tab",windowsVirtualKeyCode:9,nativeVirtualKeyCode:9});await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Tab",code:"Tab",windowsVirtualKeyCode:9,nativeVirtualKeyCode:9});await sleep(250);
 const firstFocus=await ev(`({tag:document.activeElement?.tagName||'',cls:document.activeElement?.className||'',text:(document.activeElement?.textContent||'').slice(0,40)})`);
 out.evidence.skip_link_focus=firstFocus;
 check("ui10_skip_link_is_first_keyboard_focus_target",firstFocus.cls.includes("skip-link"),"first Tab focuses .skip-link: "+JSON.stringify(firstFocus));
 await auditView("library_1100");
 await shot("ui-10-library-1100.png");
 // Reader all tabs at 1100
 await click('.doc-button');await waitFor(`document.querySelector('.reader-panel')`,15000);await sleep(1000);
 await auditView("reader_original_1100");await shot("ui-10-reader-1100.png");
 await click('[data-tab-id="scaffold"]');await sleep(350);await auditView("reader_scaffold_1100");
 await click('[data-tab-id="postread"]');await sleep(350);await auditView("reader_postread_1100");
 await click('[data-tab-id="translation"]');await sleep(350);await auditView("reader_translation_1100");
 // References
 await click('[data-nav="references:library"]');await sleep(450);await auditView("references_1100");await shot("ui-10-references-1100.png");
 await click('[data-tab-id="curation"]');await sleep(350);await auditView("curation_1100");
 // Settings all tabs
 for(const s of [["provider","Provider"],["defaults","阅读与安全默认"],["export","导出 / 恢复"],["delete","删除 / 清空"],["about","关于与限制"]]){
  await click(`[data-nav="settings:${s[0]}"]`);await sleep(500);await auditView(`settings_${s[0]}_1100`);
  if(s[0]==="provider") await shot("ui-10-settings-provider-1100.png");
  if(s[0]==="defaults") await shot("ui-10-settings-defaults-1100.png");
  if(s[0]==="delete"){await ev(`document.querySelector('#data-danger summary')?.click()`);await sleep(300);await auditView("settings_delete_open_1100");await shot("ui-10-danger-open-1100.png");}
 }
 check("ui10_no_runtime_exceptions_during_audit",out.exceptions.length===0,"runtime exceptions: "+JSON.stringify(out.exceptions.slice(0,3)));
 // static checks outside browser (computed here): forbidden sinks in src & no positive release claim in visible headings
 // (filled by caller script separately; record browser body marker here)
 const bodyText=await ev("document.body.innerText");
 check("ui10_about_states_conditional_not_published_not_positive_release_claim",bodyText.includes("不是已发布")&&bodyText.includes("FTS-only 受限版"),"About/limits copy includes conditional + FTS-only boundary");
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,800);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(path.join(EV,"ui-10-final-audit.json"),JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null,exceptions:out.exceptions.length}));}
