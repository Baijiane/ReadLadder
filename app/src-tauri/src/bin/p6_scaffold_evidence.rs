//! P6 local evidence: v5 only translations; two-step; block 1:1; outer/item retry;
//! partial; source_hash mismatch; stale; no-text OCR unsupported; cancel no writes;
//! transport/auth/timeout no retry; translation reference/grounding fixed; no vectors.
use research_reader_lib::credentials::ProviderRow;
use research_reader_lib::translation::{self, TranslationRunOptions, TranslationRunRequest};
use research_reader_lib::{db, reference};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)] struct Reply { status: u16, content: Option<Value>, delay: u64 }
struct Server { base: String, calls: Arc<Mutex<Vec<String>>> }
fn start(script: Vec<Reply>) -> Server { let l=TcpListener::bind("127.0.0.1:0").unwrap();let a=l.local_addr().unwrap();let calls=Arc::new(Mutex::new(vec![]));let q=Arc::new(Mutex::new(VecDeque::from(script)));let(c2,q2)=(calls.clone(),q.clone());std::thread::spawn(move||for s in l.incoming(){if let Ok(s)=s{let(cc,qq)=(c2.clone(),q2.clone());std::thread::spawn(move||handle(s,&cc,&qq));}});Server{base:format!("http://{a}"),calls}}
fn handle(mut s:TcpStream,calls:&Arc<Mutex<Vec<String>>>,q:&Arc<Mutex<VecDeque<Reply>>>){let _=s.set_read_timeout(Some(Duration::from_secs(2)));let mut b=Vec::new();let mut t=[0u8;4096];let mut he=None;while he.is_none(){match s.read(&mut t){Ok(0)=>return,Ok(n)=>{b.extend_from_slice(&t[..n]);he=b.windows(4).position(|w|w==b"\r\n\r\n");},Err(_)=>return}}let h=he.unwrap();let hs=String::from_utf8_lossy(&b[..h]).to_string();let mut cl=0;for l in hs.lines(){if let Some((k,v))=l.split_once(':'){if k.eq_ignore_ascii_case("content-length"){cl=v.trim().parse().unwrap_or(0)}}}while b.len()<h+4+cl{match s.read(&mut t){Ok(0)=>break,Ok(n)=>b.extend_from_slice(&t[..n]),Err(_)=>break}}calls.lock().unwrap().push(String::from_utf8_lossy(&b[h+4..b.len().min(h+4+cl)]).to_string());let r=q.lock().unwrap().pop_front().unwrap_or(Reply{status:500,content:None,delay:0});if r.delay>0{std::thread::sleep(Duration::from_millis(r.delay));}let body=if r.status<300{json!({"id":"p6mock","choices":[{"message":{"content":r.content.unwrap_or(json!("")).to_string()}}],"usage":{"prompt_tokens":111,"completion_tokens":44}}).to_string()}else{json!({"error":{"message":"mock error"}}).to_string()};let txt=format!("HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",r.status,if r.status<300{"OK"}else{"ERR"},body.len(),body);let _=s.write_all(txt.as_bytes());}
fn ok(content:Value)->Reply{Reply{status:200,content:Some(content),delay:0}}
fn provider(base:&str)->ProviderRow{ProviderRow{id:"prov_p6".into(),role:"chat".into(),label:"mock".into(),base_url:base.into(),model:"mock-model".into(),key_ref:Some("synthetic".into()),dimension:None,enabled:true,last_test_status:"untested".into()}}
fn item(b:&str,h:&str,t:&str)->Value{json!({"block_id":b,"source_hash":h,"alignment":"block_1_to_1","translation_text":t})}
fn env(req:&str,items:Vec<Value>)->Value{json!({"schema_version":"1.0","skill":"translation","request_id":req,"target_language":"zh-Hans","items":items,"reference_ids":[],"grounding_status":"model_inferred"})}

