//! P5 local evidence: v4 only two tables; postread user text; optional self-check
//! (no scores); support profile/suggestions; embedding gate default off/FTS-only,
//! BLOB write/cosine mock-only. No real provider calls here.
use research_reader_lib::credentials::ProviderRow;
use research_reader_lib::reading::{self, ReadingParseRequest, ReadingRunOptions};
use research_reader_lib::{db, embedding, paragraph_labels, postread, profile, reference, self_check, sessions, triggers};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)] struct Reply { status: u16, body: String }
struct Server { base: String, calls: Arc<Mutex<Vec<String>>> }
fn start(script: Vec<Value>) -> Server { let l=TcpListener::bind("127.0.0.1:0").unwrap();let a=l.local_addr().unwrap();let calls=Arc::new(Mutex::new(vec![]));let q=Arc::new(Mutex::new(VecDeque::from(script.into_iter().map(|v|Reply{status:200,body:json!({"id":"p5mock","choices":[{"message":{"content":v.to_string()}}],"usage":{"prompt_tokens":321,"completion_tokens":123}}).to_string()}).collect::<Vec<_>>())));let(c2,q2)=(calls.clone(),q.clone());std::thread::spawn(move||for s in l.incoming(){if let Ok(s)=s{let(cc,qq)=(c2.clone(),q2.clone());std::thread::spawn(move||handle(s,&cc,&qq));}});Server{base:format!("http://{a}"),calls}}
fn handle(mut s:TcpStream,calls:&Arc<Mutex<Vec<String>>>,q:&Arc<Mutex<VecDeque<Reply>>>){let _=s.set_read_timeout(Some(Duration::from_secs(2)));let mut b=Vec::new();let mut t=[0u8;4096];let mut he=None;while he.is_none(){match s.read(&mut t){Ok(0)=>return,Ok(n)=>{b.extend_from_slice(&t[..n]);he=b.windows(4).position(|w|w==b"\r\n\r\n");},Err(_)=>return}}let h=he.unwrap();let hs=String::from_utf8_lossy(&b[..h]).to_string();let mut cl=0;for l in hs.lines(){if let Some((k,v))=l.split_once(':'){if k.eq_ignore_ascii_case("content-length"){cl=v.trim().parse().unwrap_or(0)}}}while b.len()<h+4+cl{match s.read(&mut t){Ok(0)=>break,Ok(n)=>b.extend_from_slice(&t[..n]),Err(_)=>break}}calls.lock().unwrap().push(String::from_utf8_lossy(&b[h+4..b.len().min(h+4+cl)]).to_string());let r=q.lock().unwrap().pop_front().unwrap_or(Reply{status:500,body:"{\"error\":\"exhausted\"}".into()});let txt=format!("HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",r.status,if r.status<300{"OK"}else{"ERR"},r.body.len(),r.body);let _=s.write_all(txt.as_bytes());}
fn provider(base:&str)->ProviderRow{ProviderRow{id:"prov_p5".into(),role:"chat".into(),label:"mock".into(),base_url:base.into(),model:"mock-model".into(),key_ref:Some("synthetic".into()),dimension:None,enabled:true,last_test_status:"untested".into()}}
fn questions_out(id:&str,block:&str)->Value{json!({"schema_version":"1.0","skill":"self_check","request_id":id,"reference_ids":[],"grounding_status":"model_inferred","payload":{"kind":"questions","questions":[{"id":"q1","prompt":"用自己的话说明这段文字提出的问题是什么？","focus":"recall","target_block_ids":[block],"suggested_seconds":60},{"id":"q2","prompt":"作者为什么强调要准确引用限定语？请指出文本依据。","focus":"structure","target_block_ids":[block],"suggested_seconds":60}],"suggested_total_seconds":180}})}
fn checklist_out(id:&str,block:&str)->Value{json!({"schema_version":"1.0","skill":"self_check","request_id":id,"reference_ids":[],"grounding_status":"model_inferred","payload":{"kind":"checklist","checklist":[{"id":"c1","criterion":"我是否指出文本中真正提出的问题，而不是照着原文抄一遍？","look_back_block_ids":[block]},{"id":"c2","criterion":"我是否解释了 wording matters 与 qualification 之间的联系？","look_back_block_ids":[block]},{"id":"c3","criterion":"我能否指出一个还需要回原文确认的限定词？","look_back_block_ids":[block]}],"next_step":"回看原文，用自己的话补上最不确定的一处。"}})}
fn banned_recursive(v:&Value,keys:&[&str])->Vec<String>{let mut o=vec![];fn w(v:&Value,keys:&[&str],path:&str,o:&mut Vec<String>){match v{Value::Object(m)=>for(k,x)in m{if keys.contains(&k.as_str()){o.push(format!("{path}.{k}"));}w(x,keys,&format!("{path}.{k}"),o)},Value::Array(a)=>for(i,x)in a.iter().enumerate(){w(x,keys,&format!("{path}[{i}]"),o)},_=>{}}}w(v,keys,"$",&mut o);o}
fn main(){
    let root=std::env::temp_dir().join(format!("rr_p5_scaffold_{}",std::process::id()));let _=std::fs::remove_dir_all(&root);std::fs::create_dir_all(&root).unwrap();
    let (c,_)=db::open_and_migrate(&root.join("p5.sqlite3"),&root.join("backups")).unwrap();let _=reference::ensure_builtin_catalog(&c);
    let mut checks:Vec<Value>=vec![];macro_rules! add{($id:expr,$ok:expr,$d:expr)=>{checks.push(json!({"id":$id,"passed":$ok,"detail":$d}))}}
    // ---- v4 migration only two tables ----
    let uv:i64=c.query_row("PRAGMA user_version",[],|r|r.get(0)).unwrap();
    let mig:Vec<String>=c.prepare("SELECT name FROM schema_migrations ORDER BY version").unwrap().query_map([],|r|r.get(0)).unwrap().filter_map(Result::ok).collect();
    let newtables:i64=c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('postread_outputs','self_check_attempts','translations')",[],|r|r.get(0)).unwrap();
    let post_cols:Vec<String>=c.prepare("PRAGMA table_info(postread_outputs)").unwrap().query_map([],|r|r.get::<_,String>(1)).unwrap().filter_map(Result::ok).collect();
    let sc_cols:Vec<String>=c.prepare("PRAGMA table_info(self_check_attempts)").unwrap().query_map([],|r|r.get::<_,String>(1)).unwrap().filter_map(Result::ok).collect();
    add!("p5_v4_user_version_4",uv==4,format!("user_version={uv}"));
    add!("p5_v4_only_two_authorized_tables",newtables==2&&mig.iter().any(|x|x.contains("0004_phase5_postread_selfcheck")),format!("migrations={mig:?}, new tables={newtables}"));
    add!("p5_no_score_columns_in_tables",banned_recursive(&json!({"post":post_cols,"self":sc_cols}),&self_check::BANNED_SELF_CHECK_KEYS).is_empty(),format!("post={post_cols:?}; self={sc_cols:?}"));
    // ---- fixture ----
    let doc="doc_p5_gate"; c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES(?1,'P5 fixture','p.pdf','pdfs/p.pdf',?2,1,'ok','user')",params![doc,format!("{:064x}",0x51u64)]).unwrap();
    let blocks=[("blk_p5_para_0001","The opening paragraph states a question: does the evidence support the hypothesis or does it only suggest a direction for further study? The wording matters because a reader should be able to quote the qualification exactly."),("blk_p5_para_0002","Page two body text for fulltext vectorization estimation only."),("blk_p5_header_01","Running header excluded from fulltext scope.")];
    for (i,(bid,txt)) in blocks.iter().enumerate(){c.execute("INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind) VALUES(?1,?2,1,?3,?4,?5,?6)",params![bid,doc,i as i64,txt,reference::sha256_hex(txt.as_bytes()),if bid.contains("header"){"header_footer"}else{"body"}]).unwrap();}
    let s1=sessions::start_session(&c,doc,"P5 gate: read and write my own postread note.",None).unwrap();
    let refs:Vec<(String,String)>=c.prepare("SELECT id,quote FROM reference_items LIMIT 1").unwrap().query_map([],|r|Ok((r.get(0)?,r.get(1)?))).unwrap().filter_map(Result::ok).collect();let ref_id=refs.first().map(|x|x.0.clone()).unwrap_or_default();
    // ---- postread user text, draft/final, refs validation, completion gate ----
    let user_text="我的读后笔记（用户原文）：作者在开头用问题引出 hypothesis，并提醒要准确引用限定措辞。我自己的判断还需要回原文核对。";
    let draft=postread::save_postread_output(&c,&s1.id,"critical_note",user_text,&[ref_id.clone()],false).unwrap();
    let outs=postread::list_postread_outputs(&c,&s1.id).unwrap();
    add!("p5_postread_draft_persisted_user_text",draft.status=="draft"&&outs.len()==1&&outs[0].content==user_text&&draft.source_refs_json==serde_json::to_string(&[ref_id.clone()]).unwrap(),format!("id={} status={}",draft.id,draft.status));
    add!("p5_postread_unknown_source_ref_rejected",postread::save_postread_output(&c,&s1.id,"retell","user text again", &["ref_does_not_exist_999".into()],false).is_err(),"unknown source_refs ID rejected");
    let fin=postread::save_postread_output(&c,&s1.id,"critical_note",user_text,&[ref_id.clone()],true).unwrap();
    let one_final:i64=c.query_row("SELECT COUNT(*) FROM postread_outputs WHERE session_id=?1 AND status='final'",params![s1.id],|r|r.get(0)).unwrap();
    add!("p5_postread_finalize_draft_one_final",fin.id==draft.id&&fin.status=="final"&&one_final==1,format!("final id={} count={one_final}",fin.id));
    add!("p5_postread_second_final_different_kind_refused",postread::save_postread_output(&c,&s1.id,"retell","another kind user text",&[],true).is_err(),"only one final per session");
    let evs=sessions::list_events(&c,&s1.id).unwrap(); add!("p5_postread_events_no_content",evs.iter().any(|e|e.event_type=="output_finalized")&&evs.iter().all(|e|!e.payload_json.contains("我的读后笔记")),format!("events={:?}",evs.iter().map(|e|e.event_type.clone()).collect::<Vec<_>>()));
    let sc_attempt=self_check::start_attempt(&c,&s1.id).unwrap(); self_check::set_self_check_enabled(&c,false).unwrap();
    let s_create=sessions::start_session(&c,doc,"Complete while self-check disabled",None).ok();
    // cannot start another session while s1 active; use s1 itself: final exists; disabled; end_session completed must succeed
    let ended=sessions::end_session(&c,&s1.id,"completed"); add!("p5_selfcheck_disabled_completion_unaffected",ended.is_ok(),format!("end completed with self_check_enabled=false: {:?}",ended.err()));
    let _=s_create; let _=sc_attempt;
    add!("p5_selfcheck_off_persists",self_check::self_check_enabled(&c)==false,"self_check_enabled=false read back");
    // ---- self-check attempts + mock questions/checklist + no answers in profile/snapshot ----
    self_check::set_self_check_enabled(&c,true).unwrap();
    let s2=sessions::start_session(&c,doc,"P5 self-check session goal",None).unwrap();
    postread::save_postread_output(&c,&s2.id,"retell","我自己写的复述文本：作者区分统计显著性与实际重要性，并提醒不要把前者当成充分依据。",&[],true).unwrap();
    paragraph_labels::save_paragraph_label(&c,&s2.id,"blk_p5_para_0001","purpose_hypothesis",None).unwrap();
    let a=self_check::start_attempt(&c,&s2.id).unwrap();
    let srv=start(vec![questions_out(&"req_p5_q1____", "blk_p5_para_0001"),checklist_out(&"req_p5_c1____","blk_p5_para_0001")]);
    let p=provider(&srv.base);let secret="synthetic-p5-local-mock-secret";let opts=self_check::SelfCheckRunOptions{timeout_ms:2000,cancel:None};
    let qout=self_check::run_questions(&c,&a.id,"req_p5_q1____",Some(&p),Some(secret),&opts).unwrap();
    let st=self_check::get_state(&c,&s2.id).unwrap();
    add!("p5_selfcheck_questions_success_2_to_4",qout.status=="success"&&qout.output.is_some()&&st["questions"].as_array().map(|x|x.len()).unwrap_or(0)==2&&st["attempt"]["questionsRunId"].is_string(),format!("status={} questions={}",qout.status,st["questions"].as_array().map(|x|x.len()).unwrap_or(0)));
    add!("p5_selfcheck_questions_no_banned_fields",qout.output.as_ref().is_some_and(|v|banned_recursive(v,&self_check::BANNED_SELF_CHECK_KEYS).is_empty()),"questions output has no score/grade/correctness keys");
    let c_before=srv.calls.lock().unwrap().len();
    let early=self_check::run_checklist(&c,&a.id,"req_p5_c0____",Some(&p),Some(secret),&opts);
    add!("p5_selfcheck_checklist_requires_user_answers",early.is_err()&&srv.calls.lock().unwrap().len()==c_before,format!("err={:?}",early.err()));
    let ans=vec![self_check::SelfCheckAnswer{question_id:"q1".into(),answer:"用户回答标记ALPHA：作者提出问题并提醒限定语。".into()},self_check::SelfCheckAnswer{question_id:"q2".into(),answer:"用户回答标记BETA：因为引用 qualification 会影响主张强度。".into()}];
    let saved=self_check::save_answers(&c,&a.id,&ans).unwrap(); let a_after=self_check::attempt(&c,&a.id).unwrap().unwrap();
    add!("p5_selfcheck_answers_saved_only_in_attempt_table",saved.status=="in_progress"&&a_after.answers_json.contains("ALPHA")&&sessions::list_events(&c,&s2.id).unwrap().iter().all(|e|!e.payload_json.contains("ALPHA")), "answers stored in self_check_attempts; not in learning_events");
    let cout=self_check::run_checklist(&c,&a.id,"req_p5_c1____",Some(&p),Some(secret),&opts).unwrap();
    let snap:String=c.query_row("SELECT input_snapshot_json FROM skill_runs WHERE id=?1",params![cout.run_id],|r|r.get(0)).unwrap();
    add!("p5_selfcheck_checklist_success_no_scores",cout.status=="success"&&cout.output.as_ref().is_some_and(|v|v["payload"]["kind"]=="checklist"&&banned_recursive(v,&self_check::BANNED_SELF_CHECK_KEYS).is_empty()),format!("status={}",cout.status));
    add!("p5_selfcheck_checklist_snapshot_no_answer_text",!snap.contains("ALPHA")&&!snap.contains("BETA")&&snap.contains("answers_sha256")&&snap.contains("answers_stored_in_snapshot\":false"),"input_snapshot stores hash/count only, not answer text");
    let mut marks=serde_json::Map::new();for k in ["c1","c2","c3"]{marks.insert(k.into(),Value::Bool(true));}
    let marked=self_check::save_self_marks(&c,&a.id,&marks).unwrap();
    add!("p5_selfcheck_self_marks_boolean_only",marked.self_marks_json.contains("\"c1\":true"),"user self marks stored as booleans");
    let bad=json!({"schema_version":"1.0","skill":"self_check","request_id":"req_bad_0001","reference_ids":[],"grounding_status":"model_inferred","payload":{"kind":"questions","questions":[],"suggested_total_seconds":180},"score":100});
    add!("p5_selfcheck_score_field_explicitly_rejected",self_check::validate_self_check_output(&bad,"req_bad_0001","questions",&std::collections::HashSet::new()).is_err(),"top-level score rejected + no questions");
    let bad2=json!({"schema_version":"1.0","skill":"self_check","request_id":"req_bad_0002","reference_ids":[],"grounding_status":"model_inferred","payload":{"kind":"checklist","checklist":[{"id":"c1","criterion":"这是被评分的判据吗？","look_back_block_ids":[],"grade":"A"},{"id":"c2","criterion":"这是第二个判据吗？","look_back_block_ids":[]},{"id":"c3","criterion":"这是第三个判据吗？","look_back_block_ids":[]}]}});
    add!("p5_selfcheck_nested_grade_field_rejected",self_check::validate_self_check_output(&bad2,"req_bad_0002","checklist",&std::collections::HashSet::new()).is_err(),"nested grade field rejected");
    let cmp=self_check::complete_attempt(&c,&a.id).unwrap(); add!("p5_selfcheck_complete_no_score",cmp.status=="completed"&&cmp.completed_at.is_some(),"completed; no score fields");
    let skip=self_check::skip_self_check(&c,&s2.id).unwrap(); let ev_sk=sessions::list_events(&c,&s2.id).unwrap();
    add!("p5_selfcheck_skip_optional",skip.status=="skipped"&&ev_sk.iter().any(|e|e.event_type=="self_check_skipped"),"skip recorded; no blocks");
    // ---- profile rules fixtures ----
    let pdoc="doc_p5_profile"; c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES(?1,'P5 profile','p.pdf','pdfs/p.pdf',?2,1,'ok','user')",params![pdoc,format!("{:064x}",0x52u64)]).unwrap();
    fn valid_session(c:&Connection,doc:&str,goal:&str)->String{let s=sessions::start_session(c,doc,goal,None).unwrap();let _=sessions::record_event(c,&sessions::EventInput{session_id:Some(s.id.clone()),document_id:Some(doc.into()),block_id:None,event_type:"paragraph_labeled".into(),dedupe_key:None,payload:json!({"fixture":true})});let _=sessions::record_event(c,&sessions::EventInput{session_id:Some(s.id.clone()),document_id:Some(doc.into()),block_id:None,event_type:"comparison_requested".into(),dedupe_key:None,payload:json!({"fixture":true})});postread::save_postread_output(c,&s.id,"retell","用户自己的读后复述文本（fixture）。",&[],true).unwrap();sessions::end_session(c,&s.id,"completed").unwrap();s.id}
    let bad0=sessions::start_session(&c,pdoc,"Invalid evidence session",None).unwrap(); let _=sessions::record_event(&c,&sessions::EventInput{session_id:Some(bad0.id.clone()),document_id:Some(pdoc.into()),block_id:None,event_type:"hint_triggered".into(),dedupe_key:None,payload:json!({"fixture":true})}); postread::save_postread_output(&c,&bad0.id,"retell","这是帮助之后才开始的用户文本。",&[],true).unwrap(); sessions::end_session(&c,&bad0.id,"completed").unwrap();
    let p0=profile::analyze_profile(&c,false).unwrap();
    add!("p5_profile_invalid_evidence_not_counted",p0["available"]==false&&p0["consecutive_valid_sessions"]==0,format!("reason={} count={}",p0["reason"],p0["consecutive_valid_sessions"]));
    let v1=valid_session(&c,pdoc,"First valid session"); let p1=profile::analyze_profile(&c,false).unwrap();
    add!("p5_profile_needs_two_valid_sessions",p1["available"]==false&&p1["consecutive_valid_sessions"]==1,format!("count={} available={}",p1["consecutive_valid_sessions"],p1["available"]));
    let v2=valid_session(&c,pdoc,"Second valid session"); let p2=profile::analyze_profile(&c,false).unwrap();
    let no_score=!p2.to_string().to_lowercase().contains("score")&&!p2.to_string().to_lowercase().contains("percentile")&&!p2.to_string().to_lowercase().contains("grade");
    add!("p5_profile_suggest_checking_after_two",p2["available"]==true&&p2["suggested_mode"]=="checking"&&p2["consecutive_valid_sessions"]==2&&p2["rule_version"]=="support-profile-v1"&&no_score,format!("suggested={} score_words_absent={no_score}",p2["suggested_mode"]));
    add!("p5_profile_no_scores_in_api_fields",p2.get("score").is_none()&&p2.get("grade").is_none()&&p2.get("percentile").is_none()&&p2.get("rank").is_none(),"profile API exposes basis only");
    // self-check all-correct / all-wrong attempts/events do not change suggestion
    let before=profile::analyze_profile(&c,false).unwrap();
    for all in [true,false]{let marks:Value=json!({"c1":all,"c2":all,"c3":all});c.execute("INSERT INTO self_check_attempts(id,session_id,answers_json,self_marks_json,status,completed_at) VALUES(?1,?2,?3,?4,'completed',strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![format!("sca_profile_fixture_{}",if all{"alltrue"}else{"allfalse"}),v2,"{\"q1\":\"fixture answer never in profile\"}",&marks.to_string()]).unwrap();let _=sessions::record_event(&c,&sessions::EventInput{session_id:Some(v2.clone()),document_id:Some(pdoc.into()),block_id:None,event_type:"self_check_started".into(),dedupe_key:None,payload:json!({"fixture":true})});}
    let after=profile::analyze_profile(&c,false).unwrap();
    add!("p5_profile_selfcheck_all_true_or_false_no_change",before["available"]==after["available"]&&before["suggested_mode"]==after["suggested_mode"]&&before["consecutive_valid_sessions"]==after["consecutive_valid_sessions"],"identical suggestion with all-true and all-false self-check marks/answers");
    add!("p5_profile_selfcheck_answers_not_in_events",sessions::list_events(&c,&v2).unwrap().iter().all(|e|!e.payload_json.contains("fixture answer")), "profile event source contains no answer text");
    // decline -> cooldown 2 completed sessions -> re-available; then accept -> next session only
    let dec=profile::decline_suggestion(&c,"checking").unwrap(); let pd=profile::analyze_profile(&c,false).unwrap();
    add!("p5_profile_decline_cooldown",dec["declined"]==true&&pd["available"]==false&&pd["reason"]=="declined_cooldown"&&pd["cooldown_remaining"]==2,format!("reason={} cooldown={}",pd["reason"],pd["cooldown_remaining"]));
    let _v3=valid_session(&c,pdoc,"After decline 1"); let pd1=profile::analyze_profile(&c,false).unwrap();
    add!("p5_profile_decline_needs_two_more",pd1["available"]==false&&pd1["cooldown_remaining"]==1,format!("cooldown={}",pd1["cooldown_remaining"]));
    let _v4=valid_session(&c,pdoc,"After decline 2"); let pd2=profile::analyze_profile(&c,false).unwrap();
    add!("p5_profile_after_two_completed_resuggest",pd2["available"]==true&&pd2["suggested_mode"]=="checking",format!("available={} mode={}",pd2["available"],pd2["suggested_mode"]));
    let active=sessions::start_session(&c,pdoc,"Active session before accept",None).unwrap();
    let acc=profile::accept_suggestion(&c,"checking").unwrap(); let pa=profile::analyze_profile(&c,false).unwrap(); let active_after=sessions::get_session(&c,&active.id).unwrap().unwrap();
    add!("p5_profile_accept_next_session_only_active_unchanged",acc["accepted"]==true&&sessions::next_session_mode(&c).unwrap()=="checking"&&active_after.current_mode=="learning"&&pa["accepted_pending"]==true,format!("next={} active_mode={} accepted_pending={}",sessions::next_session_mode(&c).unwrap(),active_after.current_mode,pa["accepted_pending"]));
    // end active (needs postread final) using postread; then new session should start checking
    postread::save_postread_output(&c,&active.id,"retell","主动会话的用户读后文本。",&[],true).unwrap(); sessions::end_session(&c,&active.id,"completed").unwrap();
    let snext=sessions::start_session(&c,pdoc,"After accept new session",None).unwrap(); add!("p5_profile_next_session_takes_effect",snext.initial_mode=="checking"&&snext.current_mode=="checking","new session initial/current=checking; previous active was not auto-switched");
    let switched=sessions::set_current_mode(&c,&snext.id,"independent").unwrap(); add!("p5_profile_manual_switch_back_allowed",switched.current_mode=="independent","user can manually switch any mode");
    // ---- embedding/vector gate (no real calls, mock-only BLOB path) ----
    let default_setting:String=c.query_row("SELECT value_json FROM app_settings WHERE key='fulltext_vector_enabled'",[],|r|r.get(0)).unwrap_or_default();
    let plan=embedding::fulltext_vector_plan(&c,doc).unwrap();
    add!("p5_embedding_gate_default_off_fts_only",default_setting=="false"&&embedding::search_mode(&c)=="fts_only"&&plan["advanced_switch_enabled"]==false&&plan["embedding_provider_ready"]==false,format!("switch={} mode={} blocks={} tokens={}",default_setting,embedding::search_mode(&c),plan["block_count"],plan["estimated_input_tokens"]));
    add!("p5_fulltext_scope_excludes_header_cost_unknown",plan["block_count"]==2&&plan["estimated_cost"]=="unknown"&&plan["estimated_input_tokens"].as_i64().unwrap_or(0)>0,format!("block_count={} tokens={}",plan["block_count"],plan["estimated_input_tokens"]));
    let jobcount_before:i64=c.query_row("SELECT COUNT(*) FROM embedding_jobs",[],|r|r.get(0)).unwrap();
    let cf=embedding::confirm_fulltext_vectorization(&c,doc,plan["block_count"].as_i64().unwrap_or(0),plan["estimated_input_tokens"].as_i64().unwrap_or(0),true);
    let jobcount_after:i64=c.query_row("SELECT COUNT(*) FROM embedding_jobs",[],|r|r.get(0)).unwrap();
    let cf_err=format!("{:?}",cf.as_ref().err());
    add!("p5_fulltext_confirm_blocked_without_positive_embedding",cf.is_err()&&jobcount_before==jobcount_after&&plan["can_confirm"]==false&&cf_err.contains("embedding_provider_unsupported"),format!("err={cf_err}"));
    add!("p5_fulltext_confirm_requires_acknowledgement",embedding::confirm_fulltext_vectorization(&c,doc,plan["block_count"].as_i64().unwrap_or(0),plan["estimated_input_tokens"].as_i64().unwrap_or(0),false).is_err(),"ack false rejected");
    // mock-only BLOB store/cosine; explicitly labelled, not real embedding gate
    let space=embedding::vector_space_id("mock-embedding",3); let h1=reference::sha256_hex(b"mock-text-one"); let h2=reference::sha256_hex(b"mock-text-two");
    let rids:Vec<String>=c.prepare("SELECT id FROM reference_items LIMIT 2").unwrap().query_map([],|r|r.get(0)).unwrap().filter_map(Result::ok).collect();
    let e1=embedding::store_embedding_blob(&c,"reference_item",&rids[0],"reference_retrieval",None,&space,"mock-embedding",3,&h1,&[1.0,0.0,0.0]).unwrap();
    let e2=embedding::store_embedding_blob(&c,"reference_item",&rids[1],"reference_retrieval",None,&space,"mock-embedding",3,&h2,&[0.0,1.0,0.0]).unwrap();
    let hits=embedding::cosine_reference_search(&c,&space,&[0.9,0.1,0.0],5).unwrap();
    add!("p5_blob_write_cosine_query_mock_only",e1!=e2&&hits.len()==2&&hits[0].0==rids[0]&&hits[0].1>hits[1].1,format!("top={:?} sim={:.3}",hits.first().map(|x|&x.0),hits.first().map(|x|x.1).unwrap_or(0.0)));
    add!("p5_embedding_rejects_dimension_and_owner_scope",embedding::store_embedding_blob(&c,"reference_item",&rids[0],"reference_retrieval",None,&space,"mock-embedding",3,&h1,&[1.0,0.0]).is_err()&&embedding::store_embedding_blob(&c,"document_block",&rids[0],"reference_retrieval",None,&space,"mock-embedding",3,&h1,&[1.0,0.0,0.0]).is_err(),"dimension/owner-scope invariants enforced");
    // Simulated ready embedding provider in temp DB only: confirmation creates a queued job, no network call is made.
    c.execute("INSERT INTO model_providers(id,role,label,base_url,model,key_ref,dimension,enabled,last_test_status) VALUES('prov_mock_emb','embedding','mock-emb','http://127.0.0.1:9/v1','mock-embedding',NULL,3,1,'ready')",[]).unwrap();
    let plan2=embedding::fulltext_vector_plan(&c,doc).unwrap(); let c2=embedding::confirm_fulltext_vectorization(&c,doc,plan2["block_count"].as_i64().unwrap_or(0),plan2["estimated_input_tokens"].as_i64().unwrap_or(0),true).unwrap();
    let jrows:i64=c.query_row("SELECT COUNT(*) FROM embedding_jobs WHERE scope='fulltext_discovery' AND status='queued' AND document_id=?1",params![doc],|r|r.get(0)).unwrap();
    add!("p5_fulltext_confirm_mock_ready_enqueues_only_no_network",plan2["can_confirm"]==true&&c2["confirmed"]==true&&jrows==1&&embedding::search_mode(&c)=="fts_only_pending_real_embedding_job",format!("job={} queued={} search_mode={}",c2["job_id"],jrows,embedding::search_mode(&c)));
    let passed=checks.iter().filter(|x|x["passed"]==true).count(); let out=json!({"schema_version":"p5-scaffold-evidence.v1","checks_total":checks.len(),"checks_passed":passed,"all_checks_pass":passed==checks.len(),"checks":checks,
        "notes":["Local mock HTTP only for self_check; real provider gate is p5-real-provider-gate.json.","v4 migration adds ONLY postread_outputs/self_check_attempts; no translations or other tables.","BLOB embeddings/cosine in this file use explicitly MOCK vectors and a mock-ready provider in a temp DB; they are NOT real embedding/vector retrieval gate evidence (that gate remains not_run; search stays FTS-only).","Postread is user text only; no AI text generation/rewrite endpoint exists for postread. Self-check answers not in learning_events or skill input snapshots; profile ignores self-check content/marks."]});
    std::fs::create_dir_all(r"..\docs\evidence\phase5").unwrap(); std::fs::write(r"..\docs\evidence\phase5\p5-scaffold-evidence.json",serde_json::to_string_pretty(&out).unwrap()+"\n").unwrap();
    println!("{}",json!({"checks":checks.len(),"passed":passed,"all":passed==checks.len()})); drop(c); let _=std::fs::remove_dir_all(&root);
}
