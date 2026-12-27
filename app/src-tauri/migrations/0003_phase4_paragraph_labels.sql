-- Phase 4 v3: paragraph_labels only (the one authorized Phase 4 table).
-- User labels are the sole source of paragraph function labels; AI output may
-- only reference a skill_run id while the label revision remains current.
-- Changing a label creates a new revision, marks the old row non-current and
-- clears its ai_comparison_run_id (the old comparison is stale, not current).

CREATE TABLE paragraph_labels (
    id TEXT PRIMARY KEY CHECK (id GLOB 'plbl_[A-Za-z0-9_-]*' AND length(id) BETWEEN 14 AND 72),
    session_id TEXT NOT NULL REFERENCES reading_sessions(id) ON DELETE CASCADE,
    block_id TEXT NOT NULL REFERENCES document_blocks(id) ON DELETE CASCADE,
    user_label TEXT NOT NULL CHECK (user_label IN (
        'background','gap','purpose_hypothesis','method','result','interpretation',
        'limitation','implication','transition','other'
    )),
    custom_note TEXT CHECK (custom_note IS NULL OR length(custom_note) <= 2000),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
    ai_comparison_run_id TEXT REFERENCES skill_runs(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (session_id, block_id, revision),
    CHECK (is_current = 1 OR ai_comparison_run_id IS NULL)
);

CREATE UNIQUE INDEX uq_paragraph_labels_current
    ON paragraph_labels(session_id, block_id) WHERE is_current = 1;
CREATE INDEX idx_paragraph_labels_session ON paragraph_labels(session_id);
CREATE INDEX idx_paragraph_labels_block ON paragraph_labels(block_id);