fn add_doc(c:&Connection,id:&str,title:&str,page_count:i64,tl:&str,pages:&[(i64,bool,&str)],blocks:&[(&str,i64,&str,&str)]){c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES(?1,?2,'p.pdf','pdfs/p.pdf',?3,?4,?5,'user')",rusqlite::params![id,title,reference::sha256_hex(id.as_bytes()),page_count,tl]).unwrap();for(p,h,s)in pages{c.execute("INSERT INTO document_pages(id,document_id,page_index,width_pt,height_pt,has_text_layer,extraction_status,extractor_version) VALUES(?1,?2,?3,600,800,?4,?5,'block-extractor.v1')",rusqlite::params![format!("pg_{id}_{p}"),id,p,if *h{1}else{0},s]).unwrap();}for(i,(bid,pg,txt,kind))in blocks.iter().enumerate(){c.execute("INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind) VALUES(?1,?2,?3,?4,?5,?6,?7)",rusqlite::params![bid,id,pg,i as i64,txt,reference::sha256_hex(txt.as_bytes()),kind]).unwrap();}}
fn hash_of(c:&Connection,bid:&str)->String{c.query_row("SELECT text_hash FROM document_blocks WHERE id=?1",rusqlite::params![bid],|r|r.get(0)).unwrap()}
fn tr_count(c:&Connection,doc:&str)->i64{c.query_row("SELECT COUNT(*) FROM translations WHERE document_id=?1 AND status='ok'",rusqlite::params![doc],|r|r.get(0)).unwrap()}
fn req(id:&str,doc:&str,plan:&Value,ack:bool,batch:usize)->TranslationRunRequest{TranslationRunRequest{request_id:id.into(),document_id:doc.into(),target_language:Some("zh-Hans".into()),page_from:plan["page_from"].as_i64(),page_to:plan["page_to"].as_i64(),plan_hash:plan["plan_hash"].as_str().unwrap_or("").into(),acknowledged:ack,batch_size:Some(batch)}}
fn main(){
    let root=std::env::temp_dir().join(format!("rr_p6_scaffold_{}",std::process::id()));let _=std::fs::remove_dir_all(&root);std::fs::create_dir_all(&root).unwrap();
    let (c,_)=db::open_and_migrate(&root.join("p6.sqlite3"),&root.join("backups")).unwrap();
    c.execute("INSERT INTO model_providers(id,role,label,base_url,model,enabled,last_test_status) VALUES('prov_p6','chat','mock','http://127.0.0.1:9/v1','mock-model',1,'ready')",[]).unwrap();
    let mut checks:Vec<Value>=vec![];macro_rules! add{($id:expr,$ok:expr,$d:expr)=>{checks.push(json!({"id":$id,"passed":$ok,"detail":$d}))}}
    let uv:i64=c.query_row("PRAGMA user_version",[],|r|r.get(0)).unwrap();let tabs:i64=c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='translations'",[],|r|r.get(0)).unwrap();
    add!("p6_v5_only_translations",uv==5&&tabs==1&&c.query_row("SELECT COUNT(*) FROM schema_migrations WHERE name LIKE '%phase6_translations%'",[],|r|r.get::<_,i64>(0)).unwrap()==1,"user_version=5; translations only new table");
    add!("p6_translation_default_off",translation::translation_enabled(&c)==false,"translation_enabled default false");
    let opts=TranslationRunOptions{timeout_ms:2000,cancel:None};
    // main mixed doc: 4 body eligible + table/formula/reference/header/gibberish + missing-text page block
    add_doc(&c,"doc_p6_main","P6 mixed doc",2,"partial",&[(1,true,"extracted"),(2,false,"no_text")],&[
        ("blk_p6_main_01",1,"This is the first body paragraph about the opening question.","body"),("blk_p6_main_02",1,"The second body paragraph explains the wording qualification.","body"),("blk_p6_main_03",1,"A third paragraph reports evidence and limitations.","body"),("blk_p6_main_04",1,"The final body paragraph gives a closing implication.","body"),
        ("blk_p6_main_tbl",1,"Table 1: columns and numeric cells.","table"),("blk_p6_main_frm",1,"E = mc^2 formula block.","formula"),("blk_p6_main_ref",1,"References: Author, A. (2020). A paper title.","reference_list"),("blk_p6_main_hdr",1,"Running header of the page.","header_footer"),("blk_p6_main_gb",1,"\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}","body"),("blk_p6_scan_01",2,"Scanned page paragraph with no text layer.","body")]);
    let p=translation::translation_plan(&c,"doc_p6_main","zh-Hans",None,None).unwrap(); 
    add!("p6_plan_off_and_scope_estimates",p["translation_enabled"]==false&&p["page_from"]==1&&p["page_to"]==2&&p["total_blocks"]==10&&p["translatable_blocks"]==4&&p["new_blocks"]==4&&p["skipped_blocks"]==6&&p["missing_text_pages"]==json!([2])&&p["estimated_input_tokens"].as_i64().unwrap_or(0)>0&&p["estimated_output_tokens"].as_i64().unwrap_or(0)>0&&p["cost"]=="unknown"&&p["provider_model"]=="mock-model"&&p["use_cache"]==true,format!("blocks={} eligible={} skipped={} est={}/{} cost={} missing={:?}",p["total_blocks"],p["translatable_blocks"],p["skipped_blocks"],p["estimated_input_tokens"],p["estimated_output_tokens"],p["cost"],p["missing_text_pages"]));
    add!("p6_plan_skips_types_gibberish_no_text_and_counts_coverage",p["skipped_reasons"]["unsupported_type:table"]==1&&p["skipped_reasons"]["unsupported_type:formula"]==1&&p["skipped_reasons"]["unsupported_type:reference_list"]==1&&p["skipped_reasons"]["unsupported_type:header_footer"]==1&&p["skipped_reasons"]["gibberish_low_quality_text"]==1&&p["skipped_reasons"]["no_text_layer_ocr_unsupported"]==1&&(p["coverage_ratio"].as_f64().unwrap_or(0.0)-0.4).abs()<0.001,format!("skipped={} coverage={}",p["skipped_reasons"],p["coverage_ratio"]));
    // no-text-only doc -> explicit OCR unsupported
    add_doc(&c,"doc_p6_scan","P6 scan only",1,"none",&[(1,false,"no_text")],&[("blk_p6_scanonly_01",1,"Scanned paragraph that cannot be extracted.","body")]);
    let ps=translation::translation_plan(&c,"doc_p6_scan","zh-Hans",None,None).unwrap();
    let sr=translation::run_translation(&c,&req("req_p6_scan_01","doc_p6_scan",&ps,true,4),None,None,&opts); let sr_err=format!("{:?}",sr.as_ref().err());
    add!("p6_no_text_layer_ocr_unsupported_no_request",ps["supported"]==false&&ps["reason"]=="no_translatable_text_ocr_unsupported"&&ps["missing_text_pages"]==json!([1])&&sr.is_err()&&sr_err.contains("no_translatable_text_ocr_unsupported"),format!("plan_reason={} run_err={}",ps["reason"],sr_err));
    // two-step: no confirmation / wrong plan hash before any HTTP
    let srv0=start(vec![ok(env("should_not_call",vec![]))]);let pv0=provider(&srv0.base);
    let e1=translation::run_translation(&c,&req("req_p6_nostep_01","doc_p6_main",&p,false,2),Some(&pv0),Some("synthetic-p6-secret"),&opts);let mut wrong=req("req_p6_badhash_01","doc_p6_main",&p,true,2);wrong.plan_hash="0".repeat(64);
    let e2=translation::run_translation(&c,&wrong,Some(&pv0),Some("synthetic-p6-secret"),&opts);
    add!("p6_two_step_bypass_blocked_before_http",e1.is_err()&&e2.is_err()&&srv0.calls.lock().unwrap().is_empty()&&tr_count(&c,"doc_p6_main")==0,format!("errs={:?}/{:?} calls={}",e1.err(),e2.err(),srv0.calls.lock().unwrap().len()));
    add!("p6_default_off_no_previous_enable_on_new_doc",translation::translation_enabled(&c)==false&&ps["translation_enabled"]==false,"still off before any confirmation");
    // normal main: 4 eligible in 2 batches -> 2 mock calls
    let srv=start(vec![ok(env("req_p6_main_01:b1r1",vec![item("blk_p6_main_01",&hash_of(&c,"blk_p6_main_01"),"第一段译文：开头的问题。"),item("blk_p6_main_02",&hash_of(&c,"blk_p6_main_02"),"第二段译文：措辞限定。")])),ok(env("req_p6_main_01:b2r1",vec![item("blk_p6_main_03",&hash_of(&c,"blk_p6_main_03"),"第三段译文：证据与局限。"),item("blk_p6_main_04",&hash_of(&c,"blk_p6_main_04"),"第四段译文：结尾含义。")]))]);
    let pv=provider(&srv.base); let hbefore:Vec<String>=["blk_p6_main_01","blk_p6_main_02","blk_p6_main_03","blk_p6_main_04"].iter().map(|x|hash_of(&c,x)).collect();
    let o=translation::run_translation(&c,&req("req_p6_main_01","doc_p6_main",&p,true,2),Some(&pv),Some("synthetic-p6-secret"),&opts).unwrap();
    let hafter:Vec<String>=["blk_p6_main_01","blk_p6_main_02","blk_p6_main_03","blk_p6_main_04"].iter().map(|x|hash_of(&c,x)).collect();
    add!("p6_normal_blocks_translated_1to1_and_original_unchanged",o.status=="success"&&o.accepted_block_ids.len()==4&&o.cached_block_ids.is_empty()&&o.attempted_calls==2&&o.original_unchanged&&hbefore==hafter&&tr_count(&c,"doc_p6_main")==4,format!("status={} accepted={} calls={} originals_equal={}",o.status,o.accepted_block_ids.len(),o.attempted_calls,hbefore==hafter));
    add!("p6_translation_enabled_after_confirmed_run",translation::translation_enabled(&c)==true,"confirmed run sets translation_enabled true (new docs still need plan+confirm)");
    let v=translation::translation_view(&c,"doc_p6_main","zh-Hans").unwrap();
    add!("p6_view_block_pairs_and_coverage",v["coverage"]["translated"]==4&&v["coverage"]["stale"]==0&&v["coverage"]["not_translated"]==6&&v["coverage"]["total_blocks"]==10&&v["ocr_supported"]==false&&v["items"].as_array().map(|a|a.iter().filter(|x|x["status"]=="not_translated").count()).unwrap_or(0)==6,format!("coverage={} missing={:?}",v["coverage"],v["missing_text_pages"]));
    let runs:Vec<String>=c.prepare("SELECT status||':'||COALESCE(grounding_status,'')||':'||allowed_reference_ids_json FROM skill_runs WHERE document_id='doc_p6_main' AND skill='translation' ORDER BY rowid").unwrap().query_map([],|r|r.get(0)).unwrap().filter_map(Result::ok).collect();
    add!("p6_skill_runs_fixed_grounding_and_empty_refs",runs.len()==2&&runs.iter().all(|x|x=="success:model_inferred:[]"),format!("runs={runs:?}"));
    add!("p6_no_reference_or_vector_or_postread_side_effects",c.query_row("SELECT COUNT(*) FROM embeddings",[],|r|r.get::<_,i64>(0)).unwrap()==0&&c.query_row("SELECT COUNT(*) FROM postread_outputs",[],|r|r.get::<_,i64>(0)).unwrap()==0&&c.query_row("SELECT COUNT(*) FROM reference_items WHERE provenance='manual_entry'",[],|r|r.get::<_,i64>(0)).unwrap()==0,"translations did not add vectors/references/postread outputs");
    // cache replay: same plan -> cached 4, zero calls
    let srv_cache=start(vec![]);let pc=provider(&srv_cache.base);let oc=translation::run_translation(&c,&req("req_p6_cache_01","doc_p6_main",&p,true,2),Some(&pc),Some("synthetic-p6-secret"),&opts).unwrap();
    add!("p6_cache_replay_zero_calls",oc.status=="success"&&!oc.model_called&&oc.attempted_calls==0&&oc.cached_block_ids.len()==4&&srv_cache.calls.lock().unwrap().is_empty(),format!("status={} cached={} calls={}",oc.status,oc.cached_block_ids.len(),oc.attempted_calls));
    // stale: modify source block text+hash -> stale row not shown as current; plan new only; retranslate
    c.execute("UPDATE document_blocks SET text='CHANGED source text for stale translation test.', text_hash=?1 WHERE id='blk_p6_main_01'",rusqlite::params![reference::sha256_hex(b"CHANGED source text for stale translation test.")]).unwrap();
    let vst=translation::translation_view(&c,"doc_p6_main","zh-Hans").unwrap(); let st1=vst["items"].as_array().unwrap().iter().find(|x|x["block_id"]=="blk_p6_main_01").unwrap().clone(); let oldst:i64=c.query_row("SELECT COUNT(*) FROM translations WHERE block_id='blk_p6_main_01' AND status='stale'",[],|r|r.get(0)).unwrap();
    add!("p6_changed_source_marks_stale_not_current",st1["status"]=="stale"&&st1["translation_text"].is_null()&&oldst==1,"changed source hash -> stale; translation_text hidden; old row status stale");
    let p2=translation::translation_plan(&c,"doc_p6_main","zh-Hans",None,None).unwrap();
    add!("p6_stale_cache_miss_only_changed_block",p2["cached_blocks"]==3&&p2["new_blocks"]==1,"plan: 3 cached, 1 new (changed block only)");
    let srv_re=start(vec![ok(env("req_p6_main_02:b1r1",vec![item("blk_p6_main_01",&hash_of(&c,"blk_p6_main_01"),"更新后的第一段译文。")]))]);
    let pre=provider(&srv_re.base);let ore=translation::run_translation(&c,&req("req_p6_main_02","doc_p6_main",&p2,true,2),Some(&pre),Some("synthetic-p6-secret"),&opts).unwrap();
    let v2=translation::translation_view(&c,"doc_p6_main","zh-Hans").unwrap();
    add!("p6_retranslate_only_stale_block_and_view_current",ore.status=="success"&&ore.accepted_block_ids==vec!["blk_p6_main_01".to_string()]&&ore.attempted_calls==1&&v2["coverage"]["translated"]==4&&v2["coverage"]["stale"]==0,format!("status={} accepted={:?} view_translated={}",ore.status,ore.accepted_block_ids,v2["coverage"]["translated"]));
    // no silent auto-translate new doc even when enabled / old doc translated
    let srv_silent=start(vec![]);let psil=provider(&srv_silent.base);let before_ct: i64=c.query_row("SELECT COUNT(*) FROM skill_runs WHERE document_id='doc_p6_main' AND skill='translation'",[],|r|r.get(0)).unwrap();
    add!("p6_no_silent_translate_new_doc_after_enabled",translation::translation_enabled(&c)&&translation::translation_plan(&c,"doc_p6_scan","zh-Hans",None,None).unwrap()["translation_enabled"]==true&&translation::run_translation(&c,&req("req_p6_outer_01","doc_p6_outer",&json!({"page_from":1,"page_to":1,"plan_hash":"x"}),false,2),Some(&psil),Some("synthetic-p6-secret"),&opts).is_err()&&srv_silent.calls.lock().unwrap().is_empty(),"translation_enabled persists but new doc still needs valid plan+two-step; unconfirmed call sends nothing");
    let _=before_ct;

    // ---- partial: source_hash mismatch + missing translation_text item -> only bad retried; partial; then complete ----
    add_doc(&c,"doc_p6_part","P6 partial",1,"ok",&[(1,true,"extracted")],&[("blk_p6_part_01",1,"Partial block one text.","body"),("blk_p6_part_02",1,"Partial block two text.","body"),("blk_p6_part_03",1,"Partial block three text.","body"),("blk_p6_part_04",1,"Partial block four text.","body")]);
    let pp=translation::translation_plan(&c,"doc_p6_part","zh-Hans",None,None).unwrap();
    let b1=hash_of(&c,"blk_p6_part_01");let b2=hash_of(&c,"blk_p6_part_02");let b3=hash_of(&c,"blk_p6_part_03");let b4=hash_of(&c,"blk_p6_part_04");
    let r1=env("req_p6_partial_01:b1r1",vec![item("blk_p6_part_01",&b1,"第一块译文。"),json!({"block_id":"blk_p6_part_02","source_hash":"0000000000000000000000000000000000000000000000000000000000000000","alignment":"block_1_to_1","translation_text":"第二块译文（哈希错）。"}),item("blk_p6_part_03",&b3,"第三块译文。"),json!({"block_id":"blk_p6_part_04","source_hash":&b4,"alignment":"block_1_to_1"})]);
    let r2=env("req_p6_partial_01:b1r2",vec![item("blk_p6_part_02",&b2,"第二块重试译文。"),json!({"block_id":"blk_p6_part_04","source_hash":&b4,"alignment":"block_1_to_1","translation_text":"   "})]);
    let r3=env("req_p6_partial_02:b1r1",vec![item("blk_p6_part_04",&b4,"第四块最终译文。")]);
    let srv_part=start(vec![ok(r1),ok(r2),ok(r3)]);let pv_part=provider(&srv_part.base);
    let po=translation::run_translation(&c,&req("req_p6_partial_01","doc_p6_part",&pp,true,4),Some(&pv_part),Some("synthetic-p6-secret"),&opts).unwrap();
    let pcalls=srv_part.calls.lock().unwrap().clone();let second_only_bad=pcalls.len()==2&&pcalls[1].contains("blk_p6_part_02")&&pcalls[1].contains("blk_p6_part_04")&&!pcalls[1].contains("blk_p6_part_01")&&!pcalls[1].contains("blk_p6_part_03");
    let pdbg:Vec<String>=c.prepare("SELECT COALESCE(validation_errors_json,'NULL') FROM skill_runs WHERE document_id='doc_p6_part' AND skill='translation' ORDER BY rowid").unwrap().query_map([],|r|r.get(0)).unwrap().filter_map(Result::ok).collect(); eprintln!("PARTIAL_DBG {}",pdbg.join(" || "));
    add!("p6_partial_keeps_valid_items_and_retries_only_bad",po.status=="partial"&&po.accepted_block_ids.len()==3&&po.accepted_block_ids.contains(&"blk_p6_part_02".to_string())&&po.rejected.len()==1&&po.rejected[0]["block_id"]=="blk_p6_part_04"&&po.attempted_calls==2&&second_only_bad&&tr_count(&c,"doc_p6_part")==3,format!("status={} accepted={:?} rejected={:?} calls={} retry_only_bad={second_only_bad} rows={}",po.status,po.accepted_block_ids,po.rejected,po.attempted_calls,tr_count(&c,"doc_p6_part")));
    let pplan2=translation::translation_plan(&c,"doc_p6_part","zh-Hans",None,None).unwrap();
    let po2=translation::run_translation(&c,&req("req_p6_partial_02","doc_p6_part",&pplan2,true,4),Some(&pv_part),Some("synthetic-p6-secret"),&opts).unwrap();
    add!("p6_partial_recovery_only_missing_then_complete",pplan2["cached_blocks"]==3&&pplan2["new_blocks"]==1&&po2.status=="success"&&po2.accepted_block_ids==vec!["blk_p6_part_04".to_string()]&&tr_count(&c,"doc_p6_part")==4,format!("cached={} new={} second_status={} rows={}",pplan2["cached_blocks"],pplan2["new_blocks"],po2.status,tr_count(&c,"doc_p6_part")));
    // ---- outer/set-level missing block -> whole batch retry, then success ----
    add_doc(&c,"doc_p6_outer","P6 outer",1,"ok",&[(1,true,"extracted")],&[("blk_p6_outer_01",1,"Outer block one.","body"),("blk_p6_outer_02",1,"Outer block two.","body")]);
    let po_plan=translation::translation_plan(&c,"doc_p6_outer","zh-Hans",None,None).unwrap();let o1=hash_of(&c,"blk_p6_outer_01");let o2=hash_of(&c,"blk_p6_outer_02");
    let srv_outer=start(vec![ok(env("req_p6_outer_01:b1r1",vec![item("blk_p6_outer_01",&o1,"外部第一块。")])),ok(env("req_p6_outer_01:b1r2",vec![item("blk_p6_outer_01",&o1,"外部第一块。"),item("blk_p6_outer_02",&o2,"外部第二块。")]))]);let pv_outer=provider(&srv_outer.base);
    let oo=translation::run_translation(&c,&req("req_p6_outer_01","doc_p6_outer",&po_plan,true,2),Some(&pv_outer),Some("synthetic-p6-secret"),&opts).unwrap();
    let outer_statuses:Vec<String>=c.prepare("SELECT status FROM skill_runs WHERE document_id='doc_p6_outer' AND skill='translation' ORDER BY rowid").unwrap().query_map([],|r|r.get(0)).unwrap().filter_map(Result::ok).collect();
    add!("p6_outer_set_error_whole_batch_retry",oo.status=="success"&&oo.accepted_block_ids.len()==2&&oo.attempted_calls==2&&srv_outer.calls.lock().unwrap().len()==2&&outer_statuses==vec!["validation_failed".to_string(),"success".to_string()],format!("status={} calls={} skill_statuses={:?}",oo.status,oo.attempted_calls,outer_statuses));
    // ---- translation fixed reference_ids=[]: envelope with reference_ids -> whole-batch retry/fail; then valid ----
    add_doc(&c,"doc_p6_badref","P6 badref",1,"ok",&[(1,true,"extracted")],&[("blk_p6_badref_01",1,"Badref block one.","body"),("blk_p6_badref_02",1,"Badref block two.","body")]);
    let brp=translation::translation_plan(&c,"doc_p6_badref","zh-Hans",None,None).unwrap();let br1=hash_of(&c,"blk_p6_badref_01");let br2=hash_of(&c,"blk_p6_badref_02");
    let mut bad_env=env("req_p6_badref_01:b1r1",vec![item("blk_p6_badref_01",&br1,"一。"),item("blk_p6_badref_02",&br2,"二。")]);bad_env["reference_ids"]=json!(["ref_unknown_0001"]);
    let srv_badref=start(vec![ok(bad_env),ok(env("req_p6_badref_01:b1r2",vec![item("blk_p6_badref_01",&br1,"一。"),item("blk_p6_badref_02",&br2,"二。")]))]);let pv_badref=provider(&srv_badref.base);
    let bro=translation::run_translation(&c,&req("req_p6_badref_01","doc_p6_badref",&brp,true,2),Some(&pv_badref),Some("synthetic-p6-secret"),&opts).unwrap();
    let badground:i64=c.query_row("SELECT COUNT(*) FROM skill_runs WHERE document_id='doc_p6_badref' AND (grounding_status IS NOT 'model_inferred' OR allowed_reference_ids_json<>'[]')",[],|r|r.get(0)).unwrap();
    add!("p6_translation_rejects_nonempty_reference_ids_whole_batch_retry",bro.status=="success"&&bro.attempted_calls==2&&bro.accepted_block_ids.len()==2&&badground==0,format!("status={} calls={} bad_ground_or_refs={badground}",bro.status,bro.attempted_calls));
    // ---- transport/auth/timeout no automatic retry, no writes ----
    add_doc(&c,"doc_p6_err","P6 errors",1,"ok",&[(1,true,"extracted")],&[("blk_p6_err_01",1,"Error block one.","body"),("blk_p6_err_02",1,"Error block two.","body")]);
    let ep=translation::translation_plan(&c,"doc_p6_err","zh-Hans",None,None).unwrap();
    let s500=start(vec![Reply{status:500,content:None,delay:0}]);let p500=provider(&s500.base);let e500=translation::run_translation(&c,&req("req_p6_transport_01","doc_p6_err",&ep,true,2),Some(&p500),Some("synthetic-p6-secret"),&opts).unwrap();
    add!("p6_transport_error_no_retry_no_write",e500.status=="provider_error"&&e500.attempted_calls==1&&s500.calls.lock().unwrap().len()==1&&tr_count(&c,"doc_p6_err")==0,format!("status={} calls={} rows={}",e500.status,e500.attempted_calls,tr_count(&c,"doc_p6_err")));
    let s401=start(vec![Reply{status:401,content:None,delay:0}]);let p401=provider(&s401.base);let e401=translation::run_translation(&c,&req("req_p6_auth_01","doc_p6_err",&ep,true,2),Some(&p401),Some("synthetic-p6-secret"),&opts).unwrap();
    add!("p6_auth_error_no_retry_no_write",e401.status=="provider_error"&&e401.attempted_calls==1&&s401.calls.lock().unwrap().len()==1&&tr_count(&c,"doc_p6_err")==0,format!("status={} calls={} rows={}",e401.status,e401.attempted_calls,tr_count(&c,"doc_p6_err")));
    let stimeout=start(vec![Reply{status:200,content:Some(env("req_p6_timeout_01:b1r1",vec![item("blk_p6_err_01",&hash_of(&c,"blk_p6_err_01"),"超时一。"),item("blk_p6_err_02",&hash_of(&c,"blk_p6_err_02"),"超时二。")])),delay:600}]);let pto=provider(&stimeout.base);let eto=translation::run_translation(&c,&req("req_p6_timeout_01","doc_p6_err",&ep,true,2),Some(&pto),Some("synthetic-p6-secret"),&TranslationRunOptions{timeout_ms:1,cancel:None}).unwrap();
    let tmo_ok=eto.status=="provider_error"&&eto.attempted_calls==1&&stimeout.calls.lock().unwrap().len()==1&&tr_count(&c,"doc_p6_err")==0; let tmo_dbg=format!("status={} att={} calls={} rows={}",eto.status,eto.attempted_calls,stimeout.calls.lock().unwrap().len(),tr_count(&c,"doc_p6_err")); add!("p6_timeout_no_retry_no_write",tmo_ok,tmo_dbg);
    // ---- cancel: first batch accepted in memory, second delayed & cancelled -> NO translations written ----
    add_doc(&c,"doc_p6_cancel","P6 cancel",1,"ok",&[(1,true,"extracted")],&[("blk_p6_cancel_01",1,"Cancel block one.","body"),("blk_p6_cancel_02",1,"Cancel block two.","body"),("blk_p6_cancel_03",1,"Cancel block three.","body"),("blk_p6_cancel_04",1,"Cancel block four.","body")]);
    let cp=translation::translation_plan(&c,"doc_p6_cancel","zh-Hans",None,None).unwrap();
    let can_env1=env("req_p6_cancel_01:b1r1",vec![item("blk_p6_cancel_01",&hash_of(&c,"blk_p6_cancel_01"),"取消一。"),item("blk_p6_cancel_02",&hash_of(&c,"blk_p6_cancel_02"),"取消二。")]);
    let can_env2=env("req_p6_cancel_01:b2r1",vec![item("blk_p6_cancel_03",&hash_of(&c,"blk_p6_cancel_03"),"取消三。"),item("blk_p6_cancel_04",&hash_of(&c,"blk_p6_cancel_04"),"取消四。")]);
    let srv_can=start(vec![ok(can_env1),Reply{status:200,content:Some(can_env2),delay:800}]);let pv_can=provider(&srv_can.base);let cancel=Arc::new(AtomicBool::new(false));let c2=cancel.clone();std::thread::spawn(move||{std::thread::sleep(Duration::from_millis(150));c2.store(true,Ordering::Relaxed);});
    let co=translation::run_translation(&c,&req("req_p6_cancel_01","doc_p6_cancel",&cp,true,2),Some(&pv_can),Some("synthetic-p6-secret"),&TranslationRunOptions{timeout_ms:5000,cancel:Some(cancel)}).unwrap();
    add!("p6_cancel_discards_half_accepted_no_translation_rows",co.status=="cancelled"&&co.accepted_block_ids.is_empty()&&tr_count(&c,"doc_p6_cancel")==0&&co.original_unchanged,format!("status={} accepted={} rows={} calls={}",co.status,co.accepted_block_ids.len(),tr_count(&c,"doc_p6_cancel"),co.attempted_calls));

    let passed=checks.iter().filter(|x|x["passed"]==true).count();let out=json!({"schema_version":"p6-scaffold-evidence.v1","checks_total":checks.len(),"checks_passed":passed,"all_checks_pass":passed==checks.len(),"checks":checks,"notes":["All HTTP calls here are localhost mock; real provider gate is p6-real-provider-gate.json.","v5 adds ONLY translations; original document_blocks.text is read-only and verified by hashes.","Translations are block 1:1 only; no reference candidates/grounding/vectors/postread; fixed reference_ids=[] / model_inferred validated per call.","Partial/outer-retry/cancel/auth/timeout tests are local mock only; real partial/failure paths are not claimed."]});
    std::fs::create_dir_all(r"..\docs\evidence\phase6").unwrap();std::fs::write(r"..\docs\evidence\phase6\p6-scaffold-evidence.json",serde_json::to_string_pretty(&out).unwrap()+"\n").unwrap();println!("{}",json!({"checks":checks.len(),"passed":passed,"all":passed==checks.len()}));drop(c);let _=std::fs::remove_dir_all(&root);
}
