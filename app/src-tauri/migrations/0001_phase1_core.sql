-- Phase 1 v1 core schema (8 business tables) + derived document_blocks_fts.
-- This is the formal Phase 1 schema, not the Phase 0 spike schema.
-- schema_migrations is created by the Rust migrator before this file runs.
-- Timestamps are UTC ISO-8601 text; business writes are transaction-scoped.

CREATE TABLE app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE model_providers (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('chat', 'embedding')),
    label TEXT NOT NULL CHECK (length(trim(label)) > 0),
    base_url TEXT NOT NULL CHECK (length(trim(base_url)) > 0),
    model TEXT NOT NULL CHECK (length(trim(model)) > 0),
    key_ref TEXT,
    dimension INTEGER CHECK (dimension IS NULL OR dimension > 0),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    last_test_status TEXT NOT NULL DEFAULT 'untested' CHECK (
        last_test_status IN (
            'untested', 'ready', 'not_configured', 'unsupported', 'auth_error',
            'not_found', 'rate_limited', 'network_error', 'dimension_error'
        )
    ),
    last_tested_at TEXT,
    pricing_json TEXT CHECK (pricing_json IS NULL OR json_valid(pricing_json)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (role)
);

CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    authors_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(authors_json)),
    year INTEGER CHECK (year IS NULL OR year BETWEEN 1000 AND 9999),
    venue TEXT,
    doi TEXT,
    source_filename TEXT NOT NULL CHECK (length(trim(source_filename)) > 0),
    stored_path TEXT NOT NULL CHECK (length(trim(stored_path)) > 0),
    sha256 TEXT NOT NULL UNIQUE CHECK (
        length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'
    ),
    page_count INTEGER NOT NULL CHECK (page_count > 0),
    text_layer_status TEXT NOT NULL CHECK (
        text_layer_status IN ('ok', 'partial', 'none')
    ),
    metadata_origin TEXT NOT NULL CHECK (
        metadata_origin IN ('pdf', 'user', 'mixed')
    ),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_opened_at TEXT
);

CREATE TABLE document_pages (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page_index INTEGER NOT NULL CHECK (page_index >= 1),
    printed_label TEXT,
    width_pt REAL NOT NULL CHECK (width_pt > 0),
    height_pt REAL NOT NULL CHECK (height_pt > 0),
    rotation INTEGER NOT NULL DEFAULT 0 CHECK (rotation IN (0, 90, 180, 270)),
    has_text_layer INTEGER NOT NULL CHECK (has_text_layer IN (0, 1)),
    extraction_status TEXT NOT NULL CHECK (
        extraction_status IN ('extracted', 'partial', 'no_text', 'error')
    ),
    extractor_version TEXT NOT NULL CHECK (length(trim(extractor_version)) > 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (document_id, page_index)
);

CREATE TABLE document_blocks (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page_index INTEGER NOT NULL CHECK (page_index >= 1),
    order_index INTEGER NOT NULL CHECK (order_index >= 0),
    parent_block_id TEXT REFERENCES document_blocks(id) ON DELETE SET NULL,
    text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 1200),
    text_hash TEXT NOT NULL CHECK (length(text_hash) = 64),
    rects_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(rects_json)),
    kind TEXT NOT NULL CHECK (
        kind IN (
            'body', 'heading', 'caption', 'table', 'formula',
            'reference_list', 'header_footer', 'other'
        )
    ),
    confidence REAL NOT NULL DEFAULT 0.0 CHECK (confidence >= 0.0 AND confidence <= 1.0),
    extractor_version TEXT NOT NULL DEFAULT 'block-extractor.v1'
        CHECK (length(trim(extractor_version)) > 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (document_id, page_index, order_index, extractor_version)
);

CREATE TABLE reading_sessions (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    goal_text TEXT NOT NULL CHECK (length(trim(goal_text)) > 0),
    goal_saved_at TEXT NOT NULL,
    initial_mode TEXT NOT NULL CHECK (
        initial_mode IN ('learning', 'checking', 'independent')
    ),
    current_mode TEXT NOT NULL CHECK (
        current_mode IN ('learning', 'checking', 'independent')
    ),
    status TEXT NOT NULL CHECK (
        status IN ('in_progress', 'completed', 'abandoned')
    ),
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ended_at TEXT
);

