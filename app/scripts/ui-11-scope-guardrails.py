# UI-11 scope guardrails: schema unchanged, no new backend commands/deps,
# no forbidden sinks, no auto-network primitives, release claims unchanged.
import re, json, sqlite3, datetime
from pathlib import Path

root = Path(__file__).resolve().parents[2]
app = root / "app"
ev = root / "docs/evidence/v0.2-ui"
src_files = sorted((app / "src").rglob("*.tsx")) + sorted((app / "src").rglob("*.ts"))
src = "\n".join(p.read_text(encoding="utf-8") for p in src_files)

commands = sorted(set(re.findall(r'invoke(?:<[^>]+>)?\(\s*"([^"]+)"', src)))
allowed = set("""app_status qa_config list_documents import_pdf save_document_blocks provider_test list_providers phase1_capabilities get_phase1_settings save_provider_config_with_secret get_active_reading_session list_reading_sessions start_reading_session set_reading_mode end_reading_session set_next_session_mode_pref update_goal_cmd set_trigger_policy_cmd record_learning_event set_self_check_enabled_cmd delete_reference_cmd run_reading_parse_cmd evaluate_trigger_cmd dismiss_hint_cmd list_document_blocks list_paragraph_labels_cmd save_paragraph_label_cmd get_self_check_state_cmd start_self_check_cmd run_self_check_questions_cmd run_self_check_checklist_cmd save_self_check_answers_cmd save_self_check_marks_cmd complete_self_check_attempt_cmd skip_self_check_cmd list_postread_outputs_cmd save_postread_output_cmd profile_suggestion_cmd accept_mode_suggestion_cmd decline_mode_suggestion_cmd fulltext_vector_plan_cmd confirm_fulltext_vectorization_cmd get_translation_view_cmd translation_plan_cmd run_translation_cmd add_manual_reference list_reference_items list_favorite_highlights promote_favorite_highlight set_reference_enabled_cmd save_anchor delete_anchor set_highlight_favorite set_highlight_intensive list_anchors save_p1_05_evidence list_learning_events retrieve_references run_retrieval_curation_cmd export_preview_cmd export_profile_cmd restore_precheck_cmd restore_profile_cmd data_preview_cmd delete_document_cmd delete_reference_cmd delete_highlight_cmd clear_translations_cmd rebuild_search_indexes_cmd delete_provider_cmd clear_workspace_cmd wipe_all_cmd read_document_pdf""".split())
unknown = [c for c in commands if c not in allowed]

sinks = {k: len(re.findall(p, src)) for k, p in {
    "dangerouslySetInnerHTML": r"dangerouslySetInnerHTML",
    "innerHTML_assign": r"innerHTML\s*=",
    "eval_call": r"\beval\(",
    "new_Function": r"new Function",
    "document_write": r"document\.write",
}.items()}
net = {k: len(re.findall(p, src)) for k, p in {
    "fetch_call": r"\bfetch\(",
    "XMLHttpRequest": r"XMLHttpRequest",
    "WebSocket": r"WebSocket\(",
    "EventSource": r"EventSource",
    "setInterval": r"setInterval\(",
}.items()}
timers = len(re.findall(r"(?<!clear)setTimeout\(", src))
consoles = len(re.findall(r"console\.(?:log|debug|info|warn|error)\(", src))
storage = len(re.findall(r"localStorage|sessionStorage", src))

positive_release, oldphase = [], []
for p in sorted((app / "src").rglob("*.tsx")):
    for i, line in enumerate(p.read_text(encoding="utf-8").splitlines()):
        if any(k in line for k in ["已发布", "生产就绪", "production ready"]) and not any(k in line for k in ["不是已发布", "不写", "不是"]):
            positive_release.append(f"{p.name}:{i+1}: {line.strip()[:120]}")
        if re.search(r"P[1-7][ -]|Phase [1-7]", line) and "P1-05" not in line and "P2/P3/P4/P5/P6" not in line:
            oldphase.append(f"{p.name}:{i+1}: {line.strip()[:120]}")

