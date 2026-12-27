-- Phase 2 v2: reference library (reference_items), skill runs, embeddings schema,
-- embedding jobs, four read-only logical views and the derived reference FTS.
-- reference_items is the single source of truth; views are projections only.

CREATE TABLE reference_items (
    id TEXT PRIMARY KEY CHECK (id GLOB 'ref_[A-Za-z0-9_-]*' AND length(id) BETWEEN 12 AND 68),
    source_document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
    source_highlight_id TEXT REFERENCES highlights(id) ON DELETE SET NULL,
    quote TEXT NOT NULL CHECK (length(quote) BETWEEN 1 AND 1200),
    quote_hash TEXT NOT NULL CHECK (length(quote_hash) = 64 AND quote_hash NOT GLOB '*[^0-9a-f]*'),
    source_title TEXT NOT NULL CHECK (length(trim(source_title)) > 0),
    authors_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(authors_json)),
    year INTEGER CHECK (year IS NULL OR year BETWEEN 1000 AND 9999),
    venue TEXT,
    locator TEXT NOT NULL CHECK (length(trim(locator)) > 0),
    doi_or_url TEXT,
    page_index INTEGER CHECK (page_index IS NULL OR page_index >= 1),
    provenance TEXT NOT NULL CHECK (provenance IN ('builtin_normative','manual_entry','pdf_favorite','open_license')),
    verification_status TEXT NOT NULL CHECK (verification_status IN ('quote_verified','user_supplied_unverified','builtin_normative')),
    function_tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(function_tags_json)),
    function_tags_source TEXT NOT NULL DEFAULT 'none' CHECK (function_tags_source IN ('builtin_catalog','user_selected','open_license_manifest','none')),
    discipline_code TEXT CHECK (discipline_code IS NULL OR discipline_code IN (
        'general_academic','statistics_methods','oncology_immunology','biomedicine','clinical_medicine',
        'public_health_epidemiology','life_sciences','natural_sciences','engineering_computing','social_sciences','humanities','other')),
    discipline_tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(discipline_tags_json)),
    discipline_source TEXT NOT NULL DEFAULT 'none' CHECK (discipline_source IN ('builtin_catalog','user_selected','open_license_manifest','none')),
    pattern_kind TEXT CHECK (pattern_kind IS NULL OR pattern_kind IN (
        'statistics_term','logical_signal','common_error','paragraph_function_template','exemplar_analysis','sentence_template','other')),
    applicability TEXT,
    builtin_catalog_id TEXT,
    builtin_version TEXT,
    license_meta_json TEXT CHECK (license_meta_json IS NULL OR json_valid(license_meta_json)),
    user_note TEXT CHECK (user_note IS NULL OR length(user_note) <= 2000),
    is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK (
        (provenance = 'manual_entry' AND verification_status = 'user_supplied_unverified') OR
        (provenance = 'pdf_favorite' AND verification_status = 'quote_verified') OR
        (provenance = 'builtin_normative' AND verification_status = 'builtin_normative') OR
        (provenance = 'open_license' AND verification_status IN ('quote_verified','user_supplied_unverified'))
    ),
    CHECK (provenance <> 'pdf_favorite' OR (source_document_id IS NOT NULL AND source_highlight_id IS NOT NULL AND page_index IS NOT NULL)),
    CHECK (provenance <> 'builtin_normative' OR (
        pattern_kind IN ('statistics_term','logical_signal','common_error','paragraph_function_template') AND
        builtin_catalog_id IS NOT NULL AND length(trim(builtin_catalog_id)) > 0 AND
        builtin_version IS NOT NULL AND length(trim(builtin_version)) > 0 AND
        applicability IS NOT NULL AND length(trim(applicability)) > 0 AND
        authors_json = '[]' AND year IS NULL AND venue IS NULL AND doi_or_url IS NULL
    )),
    CHECK (provenance <> 'open_license' OR (
        license_meta_json IS NOT NULL AND json_valid(license_meta_json) AND
        json_type(license_meta_json) = 'object' AND
        length(COALESCE(json_extract(license_meta_json, '$.license_id'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.license_url'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.attribution'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.license_evidence_hash'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.verified_at'), '')) > 0
    )),
    CHECK ((json_array_length(function_tags_json) = 0) OR function_tags_source <> 'none'),
    CHECK ((json_array_length(discipline_tags_json) = 0) OR discipline_source <> 'none' OR discipline_code IS NOT NULL)
);

CREATE INDEX idx_reference_items_enabled ON reference_items(is_enabled);
CREATE INDEX idx_ref_discipline ON reference_items(discipline_code);
CREATE INDEX idx_ref_provenance ON reference_items(provenance);
CREATE INDEX idx_ref_source_document ON reference_items(source_document_id);
CREATE UNIQUE INDEX uq_ref_source_highlight_quote
    ON reference_items(source_highlight_id, quote_hash) WHERE source_highlight_id IS NOT NULL;

