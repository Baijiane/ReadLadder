//! v0.3 knowledge-pack update/rollback evidence.
//!
//! Runs against a fresh temp profile and a local HTTP test server that serves a
//! synthetic next version derived from the bundled pack (see
//! `app/scripts/v03/make_update_pack.py`). No real internet is used. Verifies:
//! explicit check (manifest only), confirmation + expected-version gates,
//! atomic update, disabled-choice preservation, old-version hiding, rollback,
//! and offline re-activation of the newer retained version.
use research_reader_lib::{db, knowledge, reference};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;

fn hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn retrieval_for(conn: &Connection, request_id: &str, query: &str) -> reference::RetrievalResult {
    let mut filters = reference::QueryFilters::default();
    filters.corpus_type = vec!["builtin_open_license".to_string()];
    reference::retrieve(
        conn,
        &reference::RetrievalRequest {
            request_id: request_id.into(),
            query: query.into(),
            filters,
            prompt_version: "retrieval-curation.prompt.v1".into(),
            limit: 8,
        },
    )
    .expect("retrieval should succeed")
}

fn first_ascii_words(text: &str) -> Vec<String> {
    let mut words: Vec<String> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 5 && w.chars().any(|c| c.is_ascii_alphabetic()))
        .map(|w| w.to_ascii_lowercase())
        .collect();
    words.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));
    words.dedup();
    words
}

