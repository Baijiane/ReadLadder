//! P4 local evidence: v3 paragraph_labels, goal update, trigger policies and
//! dedupe/dismiss/concurrency, persisted-label paragraph comparison, argument hint,
//! plus mock negative checks. No real provider calls here.
use research_reader_lib::credentials::ProviderRow;
use research_reader_lib::reading::{self, ReadingExpected, ReadingParseRequest, ReadingRunOptions};
use research_reader_lib::{db, paragraph_labels, reference, sessions, triggers};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Barrier, Mutex};
use std::time::Duration;

#[derive(Clone)] struct Reply { status: u16, body: String }
struct Server { base: String, calls: Arc<Mutex<Vec<String>>> }
fn start(script: Vec<Value>) -> Server {
    let listener=TcpListener::bind("127.0.0.1:0").unwrap(); let addr=listener.local_addr().unwrap(); let calls=Arc::new(Mutex::new(vec![]));
    let q=Arc::new(Mutex::new(VecDeque::from(script.into_iter().map(|v|Reply{status:200,body:json!({"id":"p4mock","choices":[{"message":{"content":v.to_string()}}],"usage":{"prompt_tokens":123,"completion_tokens":45}}).to_string()}).collect::<Vec<_>>())));
    let (c2,q2)=(calls.clone(),q.clone()); std::thread::spawn(move||for s in listener.incoming(){if let Ok(s)=s{let (cc,qq)=(c2.clone(),q2.clone());std::thread::spawn(move||handle(s,&cc,&qq));}});
    Server{base:format!("http://{addr}"),calls}
}
fn handle(mut s:TcpStream,calls:&Arc<Mutex<Vec<String>>>,q:&Arc<Mutex<VecDeque<Reply>>>){let _=s.set_read_timeout(Some(Duration::from_secs(2)));let mut b=Vec::new();let mut t=[0u8;4096];let mut he=None;while he.is_none(){match s.read(&mut t){Ok(0)=>return,Ok(n)=>{b.extend_from_slice(&t[..n]);he=b.windows(4).position(|w|w==b"\r\n\r\n");},Err(_)=>return}}let h=he.unwrap();let hs=String::from_utf8_lossy(&b[..h]).to_string();let mut cl=0;for l in hs.lines(){if let Some((k,v))=l.split_once(':'){if k.eq_ignore_ascii_case("content-length"){cl=v.trim().parse().unwrap_or(0)}}}while b.len()<h+4+cl{match s.read(&mut t){Ok(0)=>break,Ok(n)=>b.extend_from_slice(&t[..n]),Err(_)=>break}}calls.lock().unwrap().push(String::from_utf8_lossy(&b[h+4..b.len().min(h+4+cl)]).to_string());let r=q.lock().unwrap().pop_front().unwrap_or(Reply{status:500,body:"{\"error\":\"exhausted\"}".into()});let txt=format!("HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",r.status,if r.status<300{"OK"}else{"ERR"},r.body.len(),r.body);let _=s.write_all(txt.as_bytes());}
fn provider(base:&str)->ProviderRow{ProviderRow{id:"prov_p4".into(),role:"chat".into(),label:"mock".into(),base_url:base.into(),model:"mock-model".into(),key_ref:Some("synthetic".into()),dimension:None,enabled:true,last_test_status:"untested".into()}}
fn para_out(id:&str,block_id:&str,label:&str,quote:&str)->Value{json!({"schema_version":"1.0","skill":"reading_parse","request_id":id,"reference_ids":[],"grounding_status":"model_inferred",
    "payload":{"kind":"paragraph_comparison","block_id":block_id,"user_label":label,"comparison":"consistent","evidence_quotes":[quote],"explanation":"所选标签与段落文字大体一致；这里只作对照，不改写用户标签。","alternative_labels":[],"follow_up_question":"你是依据哪一句作出这个判断的？","support":{"basis":"model_inferred","reference_ids":[],"evidence":[]}}})}
fn hint_out(id:&str)->Value{json!({"schema_version":"1.0","skill":"reading_parse","request_id":id,"reference_ids":[],"grounding_status":"model_inferred",
    "payload":{"kind":"hint","hint":{"text":"先判断作者的论证链条：主张是什么、理由在哪里、隐含假设是什么。","focus":"sentence_logic","next_action":"请先指出连接理由与主张的那一句，并说明你的猜测。","support":{"basis":"model_inferred","reference_ids":[],"evidence":[]}}}})}
