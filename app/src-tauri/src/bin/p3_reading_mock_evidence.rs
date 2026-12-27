//! P3 offline/local-mock evidence for reading_parse: schema+business negative tests,
//! one-repair behavior, no-ref model_inferred, paragraph comparison gating, no retry.
use research_reader_lib::credentials::{ProviderConfig, ProviderRow};
use research_reader_lib::reading::{self, ReadingExpected, ReadingParseRequest, ReadingRunOptions};
use research_reader_lib::reference::{self, QueryFilters, RetrievalRequest};
use research_reader_lib::{credentials, db, skills};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone)] struct Reply { status: u16, body: String, delay_ms: u64 }
#[derive(Clone, serde::Serialize)] struct Call { method: String, path: String, body: String }
struct Server { base: String, calls: Arc<Mutex<Vec<Call>>> }
fn start(script: Vec<Reply>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap(); let addr = listener.local_addr().unwrap();
    let calls = Arc::new(Mutex::new(vec![])); let c2 = calls.clone(); let q = Arc::new(Mutex::new(VecDeque::from(script)));
    std::thread::spawn(move || for stream in listener.incoming() { if let Ok(mut s) = stream { let calls=c2.clone(); let q=q.clone(); std::thread::spawn(move || handle(&mut s,&calls,&q)); } });
    Server { base: format!("http://{addr}"), calls }
}
fn handle(s: &mut TcpStream, calls: &Arc<Mutex<Vec<Call>>>, q: &Arc<Mutex<VecDeque<Reply>>>) {
    let _=s.set_read_timeout(Some(Duration::from_secs(2))); let mut buf=Vec::new(); let mut tmp=[0u8;4096]; let mut he=None;
    while he.is_none() { match s.read(&mut tmp) { Ok(0)=>return, Ok(n)=>{buf.extend_from_slice(&tmp[..n]); he=buf.windows(4).position(|w|w==b"\r\n\r\n");}, Err(_)=>return } }
    let h=he.unwrap(); let hs=String::from_utf8_lossy(&buf[..h]).to_string(); let mut cl=0usize;
    for l in hs.lines(){ if let Some((k,v))=l.split_once(':'){ if k.eq_ignore_ascii_case("content-length"){ cl=v.trim().parse().unwrap_or(0);}}}
    while buf.len()<h+4+cl { match s.read(&mut tmp){Ok(0)=>break,Ok(n)=>buf.extend_from_slice(&tmp[..n]),Err(_)=>break} }
    let body=String::from_utf8_lossy(&buf[h+4..buf.len().min(h+4+cl)]).to_string(); let first=hs.lines().next().unwrap_or(""); let mut it=first.split_whitespace();
    calls.lock().unwrap().push(Call{method:it.next().unwrap_or("").into(),path:it.next().unwrap_or("").into(),body});
    let r=q.lock().unwrap().pop_front().unwrap_or(Reply{status:500,body:"{\"error\":\"exhausted\"}".into(),delay_ms:0});
    if r.delay_ms>0 {std::thread::sleep(Duration::from_millis(r.delay_ms));}
    let ok=if r.status<300 {"OK"} else {"ERR"}; let txt=format!("HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",r.status,ok,r.body.len(),r.body); let _=s.write_all(txt.as_bytes());
}
fn ok_reply(content:&Value)->Reply{Reply{status:200,body:json!({"id":"mock-p3","choices":[{"message":{"content":content.to_string()}}],"usage":{"prompt_tokens":111,"completion_tokens":77}}).to_string(),delay_ms:0}}
fn err_reply(status:u16,msg:&str)->Reply{Reply{status,body:json!({"error":{"message":msg}}).to_string(),delay_ms:0}}
fn provider(base:&str)->ProviderRow{ProviderRow{id:"prov_chat".into(),role:"chat".into(),label:"mock".into(),base_url:base.into(),model:"mock-model".into(),key_ref:Some("synthetic".into()),dimension:None,enabled:true,last_test_status:"untested".into()}}
fn req(id:&str,kind:&str,sel:&str,layers:Vec<&str>)->ReadingParseRequest{ReadingParseRequest{request_id:id.into(),kind:kind.into(),selection_text:Some(sel.into()),highlight_id:None,block_id:None,user_label:None,requested_layers:layers.into_iter().map(str::to_string).collect(),neighbor_context:None,document_id:None,session_id:None,retrieval_query:None,filters:None,label_revision:None,argument_hint:None,postread_feedback:None}}
fn supp(refs:&[&str],quote:&str)->Value{json!({"basis":"reference","reference_ids":refs,"evidence":refs.iter().map(|r| json!({"reference_id":r,"quote":quote})).collect::<Vec<_>>()})}
fn inferred()->Value{json!({"basis":"model_inferred","reference_ids":[],"evidence":[]})}
fn hint_out(id:&str,text:&str,sup:Value)->Value{json!({"schema_version":"1.0","skill":"reading_parse","request_id":id,"reference_ids":if sup["basis"]=="reference" {sup["reference_ids"].clone()} else {json!([])},
    "grounding_status":if sup["basis"]=="reference" {"grounded"} else {"model_inferred"},
    "payload":{"kind":"hint","hint":{"text":text,"focus":"rhetorical_move","next_action":"先用自己的话猜一下这个连接词在句中的作用。","support":sup}}})}