CREATE TABLE highlights (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES reading_sessions(id) ON DELETE SET NULL,
    block_id TEXT REFERENCES document_blocks(id) ON DELETE SET NULL,
    quote TEXT NOT NULL CHECK (length(trim(quote)) > 0),
    quote_hash TEXT NOT NULL CHECK (length(quote_hash) = 64),
    anchor_json TEXT NOT NULL CHECK (
        json_valid(anchor_json)
        AND json_extract(anchor_json, '$.schema_version') = 'anchor.v1'
        AND json_extract(anchor_json, '$.quote') = quote
    ),
    kind TEXT NOT NULL CHECK (kind IN ('highlight', 'note')),
    is_intensive INTEGER NOT NULL DEFAULT 0 CHECK (is_intensive IN (0, 1)),
    is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
    guess_text TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE learning_events (
    id TEXT PRIMARY KEY,
    session_id TEXT REFERENCES reading_sessions(id) ON DELETE SET NULL,
    document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
    block_id TEXT REFERENCES document_blocks(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL CHECK (
        event_type IN (
            'session_started', 'goal_saved', 'guess_saved', 'hint_triggered',
            'hint_dismissed', 'layer_opened', 'paragraph_labeled',
            'comparison_requested', 'output_saved', 'output_finalized',
            'self_check_started', 'self_check_skipped', 'mode_changed',
            'mode_suggestion_shown', 'mode_suggestion_accepted',
            'mode_suggestion_declined'
        )
    ),
    dedupe_key TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_documents_last_opened ON documents(last_opened_at);
CREATE INDEX idx_document_pages_document ON document_pages(document_id, page_index);
CREATE INDEX idx_document_blocks_document ON document_blocks(document_id, page_index, order_index);
CREATE INDEX idx_document_blocks_parent ON document_blocks(parent_block_id);
CREATE INDEX idx_reading_sessions_document ON reading_sessions(document_id);
CREATE UNIQUE INDEX uq_reading_sessions_in_progress
    ON reading_sessions(document_id) WHERE status = 'in_progress';
CREATE INDEX idx_highlights_document ON highlights(document_id, created_at);
CREATE INDEX idx_highlights_session ON highlights(session_id);
CREATE INDEX idx_highlights_block ON highlights(block_id);
CREATE INDEX idx_learning_events_session ON learning_events(session_id, created_at);
CREATE INDEX idx_learning_events_document ON learning_events(document_id, created_at);
CREATE INDEX idx_learning_events_type ON learning_events(event_type, created_at);
CREATE UNIQUE INDEX uq_learning_events_dedupe
    ON learning_events(dedupe_key) WHERE dedupe_key IS NOT NULL;

-- Phase 1 initial app settings (defaults only; no API keys).
INSERT INTO app_settings (key, value_json) VALUES
    ('mode.trigger_policy.learning', '"first_or_mark"'),
    ('mode.trigger_policy.checking', '"mark_only"'),
    ('mode.trigger_policy.independent', '"off"'),
    ('next_session_mode', 'null'),
    ('self_check_enabled', 'true'),
    ('translation_enabled', 'false'),
    ('fulltext_vector_enabled', 'false'),
    ('ui_preferences', '{}');

-- Phase 1 local block discovery index. Derived, rebuildable, not a business table.
CREATE VIRTUAL TABLE document_blocks_fts USING fts5(
    text,
    content = 'document_blocks',
    content_rowid = 'rowid',
    tokenize = "unicode61 remove_diacritics 2"
);

CREATE TRIGGER trg_document_blocks_ai AFTER INSERT ON document_blocks BEGIN
    INSERT INTO document_blocks_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER trg_document_blocks_ad AFTER DELETE ON document_blocks BEGIN
    INSERT INTO document_blocks_fts(document_blocks_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
END;

CREATE TRIGGER trg_document_blocks_au AFTER UPDATE ON document_blocks BEGIN
    INSERT INTO document_blocks_fts(document_blocks_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
    INSERT INTO document_blocks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
