#!/usr/bin/env python3
"""Static safety checks for .github/workflows/release.yml (ResearchReader).

This validator is intentionally offline: it reads the workflow file, asserts the
build/publish separation and signing/attestation wiring, and checks that every
release script referenced by the workflow exists in the repository. It never
calls GitHub, SignPath or the network. Valid YAML syntax alone does not prove
that the workflow would succeed on GitHub Actions.

Requirements: Python 3.9+ and PyYAML (`python -m pip install pyyaml`).

Usage:
    python app/scripts/release/validate-release-workflow.py
    python app/scripts/release/validate-release-workflow.py --json-out <path>
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - depends on the machine
    print("ERROR: PyYAML is required: python -m pip install pyyaml", file=sys.stderr)
    raise SystemExit(2)


ALLOWED_USES = {
    "actions/checkout@v7",
    "actions/setup-node@v7",
    "dtolnay/rust-toolchain@stable",
    "tauri-apps/tauri-action@v1",
    "actions/upload-artifact@v7",
    "actions/download-artifact@v8",
    "actions/attest@v4",
    "signpath/github-action-submit-signing-request@v3",
}

EXPECTED_JOBS = {"preflight", "build", "signpath", "finalize", "verify", "publish"}
EXPECTED_VARS = {
    "SIGNPATH_ORGANIZATION_ID",
    "SIGNPATH_PROJECT_SLUG",
    "SIGNPATH_SIGNING_POLICY_SLUG",
    "SIGNPATH_ARTIFACT_CONFIGURATION_SLUG",
}
SCRIPT_REF = re.compile(r"app/scripts/release/([A-Za-z0-9_.-]+)")


class Checks:
    def __init__(self) -> None:
        self.items: list[dict[str, object]] = []

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        self.items.append({"check": name, "ok": bool(ok), "detail": detail})
        print(("PASS  " if ok else "FAIL  ") + name + (f"  [{detail}]" if detail and not ok else ""))

    @property
    def failed(self) -> list[dict[str, object]]:
        return [item for item in self.items if not item["ok"]]


def step_map(job: dict) -> dict[str, dict]:
    return {s["id"]: s for s in job.get("steps", []) if isinstance(s, dict) and "id" in s}


def uses_of(job: dict) -> list[str]:
    return [s.get("uses", "") for s in job.get("steps", []) if isinstance(s, dict) and s.get("uses")]


def run_text(job: dict) -> str:
    return "\n".join(str(s.get("run", "")) for s in job.get("steps", []) if isinstance(s, dict))


def env_of(job: dict) -> dict:
    result = {}
    for s in job.get("steps", []):
        if isinstance(s, dict) and isinstance(s.get("env"), dict):
            result.update(s["env"])
    return result


def condition_text(job: dict) -> str:
    value = job.get("if", "")
    if isinstance(value, bool):
        return str(value).lower()
    return str(value)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--workflow", default=None, help="Path to release.yml (default: <repo>/.github/workflows/release.yml)")
    parser.add_argument("--json-out", default=None, help="Write the check results as JSON to this path")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[3]
    workflow_path = Path(args.workflow) if args.workflow else repo_root / ".github" / "workflows" / "release.yml"

    c = Checks()
    c.check("workflow file exists", workflow_path.is_file(), str(workflow_path))
    if not workflow_path.is_file():
        return _finish(c, args.json_out, extra={"workflow": str(workflow_path)})

    raw = workflow_path.read_text(encoding="utf-8")
    try:
        doc = yaml.safe_load(raw)
        parsed = isinstance(doc, dict)
    except yaml.YAMLError as exc:  # type: ignore[name-defined]
        doc = None
        parsed = False
        print(f"YAML parse error: {exc}")

    c.check("workflow parses as a YAML mapping", parsed is True)
    if not parsed:
        return _finish(c, args.json_out, extra={"workflow": str(workflow_path)})

    # PyYAML implements YAML 1.1, where the bare key `on` is read as boolean True.
    triggers = doc.get("on", doc.get(True))
    c.check("top-level `on` is a mapping", isinstance(triggers, dict))
    triggers = triggers if isinstance(triggers, dict) else {}
    jobs = doc.get("jobs") or {}
    c.check("top-level `permissions` is deny-by-default (empty mapping)", doc.get("permissions") == {})
    c.check("jobs are exactly the expected six", set(jobs) == EXPECTED_JOBS, str(sorted(jobs)))
    c.check("no `write-all` permission anywhere", "write-all" not in raw)
    c.check("no pull_request_target trigger", "pull_request_target" not in raw)

    # --- triggers -------------------------------------------------------------
    push = triggers.get("push") or {}
    c.check("push trigger is restricted to v* tags", push.get("tags") == ["v*"] and "branches" not in push, str(push))
    wd = triggers.get("workflow_dispatch") or {}
    inputs = wd.get("inputs") or {}
    tag_input = inputs.get("tag") or {}
    publish_input = inputs.get("publish") or {}
    c.check("workflow_dispatch input `tag` is required string", tag_input.get("required") is True and tag_input.get("type") == "string")
    c.check("workflow_dispatch input `publish` is a boolean defaulting to false",
            publish_input.get("type") == "boolean" and publish_input.get("default") is False)
    c.check("workflow_dispatch does not default to publish", publish_input.get("default") is not True)

    # --- all action refs must be a reviewed allowlist --------------------------
    all_uses: list[str] = []
    for job in jobs.values():
        if isinstance(job, dict):
            all_uses.extend(uses_of(job))
    unknown = sorted(set(all_uses) - ALLOWED_USES)
    c.check("all `uses:` action refs are in the reviewed allowlist", not unknown, ", ".join(unknown))
    missing_expected = sorted(ALLOWED_USES - set(all_uses))
    c.check("all expected actions are used (checkout, setup-node, rust, tauri-action, upload/download artifact, attest, signpath)",
            not missing_expected, ", ".join(missing_expected))

    # --- every referenced script exists ----------------------------------------
    referenced_scripts = sorted(set(SCRIPT_REF.findall(raw)))
    missing_scripts = [name for name in referenced_scripts if not (repo_root / "app" / "scripts" / "release" / name).is_file()]
    c.check("every app/scripts/release/* script referenced by the workflow exists", not missing_scripts, ", ".join(missing_scripts))
    c.check("workflow references the core verification scripts",
            {"preflight.ps1", "stage-release-assets.ps1", "sync-release-assets.ps1", "verify-release.ps1", "verify-attestations.ps1", "publish-release.ps1"} <= set(referenced_scripts))
    c.check("workflow references the signing-verification scripts (assert-signature, signpath config is read by SignPath)",
            "assert-signature.ps1" in referenced_scripts)

    # --- provenance gate: only allowlisted secrets/vars -------------------------
    secret_names = set(re.findall(r"secrets\.([A-Za-z_][A-Za-z0-9_]*)", raw))
    var_names = set(re.findall(r"vars\.([A-Za-z_][A-Za-z0-9_]*)", raw))
    c.check("only SIGNPATH_API_TOKEN is read from `secrets` (plus github.token)", secret_names == {"SIGNPATH_API_TOKEN"}, ", ".join(sorted(secret_names)))
    c.check("the four SignPath identifiers are read from repository `vars`", var_names == EXPECTED_VARS, ", ".join(sorted(var_names)))
    c.check("no hardcoded GitHub/SignPath token is present",
            not re.search(r"(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})", raw))

    # --- every job: Windows runner + timeout ------------------------------------
    for name, job in jobs.items():
        if not isinstance(job, dict):
            continue
        c.check(f"job `{name}` runs on windows-latest", job.get("runs-on") == "windows-latest", str(job.get("runs-on")))
        c.check(f"job `{name}` declares timeout-minutes", isinstance(job.get("timeout-minutes"), int))

    # --- preflight --------------------------------------------------------------
    pre = jobs.get("preflight", {})
    c.check("preflight passes the dispatch inputs into the script env",
            "RELEASE_TAG" in env_of(pre) and "PUBLISH_ONLY" in env_of(pre))
    c.check("preflight exposes tag/version/commit/signing_mode/publish_only/release_id outputs",
            set(postoutputs(pre)) >= {"tag", "version", "commit", "signing_mode", "publish_only", "release_id"}, str(postoutputs(pre)))
    c.check("preflight uses a full-history checkout (tags available for git checks)",
            any(s.get("with", {}).get("fetch-depth") == 0 for s in pre.get("steps", []) if isinstance(s, dict)))

    # --- build -------------------------------------------------------------------
    build = jobs.get("build", {})
    c.check("build never runs in publish-only mode", "publish_only != 'true'" in condition_text(build))
    c.check("build needs preflight", build.get("needs") == "preflight")
    tauri_steps = [s for s in build.get("steps", []) if isinstance(s, dict) and s.get("uses") == "tauri-apps/tauri-action@v1"]
    c.check("build has exactly one tauri-apps/tauri-action@v1 step", len(tauri_steps) == 1)
    if tauri_steps:
        tw = tauri_steps[0].get("with", {})
        c.check("tauri-action builds a DRAFT release (releaseDraft: true)", tw.get("releaseDraft") is True)
        c.check("tauri-action does not upload updater JSON/signatures (no updater in this app)",
                tw.get("uploadUpdaterJson") is False and tw.get("uploadUpdaterSignatures") is False)
        c.check("tauri-action does not upload its own workflow artifact bundle", tw.get("uploadWorkflowArtifacts") is False)
        c.check("tauri-action projectPath is app", tw.get("projectPath") == "app")
        c.check("tauri-action targets the preflight tag", "needs.preflight.outputs.tag" in str(tw.get("tagName", "")))
        c.check("tauri-action step id is `tauri`", tauri_steps[0].get("id") == "tauri")
    c.check("tauri-action is used only in the build job",
            sum(1 for j in jobs.values() if isinstance(j, dict) and "tauri-apps/tauri-action@v1" in uses_of(j)) == 1)
    bsteps = {s.get("id"): s for s in build.get("steps", []) if isinstance(s, dict)}
    for required_id in ("toolchain", "tauri", "resolve", "upload_unsigned"):
        c.check(f"build has step `{required_id}`", required_id in bsteps)
    c.check("build runs npm ci", "npm ci" in run_text(build))
    c.check("build runs preflight's installer resolver", "resolve-installer.ps1" in run_text(build))
    c.check("build records toolchain versions into provenance inputs", "toolchain-versions.ps1" in run_text(build))
    boutputs = postoutputs(build)
    c.check("build exposes release_id from tauri-action's releaseId output", "releaseId" in boutputs.get("release_id", ""))
    c.check("build exposes unsigned_artifact_id from upload_unsigned's artifact-id output",
            "steps.upload_unsigned.outputs.artifact-id" in boutputs.get("unsigned_artifact_id", ""))
    c.check("build exposes installer filename/sha/size", {"installer_filename", "installer_sha256", "installer_size"} <= set(boutputs))
    upload_steps = [s for s in build.get("steps", []) if isinstance(s, dict) and str(s.get("uses", "")).startswith("actions/upload-artifact@")]
    c.check("build has one unsigned-installer upload step", len(upload_steps) == 1 and upload_steps[0].get("with", {}).get("name") == "unsigned-installer")
    if upload_steps:
        c.check("unsigned-installer upload is archived as a ZIP (SignPath artifact config expects <zip-file>)",
                upload_steps[0].get("with", {}).get("archive", True) is True)

    # no job other than publish may reference publish-release.ps1
    publishers = [name for name, job in jobs.items() if isinstance(job, dict) and "publish-release.ps1" in run_text(job)]
    c.check("publish-release.ps1 is referenced only by the publish job", publishers == ["publish"], ", ".join(publishers))
    all_run_text = "\n".join(run_text(job) for job in jobs.values() if isinstance(job, dict))
    c.check("no step in the workflow runs `gh release edit` directly (it is encapsulated in publish-release.ps1)",
            "gh release edit" not in all_run_text)

    # --- signpath ----------------------------------------------------------------
    sp = jobs.get("signpath", {})
    c.check("signpath job needs preflight and build", set(sp.get("needs", [])) == {"preflight", "build"} or sp.get("needs") == ["preflight", "build"], str(sp.get("needs")))
    c.check("signpath job runs only for build runs with signing_mode=signpath",
            "signing_mode == 'signpath'" in condition_text(sp) and "publish_only != 'true'" in condition_text(sp) and "needs.build.result == 'success'" in condition_text(sp))
    c.check("signpath job is bound to the `release-signing` environment", sp.get("environment") == "release-signing")
    c.check("signpath job requests only actions:read + contents:read", sp.get("permissions") == {"actions": "read", "contents": "read"}, str(sp.get("permissions")))
    sp_uses = uses_of(sp)
    c.check("signpath job uses signpath/github-action-submit-signing-request@v3", "signpath/github-action-submit-signing-request@v3" in sp_uses)
    sp_steps = {s.get("id"): s for s in sp.get("steps", []) if isinstance(s, dict) and s.get("id")}
    sign = sp_steps.get("sign", {})
    sw = sign.get("with", {})
    c.check("signpath action receives api-token from the secret", sw.get("api-token") == "${{ secrets.SIGNPATH_API_TOKEN }}")
    for key in ("organization-id", "project-slug", "signing-policy-slug", "artifact-configuration-slug"):
        c.check(f"signpath action receives `{key}` from vars", str(sw.get(key, "")).startswith("${{ vars.SIGNPATH_"))
    c.check("signpath action receives the build job's unsigned artifact id",
            sw.get("github-artifact-id") == "${{ needs.build.outputs.unsigned_artifact_id }}")
    c.check("signpath action waits for completion", sw.get("wait-for-completion") is True)
    c.check("signpath action extracts the signed ZIP into a directory (output-artifact-directory)", bool(sw.get("output-artifact-directory")))
    sig_params = sw.get("parameters")
    c.check("signpath action passes the artifact configuration's `version` parameter",
            isinstance(sig_params, str)
            and re.search(r'^\s*version:\s*"\$\{\{\s*needs\.preflight\.outputs\.version\s*\}\}"\s*$', sig_params, re.M) is not None,
            repr(sig_params))
    # SignPath Foundation requires enforced product-name/product-version metadata.
    xml_path = repo_root / "app" / "scripts" / "release" / "signpath-artifact-configuration.xml"
    try:
        xroot = ET.parse(xml_path).getroot()
        xns = {"sp": "http://signpath.io/artifact-configuration/v1"}
        xparams = xroot.findall("sp:parameters/sp:parameter", xns)
        xpe = xroot.find("sp:zip-file/sp:pe-file", xns)
        c.check("artifact config declares required `version` parameter",
                any(p.get("name") == "version" and p.get("required") == "true" for p in xparams))
        c.check("artifact config enforces Foundation metadata restrictions (product-name/product-version/file-version)",
                xpe is not None and xpe.get("product-name") == "ResearchReader"
                and xpe.get("product-version") == "${version}" and xpe.get("file-version") == "${version}",
                repr(xpe.attrib) if xpe is not None else "no <pe-file>")
        c.check("artifact config requests <authenticode-sign/> on the installer",
                xpe is not None and xpe.find("sp:authenticode-sign", xns) is not None)
        c.check("artifact config wildcard still matches the ResearchReader installer name",
                xpe is not None and xpe.get("path") == "ResearchReader_*_x64-setup.exe")
    except (OSError, ET.ParseError) as exc:
        c.check("SignPath artifact configuration XML parses", False, str(exc))
    sp_outputs = postoutputs(sp)
    c.check("signpath job exposes the signed artifact id and signed installer hash",
            "signed_artifact_id" in sp_outputs and "installer_sha256" in sp_outputs)
    c.check("signpath job re-hashes the signed installer", "resolve-installer.ps1" in run_text(sp))
    c.check("signpath job requires a Valid SignPath Foundation Authenticode signature",
            "assert-signature.ps1" in run_text(sp) and "-ExpectedStatus signed" in run_text(sp))
    sp_upload = [s for s in sp.get("steps", []) if isinstance(s, dict) and str(s.get("uses", "")).startswith("actions/upload-artifact@")]
    c.check("signpath job uploads the signed installer as `signed-installer`",
            len(sp_upload) == 1 and sp_upload[0].get("with", {}).get("name") == "signed-installer")

    # --- finalize -----------------------------------------------------------------
    fin = jobs.get("finalize", {})
    c.check("finalize needs preflight, build and signpath", set(fin.get("needs", [])) == {"preflight", "build", "signpath"}, str(fin.get("needs")))
    fcond = condition_text(fin)
    c.check("finalize tolerates the skipped signpath job but requires a successful build",
            "!cancelled()" in fcond and "needs.build.result == 'success'" in fcond and "needs.preflight.outputs.signing_mode == 'none'" in fcond and "needs.signpath.result == 'success'" in fcond)
    c.check("finalize has the permissions required by actions/attest@v4 (id-token, attestations, artifact-metadata) plus contents:write",
            fin.get("permissions") == {"contents": "write", "id-token": "write", "attestations": "write", "artifact-metadata": "write", "actions": "read"}, str(fin.get("permissions")))
    fsteps = fin.get("steps", [])
    dl = [s for s in fsteps if isinstance(s, dict) and str(s.get("uses", "")).startswith("actions/download-artifact@")]
    c.check("finalize downloads signed-installer only when signing_mode=signpath",
            any(s.get("with", {}).get("name") == "signed-installer" and "signing_mode == 'signpath'" in str(s.get("if", "")) for s in dl))
    c.check("finalize downloads unsigned-installer only when signing_mode=none",
            any(s.get("with", {}).get("name") == "unsigned-installer" and "signing_mode == 'none'" in str(s.get("if", "")) for s in dl))
    c.check("finalize stages assets via stage-release-assets.ps1", "stage-release-assets.ps1" in run_text(fin))
    fenv = env_of(fin)
    c.check("finalize passes signing mode, expected filename and build toolchain versions into staging",
            {"SIGNING_MODE", "EXPECTED_FILENAME", "NODE_VERSION", "NPM_VERSION", "RUSTC_VERSION", "CARGO_VERSION"} <= set(fenv))
    c.check("finalize runs sync-release-assets.ps1 after staging", "sync-release-assets.ps1" in run_text(fin))
    att_steps = [s for s in fsteps if isinstance(s, dict) and s.get("uses") == "actions/attest@v4"]
    c.check("finalize has exactly one actions/attest@v4 step", len(att_steps) == 1)
    if att_steps:
        c.check("actions/attest@v4 attests subjects from SHA256SUMS.txt",
                att_steps[0].get("with", {}).get("subject-checksums") == "release-assets/SHA256SUMS.txt")
        c.check("actions/attest@v4 does not override the default SLSA provenance predicate type",
                "predicate-type" not in att_steps[0].get("with", {}))
    c.check("finalize job has step id `attest` for the attestation", any(isinstance(s, dict) and s.get("id") == "attest" for s in fsteps))

    # --- verify -------------------------------------------------------------------
    ver = jobs.get("verify", {})
    c.check("verify needs preflight, build, signpath and finalize", set(ver.get("needs", [])) == {"preflight", "build", "signpath", "finalize"}, str(ver.get("needs")))
    vcond = condition_text(ver)
    c.check("verify runs on build runs after finalize succeeds and on publish-only runs",
            "!cancelled()" in vcond and "needs.preflight.outputs.publish_only == 'true'" in vcond and "needs.finalize.result == 'success'" in vcond)
    c.check("verify permissions: contents:write (drafts), attestations:read, actions:read",
            ver.get("permissions") == {"contents": "write", "attestations": "read", "actions": "read"}, str(ver.get("permissions")))
    vrun = run_text(ver)
    c.check("verify runs verify-release.ps1 then verify-attestations.ps1",
            "verify-release.ps1" in vrun and "verify-attestations.ps1" in vrun and vrun.index("verify-release.ps1") < vrun.index("verify-attestations.ps1"))
    venv = env_of(ver)
    c.check("verify enables workflow-run linkage checks", str(venv.get("CHECK_WORKFLOW_RUN", "")) == "true")
    c.check("verify downloads into the runner temp `release-verify` dir",
            str(venv.get("VERIFY_DOWNLOAD_DIR", "")).endswith("release-verify"))
    c.check("verify requires publish_only mode to allow an already-published release",
            "needs.preflight.outputs.publish_only" in str(venv.get("ALLOW_PUBLISHED", "")))
    c.check("verify never runs publish-release.ps1", "publish-release.ps1" not in vrun)

    # --- publish --------------------------------------------------------------------
    pub = jobs.get("publish", {})
    c.check("publish needs preflight and verify", set(pub.get("needs", [])) == {"preflight", "verify"}, str(pub.get("needs")))
    pcond = condition_text(pub)
    c.check("publish is gated on workflow_dispatch publish=true only (publish_only == 'true')",
            "needs.preflight.outputs.publish_only == 'true'" in pcond and "needs.verify.result == 'success'" in pcond and "!cancelled()" in pcond)
    c.check("publish is gated on the verify job result", "needs.verify.result == 'success'" in pcond)
    c.check("publish permissions: contents:write, attestations:read, actions:read",
            pub.get("permissions") == {"contents": "write", "attestations": "read", "actions": "read"}, str(pub.get("permissions")))
    prun = run_text(pub)
    c.check("publish re-runs both verification scripts immediately before publishing",
            "verify-release.ps1" in prun and "verify-attestations.ps1" in prun)
    c.check("publish passes PUBLISH_REQUESTED=true to publish-release.ps1", "PUBLISH_REQUESTED: 'true'" in yaml.safe_dump(pub, sort_keys=False))
    c.check("publish runs publish-release.ps1 as its last script step", prun.rstrip().endswith("publish-release.ps1") or "publish-release.ps1" in prun.splitlines()[-1])
    c.check("publish does not build or sign anything", "tauri-action" not in str(uses_of(pub)) and "signpath/github-action-submit-signing-request@v3" not in uses_of(pub))
    c.check("only the publish job is allowed to run in publish-only mode after verify (build/signpath/finalize all exclude it)",
            all("publish_only != 'true'" in condition_text(jobs.get(name, {})) for name in ("build", "signpath", "finalize")))

    # --- attestation scope ------------------------------------------------------------
    attest_jobs = [name for name, job in jobs.items() if isinstance(job, dict) and "actions/attest@v4" in uses_of(job)]
    c.check("actions/attest@v4 runs only in finalize (build run)", attest_jobs == ["finalize"], ", ".join(attest_jobs))
    verify_jobs = [name for name, job in jobs.items() if isinstance(job, dict) and "gh attestation" in run_text(job)]
    c.check("attestation verification is encapsulated in verify-attestations.ps1, called by verify and publish",
            "gh attestation" not in all_run_text and verify_jobs == [])

    return _finish(c, args.json_out, extra={"workflow": str(workflow_path)})


def postoutputs(job: dict) -> dict:
    out = job.get("outputs") or {}
    return out if isinstance(out, dict) else {}


def _finish(c: Checks, json_out: str | None, extra: dict | None = None) -> int:
    total = len(c.items)
    passed = sum(1 for item in c.items if item["ok"])
    result = {"ok": not c.failed, "passed": passed, "total": total, "failed": c.failed, "checks": c.items}
    if extra:
        result.update(extra)
    print(f"\nWORKFLOW VALIDATION: {'PASS' if result['ok'] else 'FAIL'} ({passed}/{total} checks passed)")
    for item in c.failed:
        print(f"  FAILED: {item['check']}  {item.get('detail', '')}")
    if json_out:
        Path(json_out).write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Report written to {json_out}")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
