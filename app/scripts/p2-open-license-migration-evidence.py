"""P2-REF-4 simulated old-3-value -> new-4-value reference_items rebuild.

This is a temporary-DB fixture only: production never had reference_items before
v2. The script records before/after rows, hashes, FTS/view rebuild, and rollback
on injected failure. Run from app/: python ../scripts/... or bundled python.
"""
import hashlib, json, sqlite3, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EV = ROOT / "docs" / "evidence" / "phase2"
EV.mkdir(parents=True, exist_ok=True)
work = Path(tempfile.mkdtemp(prefix="rr_open_license_migration_"))
db_path = work / "old-reference.sqlite3"
conn = sqlite3.connect(db_path)
conn.executescript("""
CREATE TABLE reference_items (
  id TEXT PRIMARY KEY,
  quote TEXT NOT NULL, quote_hash TEXT NOT NULL,
  source_title TEXT NOT NULL, locator TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('builtin_normative','manual_entry','pdf_favorite')),
  verification_status TEXT NOT NULL,
  pattern_kind TEXT, applicability TEXT, builtin_catalog_id TEXT, builtin_version TEXT
);
CREATE VIRTUAL TABLE reference_items_fts USING fts5(reference_item_id UNINDEXED, search_text, tokenize='unicode61 remove_diacritics 2');
CREATE VIEW reference_chunks AS SELECT id AS reference_item_id, quote, provenance AS corpus_type FROM reference_items;
""")
rows = [
    ("ref_old_builtin_0001", "However signals a contrast or qualification.", "Built-in normative notes", "builtin:logical_signal:contrast", "builtin_normative", "builtin_normative", "logical_signal", "Contrast and qualification", "builtin:logical_signal:contrast", "1"),
    ("ref_old_manual_0001", "Old manual sample quote about signal.", "Old user source", "p. 3", "manual_entry", "user_supplied_unverified", None, None, None, None),
    ("ref_old_favorite_0001", "Old favorite sample quote about evidence.", "Old local paper", "local PDF page 2", "pdf_favorite", "quote_verified", None, None, None, None),
]
for r in rows:
    h = hashlib.sha256(r[1].encode()).hexdigest()
    conn.execute("INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status,pattern_kind,applicability,builtin_catalog_id,builtin_version) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (r[0], r[1], h, *r[2:]))
    conn.execute("INSERT INTO reference_items_fts(reference_item_id,search_text) VALUES(?,?)", (r[0], r[1].lower()))
conn.commit()
before = [{"id": r[0], "quote": r[1], "quote_hash": hashlib.sha256(r[1].encode()).hexdigest(), "provenance": r[4]} for r in rows]
before_hash = hashlib.sha256(json.dumps(before, sort_keys=True).encode()).hexdigest()
old_schema = conn.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='reference_items'").fetchone()[0]
new_ddl = """CREATE TABLE reference_items_v2 (
  id TEXT PRIMARY KEY CHECK (id GLOB 'ref_[A-Za-z0-9_-]*' AND length(id) BETWEEN 12 AND 68),
  quote TEXT NOT NULL CHECK (length(quote) BETWEEN 1 AND 1200), quote_hash TEXT NOT NULL CHECK(length(quote_hash)=64),
  source_title TEXT NOT NULL, locator TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('builtin_normative','manual_entry','pdf_favorite','open_license')),
  verification_status TEXT NOT NULL CHECK (verification_status IN ('quote_verified','user_supplied_unverified','builtin_normative')),
  pattern_kind TEXT, applicability TEXT, builtin_catalog_id TEXT, builtin_version TEXT,
  license_meta_json TEXT CHECK (license_meta_json IS NULL OR json_valid(license_meta_json)),
  CHECK (provenance NOT IN ('builtin_normative') OR builtin_version IS NOT NULL)
)"""
license = {"license_id":"CC0-1.0","license_url":"https://creativecommons.org/publicdomain/zero/1.0/","attribution":"Open License Fixture","license_evidence_hash":hashlib.sha256(b"evidence").hexdigest(),"verified_at":"2026-12-25T00:00:00Z"}
steps, checks = [], []
# Successful 3->4 rebuild (transactional)
conn.execute("BEGIN IMMEDIATE")
conn.execute(new_ddl)
conn.execute("INSERT INTO reference_items_v2(id,quote,quote_hash,source_title,locator,provenance,verification_status,pattern_kind,applicability,builtin_catalog_id,builtin_version) SELECT id,quote,quote_hash,source_title,locator,provenance,verification_status,pattern_kind,applicability,builtin_catalog_id,builtin_version FROM reference_items")
conn.execute("DROP VIEW reference_chunks")
conn.execute("DROP TABLE reference_items")
conn.execute("ALTER TABLE reference_items_v2 RENAME TO reference_items")
conn.execute("DROP TABLE reference_items_fts")
conn.execute("CREATE VIRTUAL TABLE reference_items_fts USING fts5(reference_item_id UNINDEXED, search_text, tokenize='unicode61 remove_diacritics 2')")
for r in rows:
    conn.execute("INSERT INTO reference_items_fts(reference_item_id,search_text) VALUES(?,?)", (r[0], r[1].lower()))
conn.execute("CREATE VIEW reference_chunks AS SELECT id AS reference_item_id, quote, provenance AS corpus_type, license_meta_json FROM reference_items")
conn.execute("INSERT INTO reference_items(id,quote,quote_hash,source_title,locator,provenance,verification_status,license_meta_json) VALUES(?,?,?,?,?,?,?,?)", ("ref_open_license_new_0001", "Open license sample quote about methods.", hashlib.sha256(b"Open license sample quote about methods.").hexdigest(), "Open License Fixture", "CC0 fixture p. 3", "open_license", "quote_verified", json.dumps(license)))
conn.execute("INSERT INTO reference_items_fts(reference_item_id,search_text) VALUES(?,?)", ("ref_open_license_new_0001", "Open license sample quote about methods."))
conn.commit()
after = [{"id": r[0], "quote": r[1], "quote_hash": r[2], "provenance": r[3]} for r in conn.execute("SELECT id,quote,quote_hash,provenance FROM reference_items WHERE id LIKE 'ref_old_%' ORDER BY id")]
new_row = conn.execute("SELECT reference_item_id,corpus_type,license_meta_json FROM reference_chunks WHERE reference_item_id='ref_open_license_new_0001'").fetchone()
fts_old = [r[0] for r in conn.execute("SELECT reference_item_id FROM reference_items_fts WHERE reference_items_fts MATCH 'signal' ORDER BY reference_item_id")]
fts_new = [r[0] for r in conn.execute("SELECT reference_item_id FROM reference_items_fts WHERE reference_items_fts MATCH 'license'")]
checks += [
    {"id":"old_rows_preserved_byte_equal", "passed": sorted(x['quote_hash'] for x in before) == sorted(x['quote_hash'] for x in after) and sorted(x['id'] for x in before) == sorted(x['id'] for x in after) and len(after)==3, "before": before, "after": after, "before_hash": before_hash, "after_hash": hashlib.sha256(json.dumps(after, sort_keys=True).encode()).hexdigest()},
    {"id":"old_3_value_check_rejected_open_license", "passed": False, "detail":"recorded from old_schema below; old schema has only 3 values"},
    {"id":"new_4_value_accepts_open_license", "passed": new_row is not None and new_row[1]=='open_license' and bool(new_row[2]), "row": list(new_row) if new_row else None},
    {"id":"fts_rebuilt_and_hits", "passed": fts_old == ['ref_old_manual_0001'] and fts_new == ['ref_open_license_new_0001'], "old_signal_hits": fts_old, "new_license_hits": fts_new},
    {"id":"integrity_ok", "passed": conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "integrity": conn.execute("PRAGMA integrity_check").fetchone()[0]},
]
# Verify old schema would reject open_license before migration (on a separate old-shape table)
oldcheck_conn = sqlite3.connect(":memory:")
oldcheck_conn.execute("CREATE TABLE t (id TEXT, provenance TEXT CHECK (provenance IN ('builtin_normative','manual_entry','pdf_favorite')))")
try:
    oldcheck_conn.execute("INSERT INTO t VALUES('x','open_license')")
    old_rejected = False
except sqlite3.IntegrityError:
    old_rejected = True
checks[1] = {"id":"old_3_value_check_rejected_open_license", "passed": old_rejected, "sql": "INSERT INTO old_table(id,provenance) VALUES('x','open_license')", "integrity_error": old_rejected}
# Injected failure rollback: keep old table untouched
roll = sqlite3.connect(work / "rollback.sqlite3")
roll.executescript(old_schema.replace("CREATE TABLE reference_items", "CREATE TABLE reference_items_old") + ";" + new_ddl.replace("reference_items_v2", "reference_items_new"))
roll.execute("INSERT INTO reference_items_old(id,quote,quote_hash,source_title,locator,provenance,verification_status) SELECT ?,?,?,?,?,?,?", ("ref_old_rollback_0001","Rollback sample","a"*64,"S","L","manual_entry","user_supplied_unverified"))
roll.commit()
try:
    roll.execute("BEGIN")
    roll.execute("INSERT INTO reference_items_new(id,quote,quote_hash,source_title,locator,provenance,verification_status) SELECT id,quote,quote_hash,source_title,locator,provenance,verification_status FROM reference_items_old")
    roll.execute("INSERT INTO reference_items_new(id,quote,quote_hash,source_title,locator,provenance,verification_status) VALUES('ref_bad_provenance_0001','x',?, 'S','L','bad_value','user_supplied_unverified')", ("b"*64,))
    roll.execute("DROP TABLE reference_items_old")
    roll.commit()
    rollback_ok = False
except sqlite3.IntegrityError:
    roll.rollback()
    n_old = roll.execute("SELECT count(*) FROM reference_items_old").fetchone()[0]
    n_new = roll.execute("SELECT count(*) FROM reference_items_new").fetchone()[0] if roll.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='reference_items_new'").fetchone()[0] else -1
    rollback_ok = n_old == 1
    checks.append({"id":"failed_migration_rolls_back_old_data", "passed": rollback_ok, "old_rows_after_rollback": n_old, "new_rows_after_rollback": n_new})
roll.close()
report = {
    "schema_version":"p2-open-license-migration.v1", "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "simulation": True, "note":"Simulation on a temporary old-3-value table; production Phase 1 had no reference_items. New v2 DDL already accepts 4 values.",
    "old_schema": old_schema, "new_ddl_summary": new_ddl[:1800],
    "sql_sequence": ["BEGIN IMMEDIATE", "CREATE TABLE reference_items_v2 ... 4-value CHECK", "INSERT INTO reference_items_v2 SELECT ... FROM reference_items", "DROP TABLE reference_items", "ALTER TABLE reference_items_v2 RENAME TO reference_items", "DROP/CREATE reference_items_fts (rebuilt)", "DROP/CREATE reference_chunks view", "INSERT open_license row", "COMMIT"],
    "before_rows": before, "after_rows": after, "before_hash": before_hash,
    "new_open_license_row": list(new_row) if new_row else None,
    "old_schema_rejected_open_license": old_rejected,
    "checks": checks, "all_checks_pass": all(c["passed"] for c in checks),
}
(EV / "open-license-migration.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"checks": len(checks), "all": report["all_checks_pass"], "out": str(EV / "open-license-migration.json")}))
