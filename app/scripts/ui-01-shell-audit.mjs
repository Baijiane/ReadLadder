// UI-01 shell audit: navigation, view state, existing panel reachability,
// accessible tabs, responsive checks and screenshots. No destructive action.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","v0.2-ui"); const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"v0.2-ui-01-shell-audit.v1",generated_at:new Date().toISOString(),checks:[],screenshots:{},evidence:{}};let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=30000){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return;}catch{}await sleep(200);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
async function click(sel){const ok=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("click missing: "+sel);}
async function h1s(){return await ev(`[...document.querySelectorAll('h1')].map(x=>x.textContent.trim())`);}
async function shot(name){const r=await send("Page.captureScreenshot",{format:"png"});if(r?.data){const p=path.join(EV,name);fs.writeFileSync(p,Buffer.from(r.data,"base64"));out.screenshots[name]=p;return true;}return false;}
try{
 let list;for(let i=0;i<80;i++){try{list=await fetch("http://127.0.0.1:9337/json/list").then(r=>r.json());if(list.length)break;}catch{}await sleep(500);}
 if(!list)throw new Error("dev CDP not available on 9337");const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Page.reload",{ignoreCache:true});await sleep(1800);
 await waitFor(`document.querySelector('[data-view="library"]')`,25000);
 await send("Emulation.setDeviceMetricsOverride",{width:1280,height:860,deviceScaleFactor:1,mobile:false});await sleep(300);
 const lib=await ev(`(()=>({title:document.title,h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),nav:[...document.querySelectorAll('[data-nav]')].map(x=>x.innerText.trim()),current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav'),pills:document.querySelector('.topbar-status')?.innerText||'',brand:document.querySelector('.brand')?.innerText||'',docs:document.querySelectorAll('.doc-button').length,skip:!!document.querySelector('.skip-link'),scrollW:document.documentElement.scrollWidth,innerW:window.innerWidth,body:document.body.innerText}))()`);
 out.evidence.library={title:lib.title,h1:lib.h1,current:lib.current,pills:lib.pills,docs:lib.docs,navCount:lib.nav.length};
 check("ui01_default_landing_library",lib.h1.length===1&&lib.h1[0]==="文献库"&&lib.current==="library","default landing is 文献库 with one h1 and aria-current");
 check("ui01_shell_nav_topbar_status_and_skip_link",lib.nav.length===15&&lib.nav.includes("文献库")&&lib.nav.includes("原文与高亮")&&lib.nav.includes("精读脚手架")&&lib.nav.includes("读后与自检")&&lib.nav.includes("翻译（默认关闭）")&&lib.nav.includes("参考库")&&lib.nav.includes("检索与策展")&&lib.nav.includes("Provider")&&lib.nav.includes("阅读与安全默认")&&lib.nav.includes("导出 / 恢复")&&lib.nav.includes("删除 / 清空")&&lib.nav.includes("关于与限制")&&lib.pills.includes("FTS-only 受限版")&&lib.pills.includes("翻译默认关闭")&&lib.skip&&lib.brand.includes("Research Reading Workbench"),"15 nav entries, topbar boundary pills, brand, skip link present");
 check("ui01_old_hero_lede_footnote_and_phase_title_removed",lib.title==="Research Reading Workbench"&&!lib.body.includes("No reference library, Skill calls or provider requests yet")&&!lib.body.includes("Phase 1 Foundation")&&!lib.body.includes("Complete local workbench: PDF reading"),"window/HTML title neutralized; stale lede/footnote/pipeline copy gone");
 check("ui01_library_documents_visible",lib.docs>=1,"library lists imported dev documents: "+lib.docs);
 await shot("ui-01-library-1280.png");

 // Reader without a selected document
 await click('[data-nav="reader"]');await waitFor(`document.querySelector('[data-view="reader"]')`);await sleep(250);
 const empty=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),empty:document.querySelector('.ui-empty')?.innerText||'',current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav'),btn:document.querySelector('.ui-empty .primary-button')?.textContent||''}))()`);
 out.evidence.reader_empty=empty;
 check("ui01_reader_without_document_empty_state",empty.h1.length===1&&empty.h1[0]==="阅读"&&empty.empty.includes("还没有打开文献")&&empty.current==="reader:original"&&empty.btn.includes("去文献库"),"reader empty state, no auto-selected doc, go-library action");
 await click('.ui-empty .primary-button');await waitFor(`document.querySelector('[data-view="library"]')`);
 // Open first document via library row
 await click('.doc-button');await waitFor(`document.querySelector('.reader-panel')`);await sleep(700);
 const reader=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav'),crumb:document.querySelector('.topbar-crumbs')?.innerText||'',hasParse:!!document.querySelector('.reading-parse-panel'),hasPostread:!!document.querySelector('.postread-panel:not(.translation-panel)'),hasTranslation:!!document.querySelector('.translation-panel')}))()`);
 out.evidence.reader={h1:reader.h1,current:reader.current,crumb:reader.crumb};
 check("ui01_document_opens_reader_with_single_document_h1",reader.h1.length===1&&reader.h1[0].length>0&&reader.hasParse&&reader.hasPostread&&reader.hasTranslation&&reader.current==="reader:original","document row opens Reader; one h1 is document title; sections reachable");
 async function readerJump(navId, sel, label){
  await click(`[data-nav="reader:${navId}"]`);await sleep(500);
  const r=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});const b=el?.getBoundingClientRect();return {top:b?.top??null,current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav'),crumb:document.querySelector('.topbar-crumbs')?.innerText||''};})()`);
  out.evidence["reader_"+navId]=r;
  check(`ui01_reader_section_${navId}_anchors_and_nav`,r.top!==null&&r.top>=50&&r.top<260&&r.current===`reader:${navId}`&&r.crumb.includes(label),`sidebar ${label} jumps to panel (top=${r.top}) and sets aria-current`);
 }
 await readerJump("scaffold",".reading-parse-panel","精读脚手架");
 await readerJump("postread",".postread-panel:not(.translation-panel)","读后与自检");
 await readerJump("translation",".translation-panel","翻译（默认关闭）");
 await readerJump("original",".reader-panel","原文与高亮");
 await ev("window.scrollTo(0,0)");await sleep(200);await shot("ui-01-reader-1280.png");

 // References tabs
 await click('[data-nav="references:library"]');await waitFor(`document.querySelector('[data-view="references"]')`);await sleep(400);
 const ref=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),tabs:[...document.querySelectorAll('[role=tab]')].map(x=>({id:x.getAttribute('data-tab-id'),sel:x.getAttribute('aria-selected')})),panel:document.querySelector('[role=tabpanel]')?.id||'',heading:document.querySelector('.phase2-panel h2')?.textContent||'',current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav')}))()`);
 out.evidence.references=ref;
 check("ui01_references_tabs_accessible_and_library_panel",ref.h1.length===1&&ref.h1[0]==="参考与检索"&&ref.tabs.length===2&&ref.tabs.find(x=>x.id==="library")?.sel==="true"&&ref.heading.includes("Reference library")&&ref.panel==="references-panel-library"&&ref.current==="references:library","references view: one h1, 2 ARIA tabs, panel labelled, library panel rendered");
 await click('[data-tab-id="curation"]');await waitFor(`document.querySelector('[role=tabpanel]')?.id==='references-panel-curation'`);await sleep(350);
 const cur=await ev(`(()=>({tabs:[...document.querySelectorAll('[role=tab]')].map(x=>({id:x.getAttribute('data-tab-id'),sel:x.getAttribute('aria-selected')})),heading:document.querySelector('.phase2-panel h2')?.textContent||'',panel:document.querySelector('[role=tabpanel]')?.id||''}))()`);
 check("ui01_references_curation_tab_switches",cur.heading.includes("Local retrieval")&&cur.panel==="references-panel-curation"&&cur.tabs.find(x=>x.id==="curation")?.sel==="true","curation tab switches to retrieval panel");
 // keyboard arrow on tablist: curation -> library (wrap)
 await ev(`document.querySelector('[role=tab][aria-selected="true"]')?.focus()`);await send("Input.dispatchKeyEvent",{type:"keyDown",key:"ArrowRight",code:"ArrowRight",windowsVirtualKeyCode:39,nativeVirtualKeyCode:39});await send("Input.dispatchKeyEvent",{type:"keyUp",key:"ArrowRight",code:"ArrowRight",windowsVirtualKeyCode:39,nativeVirtualKeyCode:39});await sleep(400);
 const kb=await ev(`({id:document.querySelector('[role=tab][aria-selected="true"]')?.getAttribute('data-tab-id'),focused:document.activeElement?.getAttribute('data-tab-id')||null})`);
 out.evidence.tab_keyboard=kb;
 check("ui01_tabs_support_keyboard_arrow_navigation",kb.id==="library"&&kb.focused==="library","ArrowRight on tablist selects and focuses next tab (wrap: curation→library)");

 // Settings tabs
 await click('[data-nav="settings:provider"]');await waitFor(`document.querySelector('[data-view="settings"]')`);await sleep(450);
 const setProv=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),tabs:[...document.querySelectorAll('[role=tab]')].map(x=>x.getAttribute('data-tab-id')),heading:document.querySelector('.phase2-panel h2')?.textContent||'',current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav')}))()`);
 out.evidence.settings_provider=setProv;
 check("ui01_settings_provider_tab_and_panel",setProv.h1.length===1&&setProv.h1[0]==="设置与数据"&&setProv.tabs.length===5&&setProv.heading.includes("Model providers")&&setProv.current==="settings:provider","settings provider tab hosts existing ProviderPanel");
 await click('[data-tab-id="defaults"]');await waitFor(`document.body.innerText.includes('始终生效的边界')`);await sleep(250);
 const setDef=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),text:document.querySelector('.tab-panel')?.innerText.slice(0,500)||''}))()`);
 check("ui01_settings_safety_defaults_read_only_view",setDef.h1.length===1&&setDef.text.includes("翻译默认关闭")&&setDef.text.includes("FTS-only 受限版")&&setDef.text.includes("UI-08"),"safety defaults page present, one h1, read-only policy and explicit UI-08 note");
 await click('[data-tab-id="export"]');await waitFor(`document.querySelector('#data-export')`);await sleep(450);
 const setExport=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),text:document.querySelector('.data-management-panel')?.innerText.slice(0,600)||'',tab:document.querySelector('[role=tab][aria-selected="true"]')?.getAttribute('data-tab-id')}))()`);
 check("ui01_settings_export_restore_hosts_existing_data_panel",setExport.h1.length===1&&setExport.text.includes("导出（两步")&&setExport.tab==="export","export/restore tab hosts existing DataManagementPanel");
 await click('[data-tab-id="delete"]');await sleep(750);
 const setDel=await ev(`(()=>{const el=document.querySelector('#data-danger');const b=el?.getBoundingClientRect();return {top:b?.top??null,bottom:b?.bottom??null,innerH:window.innerHeight,scrollY:window.scrollY,tab:document.querySelector('[role=tab][aria-selected="true"]')?.getAttribute('data-tab-id'),current:document.querySelector('[data-nav][aria-current="page"]')?.getAttribute('data-nav'),text:el?.innerText.slice(0,300)||'',h1:[...document.querySelectorAll('h1')].length};})()`);
 out.evidence.settings_delete=setDel;
 check("ui01_settings_delete_anchor_and_danger_section_reachable",setDel.tab==="delete"&&setDel.current==="settings:delete"&&setDel.top!==null&&setDel.top>=50&&setDel.top<setDel.innerH*0.7&&setDel.bottom>0&&setDel.scrollY>0&&setDel.text.includes("删除 / 清空矩阵")&&setDel.h1===1,`delete subnav scrolls to danger section (top=${Math.round(setDel.top)} of ${setDel.innerH}, scrollY=${Math.round(setDel.scrollY)}; clamped at page end if needed), aria states correct`);
 await click('[data-tab-id="about"]');await waitFor(`document.body.innerText.includes('版本与本地数据')`);await sleep(350);
 const about=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),text:document.querySelector('.tab-panel')?.innerText.slice(0,1200)||'',version:document.querySelector('.about-grid dd')?.textContent||''}))()`);
 out.evidence.about=about;
 check("ui01_settings_about_and_limits",about.h1.length===1&&about.text.includes("不是已发布")&&about.text.includes("not_run")&&about.text.includes("FTS-only")&&about.version.length>0,"about/limits page loads app status and release boundary, one h1");
 await ev("window.scrollTo(0,0)");await sleep(200);await shot("ui-01-about-1280.png");

 // Responsive: library at 1100x720, 1280x860, 1920x1080
 await click('button.brand');await waitFor(`document.querySelector('[data-view="library"]')`);await ev("window.scrollTo(0,0)");await sleep(400);
 for(const [w,h,name] of [[1100,720,"ui-01-library-1100.png"],[1280,860,"ui-01-library-1280.png"],[1920,1080,"ui-01-library-1920.png"]]){
  await send("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:false});await sleep(450);
  const m=await ev(`({innerW:window.innerWidth,scrollW:document.documentElement.scrollWidth,bodyW:document.body.scrollWidth,nav:document.querySelector('.nav-rail')?.getBoundingClientRect().width||0,main:document.querySelector('.workbench-main')?.getBoundingClientRect().width||0,h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim())})`);
  const ok=m.scrollW<=m.innerW+1&&m.bodyW<=m.innerW+1;
  await shot(name);out.evidence["viewport_"+w]=m;check(`ui01_viewport_${w}x${h}_no_horizontal_overflow`,ok&&m.h1.length===1,`innerW=${m.innerW} scrollW=${m.scrollW} mainW=${Math.round(m.main)} navW=${Math.round(m.nav)} screenshot=${name}`);
 }
 await send("Emulation.clearDeviceMetricsOverride");await sleep(250);
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,600);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(path.join(EV,"ui-01-shell-audit.json"),JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