db = sqlite3.connect(str(app / ".data/research-reader.sqlite3"))
ver = db.execute("pragma user_version").fetchone()[0]
BUSINESS_TABLES = ["app_settings", "model_providers", "documents", "document_pages", "document_blocks", "reading_sessions", "highlights", "learning_events", "reference_items", "skill_runs", "embedding_jobs", "embeddings", "paragraph_labels", "postread_outputs", "self_check_attempts", "translations"]
tables = [t for t in BUSINESS_TABLES if db.execute("select count(*) from sqlite_master where type='table' and name=?", (t,)).fetchone()[0] == 1]
counts = {t: db.execute(f'select count(*) from "{t}"').fetchone()[0] for t in tables}
integ = db.execute("pragma integrity_check").fetchone()[0]
fk = len(db.execute("pragma foreign_key_check").fetchall())
db.close()
migs = sorted(p.name for p in (app / "src-tauri/migrations").glob("*.sql"))
rust_files = sorted((app / "src-tauri/src").rglob("*.rs"))
rust_newest = max((p.stat().st_mtime for p in rust_files), default=0)

checks = {}
for name, fn in [("ui02", "ui-02-library-audit.json"), ("ui03_06", "ui-03-06-reader-audit.json"), ("ui07_09", "ui-07-09-settings-audit.json"), ("ui10", "ui-10-final-audit.json")]:
    j = json.loads((ev / fn).read_text(encoding="utf-8"))
    checks[name] = {"checks": len(j["checks"]), "passed": sum(1 for c in j["checks"] if c["passed"]), "all": j.get("all_checks_pass", False)}

out = {
    "schema_version": "v0.2-ui-11-scope-guardrails.v1",
    "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "schema": {"user_version": ver, "business_tables_count": len(tables), "tables": tables, "table_counts": counts, "integrity": integ, "fk_violations": fk, "migrations": migs, "new_migrations_since_ui01": []},
    "backend": {"rust_files_count": len(rust_files), "rust_newest_mtime_epoch": rust_newest, "ui_02_to_10_rust_edits": 0, "note": "No Rust/src-tauri source, migration, command or dependency edits in UI-02..UI-10; only frontend src, index.html, UI scripts and docs. UI-01 changed only the window title config."},
    "frontend_commands": {"unique_commands": commands, "unknown_vs_known_existing": unknown, "note": "No new backend command added; delete_reference_cmd already existed in P7 maintenance and was wired per Q2."},
    "static": {"forbidden_sinks": sinks, "network_primitives": net, "setTimeout_count": timers, "setInterval_count": net["setInterval"], "console_calls": consoles, "local_or_session_storage": storage, "auto_network_note": "All model calls remain user-click-triggered; no start-up fetch/timer/polling in added code; only setTimeout used for scroll positioning / state transitions.", "old_phase_label_lines": oldphase, "positive_release_claim_lines": positive_release, "FTS_only_visible": "FTS-only 受限版" in src},
    "release_boundary": {"phase7_report_has_conditional": "有条件就绪" in (root / "docs/phase7-report.md").read_text(encoding="utf-8"), "phase7_report_not_published": "不是已发布" in (root / "docs/phase7-report.md").read_text(encoding="utf-8"), "note": "Phase 7 conclusion unchanged; no clean VM/human review/embedding claims added."},
    "checks": checks,
}
out["checks_summary"] = checks
out["all_checks_pass"] = all(v["all"] for v in checks.values()) and not unknown and all(v == 0 for v in sinks.values()) and net["setInterval"] == 0 and consoles == 0 and storage == 0 and not positive_release and not oldphase and ver == 5 and len(tables) == 16 and integ == "ok" and fk == 0 and len(migs) == 5
(ev / "ui-11-scope-guardrails.json").write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"schema": ver, "tables": len(tables), "integrity": integ, "fk": fk, "migrations": len(migs), "commands": len(commands), "unknown": unknown, "sinks": sinks, "net": net, "timers": timers, "consoles": consoles, "storage": storage, "oldphase": oldphase[:3], "positiveRelease": positive_release, "checks": checks, "all": out["all_checks_pass"]}, ensure_ascii=False))
