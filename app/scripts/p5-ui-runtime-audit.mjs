// P5 UI smoke: postread panel loads user final, UI final save persists, profile
// suggestion accept -> next session only (active mode unchanged), vector plan/confirm
// refuses without positive embedding provider and keeps FTS-only.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","phase5","p5-ui-runtime-evidence.json"); const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"p5-ui-runtime-evidence.v1",generated_at:new Date().toISOString(),checks:[],evidence:{}};let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=30000){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return;}catch{}await sleep(250);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
try{
 const list=await fetch("http://127.0.0.1:9333/json/list").then(r=>r.json());const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Page.reload",{ignoreCache:true});await sleep(1400);await waitFor(`document.querySelector('.phase2-panel')`,15000);
 await ev(`(()=>{const b=document.querySelector('button[aria-label="Open two-column"]');if(b)b.click();return !!b;})()`);
 await waitFor(`document.querySelector('.postread-panel')`,30000);await waitFor(`document.querySelector('.postread-panel textarea[aria-label="Postread user text"]')?.value?.length>0`,30000);
 const init=await ev(`(()=>{const p=document.querySelector('.postread-panel');return {text:p.innerText.slice(0,3500),content:document.querySelector('textarea[aria-label="Postread user text"]')?.value||'',mode:document.querySelector('.session-head .pill')?.textContent||''};})()`);out.evidence.initial=init;
 check("p5_ui_postread_panel_renders",init.text.includes('读后三选一')&&init.text.includes('可选 AI 反馈（不代写）'),"postread/minimal panel visible");
 check("p5_ui_postread_final_loaded_user_text",init.content.includes('我的读后笔记')&&init.text.includes('current')===false&&init.text.includes('本会话记录'),"existing user final loaded into editor; no AI-generated text");
 // edit and save as final (same kind) via UI -> persisted
 const newText=init.content.trim()+"（P5 UI smoke：由用户编辑保存）";
 await ev(`(()=>{const t=document.querySelector('textarea[aria-label="Postread user text"]');const s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;s.call(t,${JSON.stringify(newText)});t.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);await sleep(250);
 await ev(`(()=>{const p=document.querySelector('.postread-panel');[...p.querySelectorAll('button')].find(b=>b.textContent.includes('保存为最终稿')).click();return true;})()`);
 await waitFor(`document.querySelector('.postread-panel').innerText.includes('已保存为最终稿')`,20000);
 const afterSave=await ev(`(()=>{const p=document.querySelector('.postread-panel');return {text:p.innerText,content:document.querySelector('textarea[aria-label="Postread user text"]')?.value||''};})()`);out.evidence.after_save=afterSave.text.slice(-1400);
 check("p5_ui_postread_user_final_saved",afterSave.content.includes('P5 UI smoke')&&afterSave.text.includes('已保存为最终稿'),"UI user text saved as final; no AI rewrite");
 // profile suggestion visible; accept writes next session only; active mode still learning
 const prof=await ev(`(()=>{const p=document.querySelector('.postread-panel');return {text:p.innerText.slice(-2600),mode:document.querySelector('.session-head .pill')?.textContent||''};})()`);out.evidence.profile_before_accept=prof;
 const hasSuggestion=prof.text.includes('建议下一会话尝试 checking');
 check("p5_ui_profile_suggestion_visible_no_score",hasSuggestion&&prof.text.includes('不是分数')&&prof.text.includes('support-profile-v1'),"profile suggestion shown with behavior basis only");
 if(hasSuggestion){
  await ev(`(()=>{const p=document.querySelector('.postread-panel');[...p.querySelectorAll('button')].find(b=>b.textContent.includes('接受建议')).click();return true;})()`);
  await waitFor(`document.body.innerText.includes('下一会话将使用 checking')`,15000);await sleep(400);
  const afterAccept=await ev(`(()=>{const p=document.querySelector('.postread-panel');return {text:p.innerText.slice(-1600),mode:document.querySelector('.session-head .pill')?.textContent||''};})()`);out.evidence.after_accept=afterAccept;
  check("p5_ui_profile_accept_next_session_only",afterAccept.mode==='Learning'&&afterAccept.text.includes('已接受建议')===false,"active session mode unchanged (Learning); next_session_mode=checking pending");
 }
 // vector plan and refused confirm (no positive embedding)
 await ev(`(()=>{const p=document.querySelector('.postread-panel');[...p.querySelectorAll('button')].find(b=>b.textContent.includes('查看全文向量化范围')).click();return true;})()`);
 await waitFor(`document.querySelector('.postread-panel').innerText.includes('费用 unknown')`,15000);
 const planText=await ev(`document.querySelector('.postread-panel').innerText`);out.evidence.vector_plan=planText.slice(-1300);
 check("p5_ui_vector_plan_default_off_unknown_cost",planText.includes('高级开关 关')&&planText.includes('FTS-only')&&planText.includes('费用 unknown')&&planText.includes('预估'),"advanced switch default off; scope/token estimate; cost unknown");
 await ev(`(()=>{const p=document.querySelector('.postread-panel');const cb=[...p.querySelectorAll('input[type=checkbox]')].find(x=>x.parentElement.textContent.includes('我已确认上述范围'));cb.click();return true;})()`);await sleep(250);
 await ev(`(()=>{const p=document.querySelector('.postread-panel');[...p.querySelectorAll('button')].find(b=>b.textContent.includes('确认开启全文向量化')).click();return true;})()`);
 await waitFor(`document.querySelector('.postread-panel').innerText.includes('未开启：')`,20000);
 const refused=await ev(`document.querySelector('.postread-panel').innerText.slice(-1000)`);out.evidence.vector_refused=refused;
 check("p5_ui_vector_confirm_refused_unsupported_fts_only",refused.includes('embedding_provider_unsupported')&&refused.includes('FTS-only'),"confirmation refused without positive provider; FTS-only remains");
 try{const shot=await send("Page.captureScreenshot",{format:"png"});if(shot?.data){const p=path.resolve("..","docs","evidence","phase5","p5-ui-postread-panel.png");fs.writeFileSync(p,Buffer.from(shot.data,"base64"));out.evidence.screenshot=p;}}catch(e){out.evidence.screenshot_error=String(e);}
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,500);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(EV,JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