fn find_token(conn: &Connection, target_id: &str, quote: &str) -> Option<String> {
    for w in first_ascii_words(quote) {
        let r = retrieval_for(conn, "req_p9_probe", &w);
        if r.candidates.iter().any(|c| c.reference_id == target_id) {
            return Some(w);
        }
    }
    None
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut manifest_url = String::new();
    let mut new_version = String::new();
    let mut out_dir = PathBuf::from(r"..\docs\evidence\v0.3-first-delivery");
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--manifest-url" => { i += 1; manifest_url = args[i].clone(); }
            "--new-version" => { i += 1; new_version = args[i].clone(); }
            "--out" => { i += 1; out_dir = args[i].clone().into(); }
            other => { eprintln!("unknown argument {other}"); std::process::exit(2); }
        }
        i += 1;
    }
    if manifest_url.trim().is_empty() || new_version.trim().is_empty() {
        eprintln!("usage: p9-update-evidence --manifest-url http://127.0.0.1:PORT/manifest.json --new-version VERSION [--out DIR]");
        std::process::exit(2);
    }
    let old_version = knowledge::BUNDLED_PACK_VERSION.to_string();
    if new_version == old_version {
        eprintln!("new version must differ from bundled version");
        std::process::exit(2);
    }
    std::fs::create_dir_all(&out_dir).unwrap();

    let root = std::env::temp_dir().join(format!("rr_p9_update_evidence_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("backups")).unwrap();
    let (conn, _report) = db::open_and_migrate(&root.join("research-reader.sqlite3"), &root.join("backups")).unwrap();

    let mut checks: Vec<Value> = vec![];
    macro_rules! add {
        ($id:expr, $ok:expr, $d:expr) => {{
            let ok: bool = $ok;
            checks.push(json!({"id": $id, "passed": ok, "detail": $d}));
        }};
    }
    let active = |c: &Connection| -> Value { knowledge::status(c).unwrap() };
    let count = |c: &Connection, sql: &str| -> i64 { c.query_row(sql, [], |r| r.get(0)).unwrap() };
    let total_rows = |c: &Connection| -> i64 { count(c, "SELECT COUNT(*) FROM reference_items") };
    let open_rows_for = |c: &Connection, v: &str| -> i64 {
        c.query_row(
            "SELECT COUNT(*) FROM reference_items WHERE provenance='builtin_open_license' AND knowledge_pack_version=?1",
            rusqlite::params![v],
            |r| r.get(0),
        ).unwrap()
    };

    let norm = reference::ensure_builtin_catalog(&conn).unwrap();
    let seed = knowledge::ensure_bundled_pack(&conn).unwrap();
    let base_status = active(&conn);
    let base_items = knowledge::items(&conn, &knowledge::KnowledgeItemFilter { include_disabled: Some(true), ..Default::default() }).unwrap();
    let base_total_rows = total_rows(&conn);
    let base_active = base_status["activeVersion"].as_str().unwrap_or("").to_string();
    add!(
        "p9_baseline_bundled_active_before_update",
        norm == 6 && seed == base_items.len() && base_active == old_version && base_items.len() >= 80 && base_total_rows == 6 + base_items.len() as i64 && base_status["versions"].as_array().map(|a| a.len()).unwrap_or(0) == 1,
        format!("normative={} seeded={} active={} items={} total_rows={} versions={}", norm, seed, base_active, base_items.len(), base_total_rows, base_status["versions"].as_array().map(|a| a.len()).unwrap_or(0))
    );

    // Choose a target to disable and a second target for retrieval visibility across versions.
    let disabled_item = base_items.iter().find(|x| x.is_enabled).cloned().unwrap();
    let target = base_items.iter().find(|x| x.is_enabled && x.id != disabled_item.id && first_ascii_words(&x.quote).len() >= 2).cloned().unwrap_or_else(|| base_items.iter().find(|x| x.id != disabled_item.id).cloned().unwrap());
    let token = find_token(&conn, &target.id, &target.quote).unwrap_or_else(|| target.quote.chars().take(24).collect::<String>());
    let old_ret = retrieval_for(&conn, "req_p9_old_0001", &token);
    let old_ret_ok = old_ret.candidates.iter().any(|c| c.reference_id == target.id) && old_ret.retrieval_mode == "fts";
    let off = reference::set_reference_enabled(&conn, &disabled_item.id, false).unwrap();
    add!(
        "p9_pre_update_baseline_target_retrievable_and_one_item_disabled",
        old_ret_ok && !off.is_enabled && !disabled_item.id.is_empty() && disabled_item.article_id_or_empty(),
        format!("token={:?} old_target={} old_retrieval_has_target={} disabled_id={} disabled_article={:?}", token, target.id, old_ret_ok, disabled_item.id, disabled_item.knowledge_article_id)
    );

    // Explicit check: manifest only, no rows changed.
    let before_check_total = total_rows(&conn);
    let check = knowledge::check_update(&conn, &manifest_url).expect("check_update should fetch only manifest from local test server");
    let check_ok = check["updateAvailable"] == true
        && check["currentVersion"] == old_version.as_str()
        && check["latestVersion"] == new_version.as_str()
        && check["latest"]["counts"]["items"].as_u64() == Some(base_items.len() as u64 as u64)
        && total_rows(&conn) == before_check_total
        && active(&conn)["activeVersion"] == old_version.as_str();
    add!(
        "p9_check_update_reads_manifest_only_no_install",
        check_ok,
        format!("check={} row_count_unchanged={} active={}", check, total_rows(&conn) == before_check_total, active(&conn)["activeVersion"])
    );

    // Gates: confirmation required, expected version must match; neither changes state.
    let no_confirm = knowledge::apply_update(&conn, &manifest_url, &new_version, false);
    let wrong_version = knowledge::apply_update(&conn, &manifest_url, "biomed-open-expected-mismatch", true);
    let gates_ok = no_confirm.as_ref().err().map(|e| e.contains("confirmation_required")).unwrap_or(false)
        && wrong_version.as_ref().err().map(|e| e.contains("expected_version_mismatch")).unwrap_or(false)
        && active(&conn)["activeVersion"] == old_version.as_str()
        && total_rows(&conn) == base_total_rows
        && open_rows_for(&conn, &new_version) == 0;
    add!(
        "p9_update_requires_confirmation_and_matching_expected_version",
        gates_ok,
        format!("no_confirm_err={:?} wrong_version_err={:?} active={} total_rows={}", no_confirm.as_ref().err(), wrong_version.as_ref().err(), active(&conn)["activeVersion"], total_rows(&conn))
    );

    // Apply the validated next version.
    let apply_result = knowledge::apply_update(&conn, &manifest_url, &new_version, true);
    let after_apply = active(&conn);
    let new_items_all = knowledge::items(&conn, &knowledge::KnowledgeItemFilter { include_disabled: Some(true), ..Default::default() }).unwrap();
    let new_version_rows = open_rows_for(&conn, &new_version);
    let old_version_rows = open_rows_for(&conn, &old_version);
    let states_ok = after_apply["versions"].as_array().map(|vs| {
        vs.iter().any(|v| v["version"] == new_version.as_str() && v["active"] == true && v["state"] == "active")
            && vs.iter().any(|v| v["version"] == old_version.as_str() && v["active"] == false && v["state"] == "superseded")
    }).unwrap_or(false);
    let update_log = after_apply["importLog"].as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null);
    let applied_ok = apply_result.is_ok()
        && after_apply["activeVersion"] == new_version.as_str()
        && after_apply["activeCounts"]["items"].as_u64() == Some(base_items.len() as u64)
        && new_version_rows == base_items.len() as i64
        && old_version_rows == base_items.len() as i64
        && total_rows(&conn) == base_total_rows + base_items.len() as i64
        && states_ok
        && update_log["action"] == "update"
        && update_log["fromVersion"] == old_version.as_str()
        && update_log["toVersion"] == new_version.as_str();
    add!(
        "p9_apply_update_activates_new_version_without_deleting_old_rows",
        applied_ok,
        format!("apply_err={:?} active={} new_rows={} old_rows={} total_rows={} (baseline {} + new {}) states_ok={} log={}", apply_result.as_ref().err(), after_apply["activeVersion"], new_version_rows, old_version_rows, total_rows(&conn), base_total_rows, base_items.len(), states_ok, update_log)
    );

    // The item disabled before the update must stay disabled in the new version (same article+quote).
    let new_counterpart = new_items_all.iter().find(|x| {
        x.knowledge_article_id == disabled_item.knowledge_article_id && x.quote_hash == disabled_item.quote_hash
    }).cloned();
    let disabled_old = reference::get_reference_item(&conn, &disabled_item.id).unwrap();
    let disabled_preserved = new_counterpart.as_ref().map(|x| !x.is_enabled && x.id != disabled_item.id && x.knowledge_pack_version.as_deref() == Some(new_version.as_str())).unwrap_or(false)
        && disabled_old.as_ref().map(|x| !x.is_enabled).unwrap_or(false);
    add!(
        "p9_update_preserves_user_disabled_choice_for_same_excerpt",
        disabled_preserved,
        format!("old_disabled_id={} new_counterpart={:?} old_still_disabled={:?}", disabled_item.id, new_counterpart.as_ref().map(|x| (&x.id, x.is_enabled, &x.knowledge_pack_version)), disabled_old.as_ref().map(|x| x.is_enabled))
    );

    // The new target row (same article+quote, new id) must be active and retrievable; the old id must not be.
    let new_target = new_items_all.iter().find(|x| x.knowledge_article_id == target.knowledge_article_id && x.quote_hash == target.quote_hash).cloned();
    let new_ret = retrieval_for(&conn, "req_p9_new_0001", &token);
    let new_target_ok = new_target.as_ref().map(|n| {
        n.id != target.id
            && n.is_enabled
            && new_ret.candidates.iter().any(|c| c.reference_id == n.id)
            && !new_ret.candidates.iter().any(|c| c.reference_id == target.id)
            && !new_ret.allowed_reference_ids.iter().any(|id| id == &target.id)
    }).unwrap_or(false);
    add!(
        "p9_after_update_retrieval_uses_new_id_and_hides_superseded_id",
        new_target_ok,
        format!("old_target={} new_target={:?} candidates_has_old={} candidates_has_new={}", target.id, new_target.as_ref().map(|x| &x.id), new_ret.candidates.iter().any(|c| c.reference_id == target.id), new_target.as_ref().map(|n| new_ret.candidates.iter().any(|c| c.reference_id == n.id)).unwrap_or(false))
    );

    // Visible library rows: only active version among builtin_open_license.
    let list_new = reference::list_reference_items(&conn, true).unwrap();
    let open_visible: Vec<&reference::ReferenceItem> = list_new.iter().filter(|x| x.provenance == "builtin_open_license").collect();
    let list_new_ok = open_visible.len() == base_items.len()
        && open_visible.iter().all(|x| x.knowledge_pack_version.as_deref() == Some(new_version.as_str()))
        && !list_new.iter().any(|x| x.id == target.id)
        && new_target.as_ref().map(|n| list_new.iter().any(|x| x.id == n.id)).unwrap_or(false);
    add!(
        "p9_list_reference_items_shows_only_active_pack_rows",
        list_new_ok,
        format!("visible_open={} expected={} old_id_visible={} new_id_visible={}", open_visible.len(), base_items.len(), list_new.iter().any(|x| x.id == target.id), new_target.as_ref().map(|n| list_new.iter().any(|x| x.id == n.id)).unwrap_or(false))
    );

    let check_after = knowledge::check_update(&conn, &manifest_url).expect("check after update");
    add!(
        "p9_check_update_after_install_reports_up_to_date",
        check_after["updateAvailable"] == false && check_after["currentVersion"] == new_version.as_str() && check_after["latestVersion"] == new_version.as_str(),
        format!("check_after={:?}", check_after.pointer("/updateAvailable"))
    );

    // Rollback gates and offline rollback to old version.
    let rb_unconfirmed = knowledge::rollback(&conn, &old_version, false);
    let rb_unknown = knowledge::rollback(&conn, "biomed-open-unknown-version", true);
    let rb_active = knowledge::rollback(&conn, &new_version, true);
    let rb_gates_ok = rb_unconfirmed.as_ref().err().map(|e| e.contains("confirmation_required")).unwrap_or(false)
        && rb_unknown.as_ref().err().map(|e| e.contains("not_found")).unwrap_or(false)
        && rb_active.as_ref().err().map(|e| e.contains("already_active")).unwrap_or(false)
        && active(&conn)["activeVersion"] == new_version.as_str();
    add!(
        "p9_rollback_requires_confirmation_known_superseded_version",
        rb_gates_ok,
        format!("unconfirmed={:?} unknown={:?} active_target={:?}", rb_unconfirmed.as_ref().err(), rb_unknown.as_ref().err(), rb_active.as_ref().err())
    );

    let rows_before_rb = total_rows(&conn);
    let rb = knowledge::rollback(&conn, &old_version, true);
    let after_rb = active(&conn);
    let old_ret2 = retrieval_for(&conn, "req_p9_rb_0001", &token);
    let list_old = reference::list_reference_items(&conn, true).unwrap();
    let open_old_visible: Vec<&reference::ReferenceItem> = list_old.iter().filter(|x| x.provenance == "builtin_open_license").collect();
    let rb_log = after_rb["importLog"].as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null);
    let rb_ok = rb.is_ok()
        && after_rb["activeVersion"] == old_version.as_str()
        && total_rows(&conn) == rows_before_rb
        && open_old_visible.len() == base_items.len()
        && open_old_visible.iter().all(|x| x.knowledge_pack_version.as_deref() == Some(old_version.as_str()))
        && old_ret2.candidates.iter().any(|c| c.reference_id == target.id)
        && !old_ret2.candidates.iter().any(|c| new_target.as_ref().map(|n| c.reference_id == n.id).unwrap_or(false))
        && rb_log["action"] == "rollback"
        && rb_log["fromVersion"] == new_version.as_str()
        && rb_log["toVersion"] == old_version.as_str();
    add!(
        "p9_rollback_reactivates_old_pack_offline_and_hides_new_rows",
        rb_ok,
        format!("rb_err={:?} active={} total_rows={} (unchanged={}) visible_open={} candidates_has_old={} candidates_has_new={} log={}", rb.as_ref().err(), after_rb["activeVersion"], total_rows(&conn), total_rows(&conn) == rows_before_rb, open_old_visible.len(), old_ret2.candidates.iter().any(|c| c.reference_id == target.id), new_target.as_ref().map(|n| old_ret2.candidates.iter().any(|c| c.reference_id == n.id)).unwrap_or(false), rb_log)
    );

    // Disabled choice still false on the old row after round-trip.
    let disabled_after_rb = reference::get_reference_item(&conn, &disabled_item.id).unwrap().map(|x| x.is_enabled).unwrap_or(true);
    add!(
        "p9_rollback_preserves_old_disabled_state",
        !disabled_after_rb,
        format!("old_disabled_id={} enabled_after_rollback={}", disabled_item.id, disabled_after_rb)
    );

    // Re-activate the retained newer version without any network download (rollback to newer).
    let rb_new = knowledge::rollback(&conn, &new_version, true);
    let after_rb_new = active(&conn);
    let ret_new2 = retrieval_for(&conn, "req_p9_rbnew_0001", &token);
    let rb_new_ok = rb_new.is_ok()
        && after_rb_new["activeVersion"] == new_version.as_str()
        && new_target.as_ref().map(|n| ret_new2.candidates.iter().any(|c| c.reference_id == n.id)).unwrap_or(false)
        && !ret_new2.candidates.iter().any(|c| c.reference_id == target.id);
    add!(
        "p9_retained_newer_version_can_be_reactivated_offline",
        rb_new_ok,
        format!("rb_new_err={:?} active={} new_target_retrievable={}", rb_new.as_ref().err(), after_rb_new["activeVersion"], new_target.as_ref().map(|n| ret_new2.candidates.iter().any(|c| c.reference_id == n.id)).unwrap_or(false))
    );

    // Integrity after all transitions.
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
    let fk: i64 = conn.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0)).unwrap();
    add!("p9_integrity_and_foreign_keys_after_update_rollback", integrity == "ok" && fk == 0, format!("integrity={} fk_violations={}", integrity, fk));

    let passed = checks.iter().filter(|c| c["passed"] == true).count();
    let final_status = active(&conn);
    let out = json!({
        "schema_version": "p9-v03-update-rollback-evidence.v1",
        "generated_at_epoch_ms": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis(),
        "checks_total": checks.len(),
        "checks_passed": passed,
        "all_checks_pass": passed == checks.len(),
        "checks": checks,
        "versions_tested": {"bundled": old_version, "synthetic_next": new_version, "note": "Synthetic local derivative of bundled excerpts for update/rollback mechanics only; not shipped and not a claim of new corpus content."},
        "manifest_url_used": manifest_url,
        "counts": {"bundled_items": base_items.len(), "normative": norm, "rows_initial": base_total_rows, "rows_after_update": rows_before_rb, "rows_final": total_rows(&conn), "old_version_rows": open_rows_for(&conn, &old_version), "new_version_rows": open_rows_for(&conn, &new_version)},
        "disabled_choice": {"old_id": disabled_item.id, "new_id": new_counterpart.as_ref().map(|x| &x.id), "disabled_before": true, "disabled_after_update": new_counterpart.as_ref().map(|x| !x.is_enabled), "disabled_after_rollback": !disabled_after_rb},
        "retrieval": {"token": token, "old_target_id": target.id, "new_target_id": new_target.as_ref().map(|x| &x.id)},
        "final_active_version": final_status["activeVersion"],
        "final_versions": final_status["versions"].as_array().map(|a| a.iter().map(|v| json!({"version": v["version"], "state": v["state"], "active": v["active"], "source": v["source"]})).collect::<Vec<_>>()).unwrap_or_default(),
        "import_log": final_status["importLog"].as_array().map(|a| a.iter().map(|l| json!({"action": l["action"], "fromVersion": l["fromVersion"], "toVersion": l["toVersion"], "status": l["status"]})).collect::<Vec<_>>()).unwrap_or_default(),
        "checks_summary": {"versions_seen": final_status["versions"].as_array().map(|a| a.len()).unwrap_or(0), "import_log_entries": final_status["importLog"].as_array().map(|a| a.len()).unwrap_or(0)},
        "notes": [
            "Fresh temp profile, local HTTP test server on 127.0.0.1 only; no real network, no provider key, no OS credential store touched.",
            "Synthetic next version preserves all excerpts, license evidence and article metadata; only version, generated_at, item ids/catalog ids and file checksums differ.",
            "The update check is user-triggered only; startup seeds the bundled pack and does not call check_update/apply_update."
        ]
    });
    let _ = hex64(&"0".repeat(64));
    let _ = HashSet::<String>::new();
    let out_path = out_dir.join("p9-update-rollback-evidence.json");
    std::fs::write(&out_path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
    println!("p9 update/rollback evidence: {}/{} checks passed -> {}", passed, checks.len(), out_path.display());
    for c in out["checks"].as_array().unwrap() {
        if c["passed"] != true { println!("FAIL {} :: {}", c["id"], c["detail"]); }
    }
    if passed != checks.len() { std::process::exit(1); }
}

trait ArticleEmpty {
    fn article_id_or_empty(&self) -> bool;
}
impl ArticleEmpty for reference::ReferenceItem {
    fn article_id_or_empty(&self) -> bool {
        self.knowledge_article_id.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
    }
}
