-- v0.6 / Phase 8: learning & library organization (additive only).
--
-- Adds: folders (documents.folder_id), title provenance (documents.title_source),
-- annotation style for highlights (annotation_style; `kind` is untouched: an
-- underline is kind='highlight' + style='underline', a note is kind='note' +
-- style='note'), word book, sentence book, and translation marks.
--
-- `highlights.kind` CHECK is deliberately NOT rebuilt; existing rows keep
-- working and get the style that matches their kind via the column default:
--   highlight rows -> 'highlight', note rows -> 'note'.
-- Existing documents default to title_source='filename' and folder_id=NULL.

-- 1) Folders -----------------------------------------------------------------
CREATE TABLE folders (
    id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 10 AND 72 AND id GLOB 'fd_*'),
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 40),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- "uniqueness if sensible": folder names are unique case-insensitively.
CREATE UNIQUE INDEX uq_folders_name_nocase ON folders(name COLLATE NOCASE);

-- 2) Documents: folder membership + title provenance ---------------------------
-- SQLite allows ADD COLUMN with REFERENCES as long as the default is NULL.
ALTER TABLE documents ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN title_source TEXT NOT NULL DEFAULT 'filename'
    CHECK (title_source IN ('filename','auto','user'));

CREATE INDEX idx_documents_folder ON documents(folder_id);

-- 3) Highlights: display style (underline = highlight kind + underline style) --
ALTER TABLE highlights ADD COLUMN annotation_style TEXT NOT NULL DEFAULT 'highlight'
    CHECK (annotation_style IN ('highlight','underline','note'));

-- Backfill: legacy note rows keep kind='note' and should display as notes.
UPDATE highlights SET annotation_style = 'note' WHERE kind = 'note';

-- 4) Word book ---------------------------------------------------------------
-- term_key is normalized (lowercase, trimmed, collapsed whitespace) and unique;
-- saving the same term again updates the existing entry in place.
CREATE TABLE word_book_entries (
    id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 10 AND 72 AND id GLOB 'wb_*'),
    term TEXT NOT NULL CHECK (length(trim(term)) BETWEEN 1 AND 120),
    term_key TEXT NOT NULL CHECK (length(trim(term_key)) > 0),
    meaning TEXT NOT NULL CHECK (length(trim(meaning)) BETWEEN 1 AND 400),
    example_text TEXT NOT NULL DEFAULT '' CHECK (length(example_text) <= 2000),
    document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    source_title TEXT NOT NULL DEFAULT '',
    page_index INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE UNIQUE INDEX uq_word_book_term_key ON word_book_entries(term_key);
CREATE INDEX idx_word_book_updated ON word_book_entries(updated_at DESC);
CREATE INDEX idx_word_book_document ON word_book_entries(document_id);

-- 5) Sentence book -------------------------------------------------------------
-- entry_type 'structure': one analyzed sentence/part (part_label + note).
-- entry_type 'expression': a reusable English expression/template
-- (sentence_text + writing_label + tags).
CREATE TABLE sentence_book_entries (
    id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 10 AND 72 AND id GLOB 'sb_*'),
    entry_type TEXT NOT NULL CHECK (entry_type IN ('structure','expression')),
    original_text TEXT NOT NULL CHECK (length(trim(original_text)) BETWEEN 1 AND 2000),
    part_label TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    meaning TEXT NOT NULL DEFAULT '',
    sentence_text TEXT NOT NULL DEFAULT '',
    writing_label TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
    document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    source_title TEXT NOT NULL DEFAULT '',
    page_index INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX idx_sentence_book_updated ON sentence_book_entries(updated_at DESC);
CREATE INDEX idx_sentence_book_type ON sentence_book_entries(entry_type);
CREATE INDEX idx_sentence_book_document ON sentence_book_entries(document_id);

-- 6) Translation marks ---------------------------------------------------------
-- Marks are anchored to a translated block; offsets are Unicode scalar
-- (char) offsets into translations.translation_text. CASCADE with the document
-- and block; re-translating a block does not drop the user's mark.
CREATE TABLE translation_marks (
    id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 10 AND 72 AND id GLOB 'tm_*'),
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    block_id TEXT NOT NULL REFERENCES document_blocks(id) ON DELETE CASCADE,
    page_index INTEGER NOT NULL CHECK (page_index >= 0),
    quote TEXT NOT NULL CHECK (length(trim(quote)) >= 1 AND length(quote) <= 8000),
    start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
    end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
    kind TEXT NOT NULL CHECK (kind IN ('highlight','underline','note')),
    note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX idx_translation_marks_document ON translation_marks(document_id, created_at, id);
CREATE INDEX idx_translation_marks_block ON translation_marks(block_id);
