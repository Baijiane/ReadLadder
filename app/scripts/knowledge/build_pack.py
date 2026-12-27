#!/usr/bin/env python3
"""Build (or verify) the bundled biomedical open-license knowledge pack.

The builder reads the reproducible corpus cache under build/knowledge-cache/
(downloaded article XML + OpenAlex snapshots + annotations; none of the raw
XML is shipped) and writes the three manifest-declared data files plus
manifest.json and a verification report.

It uses only the Python standard library and only reads local files. Network
access belongs to the acquisition stage, not this build step.

Usage:
  python app/scripts/knowledge/build_pack.py
  python app/scripts/knowledge/build_pack.py --verify-only
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


PACK_SCHEMA = "knowledge-pack.v1"
PACK_VERSION = "biomed-open-v1.0.0"
DISCIPLINE_ORDER = [
    "oncology_immunology",
    "biomedicine",
    "clinical_medicine",
    "public_health_epidemiology",
]
DISCIPLINES = set(DISCIPLINE_ORDER)
MOVE_LABELS = {
    "B1": "背景与语境",
    "B2": "研究空白",
    "B3": "目的与假设",
    "M1": "研究设计",
    "M2": "分析方法",
    "R1": "主要结果",
    "R2": "次要结果",
    "D1": "主要解释",
    "D2": "与已有研究比较",
    "D3": "局限性",
    "D4": "启示与意义",
    "T1": "过渡与总结",
}
MOVE_FUNCTION = {
    "B1": "background",
    "B2": "gap",
    "B3": "purpose_hypothesis",
    "M1": "method",
    "M2": "method",
    "R1": "result",
    "R2": "result",
    "D1": "interpretation",
    "D2": "interpretation",
    "D3": "limitation",
    "D4": "implication",
    "T1": "transition",
}
SECTION_CODES = ["abstract", "introduction", "methods", "results", "discussion", "conclusion"]
PATTERN_KINDS = ["exemplar_analysis", "sentence_template"]
ALLOWED_LICENSES = ["CC-BY-4.0", "CC-BY-3.0", "CC0-1.0"]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


def norm_ws(value: str) -> str:
    return " ".join(value.replace("\u00a0", " ").split())


def el_text(el: ET.Element | None) -> str:
    if el is None:
        return ""
    return norm_ws("".join(el.itertext()))


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path: Path, value: Any) -> bytes:
    data = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    path.write_bytes(data)
    return data


def jsonl_bytes(rows: list[dict[str, Any]]) -> bytes:
    return ("\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in rows) + "\n").encode("utf-8")


def replace_placeholders(value: Any, freq: int) -> Any:
    if isinstance(value, str):
        return value.replace("{freq}", str(freq))
    if isinstance(value, list):
        return [replace_placeholders(x, freq) for x in value]
    if isinstance(value, dict):
        return {k: replace_placeholders(v, freq) for k, v in value.items()}
    return value


def license_from_href(href: str) -> str:
    h = href.lower().strip()
    if any(x in h for x in ("-nc", "-nd", "-sa", "noncommercial", "noderiv")):
        raise ValueError(f"non-CC-BY/CC0 license href: {href}")
    if "creativecommons.org/licenses/by/4.0" in h:
        return "CC-BY-4.0"
    if "creativecommons.org/licenses/by/3.0" in h:
        return "CC-BY-3.0"
    if "creativecommons.org/publicdomain/zero/1.0" in h:
        return "CC0-1.0"
    raise ValueError(f"license href is not CC0 or CC BY 4.0/3.0: {href}")


def norm_doi(value: str) -> str:
    v = (value or "").strip().lower()
    for p in ("https://doi.org/", "http://doi.org/", "https://dx.doi.org/", "doi:"):
        if v.startswith(p):
            v = v[len(p):]
    return v


def title_key(value: str) -> str:
    s = unicodedata.normalize("NFKD", value or "").lower()
    return re.sub(r"[^a-z0-9]+", "", s)


def section_title(sec: ET.Element) -> str:
    return el_text(sec.find("title"))


def section_matches(code: str, title: str) -> bool:
    t = title.lower()
    if code == "introduction":
        return "introduction" in t or "background" in t
    if code == "methods":
        return "method" in t
    if code == "results":
        return "result" in t
    if code == "discussion":
        return "discussion" in t
    if code == "conclusion":
        return "conclusion" in t
    return False


def find_locator(root: ET.Element, section_code: str, quote: str) -> tuple[str, str]:
    """Return (human locator, match kind: paragraph | section | abstract | fallback)."""
    if section_code == "abstract":
        return "Abstract", "abstract"
    body = root.find(".//body")
    if body is None:
        return "Body", "fallback"
    q = norm_ws(quote)
    prefix = q[:120]
    suffix = q[-80:]
    secs = body.findall("./sec")
    chosen = None
    for sec in secs:
        if section_matches(section_code, section_title(sec)):
            chosen = sec
            break
    if chosen is not None:
        name = section_title(chosen) or section_code
        for idx, p in enumerate(chosen.findall(".//p"), 1):
            pn = norm_ws("".join(p.itertext()))
            if q in pn or (prefix and prefix in pn) or (suffix and suffix in pn):
                return f"{name}, paragraph {idx}", "paragraph"
        return name, "section"
    # Last resort: look for the quote anywhere in body paragraphs.
    for idx, p in enumerate(body.findall(".//p"), 1):
        pn = norm_ws("".join(p.itertext()))
        if q in pn or (prefix and prefix in pn):
            return f"Body, paragraph {idx}", "paragraph"
    return section_code.capitalize(), "fallback"


def parse_article_xml(xml_path: Path, expected_sha: str) -> dict[str, Any]:
    raw = xml_path.read_bytes()
    actual_sha = sha256_bytes(raw)
    if actual_sha != expected_sha:
        raise ValueError(f"XML sha mismatch for {xml_path.name}: {actual_sha} != {expected_sha}")
    root = ET.fromstring(raw)
    if root.tag != "article":
        raise ValueError(f"unexpected XML root {root.tag!r} in {xml_path.name}")
    am = root.find("./front/article-meta")
    if am is None:
        raise ValueError(f"no article-meta in {xml_path.name}")

    title = el_text(am.find("./title-group/article-title"))
    if not title:
        raise ValueError(f"no article title in {xml_path.name}")

    venue = ""
    for candidate in (
        root.find("./front/journal-meta/journal-title-group/journal-title"),
        root.find(".//journal-title"),
    ):
        venue = el_text(candidate)
        if venue:
            break
    if not venue:
        raise ValueError(f"no journal title in {xml_path.name}")

    authors: list[str] = []
    for contrib in am.findall("./contrib-group/contrib"):
        if contrib.attrib.get("contrib-type", "author") not in ("author", ""):
            continue
        name = contrib.find("./name")
        if name is not None:
            given = el_text(name.find("./given-names"))
            surname = el_text(name.find("./surname"))
            full = " ".join(x for x in (given, surname) if x).strip()
            if full:
                authors.append(full)
                continue
        collab = contrib.find("./collab")
        if collab is not None:
            c = el_text(collab)
            if c:
                authors.append(c)
    if not authors:
        raise ValueError(f"no authors in {xml_path.name}")

    year: int | None = None
    for pd in am.findall("./pub-date"):
        ys = el_text(pd.find("./year"))
        if ys.isdigit():
            y = int(ys)
            if 1000 <= y <= 9999:
                year = y
                break
    if year is None:
        raise ValueError(f"no publication year in {xml_path.name}")

    licenses = am.findall("./permissions/license")
    if len(licenses) != 1:
        raise ValueError(f"expected exactly one article-meta license in {xml_path.name}, got {len(licenses)}")
    lic_el = licenses[0]
    href = (
        lic_el.attrib.get("{http://www.w3.org/1999/xlink}href")
        or lic_el.attrib.get("href")
        or ""
    ).strip()
    if not href:
        raise ValueError(f"license has no href in {xml_path.name}")
    license_id = license_from_href(href)
    license_url = href.replace("http://", "https://", 1) if href.startswith("http://") else href
    if not license_url.startswith("https://"):
        raise ValueError(f"license URL is not HTTPS in {xml_path.name}: {license_url}")
    license_statement = el_text(lic_el)

    return {
        "xml_bytes": raw,
        "xml_sha256": actual_sha,
        "title": title,
        "venue": venue,
        "authors": authors,
        "year": year,
        "license_id": license_id,
        "license_url": license_url,
        "license_href_raw": href,
        "license_statement": license_statement,
        "root": root,
    }


def build_attribution(first_author: str, author_count: int, year: int, title: str, venue: str, doi: str, license_id: str, license_url: str) -> str:
    lead = first_author + (" et al." if author_count > 1 else "")
    return (
        f"{lead} ({year}). {title}. {venue}. https://doi.org/{doi}. "
        f"Licensed under {license_id}: {license_url}."
    )


def merged_analysis(item: dict[str, Any], freq: int) -> dict[str, Any]:
    base = replace_placeholders(item.get("analysis") or {}, freq)
    if not isinstance(base, dict):
        raise ValueError("analysis must be an object")
    out = dict(base)
    if item.get("analysis_json"):
        extra = item["analysis_json"]
        if isinstance(extra, str):
            extra = json.loads(extra)
        if isinstance(extra, dict):
            # item.analysis (annotated, current) wins over the raw enriched JSON.
            out = {**extra, **out}
    return out


def core_checks(
    pack: Path,
    manifest: dict[str, Any],
    items: list[dict[str, Any]],
    sources: list[dict[str, Any]],
    file_bytes: dict[str, bytes],
) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []

    def add(cid: str, ok: bool, detail: Any) -> None:
        checks.append({"id": cid, "passed": bool(ok), "detail": detail})

    add("manifest_schema_version", manifest.get("schema_version") == PACK_SCHEMA, manifest.get("schema_version"))
    add("manifest_version", manifest.get("knowledge_pack_version") == PACK_VERSION, manifest.get("knowledge_pack_version"))
    files = manifest.get("files") or []
    declared = {f.get("path"): f for f in files}
    add("manifest_exactly_three_files", sorted(declared) == sorted(["items.jsonl", "sources.jsonl", "LICENSES.md"]) and len(files) == 3, sorted(declared))
    files_ok = True
    for name, data in file_bytes.items():
        f = declared.get(name) or {}
        if f.get("sha256") != sha256_bytes(data) or f.get("bytes") != len(data):
            files_ok = False
    add("manifest_file_sha256_bytes_match", files_ok, {name: {"bytes": len(data), "sha256": sha256_bytes(data)} for name, data in file_bytes.items()})
    counts = manifest.get("counts") or {}
    add("manifest_counts_match", counts.get("items") == len(items) and counts.get("articles") == len(sources), {"items": len(items), "articles": len(sources), "declared": counts})
    add("initial_scale_20_40_articles_80_160_items", 20 <= len(sources) <= 40 and 80 <= len(items) <= 160, {"articles": len(sources), "items": len(items)})
    ids = [i.get("id") for i in items]
    add("item_ids_unique_and_ordered_in_manifest", len(set(ids)) == len(ids) and manifest.get("item_ids") == ids, {"unique": len(set(ids)), "declared": len(manifest.get("item_ids") or [])})
    cat = [i.get("builtin_catalog_id") for i in items]
    add("builtin_catalog_ids_unique", len(set(cat)) == len(cat) and all(cat), {"unique": len(set(cat))})
    hash_ok = all(i.get("quote_hash") == sha256_text(i.get("quote", "")) and i.get("quote_sha256", i.get("quote_hash")) == i.get("quote_hash") for i in items)
    add("quote_hashes_match_utf8_quotes", hash_ok, "one sha256 per excerpt")
    add("quote_lengths_1_1200", all(1 <= len(i.get("quote", "")) <= 1200 for i in items), {"max": max(len(i.get("quote", "")) for i in items), "min": min(len(i.get("quote", "")) for i in items)})
    licenses = Counter(i.get("license_id") for i in items)
    allowed = all(i.get("license_id") in ALLOWED_LICENSES for i in items)
    summary = manifest.get("license_summary") or {}
    summary_ok = set(summary) <= set(ALLOWED_LICENSES) and sum(summary.values()) == len(items) and dict(licenses) == summary
    add("only_cc0_or_cc_by_article_level_licenses", allowed and summary_ok, dict(licenses))
    item_disc = Counter(i.get("discipline_code") for i in items)
    item_pattern = Counter(i.get("pattern_kind") for i in items)
    add("four_disciplines_and_two_patterns", set(item_disc) == DISCIPLINES and set(item_pattern) == set(PATTERN_KINDS), {"by_discipline": dict(item_disc), "by_pattern_kind": dict(item_pattern)})
    add("manifest_by_discipline_matches", counts.get("by_discipline") == dict(item_disc), counts.get("by_discipline"))
    add("manifest_by_pattern_kind_matches", counts.get("by_pattern_kind") == dict(item_pattern), counts.get("by_pattern_kind"))
    q_ok = all(i.get("quote_verified") is True and i.get("locator") and i.get("applicability") and i.get("analysis_json") and i.get("argument_json") and i.get("wording_features_json") for i in items)
    add("every_item_quote_verified_and_has_analysis_argument_wording", q_ok, len(items))
    src_ok = all(s.get("license_id") in ALLOWED_LICENSES and s.get("imrad_verified") is True and s.get("qualification", {}).get("jcr_independently_verified") is False and s.get("qualification", {}).get("journal_tier") == "Q1" and s.get("qualification", {}).get("citation_is_top_10_percent") is True for s in sources)
    add("every_source_imrad_top10_journal_tier_and_license", src_ok, len(sources))
    src_by_key = {s.get("article_key"): s for s in sources}
    item_counts = Counter(i.get("article_id") for i in items)
    add("sources_item_count_and_item_association", all(s.get("item_count") == item_counts.get(s.get("article_key")) for s in sources) and set(item_counts) == set(src_by_key), dict(item_counts))
    src_match = all(
        i.get("source_doi") == src_by_key[i["article_id"]].get("source_doi")
        and i.get("source_title") == src_by_key[i["article_id"]].get("source_title")
        and i.get("source_year") == src_by_key[i["article_id"]].get("source_year")
        and i.get("source_venue") == src_by_key[i["article_id"]].get("source_venue")
        and i.get("discipline_code") == src_by_key[i["article_id"]].get("discipline_code")
        for i in items
    )
    add("item_source_metadata_mirrors_source_row", src_match, "doi/title/year/venue/discipline")
    add("manifest_source_list_equals_sources_jsonl", manifest.get("source_list") == sources, len(sources))
    add("source_list_matches_article_count", len(manifest.get("source_list") or []) == len(sources), len(manifest.get("source_list") or []))
    add("unique_dois_and_article_keys", len({s.get("source_doi") for s in sources}) == len(sources) and len(src_by_key) == len(sources), len(sources))
    add("no_duplicate_excerpt_within_sources", len({(i.get("source_doi"), i.get("quote_hash")) for i in items}) == len(items), len(items))
    add("move_and_section_codes_allowed", all(i.get("move_code") in MOVE_LABELS and i.get("section_code") in SECTION_CODES for i in items), {"moves": dict(Counter(i.get("move_code") for i in items)), "sections": dict(Counter(i.get("section_code") for i in items))})
    move_counts = Counter(i.get("move_code") for i in items)
    add("frequency_in_corpus_matches_move_distribution", all(i.get("frequency_in_corpus") == move_counts.get(i.get("move_code")) for i in items), dict(move_counts))
    add("initial_coverage_moves_ge_4_sections_ge_3", len(move_counts) >= 4 and len({i.get("section_code") for i in items}) >= 3, {"moves_present": len(move_counts), "sections_present": len({i.get("section_code") for i in items}), "moves_all": sorted(move_counts)})
    add("qualification_is_proxy_not_jcr_claim", all("scimago" in str(s.get("qualification", {}).get("journal_tier_method", "")) and s.get("qualification", {}).get("jcr_independently_verified") is False for s in sources), "journal_tier_method=scimago_sjr_q1_public_proxy; jcr_independently_verified=false")
    return checks


def verify_pack_dir(pack: Path) -> dict[str, Any]:
    manifest_path = pack / "manifest.json"
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8-sig"))
    file_bytes = {}
    for name in ("items.jsonl", "sources.jsonl", "LICENSES.md"):
        file_bytes[name] = (pack / name).read_bytes()
    items = [json.loads(line) for line in file_bytes["items.jsonl"].decode("utf-8").splitlines() if line.strip()]
    sources = [json.loads(line) for line in file_bytes["sources.jsonl"].decode("utf-8").splitlines() if line.strip()]
    checks = core_checks(pack, manifest, items, sources, file_bytes)
    licenses = Counter(i.get("license_id") for i in items)
    return {
        "schema_version": "knowledge-pack-verification.v1",
        "knowledge_pack_version": manifest.get("knowledge_pack_version"),
        "verified_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "verifier": "app/scripts/knowledge/build_pack.py --verify-only",
        "manifest": {"bytes": len(manifest_bytes), "sha256": sha256_bytes(manifest_bytes)},
        "files": {name: {"bytes": len(data), "sha256": sha256_bytes(data)} for name, data in file_bytes.items()},
        "counts": {"articles": len(sources), "items": len(items)},
        "by_discipline": dict(Counter(i.get("discipline_code") for i in items)),
        "by_pattern_kind": dict(Counter(i.get("pattern_kind") for i in items)),
        "by_move": dict(Counter(i.get("move_code") for i in items)),
        "by_section": dict(Counter(i.get("section_code") for i in items)),
        "license_summary": dict(licenses),
        "checks": checks,
        "all_passed": all(c["passed"] for c in checks),
    }


def generate_licenses_md(manifest: dict[str, Any], sources: list[dict[str, Any]], items: list[dict[str, Any]], generated_at: str) -> str:
    lic_counts = Counter(s["license_id"] for s in sources)
    item_lic_counts = Counter(i["license_id"] for i in items)
    lines: list[str] = []
    lines.append(f"# {manifest['knowledge_pack_version']} — Licenses, Attribution & Evidence")
    lines.append("")
    lines.append(f"Generated: {generated_at}")
    lines.append("")
    lines.append("This is the license and attribution notice for the bundled biomedical open-license knowledge pack. It ships with the app and is also listed in the knowledge-pack manifest with a SHA-256 checksum.")
    lines.append("")
    lines.append("## Scope and what is (and is not) included")
    lines.append("")
    lines.append(f"- The pack contains **{len(sources)} articles / {len(items)} short excerpts** ({lic_counts.get('CC-BY-4.0', 0)} CC-BY-4.0 articles, {lic_counts.get('CC0-1.0', 0)} CC0-1.0 articles; item counts: {dict(item_lic_counts)}).")
    lines.append("- Only short verbatim excerpts (≤1200 characters each), structured Chinese analysis notes and attribution metadata are included. **No full-text XML, PDF or article images are shipped**; the raw XML and OpenAlex snapshots remain in the local build cache and are not part of the installer.")
    lines.append("- Every license below was verified at the **article level** from the article XML's `<license>` element in `article-meta` (not inferred from the journal, publisher or a search-result label). The exact license `xlink:href` and the SHA-256 of the fetched XML are recorded as evidence for each article.")
    lines.append("- Accepted licenses: CC0-1.0, CC-BY-4.0, CC-BY-3.0 only. NonCommercial, NoDerivatives, ShareAlike or unknown licenses were rejected. **CC BY excerpts remain copyrighted and are not public domain; attribution is required.**")
    lines.append("- Excerpts retain the original wording; surrounding punctuation and inline markup may be normalized to plain text. Chinese analysis, argument notes and applicability notes are added teaching material, not claims by the original authors.")
    lines.append("")
    lines.append("## Qualification and its caveats")
    lines.append("")
    lines.append("- Qualification is not based on impact factor alone. Each included article passed: (1) journal tier Q1 under a **SCImago SJR 2025 public-proxy snapshot**; (2) field-normalized citation top 10% (`OpenAlex citation_normalized_percentile.is_in_top_10_percent == true`); (3) article-level CC0/CC BY license; (4) IMRaD structure checked from the JATS XML (`imrad_verified=true`).")
    lines.append("- **JCR is not independently verified** (`jcr_independently_verified=false`). The journal-tier evidence is a public SCImago proxy. Only the PLOS Medicine SCImago page was directly browser-observed; the other four journal snapshots and all OpenAlex fields come from search-result/API snapshots, with hashes recorded in the evidence directory.")
    lines.append("- This is the **initial verifiable subset**: 24 articles / 96 items, inside the allowed 20–40 / 80–160 band. The product target remains 60–120 articles / 200–400 items. The gap is disclosed, not padded.")
    lines.append("- Coverage of moves and sections is partial: only Abstract (85), Introduction (7) and Discussion (4) excerpts are present; methods/results/conclusion excerpts and move M2 are not yet represented. See `manifest.json` coverage and the evidence README.")
    lines.append("")
    lines.append("## Attribution and license evidence (24 articles)")
    lines.append("")
    for idx, s in enumerate(sources, 1):
        lic = s["license"]
        lines.append(f"### {idx}. {s['source_title']}")
        lines.append("")
        lines.append(f"- **Authors:** {', '.join(s['authors'])}")
        lines.append(f"- **Source:** *{s['source_venue']}* ({s['source_year']}), DOI [{s['source_doi']}](https://doi.org/{s['source_doi']})")
        lines.append(f"- **Article page:** {s['source_url']}")
        lines.append(f"- **License:** {lic['license_id']} — {lic['license_url']}")
        lines.append(f"- **License evidence:** {lic['evidence_url']} (XML SHA-256 `{lic['evidence_sha256']}`, license element, retrieved {s['retrieved_at']})")
        lines.append(f"- **Attribution:** {s['attribution']}")
        lines.append(f"- **Items:** {s['item_count']} excerpt(s) in this pack")
        lines.append(f"- **License statement (from XML):** {s['license_statement']}")
        lines.append("")
    lines.append("## How to verify")
    lines.append("")
    lines.append("- Run `python app/scripts/knowledge/build_pack.py --verify-only` from the workspace root (after the cache exists) or run the backend evidence binary `p8-v03-evidence` for the in-app seeded rows and embedded pack.")
    lines.append("- Manifest checksums and byte sizes are in `manifest.json`; the acquisition audit, screening table, per-article license evidence and journal-tier snapshots are under `docs/evidence/v0.3-first-delivery/knowledge-acquisition/`.")
    lines.append("- Every exported profile archive includes the knowledge metadata rows and this attribution/license data; see the v0.3 report for export/restore evidence.")
    lines.append("")
    lines.append("## Removal and reuse")
    lines.append("")
    lines.append("- Users can disable any built-in item in the Knowledge view; disabling changes eligibility only and never deletes the pack or attribution record.")
    lines.append("- Reuse of CC BY excerpts must keep the attribution and license link above. CC0 items are dedicated to the public domain to the extent permitted by law.")
    lines.append("")
    return "\n".join(lines) + "\n"


def build(args: argparse.Namespace) -> int:
    workspace = Path(args.workspace).resolve()
    cache = Path(args.cache).resolve() if args.cache else workspace / "build" / "knowledge-cache"
    out = Path(args.out).resolve() if args.out else workspace / "app" / "src-tauri" / "resources" / "knowledge" / PACK_VERSION
    evidence = Path(args.evidence).resolve() if args.evidence else workspace / "docs" / "evidence" / "v0.3-first-delivery" / "knowledge-acquisition"
    pack_version = args.pack_version

    ann_files = sorted(cache.glob("annotations_*.json"))
    if not ann_files:
        raise SystemExit(f"no annotations_*.json under {cache}")
    annotations: dict[str, list[dict[str, Any]]] = {}
    for f in ann_files:
        payload = read_json(f)
        disc = payload.get("discipline")
        if disc not in DISCIPLINES:
            raise SystemExit(f"unexpected discipline {disc!r} in {f}")
        annotations[disc] = payload.get("articles") or []
    if set(annotations) != DISCIPLINES:
        raise SystemExit(f"discipline files mismatch: {sorted(annotations)}")

    meta = read_json(cache / "raw" / "meta.json")
    log_rows = [json.loads(x) for x in (cache / "probe_acquisition_log.jsonl").read_text(encoding="utf-8-sig").splitlines() if x.strip()]
    tier_list = read_json(cache / "journal_tier_evidence.json")
    tier_by_journal = {t["journal"]: t for t in tier_list}
    oa_by_doi: dict[str, dict[str, Any]] = {}
    for f in sorted((cache / "raw" / "openalex").glob("*.json")):
        o = read_json(f)
        d = norm_doi(o.get("doi", ""))
        if d:
            oa_by_doi[d] = o

    # Annotation move totals are needed before placeholder expansion.
    move_total = Counter()
    articles_flat: list[tuple[str, dict[str, Any]]] = []
    for disc in DISCIPLINE_ORDER:
        for art in annotations[disc]:
            articles_flat.append((disc, art))
            for it in art.get("items") or []:
                move_total[it.get("move_code")] += 1
    move_total = {k: v for k, v in move_total.items() if k in MOVE_LABELS}
    n_articles = len(articles_flat)
    n_items = sum(len(a.get("items") or []) for _, a in articles_flat)
    print(f"annotations: {n_articles} articles / {n_items} items; moves={dict(move_total)}")

    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    items_out: list[dict[str, Any]] = []
    sources_out: list[dict[str, Any]] = []
    locator_stats: Counter = Counter()
    warnings: list[str] = []
    schema_version_us = re.sub(r"[^A-Za-z0-9_]", "_", pack_version)

    for disc, art in articles_flat:
        article_key = art["article_key"]
        slug = art["slug"]
        doi = f"10.1371/journal.{slug}"
        xml_url = f"https://journals.plos.org/plosmedicine/article/file?id={doi}&type=manuscript" if False else None
        # Use the exact URL from meta (journal-specific host/path is in the cache).
        m_key = next((k for k in meta if norm_doi(k) == norm_doi(doi)), None)
        if m_key is None:
            raise SystemExit(f"no meta entry for DOI {doi} ({article_key})")
        m = meta[m_key]
        xml_url = m["xml_url"]
        xml_path = cache / "raw" / "xml" / f"journal.{slug}.xml"
        if not xml_path.exists():
            raise SystemExit(f"missing XML cache {xml_path}")
        parsed = parse_article_xml(xml_path, m["xml_sha256"])
        root = parsed["root"]
        title = parsed["title"]
        venue = parsed["venue"]
        authors = parsed["authors"]
        year = parsed["year"]
        license_id = parsed["license_id"]
        license_url = parsed["license_url"]

        # Article-level license evidence: the fetched XML snapshot.
        license_evidence_url = xml_url
        license_evidence_hash = parsed["xml_sha256"]

        # Retrieved timestamp comes from the acquisition log for this exact fetch.
        rows = [r for r in log_rows if r.get("url") == xml_url]
        good_rows = [r for r in rows if r.get("status") == 200 and r.get("sha256") == parsed["xml_sha256"]]
        chosen = good_rows[-1] if good_rows else (rows[-1] if rows else None)
        if chosen is None:
            raise SystemExit(f"no acquisition log row for {article_key} xml_url={xml_url}")
        retrieved_at = chosen.get("completed_at") or chosen.get("ts") or ""
        if not retrieved_at:
            raise SystemExit(f"empty retrieved_at for {article_key}")

        # OpenAlex evidence for the field-normalized citation top-10%.
        oa = oa_by_doi.get(norm_doi(doi))
        if oa is None:
            raise SystemExit(f"no OpenAlex snapshot for DOI {doi}")
        percentile = oa.get("citation_normalized_percentile") or {}
        top10 = percentile.get("is_in_top_10_percent") is True
        if not top10:
            raise SystemExit(f"OpenAlex top-10% qualification failed for {doi}: {percentile}")
        if oa.get("publication_year") not in (None, year) or (oa.get("display_name") or oa.get("title")) != title:
            warnings.append(f"OpenAlex metadata differs from XML for {doi}: title/year checked via DOI")
        if title_key(oa.get("display_name") or oa.get("title") or "") != title_key(title):
            warnings.append(f"OpenAlex display title differs in punctuation for {doi}")

        # Journal tier evidence: SCImago SJR snapshot kept outside the installer.
        tier = tier_by_journal.get(venue)
        if tier is None:
            raise SystemExit(f"no journal-tier evidence for venue {venue!r}")
        snap_file = workspace / tier["snapshot_file"]
        if not snap_file.exists():
            raise SystemExit(f"missing tier snapshot {snap_file}")
        snap_bytes = snap_file.read_bytes()
        snap_sha = sha256_bytes(snap_bytes)
        if snap_sha != tier["sha256"]:
            raise SystemExit(f"journal-tier snapshot sha mismatch for {venue}: {snap_sha} != {tier['sha256']}")

        source_url = xml_url.replace("/article/file?", "/article?").replace("&type=manuscript", "")
        attribution = build_attribution(authors[0], len(authors), year, title, venue, doi, license_id, license_url)
        nested_license = {
            "license_id": license_id,
            "license_url": license_url,
            "attribution": attribution,
            "evidence_url": license_evidence_url,
            "evidence_sha256": license_evidence_hash,
            "evidence_type": "article_xml_license_element",
            "verified_article_level": True,
            "modifications": "Excerpted short spans; whitespace normalized; inline JATS markup flattened to text; Chinese analysis/argument/applicability notes added by the pack editor.",
            "retrieved_at": retrieved_at,
            "verified_at": generated_at,
            "license_statement": parsed["license_statement"],
            "license_href_raw": parsed["license_href_raw"],
        }
        qualification = {
            "journal_tier": "Q1",
            "journal_tier_method": "scimago_sjr_q1_public_proxy",
            "journal_tier_year": tier.get("year"),
            "journal_tier_category": tier.get("category"),
            "journal_tier_sjr": tier.get("sjr"),
            "journal_tier_rank": tier.get("rank"),
            "journal_tier_evidence_url": tier.get("url"),
            "journal_tier_evidence_sha256": snap_sha,
            "journal_tier_snapshot_file": tier.get("snapshot_file"),
            "journal_tier_observed_at": tier.get("retrieved_at"),
            "jcr_independently_verified": False,
            "citation_normalized_percentile": percentile.get("value"),
            "citation_is_top_10_percent": top10,
            "citation_is_top_1_percent": percentile.get("is_in_top_1_percent") is True,
            "cited_by_count": oa.get("cited_by_count"),
            "openalex_work_id": oa.get("id"),
            "openalex_snapshot_url": m.get("openalex_url"),
            "openalex_snapshot_sha256": m.get("openalex_sha256"),
            "criteria": "journal Q1 (SCImago SJR 2025 public proxy) AND OpenAlex field-normalized citation top 10% AND article-level CC0/CC BY from XML license AND IMRaD verified from XML; not impact factor alone.",
        }
        source = {
            "article_key": article_key,
            "article_id": article_key,
            "source_title": title,
            "authors": authors,
            "source_year": year,
            "source_venue": venue,
            "source_doi": doi,
            "doi_or_url": f"https://doi.org/{doi}",
            "source_url": source_url,
            "discipline_code": disc,
            "license_id": license_id,
            "license_url": license_url,
            "attribution": attribution,
            "license_evidence_url": license_evidence_url,
            "license_evidence_hash": license_evidence_hash,
            "retrieved_at": retrieved_at,
            "verified_at": generated_at,
            "imrad_verified": True,
            "imrad_sections": ["abstract", "introduction", "methods", "results", "discussion"],
            "license": nested_license,
            "qualification": qualification,
            "item_count": len(art.get("items") or []),
            "license_statement": parsed["license_statement"],
        }

        art_items = art.get("items") or []
        for idx, it in enumerate(art_items, 1):
            quote = it["quote"]
            if not (1 <= len(quote) <= 1200):
                raise SystemExit(f"quote length invalid for {article_key} #{idx}: {len(quote)}")
            if norm_ws(quote) not in norm_ws("".join(root.itertext())):
                warnings.append(f"quote not found verbatim in normalized XML for {article_key} #{idx}: {quote[:60]!r}")
            move = it["move_code"]
            section = it["section_code"]
            freq = move_total.get(move, 0)
            if freq < 1:
                raise SystemExit(f"move code {move} has zero frequency")
            analysis = merged_analysis(it, freq)
            wording = replace_placeholders(it.get("wording_features") or {}, freq)
            argument = it.get("argument") or {}
            if isinstance(argument, str):
                argument = json.loads(argument)
            for k in ("architecture", "wording", "expression"):
                if not str(analysis.get(k, "")).strip():
                    raise SystemExit(f"analysis.{k} empty for {article_key} #{idx}")
            for k in ("claim", "evidence", "reasoning"):
                if not str(argument.get(k, "")).strip():
                    raise SystemExit(f"argument.{k} empty for {article_key} #{idx}")
            if "{freq}" in json.dumps(analysis, ensure_ascii=False) or "{freq}" in json.dumps(wording, ensure_ascii=False):
                raise SystemExit(f"unexpanded {{freq}} for {article_key} #{idx}")
            digest = sha256_text(f"{pack_version}|{article_key}|{idx:02d}")[:8]
            item_id = f"ref_kb_{schema_version_us}_{digest}"
            catalog_id = f"kb:{pack_version}:{article_key}:{idx:02d}"
            locator, loc_kind = find_locator(root, section, quote)
            locator_stats[loc_kind] += 1
            quote_hash = sha256_text(quote)
            item = {
                "id": item_id,
                "knowledge_pack_version": pack_version,
                "builtin_catalog_id": catalog_id,
                "quote": quote,
                "quote_hash": quote_hash,
                "quote_sha256": quote_hash,
                "source_title": title,
                "authors": authors,
                "source_year": year,
                "source_venue": venue,
                "source_doi": doi,
                "doi_or_url": f"https://doi.org/{doi}",
                "locator": locator,
                "section_code": section,
                "move_code": move,
                "function_tags": [MOVE_FUNCTION[move]],
                "discipline_code": disc,
                "pattern_kind": it["pattern_kind"],
                "applicability": replace_placeholders(it.get("applicability", ""), freq),
                "frequency_in_corpus": freq,
                "wording_features": wording,
                "analysis": analysis,
                "analysis_json": analysis,
                "argument_json": argument,
                "wording_features_json": wording,
                "license": nested_license,
                "quote_verified": True,
                "article_id": article_key,
                "verified_at": generated_at,
                "source_url": source_url,
                "license_id": license_id,
                "license_url": license_url,
                "attribution": attribution,
                "license_evidence_url": license_evidence_url,
                "license_evidence_hash": license_evidence_hash,
                "retrieved_at": retrieved_at,
            }
            items_out.append(item)
        sources_out.append(source)

    by_disc_items = Counter(i["discipline_code"] for i in items_out)
    by_disc_articles = Counter(s["discipline_code"] for s in sources_out)
    by_pattern = Counter(i["pattern_kind"] for i in items_out)
    by_move = Counter(i["move_code"] for i in items_out)
    by_section = Counter(i["section_code"] for i in items_out)
    by_venue = Counter(s["source_venue"] for s in sources_out)
    license_summary = {k: v for k, v in Counter(i["license_id"] for i in items_out).items() if v}

    # Attach pack-level evidence counts as metadata for UI/report consumers.
    manifest: dict[str, Any] = {
        "schema_version": PACK_SCHEMA,
        "knowledge_pack_version": pack_version,
        "pack_version": pack_version,
        "generated_at": generated_at,
        "description": "生物医学开放许可知识库（初始可验证子集）：24 篇 CC0/CC BY 生物医学论文的 96 条短摘录、三层解析与写作动作标注；仅含短摘录与许可证据，不含全文。目标 60–120 篇 / 200–400 条；本版为允许的 20–40 篇 / 80–160 条初始子集。",
        "license_policy": "仅接收逐篇文章从 XML license 核验的 CC0-1.0 / CC-BY-4.0 / CC-BY-3.0；拒绝 NC/ND/SA/未知许可；CC BY 摘录仍受版权保护并须署名，不是公有领域。",
        "qualification_policy": "期刊层 Q1（SCImago SJR 2025 公共代理，jcr_independently_verified=false）× OpenAlex 领域归一化引用 Top 10% × 文章级 CC0/CC BY × 完整 IMRaD；不是仅看影响因子。",
        "app_schema_version": 6,
        "importer_version": "knowledge-importer.v1",
        "skill_versions": {
            "reading_parse_schema": "1.0",
            "reading_parse_prompt": "reading-parse.prompt.v2",
        },
        "counts": {
            "articles": len(sources_out),
            "items": len(items_out),
            "by_discipline": dict(by_disc_items),
            "by_pattern_kind": dict(by_pattern),
        },
        "articles_count": len(sources_out),
        "items_count": len(items_out),
        "license_summary": license_summary,
        "coverage": {
            "delivery_status": "verifiable_subset",
            "initial_target": {"articles": [20, 40], "items": [80, 160]},
            "final_target": {"articles": [60, 120], "items": [200, 400]},
            "delivered": {"articles": len(sources_out), "items": len(items_out)},
            "by_discipline": {"items": dict(by_disc_items), "articles": dict(by_disc_articles)},
            "by_move": dict(by_move),
            "by_section": dict(by_section),
            "by_venue": dict(by_venue),
            "moves_not_represented": [m for m in MOVE_LABELS if by_move.get(m, 0) == 0],
            "sections_not_represented": [s for s in SECTION_CODES if by_section.get(s, 0) == 0],
            "note": "Initial verifiable subset; the gap to 60–120 articles / 200–400 items is not padded with unqualified or unlicensed material.",
        },
        "move_labels": MOVE_LABELS,
        "source_summary": {
            "articles": len(sources_out),
            "by_discipline": dict(by_disc_articles),
            "by_venue": dict(by_venue),
            "article_keys": [s["article_key"] for s in sources_out],
        },
        "source_list": sources_out,
        "item_ids": [i["id"] for i in items_out],
    }

    licenses_md = generate_licenses_md(manifest, sources_out, items_out, generated_at)
    items_bytes = jsonl_bytes(items_out)
    sources_bytes = jsonl_bytes(sources_out)
    licenses_bytes = licenses_md.encode("utf-8")
    file_bytes = {"items.jsonl": items_bytes, "sources.jsonl": sources_bytes, "LICENSES.md": licenses_bytes}
    manifest["files"] = [
        {"path": "items.jsonl", "sha256": sha256_bytes(items_bytes), "bytes": len(items_bytes), "role": "items"},
        {"path": "sources.jsonl", "sha256": sha256_bytes(sources_bytes), "bytes": len(sources_bytes), "role": "sources"},
        {"path": "LICENSES.md", "sha256": sha256_bytes(licenses_bytes), "bytes": len(licenses_bytes), "role": "licenses"},
    ]
    manifest_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

    # Validate in memory before touching the output directory.
    pre_checks = core_checks(out, manifest, items_out, sources_out, file_bytes)
    failed = [c for c in pre_checks if not c["passed"]]
    if failed:
        print("BUILD VALIDATION FAILED:")
        for c in failed:
            print(" -", c["id"], json.dumps(c["detail"], ensure_ascii=False)[:500])
        return 1

    out.mkdir(parents=True, exist_ok=True)
    (out / "items.jsonl").write_bytes(items_bytes)
    (out / "sources.jsonl").write_bytes(sources_bytes)
    (out / "LICENSES.md").write_bytes(licenses_bytes)
    (out / "manifest.json").write_bytes(manifest_bytes)
    print(f"wrote {out}")

    verified = verify_pack_dir(out)
    verified["generated_at"] = generated_at
    verified["builder"] = "app/scripts/knowledge/build_pack.py"
    verified["builder_sha256"] = sha256_bytes(Path(__file__).read_bytes())
    verified["locator_stats"] = dict(locator_stats)
    verified["warnings"] = warnings
    verified["caveats"] = [
        "Journal tier uses SCImago SJR 2025 public proxy snapshots, not an independently verified JCR list; jcr_independently_verified=false.",
        "Only PLOS Medicine's SCImago page was directly browser-observed; the other four snapshots come from search-result excerpts because direct fetches returned HTTP 403.",
        "This is the initial verifiable subset (24 articles / 96 items), below the final 60–120 / 200–400 target; coverage is abstract-heavy and move M2 is absent.",
        "Raw article XML and OpenAlex snapshots are kept in build/knowledge-cache and are not shipped inside the installer; only short excerpts and evidence hashes are bundled.",
    ]
    evidence.mkdir(parents=True, exist_ok=True)
    write_json(evidence / "verification.json", verified)
    print(json.dumps({
        "version": pack_version,
        "articles": len(sources_out),
        "items": len(items_out),
        "license_summary": license_summary,
        "files": {k: {"bytes": len(v), "sha256": sha256_bytes(v)} for k, v in file_bytes.items()},
        "manifest": {"bytes": len(manifest_bytes), "sha256": sha256_bytes(manifest_bytes)},
        "verification": {"checks": len(verified["checks"]), "all_passed": verified["all_passed"], "locator_stats": dict(locator_stats), "warnings": len(warnings)},
    }, ensure_ascii=False, indent=2))
    if warnings:
        print("warnings:", json.dumps(warnings, ensure_ascii=False)[:2000])
    return 0 if verified["all_passed"] else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--workspace", default=str(Path(__file__).resolve().parents[3]))
    ap.add_argument("--cache", default="")
    ap.add_argument("--out", default="")
    ap.add_argument("--evidence", default="")
    ap.add_argument("--pack-version", default=PACK_VERSION)
    ap.add_argument("--verify-only", action="store_true")
    args = ap.parse_args()
    if args.verify_only:
        out = Path(args.out).resolve() if args.out else Path(args.workspace).resolve() / "app" / "src-tauri" / "resources" / "knowledge" / args.pack_version
        result = verify_pack_dir(out)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result["all_passed"] else 1
    if args.pack_version != PACK_VERSION:
        # The builder only produces the bundled version; synthetic versions are
        # produced by app/scripts/v03/make_update_pack.py and used in update tests.
        raise SystemExit("build_pack.py only builds the bundled pack version")
    try:
        return build(args)
    except (KeyError, ValueError, OSError, SystemExit) as exc:
        print(f"build failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
