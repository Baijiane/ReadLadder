// Release-gate UI: clear workspace (keeps OS credentials) then wipe all (deletes
// ONLY the synthetic OS-vault credentials referenced by this isolated profile).
import fs from "node:fs"; import path from "node:path";
const EV=path.resolve("..","docs","evidence","phase7","p7-os-vault-ui-evidence.json");const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const out={schema_version:"p7-os-vault-ui-evidence.v1",generated_at:new Date().toISOString(),checks:[],evidence:{}};let ws,seq=0;const pending=new Map();
function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
async function ev(expression){const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.text||"")+" "+((r.exceptionDetails.exception||{}).description||"").slice(0,300));return r.result.value;}
async function waitFor(expr,timeout=60000){const t0=Date.now();while(Date.now()-t0<timeout){try{if(await ev(`Boolean(${expr})`))return;}catch{}await sleep(250);}throw new Error("waitFor timeout: "+expr);}
function check(id,passed,detail){out.checks.push({id,passed:Boolean(passed),detail});}
const setInput=`(el,v)=>{const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));}`;
try{
 const list=await fetch("http://127.0.0.1:9336/json/list").then(r=>r.json());const page=list.find(x=>x.type==="page")||list[0];ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.addEventListener("open",res);ws.addEventListener("error",rej);});ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 await send("Runtime.enable");await send("Page.enable");await send("Page.reload",{ignoreCache:true});await sleep(1700);await waitFor(`document.querySelector('.data-management-panel')`,25000);
 const init=await ev(`(()=>({panel:document.querySelector('.data-management-panel').innerText.slice(0,2200),opts:document.querySelector('.data-management-panel select')?.options.length||0,provider:document.querySelector('.provider-panel')?.innerText.slice(0,600)||''}))()`);out.evidence.initial={panel:init.panel.slice(0,1200),docOptions:init.opts,provider:init.provider.slice(0,500)};
 check("gate_ui_loaded_isolated_profile_docs",init.opts>=2,"isolated profile loaded with documents (synthetic OS-vault refs)");
 // clear workspace, keeping credentials
 await ev(`(()=>{const p=document.querySelector('.data-management-panel');const i=p.querySelector('input[aria-label="Delete confirmation text"]');(${setInput})(i,'DELETE');[...p.querySelectorAll('button')].find(b=>b.textContent.includes('清空工作区（保留凭据）')).click();return true;})()`);
 await waitFor(`document.querySelector('.data-management-panel').innerText.includes('工作区已清空')`,30000);
 const afterClear=await ev(`document.querySelector('.data-management-panel').innerText.slice(-1200)`);out.evidence.after_clear=afterClear;
 check("gate_ui_clear_workspace_success",afterClear.includes('工作区已清空')&&afterClear.includes('保留 providers=2'),"UI clear workspace completed; providers preserved (2)");
 // wipe all incl OS credentials (only synthetic profile refs are referenced)
 await ev(`(()=>{const p=document.querySelector('.data-management-panel');const i=p.querySelector('input[aria-label="Delete confirmation text"]');(${setInput})(i,'WIPE ALL');[...p.querySelectorAll('button')].find(b=>b.textContent.includes('彻底清空（含 OS 凭据）')).click();return true;})()`);
 await waitFor(`document.querySelector('.data-management-panel').innerText.includes('已彻底清空')`,30000);
 const afterWipe=await ev(`document.querySelector('.data-management-panel').innerText.slice(-1200)`);out.evidence.after_wipe=afterWipe;
 check("gate_ui_wipe_all_success",afterWipe.includes('已彻底清空')&&afterWipe.includes('empty=true'),"UI wipe all completed; empty=true; OS credential delete attempted");
 try{const shot=await send("Page.captureScreenshot",{format:"png"});if(shot?.data){const p=path.resolve("..","docs","evidence","phase7","p7-os-vault-ui.png");fs.writeFileSync(p,Buffer.from(shot.data,"base64"));out.evidence.screenshot=p;}}catch(e){out.evidence.screenshot_error=String(e);}
 out.all_checks_pass=out.checks.every(c=>c.passed);
}catch(e){out.error=String(e).slice(0,500);out.all_checks_pass=false;}
finally{try{ws?.close();}catch{}fs.writeFileSync(EV,JSON.stringify(out,null,2)+"\n");console.log(JSON.stringify({checks:out.checks.length,passed:out.checks.filter(c=>c.passed).length,all:out.all_checks_pass,error:out.error||null}));}
