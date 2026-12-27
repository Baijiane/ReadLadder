//! P3 real provider gate: >=3 real reading_parse requests with the user's
//! OS-vault credential. Secret used only by backend for Authorization and an
//! in-memory byte scan; never printed/serialized/hashed into outputs.
use research_reader_lib::{credentials, db, provider, reading, reference};
use research_reader_lib::reading::{ReadingParseRequest, ReadingRunOptions, ReadingRunOutcome};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn unix_now() -> String { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs().to_string() }
fn secret_of(p: Option<&credentials::ProviderRow>) -> Option<String> {
    p.and_then(|x| x.key_ref.as_deref()).and_then(|k| provider::read_provider_secret(k).ok().flatten())
}
fn redact(s: &str, secrets: &[String]) -> String {
    let mut out = s.to_string(); for sec in secrets { if !sec.is_empty() { out = out.replace(sec, "[REDACTED]"); } } out.chars().take(300).collect()
}
fn collect(dir: &Path, out: &mut Vec<PathBuf>) {
    if let Ok(rd) = std::fs::read_dir(dir) { for e in rd.flatten() { let p=e.path(); if p.is_dir() { collect(&p,out); } else { out.push(p); } } }
}
fn scan(secrets: &[String], files: &[PathBuf]) -> Value {
    let needles: Vec<&[u8]> = secrets.iter().filter(|s|!s.is_empty()).map(|s|s.as_bytes()).collect(); let mut hits=vec![]; let mut n=0;
    for p in files { if let Ok(b)=std::fs::read(p) { n+=1; let c=needles.iter().filter(|x| b.windows(x.len()).any(|w|w==**x)).count(); if c>0 { hits.push(json!({"path":p.to_string_lossy(),"secret_match_count":c})); } } }
    json!({"files_scanned":n,"secrets_checked":secrets.len(),"leak_hits":hits,"zero_hits":hits.is_empty()})
}
fn skill_row(c:&rusqlite::Connection,id:&str)->Value {
    c.query_row("SELECT id,request_id,skill,task_kind,status,attempt_count,prompt_version,schema_version,provider_id,model,failure_stage,grounding_status,candidate_set_hash,allowed_reference_ids_json,typeof(output_json) IS NOT NULL,validation_errors_json,error_json,input_tokens,output_tokens,latency_ms FROM skill_runs WHERE id=?1", rusqlite::params![id], |r| Ok(json!({
        "id":r.get::<_,String>(0)?,"request_id":r.get::<_,String>(1)?,"skill":r.get::<_,String>(2)?,"task_kind":r.get::<_,Option<String>>(3)?,
        "status":r.get::<_,String>(4)?,"attempt_count":r.get::<_,i64>(5)?,"prompt_version":r.get::<_,String>(6)?,"schema_version":r.get::<_,String>(7)?,
        "provider_id":r.get::<_,Option<String>>(8)?,"model":r.get::<_,Option<String>>(9)?,"failure_stage":r.get::<_,Option<String>>(10)?,
        "grounding_status":r.get::<_,Option<String>>(11)?,"candidate_set_hash":r.get::<_,Option<String>>(12)?,
        "allowed_reference_ids_json":r.get::<_,String>(13)?,"has_output":r.get::<_,i64>(14)?!=0,
        "validation_errors_json":r.get::<_,Option<String>>(15)?,"error_json":r.get::<_,Option<String>>(16)?,
        "input_tokens":r.get::<_,Option<i64>>(17)?,"output_tokens":r.get::<_,Option<i64>>(18)?,"latency_ms":r.get::<_,Option<i64>>(19)?
    }))).unwrap_or(Value::Null)
}
fn req(id:&str,kind:&str,sel:&str,layers:Vec<&str>)->ReadingParseRequest {
    ReadingParseRequest{request_id:id.into(),kind:kind.into(),selection_text:Some(sel.into()),highlight_id:None,block_id:None,user_label:None,
        requested_layers:layers.into_iter().map(str::to_string).collect(),neighbor_context:None,document_id:None,session_id:None,retrieval_query:None,filters:None,label_revision:None,argument_hint:None,postread_feedback:None}
}
fn brief_outcome(o:&ReadingRunOutcome)->Value {
    json!({"run_id":o.run_id,"status":o.status,"attempt_count":o.attempt_count,"candidate_set_hash":o.candidate_set_hash,"model_called":o.model_called,
        "validation_errors":o.validation_errors,"error":o.error,"result": o.result.as_ref().map(|r| json!({
            "request_id":r.request_id,"kind":r.kind,"grounding_status":r.grounding_status,"reference_ids":r.reference_ids,
            "requested_layers":r.requested_layers,"candidate_set_hash":r.candidate_set_hash,"allowed_reference_ids":r.allowed_reference_ids,
            "skill_run_id":r.skill_run_id,"model":r.model,"attempt_count":r.attempt_count,"citations":r.citations,"output":r.output
        }))})
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut db_path=PathBuf::from(r".data\research-reader.sqlite3"); let mut out_path=PathBuf::from(r"..\docs\evidence\phase3\p3-real-provider-gate.json");
    let mut scan_only=false;
    let mut i=1; while i<args.len() { match args[i].as_str() { "--db"=>{i+=1;if let Some(p)=args.get(i){db_path=p.into();}}, "--out"=>{i+=1;if let Some(p)=args.get(i){out_path=p.into();}}, "--scan-only"=>scan_only=true, other=>{eprintln!("unknown {other}");std::process::exit(2);} } i+=1; }
    let backup_dir=db_path.parent().unwrap_or(Path::new(".")).join("backups");
    let (conn,_)=db::open_and_migrate(&db_path,&backup_dir).unwrap(); let _=reference::ensure_builtin_catalog(&conn);
    let chat=credentials::get_provider(&conn,"chat").ok().flatten(); let secret=secret_of(chat.as_ref());
    let chat_public=chat.as_ref().map(|p| json!({"role":p.role,"base_url":p.base_url,"model":p.model,"key_ref":p.key_ref,"enabled":p.enabled,"last_test_status":p.last_test_status}));
    let present=chat.as_ref().and_then(|p|p.key_ref.as_deref()).map(|k|provider::provider_secret_present(k).unwrap_or(false)).unwrap_or(false);
    let all_secrets: Vec<String>=secret.clone().into_iter().filter(|s|!s.is_empty()).collect();
    if scan_only {
        let mut files=vec![]; let evdir=out_path.parent().unwrap_or(Path::new(".")).to_path_buf(); collect(&evdir,&mut files); let docs=PathBuf::from(r"..\docs"); if docs.is_dir(){collect(&docs,&mut files);}
        for s in ["research-reader.sqlite3","research-reader.sqlite3-wal","research-reader.sqlite3-shm"]{let p=db_path.parent().unwrap_or(Path::new(".")).join(s);if p.is_file(){files.push(p);}}
        for base in [PathBuf::from("src"),PathBuf::from("dist"),PathBuf::from("scripts")]{if base.exists(){collect(&base,&mut files);}}
        let ks=scan(&all_secrets,&files); let ksdoc=json!({"schema_version":"p3-key-scan.v1","generated_at":unix_now(),"method":"backend compares OS-vault secret bytes to evidence/DB/log/frontend/docs in memory; only counts/paths serialized","result":ks,"zero_hits":ks["zero_hits"],"secrets_checked":["chat_main"]});
        std::fs::write(evdir.join("p3-key-scan.json"),serde_json::to_string_pretty(&ksdoc).unwrap()+"\n").unwrap();
        println!("{}",json!({"scan_only":true,"zero_hits":ks["zero_hits"],"files":ks["files_scanned"]})); return;
    }
    let specs: Vec<(&str,&str,&str,Vec<&str>)>=vec![
        ("hint_grounded","hint","However signals a contrast or qualification.",vec![]),
        ("layers_structured","layers","Statistical significance does not by itself establish practical importance.",vec!["difficult_words","further_explanation","structure"]),
        ("hint_model_inferred","hint","The authors report a modest improvement in the treatment arm.",vec![]),
    ];
    let mut results: Vec<Value>=vec![]; let mut total_in=0i64; let mut total_out=0i64; let mut total_lat=0i64; let mut successes=0; let mut grounded=0; let mut inferred=0; let mut repairs=0;
    for (id,kind,sel,layers) in specs {
        let request_id=format!("req_p3_real_{id}");
        let rq=req(&request_id,kind,sel,layers.clone());
        let pre=reference::retrieve(&conn,&reference::RetrievalRequest{request_id:request_id.clone(),query:sel.into(),filters:reference::QueryFilters::default(),prompt_version:reading::READING_PROMPT_VERSION.into(),limit:8}).ok();
        let t0=Instant::now(); let outcome=reading::run_reading_parse(&conn,&rq,chat.as_ref(),secret.as_deref(),&ReadingRunOptions{timeout_ms:120_000,cancel:None});
        let wall=t0.elapsed().as_millis() as i64;
        match outcome {
            Err(e)=>results.push(json!({"scenario":id,"request":request_id,"request_kind":kind,"selection_text":sel,"error":redact(&e,&all_secrets),"wall_ms":wall})),
            Ok(o)=>{
                let row=skill_row(&conn,&o.run_id);
                total_in+=row["input_tokens"].as_i64().unwrap_or(0); total_out+=row["output_tokens"].as_i64().unwrap_or(0); total_lat+=row["latency_ms"].as_i64().unwrap_or(0);
                if o.status=="success" {successes+=1;}
                if o.result.as_ref().is_some_and(|r|r.grounding_status=="grounded"){grounded+=1;}
                if o.result.as_ref().is_some_and(|r|r.grounding_status=="model_inferred"){inferred+=1;}
                if o.attempt_count>1 {repairs+=1;}
                results.push(json!({"scenario":id,"request":request_id,"request_kind":kind,"selection_text":sel,"requested_layers":layers,"wall_ms":wall,
                    "retrieval":pre.as_ref().map(|x|json!({"candidates":x.candidates.iter().map(|c|json!({"reference_id":c.reference_id,"quote":c.quote,"source_title":c.source_title,"locator":c.locator,"verification_status":c.verification_status,"corpus_type":c.corpus_type})).collect::<Vec<_>>(),"allowed_reference_ids":x.allowed_reference_ids,"candidate_set_hash":x.candidate_set_hash,"candidate_count":x.candidates.len()})),
                    "outcome":brief_outcome(&o),"skill_run_row":row}));
            }
        }
    }
    let result_doc=json!({"schema_version":"p3-real-provider-gate.v1","generated_at":unix_now(),"provider":chat_public,"credential_presence":present,
        "http_status_note":"reading_parse success path implies HTTP 200 from provider (provider client returns Ok only on 2xx with content); non-2xx is recorded as error_json in skill_runs.","requests":results,
        "usage":{"requests_success":successes,"requests_total":3,"grounded":grounded,"model_inferred":inferred,"repairs":repairs,"input_tokens":total_in,"output_tokens":total_out,"total_tokens":total_in+total_out,"latency_ms":total_lat,"cost":"not_returned_by_provider","cost_note":"DeepSeek response has no billing cost field; placeholder values not assumed. Token usage from API usage fields stored in skill_runs."},
        "scope":"3 real reading_parse requests from local retrieval candidates through OS-vault chat provider; no real paragraph_comparison request (local mock covers it); no user label overwrite in any case."});
    std::fs::create_dir_all(out_path.parent().unwrap()).unwrap(); std::fs::write(&out_path,serde_json::to_string_pretty(&result_doc).unwrap()+"\n").unwrap();
    // Final key scan after writing. Memory only; only counts/paths serialized.
    let mut files=vec![]; collect(out_path.parent().unwrap(),&mut files); let docs=PathBuf::from(r"..\docs"); if docs.is_dir(){collect(&docs,&mut files);}
    for s in ["research-reader.sqlite3","research-reader.sqlite3-wal","research-reader.sqlite3-shm"]{let p=db_path.parent().unwrap_or(Path::new(".")).join(s);if p.is_file(){files.push(p);}}
    for base in [PathBuf::from("src"),PathBuf::from("dist"),PathBuf::from("scripts")]{if base.exists(){collect(&base,&mut files);}}
    let ks=scan(&all_secrets,&files); let ksdoc=json!({"schema_version":"p3-key-scan.v1","generated_at":unix_now(),"method":"backend compares OS-vault secret bytes to evidence/DB/log/frontend/docs in memory; only counts/paths serialized","result":ks,"zero_hits":ks["zero_hits"],"secrets_checked":["chat_main"]});
    std::fs::write(out_path.parent().unwrap().join("p3-key-scan.json"),serde_json::to_string_pretty(&ksdoc).unwrap()+"\n").unwrap();
    println!("{}",json!({"usage":result_doc["usage"],"key_scan_zero":ks["zero_hits"],"files":ks["files_scanned"],"out":out_path}));
}
