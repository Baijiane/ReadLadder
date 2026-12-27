-- v0.3 v6: built-in open-license biomedical knowledge base (metadata + record
-- enrichment) and new reading-output fields. No existing Phase 1–6 business
-- semantics are changed: the existing reference_items is rebuilt with the same
-- 28 columns plus additive fields and one new provenance pair
-- (builtin_open_license / builtin_open_license_verified).
--
-- The built-in normative records remain the only unqualified/citable rules.
-- Open-license records are sentence-level exemplars for study, never authority.

DROP VIEW reference_vectors;
DROP VIEW reference_patterns;
DROP VIEW reference_chunks;
DROP VIEW reference_sources;
DROP TABLE reference_items_fts;

ALTER TABLE reference_items RENAME TO reference_items_v5;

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
    provenance TEXT NOT NULL CHECK (provenance IN ('builtin_normative','manual_entry','pdf_favorite','open_license','builtin_open_license')),
    verification_status TEXT NOT NULL CHECK (verification_status IN ('quote_verified','user_supplied_unverified','builtin_normative','builtin_open_license_verified')),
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
    -- v6 additive enrichment fields (all NULL for legacy Phase 2–6 rows)
    license_id TEXT,
    license_url TEXT,
    attribution TEXT,
    source_doi TEXT,
    source_year INTEGER CHECK (source_year IS NULL OR source_year BETWEEN 1000 AND 9999),
    source_venue TEXT,
    source_url TEXT,
    quote_verified INTEGER NOT NULL DEFAULT 0 CHECK (quote_verified IN (0,1)),
    move_code TEXT CHECK (move_code IS NULL OR move_code IN ('B1','B2','B3','M1','M2','R1','R2','D1','D2','D3','D4','T1')),
    section_code TEXT CHECK (section_code IS NULL OR section_code IN ('abstract','introduction','methods','results','discussion','conclusion')),
    knowledge_pack_version TEXT,
    knowledge_article_id TEXT,
    analysis_json TEXT CHECK (analysis_json IS NULL OR json_valid(analysis_json)),
    argument_json TEXT CHECK (argument_json IS NULL OR json_valid(argument_json)),
    wording_features_json TEXT CHECK (wording_features_json IS NULL OR json_valid(wording_features_json)),
    frequency_in_corpus INTEGER CHECK (frequency_in_corpus IS NULL OR frequency_in_corpus >= 0),
    license_evidence_url TEXT,
    license_evidence_hash TEXT,
    license_retrieved_at TEXT,
    license_verified_at TEXT,
    CHECK (
        (provenance = 'manual_entry' AND verification_status = 'user_supplied_unverified') OR
        (provenance = 'pdf_favorite' AND verification_status = 'quote_verified') OR
        (provenance = 'builtin_normative' AND verification_status = 'builtin_normative') OR
        (provenance = 'open_license' AND verification_status IN ('quote_verified','user_supplied_unverified')) OR
        (provenance = 'builtin_open_license' AND verification_status = 'builtin_open_license_verified')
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
    -- v6 built-in open-license records must be complete, quote-verified,
    -- article-level licensed, and carry evidence. Manual/legacy provenance
    -- cannot claim this provenance: the importer is the only writer, and the
    -- verification value is allowed only in this exact provenance pair.
    CHECK (provenance <> 'builtin_open_license' OR (
        verification_status = 'builtin_open_license_verified' AND
        quote_verified = 1 AND
        pattern_kind IN ('exemplar_analysis','sentence_template','paragraph_function_template') AND
        builtin_catalog_id IS NOT NULL AND length(trim(builtin_catalog_id)) > 0 AND
        builtin_version IS NOT NULL AND length(trim(builtin_version)) > 0 AND
        knowledge_pack_version IS NOT NULL AND length(trim(knowledge_pack_version)) > 0 AND
        knowledge_article_id IS NOT NULL AND length(trim(knowledge_article_id)) > 0 AND
        license_id IN ('CC0-1.0','CC-BY-4.0','CC-BY-3.0') AND
        license_url IS NOT NULL AND length(trim(license_url)) > 0 AND
        attribution IS NOT NULL AND length(trim(attribution)) > 0 AND
        source_doi IS NOT NULL AND length(trim(source_doi)) > 0 AND
        source_title IS NOT NULL AND length(trim(source_title)) > 0 AND
        source_year IS NOT NULL AND
        source_venue IS NOT NULL AND length(trim(source_venue)) > 0 AND
        source_url IS NOT NULL AND length(trim(source_url)) > 0 AND
        move_code IS NOT NULL AND section_code IS NOT NULL AND
        applicability IS NOT NULL AND length(trim(applicability)) > 0 AND
        authors_json <> '[]' AND json_array_length(authors_json) >= 1 AND
        license_meta_json IS NOT NULL AND json_valid(license_meta_json) AND
        json_type(license_meta_json) = 'object' AND
        length(COALESCE(json_extract(license_meta_json, '$.license_id'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.license_url'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.attribution'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.license_evidence_hash'), '')) > 0 AND
        length(COALESCE(json_extract(license_meta_json, '$.verified_at'), '')) > 0 AND
        license_evidence_url IS NOT NULL AND length(trim(license_evidence_url)) > 0 AND
        license_evidence_hash IS NOT NULL AND length(license_evidence_hash) = 64 AND
        license_evidence_hash NOT GLOB '*[^0-9a-f]*' AND
        license_retrieved_at IS NOT NULL AND length(trim(license_retrieved_at)) > 0 AND
        license_verified_at IS NOT NULL AND length(trim(license_verified_at)) > 0 AND
        analysis_json IS NOT NULL AND json_valid(analysis_json) AND
        argument_json IS NOT NULL AND json_valid(argument_json) AND
        wording_features_json IS NOT NULL AND json_valid(wording_features_json)
    )),
    CHECK ((json_array_length(function_tags_json) = 0) OR function_tags_source <> 'none'),
    CHECK ((json_array_length(discipline_tags_json) = 0) OR discipline_source <> 'none' OR discipline_code IS NOT NULL)
);

INSERT INTO reference_items (
    id, source_document_id, source_highlight_id, quote, quote_hash, source_title, authors_json,
    year, venue, locator, doi_or_url, page_index, provenance, verification_status,
    function_tags_json, function_tags_source, discipline_code, discipline_tags_json,
    discipline_source, pattern_kind, applicability, builtin_catalog_id, builtin_version,
    license_meta_json, user_note, is_enabled, created_at, updated_at
) SELECT
    id, source_document_id, source_highlight_id, quote, quote_hash, source_title, authors_json,
    year, venue, locator, doi_or_url, page_index, provenance, verification_status,
    function_tags_json, function_tags_source, discipline_code, discipline_tags_json,
    discipline_source, pattern_kind, applicability, builtin_catalog_id, builtin_version,
    license_meta_json, user_note, is_enabled, created_at, updated_at
FROM reference_items_v5;

DROP TABLE reference_items_v5;

CREATE INDEX idx_reference_items_enabled ON reference_items(is_enabled);
CREATE INDEX idx_ref_discipline ON reference_items(discipline_code);
CREATE INDEX idx_ref_provenance ON reference_items(provenance);
CREATE INDEX idx_ref_source_document ON reference_items(source_document_id);
CREATE UNIQUE INDEX uq_ref_source_highlight_quote
    ON reference_items(source_highlight_id, quote_hash) WHERE source_highlight_id IS NOT NULL;
CREATE UNIQUE INDEX uq_ref_builtin_open_catalog
    ON reference_items(builtin_catalog_id) WHERE provenance = 'builtin_open_license';
CREATE INDEX idx_ref_knowledge_pack ON reference_items(knowledge_pack_version, knowledge_article_id);
CREATE INDEX idx_ref_move ON reference_items(move_code);
CREATE INDEX idx_ref_section ON reference_items(section_code);

CREATE VIRTUAL TABLE reference_items_fts USING fts5(
    reference_item_id UNINDEXED,
    search_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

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

-- Lightweight, versioned knowledge-pack metadata. Article items themselves
-- live in reference_items (single source of truth); old versions stay as
-- superseded rows for offline rollback. At most one version is active.
CREATE TABLE knowledge_packs (
    version TEXT PRIMARY KEY CHECK (length(trim(version)) > 0),
    state TEXT NOT NULL CHECK (state IN ('active','superseded')),
    source TEXT NOT NULL CHECK (source IN ('bundled','import','update','rollback')),
    manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
    manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64 AND manifest_sha256 NOT GLOB '*[^0-9a-f]*'),
    item_count INTEGER NOT NULL CHECK (item_count >= 0),
    article_count INTEGER NOT NULL CHECK (article_count >= 0),
    imported_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    activated_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX uq_knowledge_packs_active ON knowledge_packs(state) WHERE state = 'active';

CREATE TABLE knowledge_pack_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL CHECK (action IN ('seed_bundled','update','rollback')),
    from_version TEXT,
    to_version TEXT NOT NULL CHECK (length(trim(to_version)) > 0),
    status TEXT NOT NULL CHECK (status IN ('success','rejected')),
    report_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(report_json)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_knowledge_pack_imports_created ON knowledge_pack_imports(created_at);
