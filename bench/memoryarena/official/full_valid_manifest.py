#!/usr/bin/env python3
"""Build and validate the pre-registered full-valid MemoryArena Phys manifest.

This module is a deterministic projection of the read-only validity audit
(``valid_audit.py`` / ``audit.json``). It never reads the dataset, answers, model
output or scores. The rule is fixed before any measurement:

  primary set       = every audit task classified ``valid``
  shared set        = every audit task classified ``valid_shared_context``
  excluded set      = every audit task classified ``invalid``

The shared-context set is kept in its own list and is never merged into the
primary set. An invalid task is never a success target.

Build (offline, from the committed audit):

    python3 bench/memoryarena/official/full_valid_manifest.py \
      --audit docs/quality/0.3.8.1-memoryarena/audit.json \
      --out docs/quality/0.3.9-memoryarena/full-valid-manifest.json \
      --expected-audit-sha256 fa0d4ff...

Validate:

    python3 bench/memoryarena/official/full_valid_manifest.py \
      --validate --manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json \
      --audit docs/quality/0.3.8.1-memoryarena/audit.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from typing import Any, Dict, Iterable, List, Optional, Sequence

SCHEMA = "mebular.memoryarena.full_valid_manifest.v1"
RULE_VERSION = "0.3.9-full-valid-v1"

CLASS_VALID = "valid"
CLASS_SHARED = "valid_shared_context"
CLASS_INVALID = "invalid"

FORBIDDEN_INPUTS = [
    "answers",
    "expected scores",
    "model performance",
    "post-hoc difficulty",
]

FORBIDDEN_KEYS = {
    "answer",
    "answers",
    "expectedscore",
    "expectedscores",
    "score",
    "scores",
    "gold",
    "referenceanswer",
    "referencesolution",
    "solution",
}


def _normalized_key(key: Any) -> str:
    return "".join(ch for ch in str(key).lower() if ch.isalnum())


def find_forbidden_keys(value: Any, path: str = "$") -> List[str]:
    """Return every answer/score-like object key found in ``value``."""
    found: List[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            child = f"{path}.{key}"
            if _normalized_key(key) in FORBIDDEN_KEYS:
                found.append(child)
            found.extend(find_forbidden_keys(item, child))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            found.extend(find_forbidden_keys(item, f"{path}[{index}]"))
    return found


def _task_key(entry: Dict[str, Any]) -> tuple:
    return (int(entry["paper_index"]), int(entry["subtask"]))


def _task_rows(audit: Dict[str, Any], classification: str) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for paper in audit.get("papers", []):
        for task in paper.get("tasks", []):
            if task.get("classification") != classification:
                continue
            rows.append({
                "paper_index": int(task["paper_index"]),
                "paper_name": str(task["paper_name"]),
                "subtask": int(task["subtask"]),
            })
    rows.sort(key=_task_key)
    return rows


def _shared_rows(audit: Dict[str, Any]) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for paper in audit.get("papers", []):
        for task in paper.get("tasks", []):
            if task.get("classification") != CLASS_SHARED:
                continue
            rows.append({
                "paper_index": int(task["paper_index"]),
                "paper_name": str(task["paper_name"]),
                "subtask": int(task["subtask"]),
                "missing_refs": list(task.get("missing_refs") or []),
                "missing_refs_paper_backgrounds": list(
                    task.get("missing_refs_paper_backgrounds") or []
                ),
            })
    rows.sort(key=_task_key)
    return rows


def _invalid_rows(audit: Dict[str, Any]) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for paper in audit.get("papers", []):
        for task in paper.get("tasks", []):
            if task.get("classification") != CLASS_INVALID:
                continue
            rows.append({
                "paper_index": int(task["paper_index"]),
                "paper_name": str(task["paper_name"]),
                "subtask": int(task["subtask"]),
                "missing_refs": list(
                    task.get("missing_refs_paper_text")
                    or task.get("missing_refs")
                    or []
                ),
                "must_not_be_used_as_success_set": True,
            })
    rows.sort(key=_task_key)
    return rows


def _paper_summaries(audit: Dict[str, Any]) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for paper in audit.get("papers", []):
        tasks = paper.get("tasks", [])
        rows.append({
            "paper_index": int(paper["paper_index"]),
            "paper_name": str(paper["paper_name"]),
            "subtask_count": int(paper.get("subtask_count", len(tasks))),
            "primary_valid_count": sum(
                1 for task in tasks if task.get("classification") == CLASS_VALID
            ),
            "valid_shared_context_count": sum(
                1 for task in tasks if task.get("classification") == CLASS_SHARED
            ),
            "invalid_or_excluded_count": sum(
                1 for task in tasks if task.get("classification") == CLASS_INVALID
            ),
        })
    rows.sort(key=lambda entry: entry["paper_index"])
    return rows


def build_full_valid_manifest(
    audit: Dict[str, Any],
    audit_sha256: str,
    audit_path: str = "docs/quality/0.3.8.1-memoryarena/audit.json",
) -> Dict[str, Any]:
    """Project the audit into the frozen full-valid manifest."""
    summary = audit.get("summary") or {}
    dataset = audit.get("dataset") or {}

    primary = _task_rows(audit, CLASS_VALID)
    shared = _shared_rows(audit)
    excluded = _invalid_rows(audit)

    expected = {
        "papers": int(dataset.get("paper_count", summary.get("paper_count", 0))),
        "tasks": int(dataset.get("task_count", summary.get("task_count", 0))),
        "primary_valid": int(summary.get("valid_tasks", len(primary))),
        "valid_shared_context": int(
            summary.get("valid_shared_context_tasks", len(shared))
        ),
        "invalid_or_excluded": int(summary.get("invalid_tasks", len(excluded))),
    }

    manifest = {
        "schema": SCHEMA,
        "rule_version": RULE_VERSION,
        "status": "ready",
        "rule": {
            "fixed_before_run": True,
            "order": "ascending paper_index, then ascending subtask",
            "primary": (
                "every task whose validity-audit classification is `valid`; "
                "self-contained for a single-task prompt"
            ),
            "valid_shared_context": (
                "listed separately and never merged into the primary set; "
                "these tasks need the paper's shared context and are not used "
                "unless a future rule explicitly opts in"
            ),
            "invalid": (
                "excluded; never used as a success set because at least one "
                "\\eqref target is absent from the whole paper"
            ),
            "forbidden_inputs": list(FORBIDDEN_INPUTS),
        },
        "dataset": {
            "name": dataset.get("name"),
            "config": dataset.get("config"),
            "split": dataset.get("split"),
            "revision": dataset.get("revision"),
            "sha256": dataset.get("sha256"),
            "source_url": dataset.get("source_url"),
        },
        "audit": {
            "schema": audit.get("schema"),
            "sha256": audit_sha256,
            "path": audit_path,
        },
        "papers": _paper_summaries(audit),
        "counts": {
            "papers": expected["papers"],
            "tasks": expected["tasks"],
            "primary_valid": len(primary),
            "valid_shared_context": len(shared),
            "invalid_or_excluded": len(excluded),
        },
        "primary_valid": primary,
        "valid_shared_context": shared,
        "invalid_or_excluded": excluded,
    }
    return manifest


def validate_full_valid_manifest(
    manifest: Dict[str, Any],
    audit: Dict[str, Any],
    audit_sha256: Optional[str] = None,
) -> Dict[str, Any]:
    """Fail closed unless the manifest is exactly the audit's frozen projection."""
    errors: List[str] = []

    if manifest.get("schema") != SCHEMA:
        errors.append(f"schema must be {SCHEMA}")
    if manifest.get("rule_version") != RULE_VERSION:
        errors.append(f"rule_version must be {RULE_VERSION}")

    dataset = audit.get("dataset") or {}
    pinned = manifest.get("dataset") or {}
    for field in ("name", "config", "split", "revision", "sha256"):
        if pinned.get(field) != dataset.get(field):
            errors.append(f"dataset.{field} must match the audit")
    if pinned.get("sha256") is None:
        errors.append("dataset.sha256 must be pinned")

    audit_block = manifest.get("audit") or {}
    if audit_block.get("sha256") is None:
        errors.append("audit.sha256 must be pinned")
    if audit_sha256 is not None and audit_block.get("sha256") != audit_sha256:
        errors.append("audit.sha256 does not match the supplied audit file")

    forbidden = find_forbidden_keys(manifest)
    if forbidden:
        errors.append(f"forbidden answer/score keys present: {', '.join(forbidden)}")

    expected_primary = _task_rows(audit, CLASS_VALID)
    expected_shared = _shared_rows(audit)
    expected_excluded = _invalid_rows(audit)

    def _check_rows(name: str, actual: Any, expected: Sequence[Dict[str, Any]]) -> None:
        if not isinstance(actual, list):
            errors.append(f"{name} must be a list")
            return
        actual_keys = []
        for entry in actual:
            if not isinstance(entry, dict):
                errors.append(f"{name} entries must be objects")
                return
            for field in ("paper_index", "paper_name", "subtask"):
                if field not in entry:
                    errors.append(f"{name} entry missing {field}")
                    return
            actual_keys.append(_task_key(entry))
        expected_keys = [_task_key(entry) for entry in expected]
        if actual_keys != expected_keys:
            errors.append(
                f"{name} does not match the audit projection "
                f"(got {len(actual_keys)}, expected {len(expected_keys)})"
            )

    _check_rows("primary_valid", manifest.get("primary_valid"), expected_primary)
    _check_rows(
        "valid_shared_context",
        manifest.get("valid_shared_context"),
        expected_shared,
    )
    _check_rows(
        "invalid_or_excluded",
        manifest.get("invalid_or_excluded"),
        expected_excluded,
    )

    primary_keys = {_task_key(entry) for entry in expected_primary}
    shared_keys = {_task_key(entry) for entry in expected_shared}
    excluded_keys = {_task_key(entry) for entry in expected_excluded}
    if primary_keys & shared_keys:
        errors.append("shared-context tasks leaked into the primary set")
    if primary_keys & excluded_keys:
        errors.append("invalid tasks leaked into the primary set")
    if shared_keys & excluded_keys:
        errors.append("a task is both shared-context and invalid")

    all_audit_keys = {
        _task_key(task)
        for paper in audit.get("papers", [])
        for task in paper.get("tasks", [])
    }
    if primary_keys | shared_keys | excluded_keys != all_audit_keys:
        errors.append("manifest tasks do not cover the audit exactly once")

    expected_counts = {
        "papers": int(dataset.get("paper_count", 0)),
        "tasks": int(dataset.get("task_count", 0)),
        "primary_valid": len(expected_primary),
        "valid_shared_context": len(expected_shared),
        "invalid_or_excluded": len(expected_excluded),
    }
    if manifest.get("counts") != expected_counts:
        errors.append(f"counts must be {expected_counts}")

    if manifest.get("papers") != _paper_summaries(audit):
        errors.append("papers summary must match the audit per-paper counts")

    if errors:
        raise ValueError("; ".join(errors))
    return {
        "counts": expected_counts,
        "primary_keys": primary_keys,
        "shared_keys": shared_keys,
        "excluded_keys": excluded_keys,
    }


