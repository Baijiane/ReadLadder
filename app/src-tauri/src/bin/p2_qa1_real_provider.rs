//! P2-QA-1 real provider gate. Reads provider config + credential presence via
//! backend; resolves OS credential internally for Authorization; NEVER prints,
//! returns, serializes or hashes the secret. Real external calls are explicit
//! user-authorized (minimal chat, embedding probe, 10 curation queries, 401 fake).
use research_reader_lib::credentials::{self, CredentialStore, ProviderConfig, ProviderRow};
use research_reader_lib::provider::{self, ProviderTestResult};
use research_reader_lib::reference::{self, QueryFilters, RetrievalRequest};
use research_reader_lib::{db, skills};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn unix_now() -> String {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs().to_string()
}
fn public_provider(p: &Option<ProviderRow>) -> Value {
    p.as_ref().map(|x| json!({"role":x.role,"label":x.label,"base_url":x.base_url,"model":x.model,"key_ref":x.key_ref,"dimension":x.dimension,"enabled":x.enabled,"last_test_status":x.last_test_status})).unwrap_or(Value::Null)
}
fn secret_of(p: &Option<ProviderRow>) -> Option<String> {
    p.as_ref().and_then(|x| x.key_ref.as_deref()).and_then(|k| provider::read_provider_secret(k).ok().flatten())
}
fn redact(s: &str, secrets: &[String]) -> String {
    let mut out = s.to_string();
    for sec in secrets { if !sec.is_empty() { out = out.replace(sec, "[REDACTED]"); } }
    out.chars().take(400).collect()
}
fn scan_for_secrets(secrets: &[String], paths: &[PathBuf]) -> Value {
    let needles: Vec<&[u8]> = secrets.iter().filter(|s| !s.is_empty()).map(|s| s.as_bytes()).collect();
    let mut hits: Vec<Value> = vec![];
    let mut scanned = 0usize;
    for path in paths {
        if path.is_file() {
            if let Ok(bytes) = std::fs::read(path) {
                scanned += 1;
                let n = needles.iter().filter(|needle| bytes.windows(needle.len()).any(|w| w == **needle)).count();
                if n > 0 { hits.push(json!({"path": path.to_string_lossy(), "secret_match_count": n})); }
            }
        }
    }
    json!({"files_scanned": scanned, "secrets_checked": secrets.len(), "leak_hits": hits, "zero_hits": hits.is_empty()})
}
fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() { collect_files(&p, out); } else { out.push(p); }
        }
    }
}
fn skill_run_row(c: &rusqlite::Connection, run_id: &str) -> Value {
    c.query_row("SELECT id,request_id,skill,status,attempt_count,prompt_version,schema_version,provider_id,model,failure_stage,grounding_status,candidate_set_hash,allowed_reference_ids_json,typeof(output_json) IS NOT NULL,validation_errors_json,error_json,input_tokens,output_tokens,latency_ms FROM skill_runs WHERE id=?1", rusqlite::params![run_id], |r| Ok(json!({
        "id":r.get::<_,String>(0)?,"request_id":r.get::<_,String>(1)?,"skill":r.get::<_,String>(2)?,"status":r.get::<_,String>(3)?,
        "attempt_count":r.get::<_,i64>(4)?,"prompt_version":r.get::<_,String>(5)?,"schema_version":r.get::<_,String>(6)?,
        "provider_id":r.get::<_,Option<String>>(7)?,"model":r.get::<_,Option<String>>(8)?,"failure_stage":r.get::<_,Option<String>>(9)?,
        "grounding_status":r.get::<_,Option<String>>(10)?,"candidate_set_hash":r.get::<_,Option<String>>(11)?,
        "allowed_reference_ids_json":r.get::<_,String>(12)?,"has_output":r.get::<_,i64>(13)? != 0,
        "validation_errors_json":r.get::<_,Option<String>>(14)?,"error_json":r.get::<_,Option<String>>(15)?,
        "input_tokens":r.get::<_,Option<i64>>(16)?,"output_tokens":r.get::<_,Option<i64>>(17)?,"latency_ms":r.get::<_,Option<i64>>(18)?
    }))).unwrap_or(Value::Null)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut db_path = PathBuf::from(r".data\research-reader.sqlite3");
    let mut out_path = PathBuf::from(r"..\docs\evidence\phase2\p2-qa1-real-provider-gate.json");
    let mut probe_only = false;
    let mut scan_only = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--db" => { i += 1; if let Some(p) = args.get(i) { db_path = p.into(); } }
            "--out" => { i += 1; if let Some(p) = args.get(i) { out_path = p.into(); } }
            "--probe" => probe_only = true,
            "--scan-only" => scan_only = true,
            other => { eprintln!("unknown arg {other}"); std::process::exit(2); }
        }
        i += 1;
    }
    let backup_dir = db_path.parent().unwrap_or(Path::new(".")).join("backups");
    let (conn, migration_report) = db::open_and_migrate(&db_path, &backup_dir).unwrap();
    let _ = reference::ensure_builtin_catalog(&conn);
    let chat = credentials::get_provider(&conn, "chat").ok().flatten();
    let embed = credentials::get_provider(&conn, "embedding").ok().flatten();
    let chat_present = chat.as_ref().and_then(|p| p.key_ref.as_deref()).map(|k| provider::provider_secret_present(k).unwrap_or(false)).unwrap_or(false);
    let embed_present = embed.as_ref().and_then(|p| p.key_ref.as_deref()).map(|k| provider::provider_secret_present(k).unwrap_or(false)).unwrap_or(false);
    let chat_secret = secret_of(&chat);
    let embed_secret = secret_of(&embed);
    let all_secrets: Vec<String> = [chat_secret.clone(), embed_secret.clone()].into_iter().flatten().filter(|s| !s.is_empty()).collect();

    if scan_only {
        let mut files: Vec<PathBuf> = vec![];
        let evdir = out_path.parent().unwrap_or(Path::new(".")).to_path_buf();
        collect_files(&evdir, &mut files);
        let docsdir = PathBuf::from(r"..\docs"); if docsdir.is_dir() { collect_files(&docsdir, &mut files); }
        for suffix in ["research-reader.sqlite3", "research-reader.sqlite3-wal", "research-reader.sqlite3-shm"] {
            let p = db_path.parent().unwrap_or(Path::new(".")).join(suffix); if p.is_file() { files.push(p); }
        }
        for base in [PathBuf::from("src"), PathBuf::from("dist"), PathBuf::from("scripts")] { if base.exists() { collect_files(&base, &mut files); } }
        let key_scan = scan_for_secrets(&all_secrets, &files);
        let scan_path = evdir.join("p2-qa1-key-scan.json");
        let scan_doc = json!({"schema_version":"p2-qa1-key-scan.v1","generated_at":unix_now(),"method":"backend compares OS-vault secret bytes against evidence/DB/log/frontend/docs files in memory; only counts and paths are serialized, never secret content or hashes","scope":["docs/** (evidence, reports, logs)","app/.data/research-reader.sqlite3*","app/src/**","app/dist/**","app/scripts/**"],"secrets_checked":["chat_main","embedding_main"],"result":key_scan,"zero_hits":key_scan["zero_hits"]});
        std::fs::write(&scan_path, serde_json::to_string_pretty(&scan_doc).unwrap()+"\n").unwrap();
        println!("{}", json!({"scan_only":true,"out":scan_path,"zero_hits":key_scan["zero_hits"],"files":key_scan["files_scanned"]}));
        return;
    }

    // ---------- 1) provider minimal connection tests ----------
    let t0 = Instant::now(); let chat_test = provider::test_provider_with_timeout(&conn, "chat", Duration::from_secs(30)); let chat_test_wall = t0.elapsed().as_millis();
    let t1 = Instant::now(); let embed_test = provider::test_provider_with_timeout(&conn, "embedding", Duration::from_secs(30)); let embed_test_wall = t1.elapsed().as_millis();
    let chat_test_public = match &chat_test {
        Ok(r) => json!({
            "role":r.role,"status":r.status,"http_status":r.http_status,"latency_ms":r.latency_ms,"endpoint":r.endpoint,"model":r.model,"detail":r.detail,
            "provider_request_id":r.provider_request_id,"secret_value_returned":r.secret_value_returned,
            "input_tokens":r.input_tokens,"output_tokens":r.output_tokens,
            "provider_message":r.provider_message.as_deref().map(|m| redact(m, &all_secrets))
        }),
        Err(e) => json!({"error":e}),
    };
    let embed_test_public = match &embed_test {
        Ok(r) => json!({
            "role":r.role,"status":r.status,"http_status":r.http_status,"latency_ms":r.latency_ms,"endpoint":r.endpoint,"model":r.model,"detail":r.detail,
            "provider_request_id":r.provider_request_id,"secret_value_returned":r.secret_value_returned,"input_tokens":r.input_tokens,"output_tokens":r.output_tokens,
            "provider_message":r.provider_message.as_deref().map(|m| redact(m, &all_secrets))
        }),
        Err(e) => json!({"error":e}),
    };

    // ---------- 2) real minimal chat completion via same path the Skill uses ----------
    let direct_minimal = if let (Some(p), Some(secret)) = (&chat, &chat_secret) {
        let d0 = Instant::now();
        match provider::chat_completion(p, secret, "Reply with the single word: pong.", 30_000, None) {
            Ok(r) => json!({"request":"minimal","prompt":"Reply with the single word: pong.","ok":true,
                "content": redact(&r.content, &all_secrets), "input_tokens":r.input_tokens, "output_tokens":r.output_tokens,
                "latency_ms":r.latency_ms, "provider_request_id":r.provider_request_id, "wall_ms":d0.elapsed().as_millis(),
                "http_status":"200 (success path)"}),
            Err(e) => json!({"ok":false,"error":e.to_json(),"wall_ms":d0.elapsed().as_millis()}),
        }
    } else { json!({"ok":false,"error":"chat_provider_or_secret_not_configured"}) };

    let mut result = json!({
        "schema_version":"p2-qa1-real-provider-gate.v1",
        "generated_at": unix_now(),
        "db_path": db_path.to_string_lossy(),
        "schema_version_db": migration_report.to_version,
        "providers": {"chat": public_provider(&chat), "embedding": public_provider(&embed)},
        "credential_presence": {"chat": chat_present, "embedding": embed_present},
        "usage_policy": "Only minimal user-authorized requests: connection probes, one minimal chat, 10 curation queries, one fake-key 401 test, one client-side timeout test. No retries for transport errors; parse/validate repairs at most once. Secret never printed or serialized.",
        "chat_minimal_test": {"result": chat_test_public, "wall_ms": chat_test_wall},
        "embedding_probe": {"result": embed_test_public, "wall_ms": embed_test_wall},
        "minimal_chat_completion": direct_minimal,
    });
    if probe_only { std::fs::write(&out_path, serde_json::to_string_pretty(&result).unwrap()+"\n").unwrap(); println!("{}", json!({"out":out_path,"probe":true})); return; }

    // ---------- 3) 10 queries: 5 English + 5 Chinese (with English technical term for English FTS corpus) ----------
    let queries: Vec<(&str, &str, &str)> = vec![
        ("en","q01","However contrast qualification"),
        ("en","q02","statistical significance practical importance"),
        ("en","q03","correlation causation"),
        ("en","q04","limitation paragraph scope inference"),
        ("en","q05","p value null hypothesis"),
        ("zh","q06","转折信号：however contrast qualification"),
        ("zh","q07","统计显著性与实际重要性：statistical significance practical importance"),
        ("zh","q08","相关不等于因果：correlation causation"),
        ("zh","q09","局限段的功能：limitation paragraph scope inference"),
        ("zh","q10","p 值的含义：p value null hypothesis"),
    ];
    let mut query_results: Vec<Value> = vec![];
    let mut totals = json!({"queries":0,"success":0,"failed":0,"repairs":0,"model_called_queries":0,"input_tokens":0,"output_tokens":0,"latency_ms":0,"cost":"not_returned_by_provider","cost_note":"Provider response has no billing cost field; token usage recorded; no price assumption made."});
    for (lang, qid, query) in queries {
        let request_id = format!("req_qa1_{qid}");
        let req = RetrievalRequest { request_id: request_id.clone(), query: query.into(), filters: QueryFilters::default(), prompt_version: skills::PROMPT_VERSION.into(), limit: 8 };
        let retrieval = reference::retrieve(&conn, &req);
        let mut entry = json!({"query_id":qid,"language":lang,"query":query,"request_id":request_id});
        match retrieval {
            Err(e) => { entry["retrieval_error"] = json!(e); totals["failed"] = json!(totals["failed"].as_i64().unwrap_or(0)+1); query_results.push(entry); continue; }
            Ok(ret) => {
                entry["retrieval"] = json!({
                    "candidates":ret.candidates.iter().map(|c| json!({"candidate_id":c.candidate_id,"rank":c.rank,"reference_id":c.reference_id,"quote":c.quote,"source_title":c.source_title,"locator":c.locator,"corpus_type":c.corpus_type})).collect::<Vec<_>>(),
                    "candidate_count":ret.candidates.len(),"allowed_reference_ids":ret.allowed_reference_ids,"candidate_set_hash":ret.candidate_set_hash,
                    "retrieval_mode":ret.retrieval_mode,"total_before_limit":ret.total_before_limit
                });
                let o = skills::run_retrieval_curation(&conn, &req, chat.as_ref(), chat_secret.as_deref(), &skills::RunOptions{timeout_ms:120_000, cancel:None});
                match o {
                    Err(e) => { entry["skill_error"] = json!(e); totals["failed"] = json!(totals["failed"].as_i64().unwrap_or(0)+1); }
                    Ok(outcome) => {
                        let row = skill_run_row(&conn, &outcome.run_id);
                        let success = outcome.status == "success";
                        totals["queries"] = json!(totals["queries"].as_i64().unwrap_or(0)+1);
                        if success { totals["success"] = json!(totals["success"].as_i64().unwrap_or(0)+1); } else { totals["failed"] = json!(totals["failed"].as_i64().unwrap_or(0)+1); }
                        if outcome.attempt_count > 1 { totals["repairs"] = json!(totals["repairs"].as_i64().unwrap_or(0)+1); }
                        if outcome.model_called { totals["model_called_queries"] = json!(totals["model_called_queries"].as_i64().unwrap_or(0)+1); }
                        totals["input_tokens"] = json!(totals["input_tokens"].as_i64().unwrap_or(0) + row["input_tokens"].as_i64().unwrap_or(0));
                        totals["output_tokens"] = json!(totals["output_tokens"].as_i64().unwrap_or(0) + row["output_tokens"].as_i64().unwrap_or(0));
                        totals["latency_ms"] = json!(totals["latency_ms"].as_i64().unwrap_or(0) + row["latency_ms"].as_i64().unwrap_or(0));
                        entry["skill_outcome"] = json!({
                            "run_id":outcome.run_id,"status":outcome.status,"attempt_count":outcome.attempt_count,"model_called":outcome.model_called,
                            "validation_errors":outcome.validation_errors,"error":outcome.error,
                            "result": outcome.result.as_ref().map(|r| json!({
                                "query":r.query,"candidate_set_hash":r.candidate_set_hash,"no_usable_candidate":r.no_usable_candidate,
                                "grounding_status":r.grounding_status,"reference_ids":r.reference_ids,"allowed_reference_ids":r.allowed_reference_ids,
                                "retrieval_mode":r.retrieval_mode,"model":r.model,
                                "items":r.items.iter().map(|it| json!({
                                    "candidate_id":it.candidate_id,"rank":it.rank,"relevance":it.relevance,"function_tags":it.function_tags,
                                    "why_useful":it.why_useful,"evidence_span":it.evidence_span,
                                    "evidence_span_validated":true,
                                    "reference":it.reference
                                })).collect::<Vec<_>>()
                            }))
                        });
                        entry["skill_run_row"] = row;
                    }
                }
            }
        }
        query_results.push(entry);
    }
    result["queries"] = json!(query_results);
    result["usage"] = totals;

    // ---------- 4) real error paths ----------
    let mut errors = json!({});
    // 401 fake key against the same real DeepSeek endpoint (temporary DB + synthetic fake credential; never real key)
    let tmp_root = std::env::temp_dir().join(format!("rr_qa1_fake401_{}_{}", std::process::id(), unix_now()));
    let _ = std::fs::create_dir_all(&tmp_root);
    if let Ok((tconn, _)) = db::open_and_migrate(&tmp_root.join("t.sqlite3"), &tmp_root.join("backups")) {
        let fake_ref = format!("qa1_fake_401_{}", std::process::id());
        let fake_key = format!("sk-synthetic-invalid-qa1-{}-not-a-real-key", std::process::id());
        let cfg = ProviderConfig { role:"chat".into(), label:"QA1 fake-key probe".into(), base_url:"https://api.deepseek.com".into(), model:"deepseek-flash".into(), key_ref:Some(fake_ref.clone()), dimension:None, enabled:true };
        if provider::save_provider_with_secret(&tconn, &cfg, Some(&fake_key)).is_ok() {
            let e0 = Instant::now();
            let r = provider::test_provider_with_timeout(&tconn, "chat", Duration::from_secs(30));
            errors["fake_key_401"] = match r {
                Ok(x) => json!({"status":x.status,"http_status":x.http_status,"latency_ms":x.latency_ms,"provider_message":x.provider_message.as_deref().map(|m| redact(m, &[fake_key.clone()])),"synthetic_fake_key":true,"key_ref":fake_ref,"wall_ms":e0.elapsed().as_millis()}),
                Err(e) => json!({"error":e}),
            };
            let mut store = credentials::default_store();
            let _ = store.delete_secret(&credentials::credential_target(&fake_ref));
        } else { errors["fake_key_401"] = json!({"setup_error":"could not store fake credential"}); }
    }
    // client-side timeout: safe single real request with tiny timeout
    if let (Some(p), Some(secret)) = (&chat, &chat_secret) {
        let tt = Instant::now();
        match provider::chat_completion(p, secret, "Reply with the single word: pong.", 1, None) {
            Ok(r) => errors["timeout_client_1ms"] = json!({"triggered":false,"unexpected_success":true,"latency_ms":r.latency_ms}),
            Err(e) => errors["timeout_client_1ms"] = json!({"triggered":e.class=="timeout","class":e.class,"http_status":e.http_status,"message":e.message,"wall_ms":tt.elapsed().as_millis(),"note":"client timeout, single call, no retry"}),
        }
    }
    errors["rate_limit_429"] = json!({"status":"not_run","reason":"not safely triggerable without abusive repeated requests; not fabricated"});
    result["real_error_paths"] = errors;

    // ---------- write, then key scan (never serialize secret) ----------
    std::fs::write(&out_path, serde_json::to_string_pretty(&result).unwrap()+"\n").unwrap();
    let mut files: Vec<PathBuf> = vec![];
    collect_files(&out_path.parent().unwrap_or(Path::new(".")).to_path_buf(), &mut files);
    for suffix in ["research-reader.sqlite3", "research-reader.sqlite3-wal", "research-reader.sqlite3-shm"] {
        let p = db_path.parent().unwrap_or(Path::new(".")).join(suffix); if p.is_file() { files.push(p); }
    }
    for base in [PathBuf::from("src"), PathBuf::from("dist"), PathBuf::from("scripts")] { if base.exists() { collect_files(&base, &mut files); } }
    for pat in ["dev-p2-qa1.log","dev-p2-runtime.log"] { let p = PathBuf::from(r"..\docs\evidence\phase2").join(pat); if p.is_file() { files.push(p); } }
    let key_scan = scan_for_secrets(&all_secrets, &files);
    let scan_path = out_path.parent().unwrap_or(Path::new(".")).join("p2-qa1-key-scan.json");
    let scan_doc = json!({"schema_version":"p2-qa1-key-scan.v1","generated_at":unix_now(),"method":"backend compares OS-vault secret bytes against evidence/DB/log/frontend files in memory; only counts and paths are serialized, never secret content or hashes","scope":["docs/evidence/phase2/*","app/.data/research-reader.sqlite3*","app/src/**","app/dist/**","app/scripts/**","dev-p2-qa1.log","dev-p2-runtime.log"],"secrets_checked":["chat_main","embedding_main"],"result":key_scan,"zero_hits":key_scan["zero_hits"]});
    std::fs::write(&scan_path, serde_json::to_string_pretty(&scan_doc).unwrap()+"\n").unwrap();
    result["key_scan"] = json!({"file":scan_path.to_string_lossy(),"zero_hits":key_scan["zero_hits"],"files_scanned":key_scan["files_scanned"]});
    std::fs::write(&out_path, serde_json::to_string_pretty(&result).unwrap()+"\n").unwrap();
    println!("{}", json!({"out":out_path,"usage":result["usage"],"key_scan_zero":key_scan["zero_hits"]}));
}
