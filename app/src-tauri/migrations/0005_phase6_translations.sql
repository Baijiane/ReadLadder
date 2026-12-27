-- Phase 6 v5: ONLY translations (block-level cache). No other table.
-- Original document_blocks.text is never modified. Cache key includes block,
-- target language, source hash, extractor version, provider/model fingerprint
-- and prompt version. No reference/grounding linkage; no vectors.

CREATE TABLE translations (
    id TEXT PRIMARY KEY CHECK (id GLOB 'tr_[A-Za-z0-9_-]*' AND length(id) BETWEEN 12 AND 72),
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    block_id TEXT NOT NULL REFERENCES document_blocks(id) ON DELETE CASCADE,
    target_language TEXT NOT NULL CHECK (length(trim(target_language)) > 0),
    source_hash TEXT NOT NULL CHECK (length(source_hash)=64 AND source_hash NOT GLOB '*[^0-9a-f]*'),
    source_extractor_version TEXT NOT NULL CHECK (length(trim(source_extractor_version)) > 0),
    translation_text TEXT NOT NULL CHECK (length(trim(translation_text)) > 0 AND length(translation_text) <= 8000),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    model TEXT NOT NULL CHECK (length(trim(model)) > 0),
    prompt_version TEXT NOT NULL CHECK (length(trim(prompt_version)) > 0),
    skill_run_id TEXT REFERENCES skill_runs(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('ok','stale')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE UNIQUE INDEX uq_translations_cache
    ON translations(block_id, target_language, source_hash, source_extractor_version, provider_id, model, prompt_version);
CREATE INDEX idx_translations_document ON translations(document_id, target_language, status);
CREATE INDEX idx_translations_block ON translations(block_id);
