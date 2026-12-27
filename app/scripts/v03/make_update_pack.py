#!/usr/bin/env python3
"""Derive a synthetic *next* knowledge-pack version for local update/rollback tests.

This is an evidence-only helper, never shipped in the installer. It copies the
bundled biomedical pack, changes the version, regenerates item IDs and manifest
checksums, and leaves every excerpt/license untouched. No network access.

Usage:
  python make_update_pack.py <source_pack_dir> <out_dir> <new_version>
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> int:
    if len(sys.argv) != 4:
        print("usage: make_update_pack.py <source_pack_dir> <out_dir> <new_version>", file=sys.stderr)
        return 2
    source = Path(sys.argv[1])
    out = Path(sys.argv[2])
    new_version = sys.argv[3].strip()
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", new_version) or ".." in new_version:
        print("unsafe new_version", file=sys.stderr)
        return 2
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    manifest_path = source / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    old_version = str(manifest["knowledge_pack_version"])
    if old_version == new_version:
        print("new_version must differ from source version", file=sys.stderr)
        return 2

    # -- items ---------------------------------------------------------------
    raw_items = (source / "items.jsonl").read_text(encoding="utf-8-sig").splitlines()
    version_us = re.sub(r"[^A-Za-z0-9_]", "_", new_version)
    id_map: dict[str, str] = {}
    new_items: list[dict] = []
    old_ids: list[str] = []
    for line in raw_items:
        if not line.strip():
            continue
        item = json.loads(line)
        old_id = str(item["id"])
        old_ids.append(old_id)
        digest = hashlib.sha256(f"{new_version}|{old_id}".encode("utf-8")).hexdigest()[:8]
        new_id = f"ref_kb_{version_us}_{digest}"
        if not (12 <= len(new_id) <= 68):
            raise SystemExit(f"generated id outside contract: {new_id}")
        id_map[old_id] = new_id
        item["id"] = new_id
        if "id" in item:
            pass
        item["knowledge_pack_version"] = new_version
        catalog = str(item.get("builtin_catalog_id", ""))
        replaced = catalog.replace(old_version, new_version)
        if replaced == catalog:
            replaced = f"{catalog}:{new_version}" if catalog else f"kb:{new_version}:{new_id}"
        item["builtin_catalog_id"] = replaced
        new_items.append(item)

    if not new_items:
        raise SystemExit("source pack has no items")
    items_bytes = ("\n".join(json.dumps(i, ensure_ascii=False, separators=(",", ":")) for i in new_items) + "\n").encode("utf-8")
    (out / "items.jsonl").write_bytes(items_bytes)

    # -- sources / licenses (unchanged excerpts and license evidence) --------
    for name in ("sources.jsonl", "LICENSES.md"):
        shutil.copyfile(source / name, out / name)
    files_bytes = {
        "items.jsonl": items_bytes,
        "sources.jsonl": (out / "sources.jsonl").read_bytes(),
        "LICENSES.md": (out / "LICENSES.md").read_bytes(),
    }

    # -- manifest ------------------------------------------------------------
    manifest["knowledge_pack_version"] = new_version
    if "pack_version" in manifest:
        manifest["pack_version"] = new_version
    manifest["generated_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    old_desc = str(manifest.get("description") or "").strip()
    note = "Synthetic local update-test derivative for update/rollback evidence; excerpts and license evidence are unchanged from the bundled pack."
    manifest["description"] = (old_desc + " " + note).strip() if old_desc else note
    manifest["item_ids"] = [id_map[i] for i in old_ids]
    # Manifest-level provenance markers that may exist in the corpus build.
    for key in ("pack_version_alias", "version"):
        if key in manifest:
            manifest[key] = new_version
    if "source_summary" in manifest and isinstance(manifest["source_summary"], dict):
        # No structural change to articles; keep counts but avoid stale version claims.
        manifest["source_summary"]["note"] = note
    for declared in manifest.get("files", []):
        name = declared.get("path")
        if name not in files_bytes:
            raise SystemExit(f"manifest references unexpected file: {name!r}")
        declared["bytes"] = len(files_bytes[name])
        declared["sha256"] = sha256_bytes(files_bytes[name])

    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # quick self-summary for the runner log
    summary = {
        "source_version": old_version,
        "new_version": new_version,
        "items": len(new_items),
        "id_changes": len(id_map),
        "files": {k: {"bytes": len(v), "sha256": sha256_bytes(v)} for k, v in files_bytes.items()},
        "manifest_sha256": sha256_bytes((out / "manifest.json").read_bytes()),
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
