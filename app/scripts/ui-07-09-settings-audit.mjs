// UI-07..UI-09 audit on the isolated reader copy: references/curation,
// Provider, global reading defaults, export/restore split, collapsed danger zone.
// No model calls; export is local; destructive deletes are previewed/guard-tested only.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","v0.2-ui");const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"v0.2-ui-07-09-settings-audit.v1",generated_at:new Date().toISOString(),checks:[],screenshots:{},evidence:{},model_calling_actions_clicked:[]};
let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=30000,interval=80){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return true;}catch{}await sleep(interval);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
async function click(sel){const ok=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("click missing: "+sel);}
async function clickText(sel,text){const ok=await ev(`(()=>{const el=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.textContent.includes(${JSON.stringify(text)}));if(!el)return false;el.click();return true;})()`);if(!ok)throw new Error("clickText missing: "+text);}
async function setVal(sel,val){return await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const s=Object.getOwnPropertyDescriptor(proto,'value').set;s.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);}
async function selectVal(sel,val){return await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;const s=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;s.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);}
async function shot(name){try{await ev("document.activeElement?.blur?.()");}catch{}const r=await send("Page.captureScreenshot",{format:"png"});if(r?.data){const p=path.join(EV,name);fs.writeFileSync(p,Buffer.from(r.data,"base64"));out.screenshots[name]=p;return true;}return false;}
try{
 let list;for(let i=0;i<100;i++){try{list=await fetch("http://127.0.0.1:9339/json/list").then(r=>r.json());if(list.length)break;}catch{}await sleep(500);}
 if(!list)throw new Error("dev CDP not available on 9339");const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Emulation.setDeviceMetricsOverride",{width:1280,height:860,deviceScaleFactor:1,mobile:false});
 await send("Page.reload",{ignoreCache:true});await sleep(1700);await waitFor(`document.querySelector('[data-view="library"]')`,25000);
 // References
 await click('[data-nav="references:library"]');await waitFor(`document.querySelector('#ref-heading')`,8000);await sleep(500);
 const ref=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),heading:document.querySelector('#ref-heading')?.textContent||'',desc:document.querySelector('.reference-view .page-description')?.textContent||'',chips:document.querySelector('.reference-view .policy-chips')?.innerText||'',manualOpen:document.querySelector('.ref-form-details')?.open??null,manualSummary:document.querySelector('.ref-form-details summary')?.textContent||'',items:document.querySelectorAll('.ref-list li').length,builtin:document.querySelectorAll('.ref-list li .hint').length,deleteButtons:document.querySelectorAll('.ref-list .anchor-danger-ghost').length,toggleButtons:[...document.querySelectorAll('.ref-list button')].filter(x=>x.textContent.includes('禁用')||x.textContent.includes('启用')).length,tab:document.querySelector('[role=tab][aria-selected="true"]')?.getAttribute('data-tab-id')}))()`);
 out.evidence.references=ref;
 check("ui07_reference_view_ia_loading_and_collapsed_manual_form",ref.h1.length===1&&ref.heading==="参考库"&&ref.desc.includes("普通收藏")&&ref.chips.includes("禁用即排除")&&ref.manualOpen===false&&ref.items>=1&&ref.toggleButtons===ref.items,"reference view Chinese IA, policy chips, manual form collapsed, item toggles available");
 check("ui07_reference_builtin_has_no_delete_and_safety_copy",ref.deleteButtons===0&&ref.toggleButtons===ref.items,"builtin normative references expose enable/disable but no delete; "+(ref.builtin>0?"builtin hint present":""));
 await ev(`document.querySelector('.ref-form-details summary')?.click()`);await sleep(250);
 const man=await ev(`({open:document.querySelector('.ref-form-details')?.open||false,fields:[...document.querySelectorAll('.ref-form-details input,.ref-form-details select,.ref-form-details textarea')].length,btn:[...document.querySelectorAll('.ref-form-details button')].map(x=>x.textContent.trim())})`);
 check("ui07_manual_reference_form_fields_preserved",man.open&&man.fields>=9&&man.btn.some(x=>x.includes("添加手动参考")),"manual reference form retains all fields and add button");
 await ev("window.scrollTo(0,0)");await sleep(150);await shot("ui-07-references-1280.png");
 // Curation
 await click('[data-tab-id="curation"]');await waitFor(`document.querySelector('#curation-heading')`,6000);await sleep(350);
 const cur=await ev(`(()=>({heading:document.querySelector('#curation-heading')?.textContent||'',desc:document.querySelector('.tab-view-header .page-description')?.textContent||'',chips:document.querySelector('.tab-view-header .policy-chips')?.innerText||'',labels:[...document.querySelectorAll('.tab-panel label')].map(x=>x.childNodes[0]?.textContent?.trim()||'').filter(Boolean).slice(0,8),buttons:[...document.querySelectorAll('.tab-panel button')].map(x=>x.textContent.trim())}))()`);
 out.evidence.curation=cur;
 check("ui07_curation_ia_local_vs_explicit_ai",cur.heading==="检索与策展"&&cur.chips.includes("本地搜索不调用模型")&&cur.chips.includes("FTS-only")&&cur.labels.includes("检索词")&&cur.buttons.some(x=>x.includes("搜索本地参考"))&&cur.buttons.some(x=>x.includes("运行检索策展"))&&!cur.buttons.some(x=>x.includes("运行检索策展")&&!x.includes("Provider")),"curation IA separates local FTS search from explicit Provider curation");
 await clickText('.tab-panel button','搜索本地参考');await waitFor(`document.querySelector('.tab-panel .reader-notice')?.textContent.includes('FTS-only 本地检索')`,8000);await sleep(250);
 const cs=await ev(`(()=>({notice:document.querySelector('.tab-panel .reader-notice')?.textContent||'',cands:document.querySelectorAll('.candidate-list li').length,empty:document.querySelector('.tab-panel')?.innerText.includes('无候选：真实空态'),curateDisabled:[...document.querySelectorAll('.tab-panel button')].find(x=>x.textContent.includes('运行检索策展'))?.disabled??null}))()`);
 out.evidence.curation_search=cs;
 check("ui07_local_search_runs_without_model_and_explicit_curation_remains",cs.notice.includes("FTS-only 本地检索")&&cs.cands>=0&&cs.curateDisabled===false,"local FTS search completed; curation button remains explicit and enabled after candidate snapshot; not clicked");
 await ev("window.scrollTo(0,0)");await sleep(150);await shot("ui-07-curation-1280.png");
 // Provider
 await click('[data-nav="settings:provider"]');await waitFor(`document.querySelector('#byok-heading')`,8000);await sleep(500);
 const prov=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),heading:document.querySelector('#byok-heading')?.textContent||'',desc:document.querySelector('.tab-panel .page-description')?.textContent||'',cards:document.querySelectorAll('.provider-card').length,passwords:[...document.querySelectorAll('.provider-card input[type=password]')].map(x=>({value:x.value,autocomplete:x.getAttribute('autocomplete'),desc:x.getAttribute('aria-describedby')})),hasKeyRefLabel:document.body.innerText.includes('凭据引用名'),hasFts:document.body.innerText.includes('FTS 关键词'),buttons:[...document.querySelectorAll('.provider-card button')].map(x=>x.textContent.trim())}))()`);
 out.evidence.provider=prov;
 check("ui08_provider_view_fts_only_and_write_only_secret",prov.h1.length===1&&prov.heading.includes("模型 Provider")&&prov.cards===2&&prov.passwords.length===2&&prov.passwords.every(x=>x.value===""&&x.autocomplete==="off"&&x.desc)&&prov.hasKeyRefLabel&&prov.hasFts&&prov.buttons.some(x=>x.includes("保存 Provider"))&&prov.buttons.some(x=>x.includes("测试连接")),"Provider Chinese IA, two cards, write-only empty passwords, key_ref label, FTS-only summary");
 await shot("ui-08-provider-1280.png");
 // Reading & safety defaults
 await click('[data-tab-id="defaults"]');await waitFor(`document.querySelector('#reading-defaults-heading')`,6000);await sleep(350);
 const def=await ev(`(()=>({heading:document.querySelector('#reading-defaults-heading')?.textContent||'',text:document.querySelector('.tab-panel')?.innerText.slice(0,900)||'',hasSelfCheck:document.body.innerText.includes('可选 3 分钟自检'),hasNextMode:!!document.querySelector('select[aria-label="下次会话默认模式"]'),policy:document.querySelector('#safety-policy-heading')?.textContent||'',hasOldUI08:document.body.innerText.includes('UI-08 将迁')}))()`);
 check("ui08_safety_defaults_controls_migrated",def.heading.includes("阅读默认")&&def.hasSelfCheck&&def.hasNextMode&&def.policy.includes("始终生效的边界")&&!def.hasOldUI08,"self-check availability and next-session default mode now on settings page; old UI-08 placeholder note gone");
 // toggle self-check off then on (local commands; restore state)
 await clickText('.tab-panel button','永久关闭自检');await waitFor(`document.body.innerText.includes('已永久关闭')`,6000);await sleep(250);
 const off=await ev(`({text:document.querySelector('.tab-panel')?.innerText.slice(0,700)||'',btn:[...document.querySelectorAll('.tab-panel button')].find(x=>x.textContent.includes('重新开启自检'))?.textContent||''})`);
 await clickText('.tab-panel button','重新开启自检');await waitFor(`document.body.innerText.includes('可用（可选）')`,6000);await sleep(250);
 const on=await ev(`({hasReenable:[...document.querySelectorAll('.tab-panel button')].some(x=>x.textContent.includes('永久关闭自检')),msg:[...document.querySelectorAll('.tab-panel .reader-notice')].map(x=>x.textContent).join(' | ')})`);
 out.evidence.safety_toggle={offText:off.text.slice(0,300),on};
 check("ui08_safety_selfcheck_toggle_roundtrip_still_persists",off.btn.includes("重新开启自检")&&on.hasReenable&&on.msg.includes("重新开启"),"self-check disable → re-enable roundtrip works in settings (persisted local state)");
 await ev("window.scrollTo(0,0)");await sleep(150);await shot("ui-08-defaults-1280.png");
 // Export/restore
 await click('[data-tab-id="export"]');await waitFor(`document.querySelector('#data-export')`,8000);await sleep(500);
 const exp=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),exportHeading:document.querySelector('#data-export-heading')?.textContent||'',restoreHeading:document.querySelector('#data-restore-heading')?.textContent||'',hasDanger:!!document.querySelector('#data-danger'),ack:document.querySelector('.export-ack input')?.checked??null,exportDisabled:document.querySelector('#data-export .primary-button')?.disabled??null,restoreText:document.querySelector('#data-restore')?.innerText.slice(0,400)||'',restoreDisabled:[...document.querySelectorAll('#data-restore button')].find(x=>x.textContent.includes('恢复到空 profile'))?.disabled??null,hasPreview:document.body.innerText.includes('当前导出预览')}))()`);
 out.evidence.export=exp;
 check("ui09_export_restore_split_hosts_two_cards",exp.h1.length===1&&exp.exportHeading.includes("1 · 导出")&&exp.restoreHeading.includes("2 · 恢复")&&!exp.hasDanger&&exp.hasPreview&&exp.ack===false&&exp.exportDisabled===true&&exp.restoreText.includes("非空")&&exp.restoreDisabled===true,"export/restore split into their own page; export needs ack; non-empty profile restore disabled");
 await shot("ui-09-export-1280.png");
 // local export real path: check ack enables, export succeeds, no credentials
 await ev(`document.querySelector('.export-ack input')?.click()`);await sleep(200);
 const expBtn=await ev(`(()=>{const b=document.querySelector('#data-export .primary-button');return {disabled:b?.disabled,label:b?.textContent||''};})()`);
 check("ui09_export_ack_enables_button",expBtn.disabled===false&&expBtn.label.includes("导出完整档"),"checking privacy acknowledgement enables export");
 await clickText('#data-export .primary-button','导出完整档');await waitFor(`document.querySelector('#data-export .status-card-success')`,20000);await sleep(350);
 const expDone=await ev(`({text:document.querySelector('#data-export .status-card-success')?.innerText||'',hasSha:document.querySelector('#data-export .status-card-success')?.innerText.includes('sha256')||false})`);
 out.evidence.export_result=expDone;
 check("ui09_export_full_from_ui_succeeds_with_path_size_sha",expDone.hasSha&&expDone.text.includes("导出完成"),"full export from split UI succeeded; result shows path/size/sha256");
 await shot("ui-09-export-success-1280.png");
 // Danger zone
 await click('[data-tab-id="delete"]');await waitFor(`document.querySelector('#data-danger')`,8000);await sleep(500);
 const dclosed=await ev(`(()=>({h1:[...document.querySelectorAll('h1')].map(x=>x.textContent.trim()),heading:document.querySelector('.tab-view-header h2')?.textContent||'',open:document.querySelector('#data-danger')?.open??null,summary:document.querySelector('#data-danger summary')?.textContent||'',visibleButtons:document.querySelectorAll('#data-danger .danger-body button').length,pageText:document.querySelector('.data-view')?.innerText.slice(0,400)||''}))()`);
 out.evidence.danger_closed=dclosed;await shot("ui-09-danger-closed-1280.png");
 check("ui09_danger_zone_default_collapsed_and_explains_irreversible",dclosed.open===false&&dclosed.heading.includes("删除 / 清空")&&dclosed.summary.includes("展开查看")&&dclosed.pageText.includes("不可恢复"),"danger zone default collapsed, irreversible warning present; buttons hidden until opened");
 await ev(`document.querySelector('#data-danger summary')?.click()`);await sleep(350);
 const dopen=await ev(`(()=>({open:document.querySelector('#data-danger')?.open||false,text:document.querySelector('#data-danger .danger-body')?.innerText.slice(0,1200)||'',groups:[...document.querySelectorAll('#data-danger .danger-group h3')].map(x=>x.textContent),docOptions:document.querySelectorAll('#data-danger select option').length,confirm:!!document.querySelector('input[aria-label="危险操作确认文本"]')}))()`);
 out.evidence.danger_open=dopen;await shot("ui-09-danger-open-1280.png");
 check("ui09_danger_groups_maintenance_delete_clear_present",dopen.open&&dopen.groups.some(x=>x.includes("轻量维护"))&&dopen.groups.some(x=>x.includes("删除对象"))&&dopen.groups.some(x=>x.includes("清空"))&&dopen.docOptions>=2&&dopen.confirm&&dopen.text.includes("彻底清空"),"opened danger zone groups maintenance/delete/clear; document selector, confirm input and full-wipe warning present");
 // preview doc then guard: select first doc, preview, try confirm without text => error, no deletion
 const docId=await ev(`(()=>{const s=document.querySelector('#data-danger select');return s?.options[1]?.value||'';})()`);await selectVal('#data-danger select',docId);await sleep(200);
 await clickText('#data-danger button','预览删除影响');await waitFor(`document.querySelector('#data-danger .status-card')?.innerText.includes('删除影响预览')`,8000);await sleep(250);
 const previewText=await ev(`document.querySelector('#data-danger .status-card')?.innerText.slice(0,260)||''`);
 await clickText('#data-danger button','确认删除文档');await waitFor(`document.querySelector('.data-view .status.error')`,5000);await sleep(200);
 const guard=await ev(`({err:document.querySelector('.data-view .status.error')?.textContent||'',stillRows:document.querySelector('#data-danger select')?.options.length||0,previewStill:!!document.querySelector('#data-danger .status-card')})`);
 out.evidence.danger_guard=guard;
 check("ui09_delete_preview_works_and_confirm_text_guard_blocks_execution",previewText.includes("删除影响预览")&&guard.err.includes("DELETE")&&guard.stillRows>=2&&guard.previewStill,"delete preview shows impact; clicking confirm without DELETE is blocked by guard; no deletion (document selector still populated)");
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,800);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(path.join(EV,"ui-07-09-settings-audit.json"),JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
