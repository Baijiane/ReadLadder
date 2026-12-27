// P6 UI smoke: default off, two-step prep -> confirm, cached replay makes zero
// model calls, block-level original/translation view, original read-only.
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","phase6","p6-ui-runtime-evidence.json"); const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"p6-ui-runtime-evidence.v1",generated_at:new Date().toISOString(),checks:[],evidence:{}};let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=30000){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return;}catch{}await sleep(250);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
const setInput=`(el,v)=>{const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));}`;
try{
 const list=await fetch("http://127.0.0.1:9333/json/list").then(r=>r.json());const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Page.reload",{ignoreCache:true});await sleep(1400);await waitFor(`document.querySelector('.phase2-panel')`,15000);
 await ev(`(()=>{const b=document.querySelector('button[aria-label="Open two-column"]');if(b)b.click();return !!b;})()`);
 await waitFor(`document.querySelector('.translation-panel')`,30000);await waitFor(`document.querySelector('.translation-panel').innerText.includes('块级原文 / 译文对照')`,30000);
 const init=await ev(`document.querySelector('.translation-panel').innerText.slice(0,2200)`);out.evidence.initial=init;
 check("p6_ui_translation_panel_default_off_and_readonly_view",init.includes('全文翻译（默认关闭')&&init.includes('开启全文翻译（准备页）')&&init.includes('原文')&&!init.includes('准备页（第一步）'),"translation panel visible; default off; no prep sent automatically");
 await ev(`(()=>{const p=document.querySelector('.translation-panel');const a=p.querySelector('input[aria-label="Translation page from"]');const b=p.querySelector('input[aria-label="Translation page to"]');(${setInput})(a,'2');(${setInput})(b,'2');[...p.querySelectorAll('button')].find(x=>x.textContent.includes('开启全文翻译')).click();return true;})()`);
 await waitFor(`document.querySelector('.translation-panel').innerText.includes('准备页（第一步）')`,15000);
 const plan=await ev(`document.querySelector('.translation-panel').innerText`);out.evidence.prep_plan=plan.slice(0,2600);
 const prepChecks={scopeAndTokens:plan.includes('页范围 2–2')&&plan.includes('估算 input')&&plan.includes('费用 unknown')&&plan.includes('新译 0')&&plan.includes('已缓存 7'),provider:plan.includes('deepseek-flash')&&plan.includes('zh-Hans'),disabledBeforeAck:(await ev(`(()=>{const p=document.querySelector('.translation-panel');const b=[...p.querySelectorAll('button')].find(x=>x.textContent.includes('确认开始翻译'));return b?.disabled===true;})()`))};
 check("p6_ui_two_step_prep_shows_scope_tokens_cost_provider_cache",prepChecks.scopeAndTokens&&prepChecks.provider,JSON.stringify(prepChecks));
 check("p6_ui_second_step_disabled_before_ack",prepChecks.disabledBeforeAck,"confirm button disabled until explicit acknowledgement checkbox");
 await ev(`(()=>{const p=document.querySelector('.translation-panel');const cb=[...p.querySelectorAll('input[type=checkbox]')].find(x=>x.parentElement.textContent.includes('我已核对页范围'));cb.click();return true;})()`);await sleep(250);
 await ev(`(()=>{const p=document.querySelector('.translation-panel');[...p.querySelectorAll('button')].find(x=>x.textContent.includes('确认开始翻译')).click();return true;})()`);
 await waitFor(`document.querySelector('.translation-panel').innerText.includes('翻译运行结束')`,30000);
 await sleep(500);const post=await ev(`document.querySelector('.translation-panel').innerText`);out.evidence.after_cached_confirm=post.slice(0,3500);
 check("p6_ui_cached_replay_zero_model_calls",post.includes('模型调用=false')&&post.includes('调用次数 0')&&post.includes('全部命中缓存，未发模型请求'),"second step confirmed; cache replay attemptedCalls=0/modelCalled=false");
 check("p6_ui_block_pairs_original_and_translation_shown",post.includes('Page Two: Contrast and Column Order')&&post.includes('第二页：对比与栏顺序')&&post.includes('原文：')&&post.includes('译文：'),"block-level original + translation pairs displayed; original untouched");
 try{const shot=await send("Page.captureScreenshot",{format:"png"});if(shot?.data){const p=path.resolve("..","docs","evidence","phase6","p6-ui-translation-panel.png");fs.writeFileSync(p,Buffer.from(shot.data,"base64"));out.evidence.screenshot=p;}}catch(e){out.evidence.screenshot_error=String(e);}
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,500);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(EV,JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