CREATE TABLE skill_runs (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    skill TEXT NOT NULL CHECK (skill IN ('reading_parse','self_check','translation','retrieval_curation')),
    task_kind TEXT,
    session_id TEXT REFERENCES reading_sessions(id) ON DELETE SET NULL,
    document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
    provider_id TEXT,
    model TEXT,
    prompt_version TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('success','partial','validation_failed','provider_error','cancelled')),
    attempt_count INTEGER NOT NULL CHECK (attempt_count BETWEEN 1 AND 2),
    input_snapshot_json TEXT NOT NULL CHECK (json_valid(input_snapshot_json)),
    candidate_set_hash TEXT CHECK (candidate_set_hash IS NULL OR (length(candidate_set_hash) = 64 AND candidate_set_hash NOT GLOB '*[^0-9a-f]*')),
    allowed_reference_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(allowed_reference_ids_json)),
    output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
    validation_errors_json TEXT CHECK (validation_errors_json IS NULL OR json_valid(validation_errors_json)),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    failure_stage TEXT CHECK (failure_stage IS NULL OR failure_stage IN ('request','parse','validate','persist')),
    accepted_block_ids_json TEXT CHECK (accepted_block_ids_json IS NULL OR json_valid(accepted_block_ids_json)),
    rejected_block_ids_json TEXT CHECK (rejected_block_ids_json IS NULL OR json_valid(rejected_block_ids_json)),
    grounding_status TEXT CHECK (grounding_status IS NULL OR grounding_status IN ('grounded','partially_grounded','model_inferred')),
    input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
    latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
    cost_json TEXT CHECK (cost_json IS NULL OR json_valid(cost_json)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_skill_runs_created ON skill_runs(created_at);
CREATE INDEX idx_skill_runs_document ON skill_runs(document_id);
CREATE INDEX idx_skill_runs_request ON skill_runs(request_id, created_at);

CREATE TABLE embedding_jobs (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('reference_retrieval','fulltext_discovery')),
    document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
    space_id TEXT NOT NULL CHECK (length(trim(space_id)) > 0),
    target_json TEXT NOT NULL CHECK (json_valid(target_json)),
    status TEXT NOT NULL CHECK (status IN ('queued','running','paused','cancelled','partially_failed','completed','failed')),
    total_items INTEGER NOT NULL DEFAULT 0 CHECK (total_items >= 0),
    completed_items INTEGER NOT NULL DEFAULT 0 CHECK (completed_items >= 0),
    failed_items INTEGER NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
    failed_items_json TEXT CHECK (failed_items_json IS NULL OR json_valid(failed_items_json)),
    estimated_input_tokens INTEGER CHECK (estimated_input_tokens IS NULL OR estimated_input_tokens >= 0),
    actual_input_tokens INTEGER CHECK (actual_input_tokens IS NULL OR actual_input_tokens >= 0),
    cost_json TEXT CHECK (cost_json IS NULL OR json_valid(cost_json)),
    confirmed_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE embeddings (
    id TEXT PRIMARY KEY,
    owner_type TEXT NOT NULL CHECK (owner_type IN ('reference_item','document_block')),
    owner_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('reference_retrieval','fulltext_discovery')),
    job_id TEXT REFERENCES embedding_jobs(id) ON DELETE SET NULL,
    space_id TEXT NOT NULL CHECK (length(trim(space_id)) > 0),
    model TEXT NOT NULL CHECK (length(trim(model)) > 0),
    dimension INTEGER NOT NULL CHECK (dimension > 0),
    text_hash TEXT NOT NULL CHECK (length(text_hash) = 64 AND text_hash NOT GLOB '*[^0-9a-f]*'),
    vector_blob BLOB NOT NULL CHECK (length(vector_blob) = dimension * 4),
    status TEXT NOT NULL CHECK (status IN ('active','inactive')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (owner_type, owner_id, space_id)
);
CREATE INDEX idx_embeddings_owner ON embeddings(owner_type, owner_id, scope);
CREATE INDEX idx_embeddings_job ON embeddings(job_id);

-- Derived FTS only. The canonical quote lives in reference_items and is never
-- altered by search normalization. Rust maintains this table in the same
-- transaction as reference_items writes; it can be rebuilt from canonical rows.
CREATE VIRTUAL TABLE reference_items_fts USING fts5(
    reference_item_id UNINDEXED,
    search_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

-- read-only logical views (no INSTEAD OF triggers; no physical source/chunk/pattern/vector tables)
CREATE VIEW reference_sources AS
SELECT
  'src_' || lower(hex(COALESCE(provenance,'') || char(31) || source_title || char(31) ||
      locator || char(31) || COALESCE(doi_or_url,'') || char(31) || COALESCE(builtin_version,''))) AS source_key,
  provenance AS corpus_type,
  source_title, authors_json, year, venue, doi_or_url, locator, page_index,
  source_document_id, source_highlight_id, verification_status,
  license_meta_json, builtin_catalog_id, builtin_version, applicability,
  MIN(created_at) AS created_at, MAX(updated_at) AS updated_at
FROM reference_items
GROUP BY provenance, source_title, authors_json, year, venue, doi_or_url, locator, page_index,
         source_document_id, source_highlight_id, verification_status, license_meta_json,
         builtin_catalog_id, builtin_version, applicability;

CREATE VIEW reference_chunks AS
SELECT
  id AS chunk_id, id AS reference_item_id, quote, quote_hash, length(quote) AS char_count,
  NULL AS lang, page_index, function_tags_json, function_tags_source,
  discipline_code, discipline_tags_json, discipline_source,
  provenance AS corpus_type, is_enabled, verification_status, user_note,
  created_at, updated_at
FROM reference_items;

CREATE VIEW reference_patterns AS
SELECT
  'pat_' || substr(id, 5) AS pattern_id,
  id AS reference_item_id,
  pattern_kind,
  NULL AS label,
  applicability,
  builtin_catalog_id,
  builtin_version,
  created_at
FROM reference_items
WHERE pattern_kind IS NOT NULL;

CREATE VIEW reference_vectors AS
SELECT
  e.owner_id AS reference_item_id,
  e.scope,
  e.space_id,
  e.model,
  e.dimension,
  e.vector_blob,
  e.text_hash,
  e.status,
  e.job_id AS embedding_job_id,
  e.created_at
FROM embeddings AS e
WHERE e.owner_type = 'reference_item' AND e.scope = 'reference_retrieval';
