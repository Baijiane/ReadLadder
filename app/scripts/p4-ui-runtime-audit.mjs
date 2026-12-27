// P4 UI E2E via WebView2 CDP: editable goal, per-mode trigger policies,
// intensive-mark auto hint, skip/dismiss stops repeat auto, persisted
// paragraph label gates AI comparison, label change invalidates old comparison.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","phase4","p4-ui-runtime-evidence.json");
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"p4-ui-runtime-evidence.v1",generated_at:new Date().toISOString(),checks:[],evidence:{}};
let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=150000){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return Date.now()-t0;}catch{}await sleep(250);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
const setSelect=`(el,v)=>{const s=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('change',{bubbles:true}));}`;
const setInput=`(el,v)=>{const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));}`;
try{
 const list=await fetch("http://127.0.0.1:9333/json/list").then(r=>r.json());const page=list.find(x=>x.type==="page")||list[0];out.evidence.cdp_target={title:page.title,url:page.url};
 ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Page.reload",{ignoreCache:true});await sleep(1400);await waitFor(`document.querySelector('.phase2-panel')`,15000);
 await ev(`(()=>{const b=document.querySelector('button[aria-label="Open two-column"]');if(b)b.click();return !!b;})()`);
 await waitFor(`document.querySelector('.reading-parse-panel')`,30000);await waitFor(`document.querySelectorAll('.anchor-list li').length > 0`,30000);await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('当前会话')`,20000);
 // 1) goal editable and persisted in UI
 const goalInput=await ev(`(()=>{const i=document.querySelector('input[aria-label="Edit session goal"]');return i?i.value:null;})()`);
 await ev(`(()=>{const i=document.querySelector('input[aria-label="Edit session goal"]');(${setInput})(i,'P4 UI goal: read the opening paragraph and verify my function label.');return true;})()`);await sleep(200);
 await ev(`(()=>{const b=[...document.querySelectorAll('.session-panel button')].find(x=>x.textContent.trim()==='Save goal');if(b)b.click();return !!b;})()`);
 await waitFor(`document.body.innerText.includes('Goal updated and saved')`,15000);
 const goalAfter=await ev(`(()=>({header:document.querySelector('.session-head h3')?.textContent||'',input:document.querySelector('input[aria-label="Edit session goal"]')?.value||'',msg:document.body.innerText.includes('Goal updated and saved')}))()`);out.evidence.goal={before:goalInput,after:goalAfter};
 check("p4_ui_goal_editable_persisted",goalAfter.header.includes('P4 UI goal:')&&goalAfter.input.includes('P4 UI goal:')&&goalAfter.msg,"edited goal persisted; header and input show saved goal");
 // 2) per-mode trigger policy controls visible and adjustable
 const pol=await ev(`(()=>{const g=a=>document.querySelector('select[aria-label="Trigger policy '+a+'"]')?.value||null;return {learning:g('learning'),checking:g('checking'),independent:g('independent')};})()`);out.evidence.trigger_policies_before=pol;
 check("p4_ui_trigger_policy_defaults_visible",pol.learning==='first_or_mark'&&pol.checking==='mark_only'&&pol.independent==='off',JSON.stringify(pol));
 await ev(`(()=>{const el=document.querySelector('select[aria-label="Trigger policy checking"]');(${setSelect})(el,'every');return true;})()`);await waitFor(`document.body.innerText.includes('Trigger policy checking=every saved')`,15000);
 await ev(`(()=>{const el=document.querySelector('select[aria-label="Trigger policy checking"]');(${setSelect})(el,'mark_only');return true;})()`);await waitFor(`document.body.innerText.includes('Trigger policy checking=mark_only saved')`,15000);
 const pol2=await ev(`(()=>{const g=a=>document.querySelector('select[aria-label="Trigger policy '+a+'"]')?.value||null;return {learning:g('learning'),checking:g('checking'),independent:g('independent')};})()`);out.evidence.trigger_policies_after=pol2;
 check("p4_ui_trigger_policy_adjustable",pol2.checking==='mark_only',JSON.stringify(pol2));
 // 3) intensive mark -> auto hint; skip/close; re-mark -> dismissed no auto
 const markInfo=await ev(`(()=>{const lis=[...document.querySelectorAll('.anchor-list li')];const li=lis.find(x=>x.textContent.includes('Statistical significance does not by itself establish practical importance.'));if(!li)return {ok:false};const b=[...li.querySelectorAll('button')].find(x=>x.textContent.includes('精读标记'));if(!b)return {ok:false};b.click();return {ok:true};})()`);
 check("p4_ui_intensive_mark_clicked",markInfo.ok===true,JSON.stringify(markInfo));
 await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('reading_parse hint 成功')||document.querySelector('.reading-parse-panel').innerText.includes('未自动触发 hint')`,150000);
 const hintText=await ev(`document.querySelector('.reading-parse-panel').innerText`);out.evidence.after_intensive_hint=hintText.slice(-2800);
 check("p4_ui_intensive_triggers_hint_by_policy",hintText.includes('reading_parse hint 成功')&&hintText.includes('有参考依据 · grounded')&&(hintText.includes('ref_builtin_stat_significance_04')||hintText.includes('出处（1）')),"learning=first_or_mark: intensive mark auto-triggered grounded hint/citation");
 check("p4_ui_layers_not_auto_opened",(await ev(`document.querySelectorAll('.reading-parse-panel h5').length`))===0,"no layer headings after hint");
 await ev(`(()=>{const b=[...document.querySelectorAll('.reading-parse-panel button')].find(x=>x.textContent.includes('跳过 / 关闭本次提示'));b.click();return true;})()`);
 await waitFor(`document.body.innerText.includes('已跳过/关闭提示')`,10000);
 const afterSkip=await ev(`document.querySelector('.reading-parse-panel').innerText`);
 check("p4_ui_skip_closes_hint",!afterSkip.includes('有参考依据 · grounded')&&afterSkip.includes('已跳过/关闭提示'),"hint card removed; dismissal recorded");
 // unmark and re-mark: auto must NOT re-request (dismissed_for_session_block)
 await ev(`(()=>{const lis=[...document.querySelectorAll('.anchor-list li')];const li=lis.find(x=>x.textContent.includes('Statistical significance does not by itself establish practical importance.'));const b=[...li.querySelectorAll('button')].find(x=>x.textContent.includes('取消精读'));if(b)b.click();return !!b;})()`);await sleep(600);
 await ev(`(()=>{const lis=[...document.querySelectorAll('.anchor-list li')];const li=lis.find(x=>x.textContent.includes('Statistical significance does not by itself establish practical importance.'));const b=[...li.querySelectorAll('button')].find(x=>x.textContent.includes('精读标记'));if(b)b.click();return !!b;})()`);
 await waitFor(`document.body.innerText.includes('dismissed_for_session_block')||document.body.innerText.includes('reading_parse hint 成功')`,15000);
 const afterRemark=await ev(`document.querySelector('.reading-parse-panel').innerText`);out.evidence.after_remark=afterRemark.slice(-700);
 check("p4_ui_dismissed_block_no_repeat_auto",afterRemark.includes('dismissed_for_session_block')&&!afterRemark.includes('有参考依据 · grounded'),"re-mark did not auto-hint; backend dedupe/dismissed reason visible");
 // 4) persisted paragraph label gates AI comparison; change label invalidates old comparison
 const blockVal='blk_8281a14005458049_1_0003';
 await ev(`(()=>{const p=document.querySelector('.reading-parse-panel');const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照'));const sels=c.querySelectorAll('select');(${setSelect})(sels[0],'${blockVal}');return true;})()`);
 await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('当前已持久化用户标签: purpose_hypothesis')`,15000);
 const prePara=await ev(`(()=>{const p=document.querySelector('.reading-parse-panel');const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照'));const b=[...c.querySelectorAll('button')].find(x=>x.textContent.includes('AI 对照'));return {disabled:b.disabled,text:c.innerText.slice(-1200)};})()`);out.evidence.paragraph_before=prePara;
 check("p4_ui_saved_user_label_enables_compare",prePara.disabled===false&&prePara.text.includes('当前已持久化用户标签: purpose_hypothesis'),"persisted label loaded and compare enabled");
 await ev(`(()=>{const p=document.querySelector('.reading-parse-panel');const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照'));[...c.querySelectorAll('button')].find(x=>x.textContent.includes('AI 对照')).click();return true;})()`);
 await waitFor(`document.querySelector('.reading-parse-panel').innerText.includes('reading_parse paragraph_comparison 成功')||document.querySelector('.reading-parse-panel').innerText.includes('reading_parse paragraph_comparison 未成功')`,160000);
 const postPara=await ev(`document.querySelector('.reading-parse-panel').innerText`);out.evidence.after_persisted_paragraph=postPara.slice(-2300);
 check("p4_ui_persisted_label_comparison_shows_echo",postPara.includes('reading_parse paragraph_comparison 成功')&&postPara.includes('已持久化用户标签（回显，未改写）: purpose_hypothesis'),"AI comparison echoes persisted user label; no rewrite");
 // change label draft -> old comparison cleared; save -> rev2 current, old comparison invalidated
 await ev(`(()=>{const p=document.querySelector('.reading-parse-panel');const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照'));const sels=c.querySelectorAll('select');(${setSelect})(sels[1],'result');return true;})()`);await sleep(350);
 const afterDraft=await ev(`document.querySelector('.reading-parse-panel').innerText`);
 check("p4_ui_change_label_draft_stales_old",afterDraft.includes('用户标签已修改但尚未保存')&&!afterDraft.includes('已持久化用户标签（回显，未改写）: purpose_hypothesis'),"old comparison cleared when user edits label draft");
 await ev(`(()=>{const p=document.querySelector('.reading-parse-panel');const c=[...p.querySelectorAll('.parse-card')].find(x=>x.textContent.includes('段落功能对照'));[...c.querySelectorAll('button')].find(x=>x.textContent.includes('保存用户标签')).click();return true;})()`);
 await waitFor(`document.body.innerText.includes('当前已持久化用户标签: result')`,15000);
 const afterSave=await ev(`document.querySelector('.reading-parse-panel').innerText`);out.evidence.after_label_saved=afterSave.slice(-1900);
 check("p4_ui_saved_new_revision_invalidates_old",afterSave.includes('当前已持久化用户标签: result')&&afterSave.includes('ai_comparison_run_id: （无）')&&afterSave.includes('旧对照已过期')&&!afterSave.includes('已持久化用户标签（回显，未改写）: purpose_hypothesis'),"persisted rev2 current with no old comparison; old comparison gone");
 try{const shot=await send("Page.captureScreenshot",{format:"png"});if(shot?.data){const p=path.resolve("..","docs","evidence","phase4","p4-ui-scaffold-panel.png");fs.writeFileSync(p,Buffer.from(shot.data,"base64"));out.evidence.screenshot=p;}}catch(e){out.evidence.screenshot_error=String(e);}
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,500);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(EV,JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