def task_selectors_from_manifest(manifest: Dict[str, Any]) -> List[str]:
    """Return ``paper_name:subtask`` selectors for the primary set only."""
    selectors: List[str] = []
    for entry in manifest.get("primary_valid") or []:
        selectors.append(f"{entry['paper_name']}:{int(entry['subtask'])}")
    return selectors


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _dump_json(value: Any) -> bytes:
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _write_bytes(path: str, data: bytes) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "wb") as handle:
        handle.write(data)
    os.replace(tmp, path)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build/validate the frozen full-valid MemoryArena Phys manifest"
    )
    parser.add_argument("--audit", required=True, help="Committed audit.json")
    parser.add_argument("--out", help="Write the full-valid manifest here")
    parser.add_argument("--manifest", help="Existing manifest for --validate")
    parser.add_argument(
        "--expected-audit-sha256",
        default=None,
        help="Fail unless audit.json has this sha256",
    )
    parser.add_argument("--validate", action="store_true", help="Validate only")
    args = parser.parse_args(argv)

    with open(args.audit, "rb") as handle:
        audit_bytes = handle.read()
    audit_sha256 = _sha256_bytes(audit_bytes)
    if args.expected_audit_sha256 and audit_sha256 != args.expected_audit_sha256:
        print(
            f"audit sha256 mismatch: expected {args.expected_audit_sha256}, "
            f"got {audit_sha256}",
            file=sys.stderr,
        )
        return 2
    audit = json.loads(audit_bytes.decode("utf-8"))

    if args.validate:
        if not args.manifest:
            print("--validate requires --manifest", file=sys.stderr)
            return 2
        with open(args.manifest, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
        try:
            result = validate_full_valid_manifest(manifest, audit, audit_sha256)
        except ValueError as error:
            print(f"invalid manifest: {error}", file=sys.stderr)
            return 2
        print(json.dumps({
            "status": "valid",
            "schema": manifest["schema"],
            "rule_version": manifest["rule_version"],
            "counts": result["counts"],
            "audit_sha256": audit_sha256,
        }, ensure_ascii=False))
        return 0

    if not args.out:
        print("--out is required when building", file=sys.stderr)
        return 2
    manifest = build_full_valid_manifest(audit, audit_sha256)
    _write_bytes(args.out, _dump_json(manifest))
    print(json.dumps({
        "status": "written",
        "path": args.out,
        "counts": manifest["counts"],
        "audit_sha256": audit_sha256,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