fn req(id:&str,kind:&str,block:Option<&str>,user_label:Option<&str>,rev:Option<i64>,session:Option<&str>)->ReadingParseRequest{ReadingParseRequest{request_id:id.into(),kind:kind.into(),selection_text:None,highlight_id:None,block_id:block.map(str::to_string),user_label:user_label.map(str::to_string),requested_layers:vec![],neighbor_context:None,document_id:None,session_id:session.map(str::to_string),retrieval_query:None,filters:None,label_revision:rev,argument_hint:None,postread_feedback:None}}

fn main(){
    let root=std::env::temp_dir().join(format!("rr_p4_scaffold_{}",std::process::id())); let _=std::fs::remove_dir_all(&root); std::fs::create_dir_all(&root).unwrap();
    let db_path=root.join("p4.sqlite3"); let (c,_)=db::open_and_migrate(&db_path,&root.join("backups")).unwrap(); let _=reference::ensure_builtin_catalog(&c);
    let mut checks:Vec<Value>=vec![]; macro_rules! add{($id:expr,$ok:expr,$detail:expr)=>{checks.push(json!({"id":$id,"passed":$ok,"detail":$detail}))}}
    // --- v3 schema ---
    let uv:i64=c.query_row("PRAGMA user_version",[],|r|r.get(0)).unwrap(); let mig:Vec<String>=c.prepare("SELECT name FROM schema_migrations ORDER BY version").unwrap().query_map([],|r|r.get(0)).unwrap().filter_map(Result::ok).collect();
    let n_tables:i64=c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('paragraph_labels','postread_outputs','self_check_attempts','translations')",[],|r|r.get(0)).unwrap();
    add!("p4_v3_user_version_3",uv==3,&format!("user_version={uv}"));
    add!("p4_v3_only_authorized_table",n_tables==1&&mig.iter().any(|x|x.contains("0003_phase4_paragraph_labels")),&format!("migrations={mig:?}, p4 tables={n_tables}"));
    add!("p4_fixed_label_vocabulary_10",reading::PARAGRAPH_LABELS.len()==10,"10 allowed values in schema/CHECK");
    // --- docs/blocks/session ---
    let doc1="doc_p4_1"; let doc2="doc_p4_2";
    for (i,d) in [doc1,doc2].iter().enumerate(){c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES(?1,?2,'p.pdf','pdfs/p.pdf',?3,1,'ok','user')",rusqlite::params![d,format!("P4 {i}"),format!("{:064x}",0x41u64+i as u64)]).unwrap();}
    let blocks=[("blk_p4_a",doc1,"This paragraph reports the study method and sample."),("blk_p4_b",doc1,"This paragraph reports the main result and interpretation."),("blk_p4_c",doc1,"This paragraph states a limitation and boundary."),("blk_p4_d",doc2,"Another document result paragraph.")];
    for (bi,(bid,d,txt)) in blocks.iter().enumerate(){c.execute("INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind) VALUES(?1,?2,1,?3,?4,?5,'body')",rusqlite::params![bid,d,bi as i64,txt,reference::sha256_hex(txt.as_bytes())]).unwrap();}
    // --- goal required / unique / editable / persisted event ---
    let e0=sessions::start_session(&c,doc1,"",None); let e0b=sessions::start_session(&c,doc1,"   ",None);
    add!("p4_goal_required",e0.is_err()&&e0b.is_err(),"empty/whitespace goal rejected before session creation");
    let s1=sessions::start_session(&c,doc1,"Initial goal",None).unwrap(); let sid=s1.id.clone();
    let dup=sessions::start_session(&c,doc1,"Second goal",None); add!("p4_single_in_progress_per_document",dup.is_err(),"second start for same doc rejected");
    let updated=sessions::update_goal(&c,&sid,"  Revised goal  ").unwrap(); let evs=sessions::list_events(&c,&sid).unwrap();
    add!("p4_goal_editable_persisted",updated.goal_text=="Revised goal"&&evs.iter().any(|e|e.event_type=="goal_saved"),&format!("goal={:?} events={:?}",updated.goal_text,evs.iter().map(|e|&e.event_type).collect::<Vec<_>>()));
    add!("p4_goal_empty_update_rejected",sessions::update_goal(&c,&sid,"  ").is_err(),"blank goal update rejected");
    let s2=sessions::start_session(&c,doc2,"Doc2 goal",None).unwrap(); sessions::end_session(&c,&s2.id,"completed").unwrap();
    add!("p4_goal_completed_session_rejected",sessions::update_goal(&c,&s2.id,"after").is_err(),"completed session goal not editable");
    // --- paragraph labels: fixed values, revision, one current, persistence ---
    let la=paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_a","method",Some("user's reason")).unwrap();
    let la_same=paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_a","method",Some("user's reason")).unwrap();
    add!("p4_label_persisted_revision1",la.revision==1&&la.is_current&&la_same.id==la.id&&la_same.revision==1,"first save rev1; same label/note idempotent");
    add!("p4_label_bad_vocab_rejected",paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_a","ai_guess",None).is_err(),"fixed 10-value vocabulary enforced");
    add!("p4_label_cross_doc_block_rejected",paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_d","method",None).is_err(),"block must belong to session document");
    add!("p4_label_completed_session_rejected",paragraph_labels::save_paragraph_label(&c,&s2.id,"blk_p4_d","method",None).is_err(),"label only in in_progress session");
    let lb=paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_b","method",None).unwrap();
    let la2=paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_a","result",None).unwrap();
    let hist=paragraph_labels::label_history(&c,&sid,"blk_p4_a").unwrap();
    add!("p4_label_change_new_revision_old_stale",la2.revision==2&&hist.len()==2&&hist.iter().filter(|x|x.is_current).count()==1&&hist[0].id==la.id&&!hist[0].is_current&&hist[0].ai_comparison_run_id.is_none()&&hist[1].id==la2.id,"new revision current; old row non-current and comparison cleared");
    let mut unique_ok=false; let bad_dup=c.execute("INSERT INTO paragraph_labels(id,session_id,block_id,user_label,revision,is_current) VALUES('plbl_dup_current_test',?1,'blk_p4_a','gap',99,1)",rusqlite::params![sid]); if bad_dup.is_err(){unique_ok=true;} add!("p4_unique_current_per_session_block",unique_ok,"partial unique index rejects second current row");
    // --- persisted-label paragraph comparison via local mock ---
    let srv=start(vec![
        para_out("req_p4_para_01","blk_p4_a","result","reports the study method"),
        para_out("req_p4_para_02","blk_p4_a","gap","reports the study method"),
        para_out("req_p4_para_bad1","blk_p4_b","result","reports the main result"),
        para_out("req_p4_para_bad2","blk_p4_b","result","reports the main result"),
        hint_out("req_p4_arg_01"),
    ]);
    let p=provider(&srv.base); let secret="synthetic-p4-local-mock-secret"; let opts=ReadingRunOptions{timeout_ms:2000,cancel:None};
    let calls=||srv.calls.lock().unwrap().len();
    let g1=reading::run_reading_parse(&c,&req("req_p4_para_none","paragraph_comparison",Some("blk_p4_c"),Some("limitation"),None,Some(&sid)),Some(&p),Some(secret),&opts);
    add!("p4_paragraph_no_saved_label_rejected_before_http",g1.is_err()&&calls()==0,&format!("err={:?}",g1.err()));
    let g2=reading::run_reading_parse(&c,&req("req_p4_para_none2","paragraph_comparison",Some("blk_p4_a"),Some("method"),Some(1),Some(&sid)),Some(&p),Some(secret),&opts);
    add!("p4_paragraph_stale_user_label_rejected_before_http",g2.is_err()&&calls()==0,&format!("err={:?}",g2.err()));
    let g3=reading::run_reading_parse(&c,&req("req_p4_para_rev","paragraph_comparison",Some("blk_p4_a"),Some("result"),Some(1),Some(&sid)),Some(&p),Some(secret),&opts);
    add!("p4_paragraph_stale_revision_rejected_before_http",g3.is_err()&&calls()==0,&format!("err={:?}",g3.err()));
    let g4=reading::run_reading_parse(&c,&req("req_p4_para_nosess","paragraph_comparison",Some("blk_p4_a"),Some("result"),Some(2),None),Some(&p),Some(secret),&opts);
    add!("p4_paragraph_requires_session_before_http",g4.is_err()&&calls()==0,&format!("err={:?}",g4.err()));
    let ok1=reading::run_reading_parse(&c,&req("req_p4_para_01","paragraph_comparison",Some("blk_p4_a"),Some("result"),Some(2),Some(&sid)),Some(&p),Some(secret),&opts).unwrap();
    let cur_after=paragraph_labels::current_label(&c,&sid,"blk_p4_a").unwrap().unwrap();
    add!("p4_paragraph_success_attaches_run_to_current_label",ok1.status=="success"&&!ok1.comparison_stale&&cur_after.ai_comparison_run_id.as_deref()==Some(ok1.run_id.as_str())&&cur_after.user_label=="result"&&cur_after.revision==2,&format!("status={} label_run={:?}",ok1.status,cur_after.ai_comparison_run_id));
    add!("p4_ai_result_does_not_rewrite_user_label",cur_after.user_label=="result"&&cur_after.id==la2.id,"user_label remains user-owned 'result'; AI output only attached as run id");
    // late completion with old revision cannot attach
    let late=paragraph_labels::attach_comparison(&c,&la.id,la.revision,&la.id).unwrap_or(false);
    add!("p4_late_old_revision_cannot_attach",!late&&paragraph_labels::current_label(&c,&sid,"blk_p4_a").unwrap().unwrap().ai_comparison_run_id.as_deref()==Some(ok1.run_id.as_str()),"attach with old revision is rejected");
    // label change invalidates old comparison; new label current, run null
    let la3=paragraph_labels::save_paragraph_label(&c,&sid,"blk_p4_a","gap",None).unwrap();
    let cur_gap=paragraph_labels::current_label(&c,&sid,"blk_p4_a").unwrap().unwrap();
    add!("p4_change_label_invalidates_old_comparison",la3.revision==3&&cur_gap.ai_comparison_run_id.is_none()&&paragraph_labels::label_history(&c,&sid,"blk_p4_a").unwrap().iter().filter(|x|x.ai_comparison_run_id.is_some()).count()==0,"revision 3 current with ai run null; history has no stale attached run");
    let ok2=reading::run_reading_parse(&c,&req("req_p4_para_02","paragraph_comparison",Some("blk_p4_a"),Some("gap"),Some(3),Some(&sid)),Some(&p),Some(secret),&opts).unwrap();
    add!("p4_new_label_can_get_new_comparison",ok2.status=="success"&&paragraph_labels::current_label(&c,&sid,"blk_p4_a").unwrap().unwrap().ai_comparison_run_id.as_deref()==Some(ok2.run_id.as_str()),&format!("status={}",ok2.status));
    // wrong model user_label twice -> validation_failed, no attach, label unchanged
    let before_b=paragraph_labels::current_label(&c,&sid,"blk_p4_b").unwrap().unwrap();
    let badrun=reading::run_reading_parse(&c,&req("req_p4_para_bad1","paragraph_comparison",Some("blk_p4_b"),Some("method"),Some(1),Some(&sid)),Some(&p),Some(secret),&opts).unwrap();
    let after_b=paragraph_labels::current_label(&c,&sid,"blk_p4_b").unwrap().unwrap();
    add!("p4_ai_wrong_user_label_twice_validation_failed_no_attach",badrun.status=="validation_failed"&&badrun.attempt_count==2&&badrun.result.is_none()&&after_b.ai_comparison_run_id.is_none()&&after_b.user_label==before_b.user_label&&after_b.id==lb.id,&format!("status={} attempts={} labelrun={:?}",badrun.status,badrun.attempt_count,after_b.ai_comparison_run_id));
    // argument hint uses existing hint schema; local prompt contains argument instruction
    let arg=reading::run_reading_parse(&c,&ReadingParseRequest{request_id:"req_p4_arg_01".into(),kind:"hint".into(),selection_text:Some("The authors report a modest improvement in the treatment arm.".into()),highlight_id:None,block_id:None,user_label:None,requested_layers:vec![],neighbor_context:None,document_id:None,session_id:Some(sid.clone()),retrieval_query:None,filters:None,label_revision:None,argument_hint:Some(true),postread_feedback:None},Some(&p),Some(secret),&opts).unwrap();
    let arg_body=srv.calls.lock().unwrap().last().cloned().unwrap_or_default();
    add!("p4_argument_hint_existing_schema",arg.status=="success"&&arg.result.as_ref().is_some_and(|r|r.output["payload"]["kind"]=="hint")&&arg_body.contains("ARGUMENT-HINT REQUEST"),&format!("status={} prompt_has_argument={}",arg.status,arg_body.contains("ARGUMENT-HINT REQUEST")));
    // Direct dynamic validator negatives for P4 code revision (unknown/cross/disabled/evidence/grounding).
    let vref="ref_builtin_signal_contrast_01"; let vquote="However signals a contrast or qualification."; let vsel="However signals a contrast or qualification.";
    let mkexp=||ReadingExpected{request_id:"req_p4_val_0001".into(),kind:"hint".into(),requested_layers:vec![],selection_text:vsel.into(),block_text:None,block_id:None,user_label:None,allowed_reference_ids:vec![vref.into()],candidate_quotes:HashMap::from([(vref.to_string(),vquote.to_string())]),candidate_pattern_kinds:Default::default(),eligible_reference_ids:HashSet::from([vref.to_string()])};
    let good_hint=|id:&str,refs:&[&str],q:&str|json!({"schema_version":"1.0","skill":"reading_parse","request_id":id,"reference_ids":refs,"grounding_status":"grounded","payload":{"kind":"hint","hint":{"text":"留意句首 However 在前后信息之间的转折或限定作用。","focus":"sentence_logic","next_action":"先猜它引出的是转折还是限定，并指出依据。","support":{"basis":"reference","reference_ids":refs,"evidence":refs.iter().map(|r|json!({"reference_id":r,"quote":q})).collect::<Vec<_>>()}}}});
    let vgood=good_hint("req_p4_val_0001",&[vref],vquote);
    add!("p4_validator_accepts_valid_hint",reading::validate_reading_parse_output(&vgood,&mkexp()).is_ok(),"valid grounded hint fixture accepted");
    let vunknown=good_hint("req_p4_val_0001",&["ref_unknown_xyz"],vquote); add!("p4_validator_unknown_reference_rejected",reading::validate_reading_parse_output(&vunknown,&mkexp()).is_err(),"unknown reference_id rejected");
    let vcross=good_hint("req_p4_val_0001",&["ref_builtin_stat_significance_04"],"Statistical significance does not by itself establish practical importance."); add!("p4_validator_cross_request_reference_rejected",reading::validate_reading_parse_output(&vcross,&mkexp()).is_err(),"real ID not in this round allowed set rejected");
    let mut vdis=mkexp(); vdis.eligible_reference_ids.clear(); add!("p4_validator_disabled_reference_rejected",reading::validate_reading_parse_output(&vgood,&vdis).is_err(),"reference no longer eligible after candidate creation rejected");
    let vbadq=good_hint("req_p4_val_0001",&[vref],"not from the candidate quote"); add!("p4_validator_evidence_mismatch_rejected",reading::validate_reading_parse_output(&vbadq,&mkexp()).is_err(),"evidence.quote must be normalized substring of candidate quote");
    let mut vbadg=vgood.clone(); vbadg["grounding_status"]=json!("partially_grounded"); add!("p4_validator_grounding_mismatch_rejected",reading::validate_reading_parse_output(&vbadg,&mkexp()).is_err(),"grounding_status must derive from all support bases");
    // One repair: unknown ref first, valid second; same candidate snapshot/hash; no expanded candidates.
    let srv_repair=start(vec![good_hint("req_p4_repair_01",&["ref_unknown_xyz"],vquote),good_hint("req_p4_repair_01",&[vref],vquote)]);
    let pr=provider(&srv_repair.base); let rep=reading::run_reading_parse(&c,&ReadingParseRequest{request_id:"req_p4_repair_01".into(),kind:"hint".into(),selection_text:Some(vsel.into()),highlight_id:None,block_id:None,user_label:None,requested_layers:vec![],neighbor_context:None,document_id:None,session_id:Some(sid.clone()),retrieval_query:None,filters:None,label_revision:None,argument_hint:None,postread_feedback:None},Some(&pr),Some(secret),&opts).unwrap();
    let rep_calls=srv_repair.calls.lock().unwrap().clone(); let rep_same=rep_calls.len()==2&&rep_calls.iter().all(|b|b.contains(&rep.candidate_set_hash));
    add!("p4_one_repair_unknown_ref_then_valid",rep.status=="success"&&rep.attempt_count==2&&rep_same,&format!("status={} attempts={} calls={} samehash={}",rep.status,rep.attempt_count,rep_calls.len(),rep_same));
    // Transport 500 -> provider_error, attempts=1, no retry.
    let srv_500=start(vec![]); let p500=provider(&srv_500.base);
    let trans=reading::run_reading_parse(&c,&ReadingParseRequest{request_id:"req_p4_transport_01".into(),kind:"hint".into(),selection_text:Some(vsel.into()),highlight_id:None,block_id:None,user_label:None,requested_layers:vec![],neighbor_context:None,document_id:None,session_id:Some(sid.clone()),retrieval_query:None,filters:None,label_revision:None,argument_hint:None,postread_feedback:None},Some(&p500),Some(secret),&opts).unwrap();
    add!("p4_transport_error_no_retry",trans.status=="provider_error"&&trans.attempt_count==1&&srv_500.calls.lock().unwrap().len()==1,&format!("status={} attempts={} calls={}",trans.status,trans.attempt_count,srv_500.calls.lock().unwrap().len()));
    // --- trigger policies defaults + semantics ---
    let settings=sessions::read_settings(&c).unwrap(); let pol=|k:&str|settings.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    add!("p4_trigger_default_policies",pol("mode.trigger_policy.learning")=="first_or_mark"&&pol("mode.trigger_policy.checking")=="mark_only"&&pol("mode.trigger_policy.independent")=="off",format!("learning={} checking={} independent={}",pol("mode.trigger_policy.learning"),pol("mode.trigger_policy.checking"),pol("mode.trigger_policy.independent")));
    add!("p4_trigger_policy_validation",sessions::set_trigger_policy(&c,"learning","bogus").is_err()&&sessions::set_trigger_policy(&c,"learning","every").is_ok()&&sessions::trigger_policy(&c,"learning").unwrap()=="every","invalid rejected; every explicitly accepted");
    sessions::set_trigger_policy(&c,"learning","first_or_mark").unwrap();
    // learning first_or_mark
    let d1=triggers::evaluate_trigger(&c,&sid,"t_learn_a","first_select",Some(1),Some(&["t_learn_a".into()]),Some(&[1]),None).unwrap();
    let d2=triggers::evaluate_trigger(&c,&sid,"t_learn_a","first_select",Some(1),None,None,None).unwrap();
    add!("p4_trigger_first_select_once",d1.should_trigger&&d1.reason=="auto_trigger"&&!d2.should_trigger&&d2.reason=="duplicate_auto_hint",&format!("first={} {}/{} second={} {}",d1.should_trigger,d1.reason,d1.dedupe_key.as_deref().unwrap_or(""),d2.should_trigger,d2.reason));
    let dm=triggers::evaluate_trigger(&c,&sid,"t_learn_a","manual",None,None,None,None).unwrap(); add!("p4_trigger_manual_always_allowed",dm.should_trigger&&dm.reason=="manual_request","manual hint bypasses auto policies");
    let dis=triggers::dismiss_hint(&c,&sid,"t_learn_a").unwrap(); let dd=triggers::evaluate_trigger(&c,&sid,"t_learn_a","first_select",None,None,None,None).unwrap(); let dm2=triggers::evaluate_trigger(&c,&sid,"t_learn_a","manual",None,None,None,None).unwrap();
    add!("p4_trigger_dismiss_stops_same_block_auto",dis&&!dd.should_trigger&&dd.reason=="dismissed_for_session_block"&&dm2.should_trigger,&format!("dismissed={} next={} manual={}",dis,dd.reason,dm2.should_trigger));
    // checking mark_only
    sessions::set_current_mode(&c,&sid,"checking").unwrap(); let c1=triggers::evaluate_trigger(&c,&sid,"t_check_a","first_select",None,None,None,None).unwrap(); let c2=triggers::evaluate_trigger(&c,&sid,"t_check_a","intensive_mark",None,None,None,None).unwrap(); let c3=triggers::evaluate_trigger(&c,&sid,"t_check_a","intensive_mark",None,None,None,None).unwrap();
    add!("p4_trigger_mark_only",!c1.should_trigger&&c1.reason=="mark_only_requires_mark"&&c2.should_trigger&&!c3.should_trigger,&format!("first={} mark={} dup={}",c1.reason,c2.should_trigger,c3.reason));
    // independent off
    sessions::set_current_mode(&c,&sid,"independent").unwrap(); let i1=triggers::evaluate_trigger(&c,&sid,"t_ind_a","first_select",None,None,None,None).unwrap(); let i2=triggers::evaluate_trigger(&c,&sid,"t_ind_a","intensive_mark",None,None,None,None).unwrap(); let i3=triggers::evaluate_trigger(&c,&sid,"t_ind_a","manual",None,None,None,None).unwrap();
    add!("p4_trigger_independent_off",!i1.should_trigger&&!i2.should_trigger&&i1.reason=="mode_off"&&i3.should_trigger,&format!("first={} mark={} manual={}",i1.reason,i2.reason,i3.should_trigger));
    // every explicit
    sessions::set_current_mode(&c,&sid,"learning").unwrap(); sessions::set_trigger_policy(&c,"learning","every").unwrap();
    let e1=triggers::evaluate_trigger(&c,&sid,"t_every_a","first_select",None,None,None,Some("tok1")).unwrap(); let e2=triggers::evaluate_trigger(&c,&sid,"t_every_a","first_select",None,None,None,Some("tok2")).unwrap(); let _=triggers::dismiss_hint(&c,&sid,"t_every_a"); let e3=triggers::evaluate_trigger(&c,&sid,"t_every_a","first_select",None,None,None,Some("tok3")).unwrap();
    add!("p4_trigger_every_explicit_opt_in_then_dismiss_stops",e1.should_trigger&&e2.should_trigger&&e1.dedupe_key!=e2.dedupe_key&&!e3.should_trigger&&e3.reason=="dismissed_for_session_block",&format!("e1={} e2={} e3={}",e1.reason,e2.reason,e3.reason));
    sessions::set_trigger_policy(&c,"learning","first_or_mark").unwrap();
    // multi-block/cross-page no auto
    let m1=triggers::evaluate_trigger(&c,&sid,"t_multi","first_select",Some(1),Some(&["t_multi".into(),"t_multi_other".into()]),None,None).unwrap();
    let m2=triggers::evaluate_trigger(&c,&sid,"t_multi","first_select",Some(1),Some(&["t_multi".into()]),Some(&[1,2]),None).unwrap();
    let m3=triggers::evaluate_trigger(&c,&sid,"t_multi","first_select",Some(1),None,Some(&[2]),None).unwrap();
    let m4=triggers::evaluate_trigger(&c,&sid,"t_multi","first_select",Some(1),Some(&["t_multi".into()]),Some(&[1]),None).unwrap();
    add!("p4_trigger_multi_block_cross_page_no_auto",!m1.should_trigger&&!m2.should_trigger&&!m3.should_trigger&&m1.reason=="multi_block_or_cross_page_no_auto"&&m4.should_trigger,&format!("m1={} m2={} m3={} single={}",m1.reason,m2.reason,m3.reason,m4.should_trigger));
    // concurrent duplicate: two connections race for same auto_hint dedupe key
    let b=Arc::new(Barrier::new(2)); let mut hs=vec![];
    for _ in 0..2 { let pth=db_path.clone(); let sid2=sid.clone(); let bb=b.clone(); hs.push(std::thread::spawn(move||{let cc=Connection::open(pth).unwrap(); cc.busy_timeout(Duration::from_millis(4000)).unwrap(); bb.wait(); triggers::evaluate_trigger(&cc,&sid2,"t_conc","first_select",None,None,None,None).map(|d|d.should_trigger).unwrap_or(false)})); }
    let conc=hs.into_iter().map(|h|h.join().unwrap_or(false)).filter(|x|*x).count();
    add!("p4_trigger_concurrent_duplicate_only_one_true",conc==1,&format!("true_count={conc}"));
    // --- output ---
    let passed=checks.iter().filter(|x|x["passed"]==true).count(); let out=json!({"schema_version":"p4-scaffold-evidence.v1","checks_total":checks.len(),"checks_passed":passed,"all_checks_pass":passed==checks.len(),"checks":checks,
        "notes":["All HTTP calls in this binary are localhost mock only; real provider gate is p4-real-provider-gate.json.","paragraph_labels schema v3 is the only added table; no postread_outputs/self_check_attempts/translations.","AI reads current label and can attach only ai_comparison_run_id; user_label is written only via save_paragraph_label_cmd (user action)."]});
    std::fs::create_dir_all(r"..\docs\evidence\phase4").unwrap(); std::fs::write(r"..\docs\evidence\phase4\p4-scaffold-evidence.json",serde_json::to_string_pretty(&out).unwrap()+"\n").unwrap();
    println!("{}",json!({"checks":checks.len(),"passed":passed,"all":passed==checks.len()})); drop(c); let _=std::fs::remove_dir_all(&root);
}