fn layers_out(id:&str, sup:Value, include:&[&str])->Value {
    let mut layers=serde_json::Map::new();
    if include.contains(&"difficult_words") { layers.insert("difficult_words".into(), json!([{"term":"significance","surface_form":"significance","context_meaning_zh":"统计显著性：数据在某种假设下显得不寻常的程度，不等同于实际重要性。","why_hard":"容易与 practical importance 混淆，且抽象名词密度高。","evidence_quote":"Statistical significance does not by itself establish practical importance.","support":sup}])); }
    if include.contains(&"further_explanation") { layers.insert("further_explanation".into(), json!({"focus":"统计显著性不等于实际重要性","plain_explanation":"这句话把两种评价分开：统计上的显著只说明结果不易由抽样波动解释；实际重要性要看效应大小和应用后果。因此作者提醒不要把显著性直接当作有意义的证明。","logical_steps":["先指出统计显著性的证据作用。","再用 does not by itself establish 限定其不能单独推出实际重要性。","隐含提醒：需要同时评估效应量和现实意义。"],"what_to_notice":["by itself 是限定语，不是可有可无的副词。","practical importance 是评价维度，不是统计量。"],"limit_notes":["这里只解释该句，不扩展到全文结论。"],"question_to_user":"如果 p 值很小但效应量也很小，这句话会怎样判断？","support":sup})); }
    if include.contains(&"structure") { layers.insert("structure".into(), json!({"sentence_roles":[{"span":"Statistical significance does not by itself establish practical importance.","role":"claim","comment":"主句用否定限定建立对比。"}],"connection_moves":[{"from_span":"Statistical significance","to_span":"practical importance","move":"contrast","comment":"把统计维度与实际维度并置对照。"}],"rhetorical_function":"提醒读者区分统计显著性与实际重要性，避免把前者当成后者的充分依据。","reading_question":"这句话在限定哪两种概念之间的推论？","support":sup})); }
    json!({"schema_version":"1.0","skill":"reading_parse","request_id":id,"reference_ids":if sup["basis"]=="reference" {sup["reference_ids"].clone()} else {json!([])},
        "grounding_status":if sup["basis"]=="reference" {"grounded"} else {"model_inferred"},
        "payload":{"kind":"layers","requested_layers":include,"layers":layers}})
}
fn paragraph_out(id:&str,block:&str,label:&str)->Value{json!({"schema_version":"1.0","skill":"reading_parse","request_id":id,"reference_ids":[],
    "grounding_status":"model_inferred","payload":{"kind":"paragraph_comparison","block_id":block,"user_label":label,"comparison":"consistent",
        "evidence_quotes":["describes the study method"],"explanation":"所选标签 method 与这段说明研究方法的文字一致；这里只作对照，不改写用户标签。",
        "alternative_labels":[],"follow_up_question":"你依据的是哪一句原文？","support":inferred()}})}

