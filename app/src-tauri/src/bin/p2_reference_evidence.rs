//! P2-REF-1..8, RET-1 core evidence against a fresh temp DB.
use research_reader_lib::{db, reference};
use research_reader_lib::reference::{ManualEntryInput, QueryFilters, ReferenceItem, RetrievalRequest};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn now() -> String {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs().to_string()
}
fn sha(s: &str) -> String { reference::sha256_hex(s.as_bytes()) }
fn item_brief(i: &ReferenceItem) -> Value {
    json!({"id": i.id, "quote": i.quote, "quote_hash": i.quote_hash, "provenance": i.provenance,
        "verification_status": i.verification_status, "is_enabled": i.is_enabled, "function_tags_json": i.function_tags_json,
        "discipline_code": i.discipline_code, "pattern_kind": i.pattern_kind, "license_meta_json": i.license_meta_json,
        "builtin_catalog_id": i.builtin_catalog_id, "builtin_version": i.builtin_version})
}
fn row_state(c: &Connection, id: &str) -> Value {
    c.query_row("SELECT id,is_enabled,updated_at FROM reference_items WHERE id=?1", params![id], |r| Ok(json!({"id": r.get::<_,String>(0)?, "is_enabled": r.get::<_,i64>(1)?, "updated_at": r.get::<_,String>(2)?}))).unwrap_or(Value::Null)
}
fn fts_ids(c: &Connection, q: &str, f: &QueryFilters) -> Vec<String> { reference::search_fts_query(c, q, f, 20).unwrap_or_default() }
fn emb_status(c: &Connection, id: &str) -> Value {
    let mut st = c.prepare("SELECT status FROM reference_vectors WHERE reference_item_id=?1").unwrap();
    let rows: Vec<String> = st.query_map(params![id], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect();
    json!({"rows": rows.len(), "statuses": rows, "synthetic_fixture": false, "note": "Phase 2 has schema only; no real vectors written"})
}
fn try_sql(c: &Connection, sql: &str, p: &[&dyn rusqlite::ToSql]) -> Result<(), String> { c.execute(sql, p).map(|_| ()).map_err(|e| e.to_string()) }

fn main() {
    let mut out_path = std::path::PathBuf::from(r"..\docs\evidence\phase2\p2-reference-evidence.json");
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|x| x == "--out") { if let Some(p) = args.get(i+1) { out_path = p.into(); } }
    let root = std::env::temp_dir().join(format!("rr_p2_ref_evidence_{}_{}", std::process::id(), now()));
    std::fs::create_dir_all(&root).unwrap();
    let (c, report) = db::open_and_migrate(&root.join(db::DB_FILENAME), &root.join("backups")).unwrap();
    let inserted = reference::ensure_builtin_catalog(&c).unwrap();
    let mut checks: Vec<Value> = vec![];
    let mut add = |id: &str, passed: bool, detail: &str| checks.push(json!({"id": id, "passed": passed, "detail": detail}));
    add("p2_ref_1_migration_v2", report.to_version == 2 && report.foreign_key_violations == 0 && report.integrity_check == "ok", &format!("to_version={} applied={} backup={:?}", report.to_version, report.applied.len(), report.backup_path));
    let tables: Vec<String> = c.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'reference_items_fts_%' ORDER BY name").unwrap().query_map([], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect();
    let views: Vec<String> = c.prepare("SELECT name FROM sqlite_master WHERE type='view' ORDER BY name").unwrap().query_map([], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect();
    let phys_views: Vec<String> = c.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('reference_sources','reference_chunks','reference_patterns','reference_vectors')").unwrap().query_map([], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect();
    add("p2_ref_1_schema_inventory", tables.iter().filter(|t| reference::PROVENANCES.iter().all(|_| true)).count() > 0 && tables.contains(&"reference_items".to_string()) && tables.contains(&"skill_runs".to_string()) && tables.contains(&"embeddings".to_string()) && tables.contains(&"embedding_jobs".to_string()) && views == vec!["reference_chunks","reference_patterns","reference_sources","reference_vectors"] && phys_views.is_empty() && tables.contains(&"reference_items_fts".to_string()), &format!("tables={tables:?} views={views:?} physical_views={phys_views:?}"));
    add("p2_ref_1_builtin_seed_original_only", inserted >= 6, &format!("inserted={inserted}"));
    // Views sanity / read-only
    let counts: Value = json!({
        "reference_items": c.query_row("SELECT count(*) FROM reference_items", [], |r| r.get::<_,i64>(0)).unwrap(),
        "reference_sources": c.query_row("SELECT count(*) FROM reference_sources", [], |r| r.get::<_,i64>(0)).unwrap(),
        "reference_chunks": c.query_row("SELECT count(*) FROM reference_chunks", [], |r| r.get::<_,i64>(0)).unwrap(),
        "reference_patterns": c.query_row("SELECT count(*) FROM reference_patterns", [], |r| r.get::<_,i64>(0)).unwrap(),
        "reference_vectors": c.query_row("SELECT count(*) FROM reference_vectors", [], |r| r.get::<_,i64>(0)).unwrap(),
    });
    let ro_chunks = c.execute("DELETE FROM reference_chunks WHERE chunk_id='ref_builtin_signal_contrast_01'", []).is_err();
    let ro_sources = c.execute("INSERT INTO reference_sources(source_key,corpus_type,source_title) VALUES('x','manual_entry','x')", []).is_err();
    let ro_vectors = c.execute("DELETE FROM reference_vectors", []).is_err();
    add("p2_ref_1_views_sane_and_readonly", counts["reference_chunks"] == counts["reference_items"] && counts["reference_sources"] == counts["reference_items"] && counts["reference_patterns"] == counts["reference_items"] && counts["reference_vectors"] == 0 && ro_chunks && ro_sources && ro_vectors, &format!("counts={counts} readonly_errors={ro_chunks}/{ro_sources}/{ro_vectors}"));

    // ---------------- P2-REF-2 disable -> restore ----------------
    let target = "ref_builtin_signal_contrast_01";
    let qf = QueryFilters { function: Some("transition".into()), ..Default::default() };
    let req = RetrievalRequest { request_id: "req_state_0001".into(), query: "However".into(), filters: qf.clone(), prompt_version: "retrieval-curation.prompt.v1".into(), limit: 8 };
    let mut transitions = vec![];
    let mut snap = |phase: &str, sql: &str, c: &Connection| {
        let retrieval = reference::retrieve(c, &req).unwrap();
        transitions.push(json!({"phase": phase, "sql": sql, "row": row_state(c, target),
            "embedding_status": emb_status(c, target), "fts_hits": fts_ids(c, "However", &qf),
            "filter_hits": fts_ids(c, "However", &QueryFilters { function: Some("transition".into()), ..Default::default() }),
            "retrieval_candidate_ids": retrieval.candidates.iter().map(|x| x.reference_id.clone()).collect::<Vec<_>>(),
            "candidate_set_hash": retrieval.candidate_set_hash}));
    };
    snap("before_disable", "SELECT ... initial", &c);
    let r = reference::set_reference_enabled(&c, target, false).unwrap(); let _ = r;
    snap("after_disable", "UPDATE reference_items SET is_enabled=0, updated_at=strftime(...) WHERE id=?; UPDATE embeddings SET status='inactive' ...", &c);
    let r = reference::set_reference_enabled(&c, target, true).unwrap(); let _ = r;
    snap("after_restore", "UPDATE reference_items SET is_enabled=1, updated_at=strftime(...) WHERE id=?", &c);
    let disabled_ok = transitions[1]["fts_hits"].as_array().unwrap().is_empty() && transitions[1]["row"]["is_enabled"] == 0;
    let restored_ok = transitions[2]["row"]["is_enabled"] == 1 && transitions[2]["fts_hits"].as_array().unwrap().iter().any(|x| x == target);
    add("p2_ref_2_disable_restore", disabled_ok && restored_ok && transitions[0]["fts_hits"].as_array().unwrap().len() == 1 && transitions[0]["row"]["quote_hash"].is_null(), "state transitions recorded");

    // ---------------- P2-REF-3 unlabeled positive filters ----------------
    let labeled = reference::insert_manual_entry(&c, &ManualEntryInput { source_title:"Labeled source".into(), quote:"Signal marker has explicit function and discipline labels.".into(), locator:"p. 1".into(), function_tags:vec!["transition".into()], discipline_code:Some("general_academic".into()), ..Default::default() }).unwrap();
    let unlabeled = reference::insert_manual_entry(&c, &ManualEntryInput { source_title:"Unlabeled source".into(), quote:"Signal marker without labels; do not infer other.".into(), locator:"p. 2".into(), ..Default::default() }).unwrap();
    let uq = |f: Option<&str>, d: Option<&str>, ct: Vec<&str>| QueryFilters { function: f.map(str::to_string), discipline: d.map(str::to_string), corpus_type: ct.into_iter().map(str::to_string).collect(), include_unlabeled: false };
    let mut unlabeled_results = vec![];
    let mut check_ul = |id: &str, f: QueryFilters, expected_labeled: bool, expected_unlabeled: bool, rows: &mut Vec<Value>, add: &mut dyn FnMut(&str,bool,&str)| {
        let ids = fts_ids(&c, "Signal", &f); let has_l = ids.contains(&labeled.id); let has_u = ids.contains(&unlabeled.id);
        rows.push(json!({"id":id,"params":f,"expected":{"labeled":expected_labeled,"unlabeled":expected_unlabeled},"actual":{"labeled":has_l,"unlabeled":has_u,"ids":ids},"pass": has_l==expected_labeled && has_u==expected_unlabeled}));
        add(id, has_l==expected_labeled && has_u==expected_unlabeled, &format!("ids={ids:?}"));
    };
    check_ul("no_filter_includes_labeled_and_unlabeled", QueryFilters::default(), true, true, &mut unlabeled_results, &mut add);
    check_ul("discipline___unlabeled___positive", uq(None, Some("__unlabeled__"), vec![]), false, true, &mut unlabeled_results, &mut add);
    check_ul("function___unlabeled___positive", uq(Some("__unlabeled__"), None, vec![]), false, true, &mut unlabeled_results, &mut add);
    check_ul("transition_plus_general_academic_excludes_unlabeled", uq(Some("transition"), Some("general_academic"), vec![]), true, false, &mut unlabeled_results, &mut add);
    check_ul("corpus_manual_includes_both", uq(None, None, vec!["manual_entry"]), true, true, &mut unlabeled_results, &mut add);
    check_ul("corpus_builtin_excludes_manual", uq(None, None, vec!["builtin_normative"]), false, false, &mut unlabeled_results, &mut add);
    let empty_tags_default_other: bool = c.query_row("SELECT json_array_length(function_tags_json)=0 AND function_tags_source='none' FROM reference_items WHERE id=?1", params![unlabeled.id], |r| r.get(0)).unwrap();
    add("p2_ref_3_empty_array_not_other", empty_tags_default_other, "empty [] stored, not 'other'");

    // ---------------- P2-REF-4 open_license enums / negatives ----------------
    let license = json!({"license_id":"CC0-1.0","license_url":"https://creativecommons.org/publicdomain/zero/1.0/","attribution":"Fixture attribution text","license_evidence_hash":sha("synthetic-open-license-evidence"),"verified_at":"2026-12-25T00:00:00Z"}).to_string();
    let valid_ol = try_sql(&c, "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status,function_tags_json,function_tags_source,license_meta_json) VALUES(?1,?2,?3,?4,?5,'open_license','quote_verified',?6,'user_selected',?7)",
        &[&"ref_open_license_0001", &"Open license sample: signal reporting in methods.", &sha("Open license sample: signal reporting in methods."), &"Open License Fixture", &"CC0 fixture p. 3", &json!(["method"]).to_string(), &license]);
    let ol_view: Option<String> = c.query_row("SELECT corpus_type FROM reference_chunks WHERE reference_item_id='ref_open_license_0001'", [], |r| r.get(0)).ok();
    reference::rebuild_reference_fts(&c).unwrap();
    let ol_fts = fts_ids(&c, "license", &QueryFilters::default());
    let neg_sqls: Vec<(&str, String, Vec<String>)> = vec![
        ("open_license_missing_meta", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'S','L','open_license','quote_verified')".into(), vec!["ref_open_neg_nometa".into(), "x".into(), sha("x")]),
        ("open_license_incomplete_meta", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status,license_meta_json) VALUES(?1,?2,?3,'S','L','open_license','quote_verified','{}')".into(), vec!["ref_open_neg_partial".into(), "x".into(), sha("x")]),
        ("builtin_exemplar_rejected", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status,pattern_kind,applicability,builtin_catalog_id,builtin_version) VALUES(?1,?2,?3,'S','L','builtin_normative','builtin_normative','exemplar_analysis','A','C','1')".into(), vec!["ref_builtin_neg_exemplar".into(), "x".into(), sha("x")]),
        ("builtin_sentence_template_rejected", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status,pattern_kind,applicability,builtin_catalog_id,builtin_version) VALUES(?1,?2,?3,'S','L','builtin_normative','builtin_normative','sentence_template','A','C','1')".into(), vec!["ref_builtin_neg_template".into(), "x".into(), sha("x")]),
        ("manual_cannot_claim_verified", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'S','L','manual_entry','quote_verified')".into(), vec!["ref_manual_neg_verified".into(), "x".into(), sha("x")]),
        ("pdf_favorite_missing_source", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'S','L','pdf_favorite','quote_verified')".into(), vec!["ref_fav_neg_source".into(), "x".into(), sha("x")]),
        ("unknown_provenance_rejected", "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'S','L','scraped_web','user_supplied_unverified')".into(), vec!["ref_bad_provenance".into(), "x".into(), sha("x")]),
    ];
    let mut neg_results = vec![];
    for (id, sql, args) in &neg_sqls {
        let r = c.execute(sql, rusqlite::params_from_iter(args.iter()));
        neg_results.push(json!({"id": id, "rejected": r.is_err(), "error": r.err().map(|e| e.to_string().chars().take(220).collect::<String>())}));
        add(id, neg_results.last().unwrap()["rejected"] == true, "negative SQL rejected");
    }
    let long = "x".repeat(1201);
    let r = try_sql(&c, "INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'S','L','manual_entry','user_supplied_unverified')", &[&"ref_manual_neg_long", &long.as_str(), &sha(&long)]);
    neg_results.push(json!({"id":"quote_over_1200_rejected","rejected":r.is_err(),"error":r.err()}));
    add("quote_over_1200_rejected", r2(&neg_results), "1201 chars rejected");
    add("p2_ref_4_open_license_valid", valid_ol.is_ok() && ol_view.as_deref() == Some("open_license") && ol_fts.contains(&"ref_open_license_0001".into()), &format!("view={ol_view:?} fts_hits={ol_fts:?}"));

    // ---------------- P2-REF-5 hash golden / properties ----------------
    let golden = reference::golden_candidate_payload();
    let canon = reference::canonical_json(&golden).unwrap();
    let gh = reference::sha256_hex(canon.as_bytes());
    let expected = "6da67213f1c42c73a63883bcbe86d3e6c69e9d168b087eeea2e7b169c539707e";
    add("p2_ref_5_canonical_golden", gh == expected, &format!("computed={gh} expected={expected}"));
    let mut variants = vec![];
    let mut vary = |name: &str, f: &dyn Fn(&mut Value)| { let mut v = golden.clone(); f(&mut v); let h = reference::canonical_json_hash(&v).unwrap(); variants.push(json!({"variant":name,"hash":h,"differs":h!=gh})); };
    vary("same_clone", &|_|{});
    vary("different_request_id", &|v| { v["request_id"]="req_golden_0002".into(); });
    vary("different_quote", &|v| { v["candidates"][0]["quote"]="A different quote about contrast.".into(); v["candidates"][0]["quote_hash"]=json!(sha("A different quote about contrast.")); });
    vary("different_filter", &|v| { v["filters"]["function"]=json!("limitation"); });
    vary("different_rank", &|v| { v["candidates"][0]["rank"]=json!(2); });
    vary("different_allowed_order", &|v| { v["allowed_reference_ids"]=json!(["ref_builtin_signal_contrast_01"]); });
    add("p2_ref_5_properties", variants[0]["differs"]==false && variants[1]["differs"]==true && variants[2]["differs"]==true && variants[3]["differs"]==true && variants[4]["differs"]==true, "same stable; request/quote/filter/rank change hash");
    let rr = RetrievalRequest { request_id:"req_hash_0001".into(), query:"contrast".into(), filters:QueryFilters::default(), prompt_version:"retrieval-curation.prompt.v1".into(), limit:8 };
    let r1 = reference::retrieve(&c,&rr).unwrap(); let r2 = reference::retrieve(&c,&rr).unwrap();
    let mut rr2=rr.clone(); rr2.request_id="req_hash_0002".into(); let r3=reference::retrieve(&c,&rr2).unwrap();
    let empty1=reference::retrieve(&c,&RetrievalRequest{request_id:"req_empty_hash_1".into(),query:"zzzznotfound".into(),filters:QueryFilters::default(),prompt_version:"retrieval-curation.prompt.v1".into(),limit:8}).unwrap();
    add("p2_ref_5_retrieve_stability", r1.candidate_set_hash==r2.candidate_set_hash && r1.candidate_set_hash!=r3.candidate_set_hash && r1.candidates.len()>0 && empty1.candidates.is_empty() && empty1.candidate_set_hash.len()==64, &format!("stable={} diff_request={} empty_hash={}", r1.candidate_set_hash, r1.candidate_set_hash!=r3.candidate_set_hash, empty1.candidate_set_hash));

    // ---------------- P2-REF-6 ligature / hyphen FTS ----------------
    let lig_items = vec![
        ("ref_lig_findings_0001", "The ﬁndings show a signiﬁcant effect in the deﬁnition of the ﬂuorescence signal."),
        ("ref_lig_analy_0002", "This paragraph deliberately writes analy-\nsis across a visual line break."),
        ("ref_lig_partial_0003", "A partial word from a drag: naly-\nsis is not the full word."),
        ("ref_lig_official_0004", "The oﬃcial report calls the diﬀerence modest."),
    ];
    for (id, q) in &lig_items {
        let h=sha(q);
        try_sql(&c,"INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES(?1,?2,?3,'Ligature fixture','p.1','manual_entry','user_supplied_unverified')",&[id, q, &h]).unwrap();
        reference::rebuild_reference_fts(&c).unwrap();
    }
    let mut lig_q = vec![];
    for (label, query, expect_present, expect_absent) in [
        ("findings_ascii", "findings", vec!["ref_lig_findings_0001"], vec![]),
        ("findings_ligature", "ﬁndings", vec!["ref_lig_findings_0001"], vec![]),
        ("fluorescence_ascii", "fluorescence", vec!["ref_lig_findings_0001"], vec![]),
        ("fluorescence_ligature", "ﬂuorescence", vec!["ref_lig_findings_0001"], vec![]),
        ("full_word_analy_sis_space", "analy sis", vec!["ref_lig_analy_0002"], vec![]),
        ("full_word_analy_hyphen_newline", "analy-\nsis", vec!["ref_lig_analy_0002"], vec![]),
        ("full_word_analysis_dehyphenated", "analysis", vec!["ref_lig_analy_0002"], vec!["ref_lig_partial_0003"]),
        ("partial_naly_sis_space", "naly sis", vec!["ref_lig_partial_0003"], vec![]),
        ("partial_naly_sis_hyphen", "naly-\nsis", vec!["ref_lig_partial_0003"], vec![]),
        ("partial_nalysis_dehyphenated", "nalysis", vec!["ref_lig_partial_0003"], vec!["ref_lig_analy_0002"]),
        ("negative_analysis_does_not_match_partial", "analysis", vec![], vec!["ref_lig_partial_0003"]),
    ] {
        let ids = fts_ids(&c, query, &QueryFilters::default());
        let ok = expect_present.iter().all(|x| ids.contains(&x.to_string())) && expect_absent.iter().all(|x| !ids.contains(&x.to_string()));
        lig_q.push(json!({"label":label,"query":query,"ids":ids,"expected_present":expect_present,"expected_absent":expect_absent,"pass":ok}));
        add(&format!("p2_ref_6_{label}"), ok, &format!("ids={ids:?}"));
    }
    let raw_before: String = c.query_row("SELECT quote FROM reference_items WHERE id='ref_lig_analy_0002'", [], |r| r.get(0)).unwrap();
    let raw_hash_before: String = c.query_row("SELECT quote_hash FROM reference_items WHERE id='ref_lig_analy_0002'", [], |r| r.get(0)).unwrap();
    reference::rebuild_reference_fts(&c).unwrap();
    let raw_after: String = c.query_row("SELECT quote FROM reference_items WHERE id='ref_lig_analy_0002'", [], |r| r.get(0)).unwrap();
    let raw_hash_after: String = c.query_row("SELECT quote_hash FROM reference_items WHERE id='ref_lig_analy_0002'", [], |r| r.get(0)).unwrap();
    let rebuilt_hits = fts_ids(&c, "analysis", &QueryFilters::default());
    add("p2_ref_6_raw_quote_hash_unchanged_and_rebuild", raw_before==raw_after && raw_before=="This paragraph deliberately writes analy-\nsis across a visual line break." && raw_hash_before==raw_hash_after && raw_hash_after==sha(&raw_before) && rebuilt_hits.contains(&"ref_lig_analy_0002".into()), &format!("raw={raw_before:?} hash_stable={} rebuilt_hits={rebuilt_hits:?}", raw_hash_before==raw_hash_after));
    add("p2_ref_6_negative_token", fts_ids(&c, "notarealtokenthatshouldnevermatch", &QueryFilters::default()).is_empty(), "unknown token -> 0");

    // ---------------- P2-REF-8 favorite promotion / manual qualification ----------------
    let doc_id="doc_ref_fixture"; let hl_id="hl_ref_fixture"; let quote="A favorite passage about evidence and signaling.";
    c.execute("INSERT INTO documents(id,title,source_filename,stored_path,sha256,page_count,text_layer_status,metadata_origin) VALUES(?1,'Promotion fixture','f.pdf','pdfs/f.pdf',?2,1,'ok','user')", params![doc_id, &format!("{:064x}", 0x77u64)]).unwrap();
    c.execute("INSERT INTO document_pages(id,document_id,page_index,width_pt,height_pt,has_text_layer,extraction_status,extractor_version) VALUES('pg_ref_fixture',?1,1,595,842,1,'extracted','test')", params![doc_id]).unwrap();
    c.execute("INSERT INTO document_blocks(id,document_id,page_index,order_index,text,text_hash,kind) VALUES('blk_ref_fixture',?1,1,0,?2,?3,'body')", params![doc_id, quote, sha(quote)]).unwrap();
    let anchor = json!({"schema_version":"anchor.v1","quote":quote,"page_index":1}).to_string();
    c.execute("INSERT INTO highlights(id,document_id,quote,quote_hash,anchor_json,kind,is_favorite) VALUES(?1,?2,?3,?4,?5,'highlight',0)", params![hl_id, doc_id, quote, sha(quote), anchor]).unwrap();
    let not_fav = reference::promote_favorite_highlight(&c, hl_id).is_err();
    c.execute("UPDATE highlights SET is_favorite=1 WHERE id=?1", params![hl_id]).unwrap();
    let promoted = reference::promote_favorite_highlight(&c, hl_id);
    let dup = reference::promote_favorite_highlight(&c, hl_id).is_err();
    let promo_ok = not_fav && promoted.is_ok() && dup;
    if let Ok(p) = &promoted { add("p2_ref_8_promote_favorite", promo_ok && p.provenance=="pdf_favorite" && p.verification_status=="quote_verified" && p.page_index==Some(1), &format!("promoted={} duplicate_rejected={dup}", p.id)); } else { add("p2_ref_8_promote_favorite", false, &format!("not_fav={not_fav} err={promoted:?}")); }
    let manual_too_long = reference::insert_manual_entry(&c, &ManualEntryInput{source_title:"S".into(),quote:"x".repeat(1201),locator:"L".into(),..Default::default()}).is_err();
    add("p2_ref_8_manual_limits", manual_too_long, "1201-char manual quote rejected");

    let passed = checks.iter().filter(|x| x["passed"]==true).count();
    let report_out = json!({
        "schema_version":"p2-reference-evidence.v1", "generated_at": now(),
        "checks_total": checks.len(), "checks_passed": passed, "all_checks_pass": passed==checks.len(),
        "checks": checks,
        "migration": {"to_version": report.to_version, "applied": report.applied, "tables": tables, "views": views, "user_version": c.query_row("PRAGMA user_version", [], |r| r.get::<_,i64>(0)).unwrap(), "backup_path": report.backup_path, "integrity_check": report.integrity_check, "foreign_key_violations": report.foreign_key_violations},
        "state_transitions": transitions,
        "unlabeled": {"labeled_id": labeled.id, "unlabeled_id": unlabeled.id, "results": unlabeled_results},
        "open_license": {"valid_inserted": valid_ol.is_ok(), "corpus_view": ol_view, "fts_hits": ol_fts, "negatives": neg_results},
        "candidate_set_hash": {"golden_payload": golden, "canonical_json": canon, "computed_sha256": gh, "python_independent_expected": expected, "variants": variants, "retrieve_stable_hash": r1.candidate_set_hash, "empty_hash": empty1.candidate_set_hash},
        "ligature_fts": {"queries": lig_q, "raw_quote_before": raw_before, "raw_quote_after": raw_after, "raw_quote_hash_before": raw_hash_before, "raw_quote_hash_after": raw_hash_after, "rebuilt_hits_analysis": rebuilt_hits},
        "promotion": {"non_favorite_rejected": not_fav, "duplicate_rejected": dup, "promoted": promoted.as_ref().ok().map(item_brief)},
        "views_sanity": counts,
    });
    std::fs::write(&out_path, serde_json::to_string_pretty(&report_out).unwrap()+"\n").unwrap();
    println!("{}", json!({"checks":checks.len(),"passed":passed,"all":passed==checks.len(),"out":out_path}));
    drop(c); let _ = std::fs::remove_dir_all(&root);
}

fn r2(v: &[Value]) -> bool { v.last().and_then(|x| x["rejected"].as_bool()).unwrap_or(false) }
