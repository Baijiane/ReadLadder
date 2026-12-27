-- Phase 5 v4: ONLY postread_outputs and self_check_attempts (+ indexes/constraints).
-- No translations or other tables. User-owned text only; no AI ghostwriting.

CREATE TABLE postread_outputs (
    id TEXT PRIMARY KEY CHECK (id GLOB 'po_[A-Za-z0-9_-]*' AND length(id) BETWEEN 12 AND 72),
    session_id TEXT NOT NULL REFERENCES reading_sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('retell','imitation','critical_note')),
    content TEXT NOT NULL CHECK (length(trim(content)) > 0 AND length(content) <= 20000),
    status TEXT NOT NULL CHECK (status IN ('draft','final')),
    source_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_refs_json)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX uq_postread_one_final ON postread_outputs(session_id) WHERE status = 'final';
CREATE UNIQUE INDEX uq_postread_one_draft_kind ON postread_outputs(session_id, kind) WHERE status = 'draft';
CREATE INDEX idx_postread_session ON postread_outputs(session_id);

CREATE TABLE self_check_attempts (
    id TEXT PRIMARY KEY CHECK (id GLOB 'sca_[A-Za-z0-9_-]*' AND length(id) BETWEEN 12 AND 72),
    session_id TEXT NOT NULL REFERENCES reading_sessions(id) ON DELETE CASCADE,
    questions_run_id TEXT REFERENCES skill_runs(id) ON DELETE SET NULL,
    answers_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_json)),
    checklist_run_id TEXT REFERENCES skill_runs(id) ON DELETE SET NULL,
    self_marks_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(self_marks_json)),
    status TEXT NOT NULL CHECK (status IN ('in_progress','completed','skipped')),
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    completed_at TEXT
);
CREATE INDEX idx_self_check_session ON self_check_attempts(session_id);
CREATE INDEX idx_self_check_questions_run ON self_check_attempts(questions_run_id);
CREATE INDEX idx_self_check_checklist_run ON self_check_attempts(checklist_run_id);