fn main() {
    let root=std::env::temp_dir().join(format!("rr_p3_mock_{}",std::process::id())); let _=std::fs::remove_dir_all(&root); std::fs::create_dir_all(&root).unwrap();
    let (c,_)=db::open_and_migrate(&root.join("t.sqlite3"),&root.join("backups")).unwrap(); reference::ensure_builtin_catalog(&c).unwrap();
    c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES('doc_p3','P3 mock','p.pdf','pdfs/p.pdf',?1,1,'ok','user')", rusqlite::params![format!("{:064x}",0x31u64)]).unwrap();
    let block_id="blk_p3_fixture_0001"; let block_text="This paragraph describes the study method and the sample.";
    c.execute("INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind) VALUES(?1,'doc_p3',1,0,?2,?3,'body')", rusqlite::params![block_id,block_text,reference::sha256_hex(block_text.as_bytes())]).unwrap();
    let mut checks: Vec<Value>=vec![]; let mut add=|id:&str,ok:bool,detail:&str|checks.push(json!({"id":id,"passed":ok,"detail":detail}));
    let secret="synthetic-p3-local-mock-secret";
    // Resolve candidate facts for our grounded selections.
    let hsel="However signals a contrast or qualification.";
    let href="ref_builtin_signal_contrast_01";
    let h_ret=reference::retrieve(&c,&RetrievalRequest{request_id:"pre_hint".into(),query:hsel.into(),filters:QueryFilters::default(),prompt_version:reading::READING_PROMPT_VERSION.into(),limit:8}).unwrap();
    let h_allowed=h_ret.allowed_reference_ids.clone();
    let h_candidate_quote=h_ret.candidates.iter().find(|x|x.reference_id==href).map(|x|x.quote.clone()).unwrap_or_default();
    add("p3_hint_candidate_expected_present", h_allowed.iter().any(|x|x==href) && !h_candidate_quote.is_empty(), &format!("allowed={h_allowed:?}"));
    let lsel="Statistical significance does not by itself establish practical importance.";
    let lref="ref_builtin_stat_significance_04";
    let l_ret=reference::retrieve(&c,&RetrievalRequest{request_id:"pre_layers".into(),query:lsel.into(),filters:QueryFilters::default(),prompt_version:reading::READING_PROMPT_VERSION.into(),limit:8}).unwrap();
    add("p3_layers_candidate_expected_present", l_ret.allowed_reference_ids.iter().any(|x|x==lref), &format!("allowed={:?}",l_ret.allowed_reference_ids));
    let nsel="The authors report a modest improvement in the treatment arm.";
    let n_ret=reference::retrieve(&c,&RetrievalRequest{request_id:"pre_noref".into(),query:nsel.into(),filters:QueryFilters::default(),prompt_version:reading::READING_PROMPT_VERSION.into(),limit:8}).unwrap();
    add("p3_noref_has_no_candidates", n_ret.candidates.is_empty(), &format!("candidates={}",n_ret.candidates.len()));

    // 1) grounded hint first try
    let rq=req("req_p3_hint_01","hint",hsel,vec![]); let srv=start(vec![ok_reply(&hint_out("req_p3_hint_01","提示：留意 However 引出的转折或限定。",supp(&[href],&h_candidate_quote)))]);
    let mut p=provider(&srv.base); let o=reading::run_reading_parse(&c,&rq,Some(&p),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    add("p3_hint_grounded_success", o.status=="success"&&o.attempt_count==1&&o.result.as_ref().is_some_and(|r|r.grounding_status=="grounded"&&r.reference_ids==vec![href]), &format!("status={} attempt={} result={:?}",o.status,o.attempt_count,o.result.as_ref().map(|r|&r.grounding_status)));
    // 2) model_inferred hint with empty candidates
    let rq2=req("req_p3_noref_01","hint",nsel,vec![]); let srv2=start(vec![ok_reply(&hint_out("req_p3_noref_01","提示：先看作者怎样限定这项改善的适用范围。",inferred()))]);
    let mut p2=provider(&srv2.base); let o2=reading::run_reading_parse(&c,&rq2,Some(&p2),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    add("p3_hint_model_inferred", o2.status=="success"&&o2.result.as_ref().is_some_and(|r|r.grounding_status=="model_inferred"&&r.reference_ids.is_empty())&&o2.attempt_count==1, &format!("status={} cand_empty={}",o2.status,n_ret.candidates.is_empty()));
    // 3) layers all three grounded (structure parse)
    let rq3=req("req_p3_layers_01","layers",lsel,vec!["difficult_words","further_explanation","structure"]);
    let srv3=start(vec![ok_reply(&layers_out("req_p3_layers_01",supp(&[lref],lsel),&["difficult_words","further_explanation","structure"]))]);
    let mut p3=provider(&srv3.base); let o3=reading::run_reading_parse(&c,&rq3,Some(&p3),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    add("p3_layers_all_three_structured_success", o3.status=="success"&&o3.result.as_ref().is_some_and(|r|r.grounding_status=="grounded"&&r.output["payload"]["layers"].as_object().is_some_and(|m|m.len()==3)), &format!("status={} detail={:?}",o3.status,o3.validation_errors));
    // 4) only requested layer: extra layer rejected then repaired
    let rq4=req("req_p3_layer_only_01","layers",lsel,vec!["difficult_words"]);
    let srv4=start(vec![ok_reply(&layers_out("req_p3_layer_only_01",supp(&[lref],lsel),&["difficult_words","further_explanation","structure"])), ok_reply(&layers_out("req_p3_layer_only_01",supp(&[lref],lsel),&["difficult_words"]))]);
    let mut p4=provider(&srv4.base); let o4=reading::run_reading_parse(&c,&rq4,Some(&p4),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    add("p3_layers_only_requested_one_repair", o4.status=="success"&&o4.attempt_count==2&&o4.result.as_ref().is_some_and(|r|r.output["payload"]["layers"].as_object().is_some_and(|m|m.len()==1)), &format!("status={} attempts={} calls={}",o4.status,o4.attempt_count,srv4.calls.lock().unwrap().len()));
    // 5) unknown reference -> repair success; same candidate hash on both calls
    let rq5=req("req_p3_unknown_ref_01","hint",hsel,vec![]);
    let bad5=hint_out("req_p3_unknown_ref_01","提示：注意转折信号。",supp(&["ref_evil_0001"],"However signals a contrast or qualification."));
    let srv5=start(vec![ok_reply(&bad5),ok_reply(&hint_out("req_p3_unknown_ref_01","提示：留意 However 引出的转折或限定。",supp(&[href],&h_candidate_quote)))]);
    let mut p5=provider(&srv5.base); let o5=reading::run_reading_parse(&c,&rq5,Some(&p5),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    let c5=srv5.calls.lock().unwrap().clone(); let same5=c5.len()==2&&c5.iter().all(|x|x.body.contains(&o5.candidate_set_hash));
    add("p3_unknown_reference_rejected_then_repair", o5.status=="success"&&o5.attempt_count==2&&same5, &format!("status={} attempts={} calls={} samehash={same5}",o5.status,o5.attempt_count,c5.len()));
    // 6) evidence mismatch -> repair success
    let rq6=req("req_p3_evidence_bad_01","hint",hsel,vec![]);
    let bad6=hint_out("req_p3_evidence_bad_01","提示：注意转折信号。",supp(&[href],"This quote is not from the candidate."));
    let srv6=start(vec![ok_reply(&bad6),ok_reply(&hint_out("req_p3_evidence_bad_01","提示：留意 However 引出的转折或限定。",supp(&[href],&h_candidate_quote)))]);
    let mut p6=provider(&srv6.base); let o6=reading::run_reading_parse(&c,&rq6,Some(&p6),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    add("p3_evidence_mismatch_repair", o6.status=="success"&&o6.attempt_count==2, &format!("status={} attempts={}",o6.status,o6.attempt_count));
    // 7) twice invalid -> terminal validation_failed, attempt 2, no third call, no output
    let rq7=req("req_p3_twice_bad_01","hint",hsel,vec![]);
    let srv7=start(vec![ok_reply(&bad6),ok_reply(&bad6),ok_reply(&hint_out("req_p3_twice_bad_01","提示：好用。",supp(&[href],&h_candidate_quote)))]);
    let mut p7=provider(&srv7.base); let o7=reading::run_reading_parse(&c,&rq7,Some(&p7),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    let n7=srv7.calls.lock().unwrap().len(); let row7: Option<String> = c.query_row("SELECT output_json FROM skill_runs WHERE id=?1",rusqlite::params![o7.run_id],|r|r.get(0)).ok();
    add("p3_twice_invalid_terminal_no_output", o7.status=="validation_failed"&&o7.attempt_count==2&&n7==2&&o7.result.is_none()&&row7.is_none(), &format!("status={} attempts={} calls={} output_null={}",o7.status,o7.attempt_count,n7,row7.is_none()));
    // 8) transport 500 -> provider_error, no retry
    let rq8=req("req_p3_transport_01","hint",hsel,vec![]);
    let srv8=start(vec![err_reply(500,"boom"),ok_reply(&hint_out("req_p3_transport_01","提示：x",supp(&[href],&h_candidate_quote)))]);
    let mut p8=provider(&srv8.base); let o8=reading::run_reading_parse(&c,&rq8,Some(&p8),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    let n8=srv8.calls.lock().unwrap().len(); add("p3_transport_no_retry", o8.status=="provider_error"&&o8.attempt_count==1&&n8==1, &format!("status={} attempts={} calls={}",o8.status,o8.attempt_count,n8));
    // 9) cancel during delayed mock -> cancelled, no retry
    let rq9=req("req_p3_cancel_01","hint",hsel,vec![]);
    let srv9=start(vec![Reply{status:200,body:json!({"choices":[{"message":{"content":hint_out("req_p3_cancel_01","提示：x",supp(&[href],&h_candidate_quote)).to_string()}}]}).to_string(),delay_ms:700}]);
    let mut p9=provider(&srv9.base); let cancel=Arc::new(AtomicBool::new(false)); let c2=cancel.clone(); std::thread::spawn(move||{std::thread::sleep(Duration::from_millis(80)); c2.store(true,Ordering::Relaxed);});
    let t9=Instant::now(); let o9=reading::run_reading_parse(&c,&rq9,Some(&p9),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:Some(cancel)}).unwrap();
    add("p3_cancel_no_retry", o9.status=="cancelled"&&o9.attempt_count==1&&t9.elapsed().as_millis()<650, &format!("status={} elapsed={}ms calls={}",o9.status,t9.elapsed().as_millis(),srv9.calls.lock().unwrap().len()));
    // 10) paragraph comparison: without user_label rejected before any HTTP call
    let rq10=ReadingParseRequest{request_id:"req_p3_para_nolabel".into(),kind:"paragraph_comparison".into(),selection_text:None,highlight_id:None,block_id:Some(block_id.into()),user_label:None,requested_layers:vec![],neighbor_context:None,document_id:None,session_id:None,retrieval_query:None,filters:None,label_revision:None,argument_hint:None,postread_feedback:None};
    let srv10=start(vec![ok_reply(&paragraph_out("req_p3_para_nolabel",block_id,"method"))]);
    let mut p10=provider(&srv10.base); let e10=reading::run_reading_parse(&c,&rq10,Some(&p10),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None});
    add("p3_paragraph_requires_user_label", e10.is_err()&&e10.as_ref().unwrap_err().contains("user_label_required")&&srv10.calls.lock().unwrap().is_empty(), &format!("err={:?}",e10.err()));
    // 11) paragraph comparison with user label -> success; AI output does not change block text
    let rq11=ReadingParseRequest{request_id:"req_p3_para_01".into(),kind:"paragraph_comparison".into(),selection_text:None,highlight_id:None,block_id:Some(block_id.into()),user_label:Some("method".into()),requested_layers:vec![],neighbor_context:None,document_id:None,session_id:None,retrieval_query:None,filters:None,label_revision:None,argument_hint:None,postread_feedback:None};
    let srv11=start(vec![ok_reply(&paragraph_out("req_p3_para_01",block_id,"method"))]);
    let mut p11=provider(&srv11.base); let o11=reading::run_reading_parse(&c,&rq11,Some(&p11),Some(secret),&ReadingRunOptions{timeout_ms:2000,cancel:None}).unwrap();
    let block_after:String=c.query_row("SELECT text FROM document_blocks WHERE id=?1",rusqlite::params![block_id],|r|r.get(0)).unwrap();
    add("p3_paragraph_ai_does_not_overwrite_label_text", o11.status=="success"&&o11.result.as_ref().is_some_and(|r|r.output["payload"]["user_label"]=="method")&&block_after==block_text, &format!("status={} block_unchanged={}",o11.status,block_after==block_text));
    // 12) direct validator negative checks: disabled, union mismatch, grounding mismatch, missing evidence, cross-request via expected allowed
    let mk_expected=|| ReadingExpected{request_id:"req_valid_0001".into(),kind:"hint".into(),requested_layers:vec![],selection_text:hsel.into(),block_text:None,block_id:None,user_label:None,allowed_reference_ids:vec![href.into()],candidate_quotes:std::collections::HashMap::from([(href.to_string(),h_candidate_quote.clone())]),candidate_pattern_kinds:Default::default(),eligible_reference_ids:std::collections::HashSet::from([href.to_string()])};
    let good=hint_out("req_valid_0001","提示：留意 However 的转折或限定。",supp(&[href],&h_candidate_quote));
    add("p3_validator_accepts_good", reading::validate_reading_parse_output(&good,&mk_expected()).is_ok(), "good fixture valid");
    let mut ex=mk_expected(); ex.eligible_reference_ids.clear(); add("p3_disabled_reference_rejected", reading::validate_reading_parse_output(&good,&ex).is_err(), "cited ref not currently eligible -> reject");
    let mut ex=mk_expected(); ex.allowed_reference_ids=vec![]; add("p3_cross_request_or_nonalowed_rejected", reading::validate_reading_parse_output(&good,&ex).is_err(), "allowed_reference_ids empty -> reject");
    let mut bad_union=good.clone(); bad_union["reference_ids"]=json!([]); add("p3_root_union_mismatch_rejected", reading::validate_reading_parse_output(&bad_union,&mk_expected()).is_err(), "root refs must equal support union");
    let mut bad_grounding=hint_out("req_valid_0001","提示：留意 However 的转折或限定。",inferred()); bad_grounding["grounding_status"]=json!("grounded"); add("p3_grounding_mismatch_rejected", reading::validate_reading_parse_output(&bad_grounding,&mk_expected()).is_err(), "declared grounding must equal derived");
    let mut missing_ev=hint_out("req_valid_0001","提示：留意 However 的转折或限定。",json!({"basis":"reference","reference_ids":[href],"evidence":[]})); add("p3_missing_evidence_rejected", reading::validate_reading_parse_output(&missing_ev,&mk_expected()).is_err(), "reference without evidence must fail");
    let mut wrong_grounding_basis=hint_out("req_valid_0001","提示：留意 However 的转折或限定。",supp(&[href],&h_candidate_quote)); wrong_grounding_basis["grounding_status"]=json!("partially_grounded"); add("p3_wrong_grounded_rejected", reading::validate_reading_parse_output(&wrong_grounding_basis,&mk_expected()).is_err(), "partially_grounded on all-reference supports rejected");
    let _ = missing_ev;
    // Cross-request ID: a real/enabled reference_id that belongs to another query's allowed set, not this request.
    let other_ref="ref_builtin_stat_significance_04";
    let other_quote="Statistical significance does not by itself establish practical importance.";
    let cross=hint_out("req_valid_0001","提示：留意统计显著性的限定。",supp(&[other_ref],other_quote));
    add("p3_cross_request_other_allowed_id_rejected", reading::validate_reading_parse_output(&cross,&mk_expected()).is_err(), "real ID from another request/not in this allowed set rejected");
    let passed=checks.iter().filter(|x|x["passed"]==true).count();
    let out=json!({"schema_version":"p3-reading-mock-evidence.v1","all_checks_pass":passed==checks.len(),"checks_total":checks.len(),"checks_passed":passed,"checks":checks,
        "notes":["All provider calls here are localhost mock HTTP via reqwest; no real external call in this file (see p3-real-provider-gate.json for real calls).","Validator rechecks eligible_reference_ids from current DB state; model/front-end allowed lists are never trusted.","Paragraph user_label is user-supplied input; this mock tests UI/backend echo and no DB label overwrite (paragraph_labels table is not added in P3 minimal)."]});
    std::fs::create_dir_all(r"..\docs\evidence\phase3").unwrap(); std::fs::write(r"..\docs\evidence\phase3\p3-reading-mock-evidence.json",serde_json::to_string_pretty(&out).unwrap()+"\n").unwrap();
    println!("{}",json!({"checks":checks.len(),"passed":passed,"all":passed==checks.len()}));
    drop(c); let _=std::fs::remove_dir_all(&root);
}
