#!/usr/bin/env python3
"""Read-only task validity audit for the official MemoryArena Phys dataset.

The audit answers one question per subtask: can every ``\\eqref{...}`` target in
the subtask's own background + question be found in a ``\\label{...}`` in that
same text? It never reads answers, runs a model, scores a task, or rewrites the
dataset. Answers are intentionally ignored so the audit cannot select tasks by
expected difficulty or model performance.

The official Phys rows provide one shared background per paper (normally at
subtask 0) and leave the remaining per-subtask backgrounds empty. An empty
background is therefore recorded as dataset design, not treated as an automatic
failure. References that are absent from the task-local text but present later
in the same paper are reported separately from references that are absent from
the whole paper.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from typing import Any, Dict, Iterable, List, Optional, Sequence

EQREF_RE = re.compile(r"\\eqref\{([^{}]*)\}")
LABEL_RE = re.compile(r"\\label\{([^{}]*)\}")

SCHEMA_AUDIT = "mebular.memoryarena.valid_audit.v1"
SCHEMA_MANIFEST = "mebular.memoryarena.minimal_manifest.v1"
RULE_VERSION = "0.3.8.1-wp4-v1"

DEFAULT_MIN_SUBTASKS = 3
DEFAULT_SUBTASKS = 3

CLASS_VALID = "valid"
CLASS_SHARED = "valid_shared_context"
CLASS_INVALID = "invalid"


def _unique(values: Iterable[str]) -> List[str]:
    """Ordered unique list, so evidence is stable and reproducible."""
    seen = set()
    output: List[str] = []
    for value in values:
        if value not in seen:
            seen.add(value)
            output.append(value)
    return output


def extract_eqrefs(text: str) -> List[str]:
    """Return every ``\\eqref`` target in first-seen order (duplicates removed)."""
    return _unique(match.strip() for match in EQREF_RE.findall(text or ""))


def extract_labels(text: str) -> List[str]:
    """Return every ``\\label`` target in first-seen order (duplicates removed)."""
    return _unique(match.strip() for match in LABEL_RE.findall(text or ""))


def _as_text(value: Any) -> str:
    return "" if value is None else str(value)


def _paper_name(row: Dict[str, Any], index: int) -> str:
    name = row.get("paper_name")
    return str(name) if name is not None else f"paper-{index}"


def _reason(
    classification: str,
    refs: Sequence[str],
    missing_local: Sequence[str],
    missing_backgrounds: Sequence[str],
    missing_all: Sequence[str],
    background_empty: bool,
    background_source: Optional[int],
) -> str:
    if not refs:
        if background_empty:
            source = (
                f"the paper shares the background provided by subtask {background_source}"
                if background_source is not None
                else "no non-empty background exists in this paper"
            )
            return (
                "No \\eqref references in this subtask. The empty per-subtask "
                f"background is dataset design; {source}."
            )
        return "No \\eqref references in this subtask background + question."

    defined = [ref for ref in refs if ref not in missing_local]
    if classification == CLASS_VALID:
        return (
            f"All {len(refs)} \\eqref target(s) are defined by \\label in this "
            f"subtask's own background + question: {', '.join(defined)}."
        )

    if classification == CLASS_SHARED:
        elsewhere = [ref for ref in missing_local if ref not in missing_all]
        where = (
            "including another subtask's question"
            if set(missing_backgrounds) & set(elsewhere)
            else "paper background"
        )
        return (
            "Missing from this subtask's own background + question: "
            f"{', '.join(missing_local)}. Every target is defined elsewhere in "
            f"the same paper ({where}). The empty per-subtask background is "
            "dataset design."
        )

    return (
        "Unresolved \\eqref target(s) missing from the entire paper: "
        f"{', '.join(missing_all)}. Also absent from every paper background: "
        f"{', '.join(missing_backgrounds) or 'none'}."
    )


def audit_paper(row: Dict[str, Any], index: int) -> Dict[str, Any]:
    """Audit one official dataset row. Answers are deliberately not read."""
    backgrounds = [_as_text(item) for item in (row.get("backgrounds") or [])]
    questions = [_as_text(item) for item in (row.get("questions") or [])]
    if len(backgrounds) != len(questions):
        raise ValueError(
            f"paper {_paper_name(row, index)} has {len(questions)} questions "
            f"but {len(backgrounds)} backgrounds"
        )

    paper_background_labels = set()
    for background in backgrounds:
        paper_background_labels.update(extract_labels(background))

    paper_question_labels = set()
    for question in questions:
        paper_question_labels.update(extract_labels(question))

    paper_text_labels = paper_background_labels | paper_question_labels
    nonempty_backgrounds = [pos for pos, item in enumerate(backgrounds) if item.strip()]
    background_source = nonempty_backgrounds[0] if nonempty_backgrounds else None

    tasks: List[Dict[str, Any]] = []
    for subtask in range(len(questions)):
        background = backgrounds[subtask]
        question = questions[subtask]
        text = f"{background}\n{question}"
        refs = extract_eqrefs(text)
        labels = extract_labels(text)
        missing_local = [ref for ref in refs if ref not in labels]
        missing_backgrounds = [ref for ref in refs if ref not in paper_background_labels]
        missing_all = [ref for ref in refs if ref not in paper_text_labels]
        background_empty = not background.strip()

        if not missing_local:
            classification = CLASS_VALID
        elif not missing_all:
            classification = CLASS_SHARED
        else:
            classification = CLASS_INVALID

        tasks.append({
            "paper_index": index,
            "paper_name": _paper_name(row, index),
            "subtask": subtask,
            "refs": refs,
            "labels": labels,
            "missing_refs": missing_local,
            "missing_refs_paper_backgrounds": missing_backgrounds,
            "missing_refs_paper_text": missing_all,
            "background_empty": background_empty,
            "background_chars": len(background),
            "question_chars": len(question),
            "classification": classification,
            "reason": _reason(
                classification,
                refs,
                missing_local,
                missing_backgrounds,
                missing_all,
                background_empty,
                background_source,
            ),
        })

    paper_missing_backgrounds = _unique(
        ref
        for task in tasks
        for ref in task["missing_refs_paper_backgrounds"]
    )
    paper_missing_text = _unique(
        ref
        for task in tasks
        for ref in task["missing_refs_paper_text"]
    )

    return {
        "paper_index": index,
        "paper_name": _paper_name(row, index),
        "subtask_count": len(questions),
        "has_shared_background": bool(nonempty_backgrounds),
        "shared_background_subtasks": nonempty_backgrounds,
        "empty_background_subtasks": [
            task["subtask"] for task in tasks if task["background_empty"]
        ],
        "paper_background_labels": sorted(paper_background_labels),
        "paper_question_only_labels": sorted(paper_question_labels - paper_background_labels),
        "labels_missing_across_all_backgrounds": paper_missing_backgrounds,
        "labels_missing_across_all_paper_text": paper_missing_text,
        "tasks": tasks,
    }


def build_audit(
    rows: Sequence[Dict[str, Any]],
    dataset: Dict[str, Any],
) -> Dict[str, Any]:
    papers = [audit_paper(row, index) for index, row in enumerate(rows)]
    tasks = [task for paper in papers for task in paper["tasks"]]

    invalid_tasks = [
        {
            "paper_index": task["paper_index"],
            "paper_name": task["paper_name"],
            "subtask": task["subtask"],
            "missing_refs": task["missing_refs_paper_text"],
        }
        for task in tasks
        if task["classification"] == CLASS_INVALID
    ]
    shared_tasks = [
        {
            "paper_index": task["paper_index"],
            "paper_name": task["paper_name"],
            "subtask": task["subtask"],
            "missing_refs": task["missing_refs"],
            "missing_refs_paper_backgrounds": task["missing_refs_paper_backgrounds"],
        }
        for task in tasks
        if task["classification"] == CLASS_SHARED
    ]

    background_missing: Dict[str, List[str]] = {}
    for paper in papers:
        for label in paper["labels_missing_across_all_backgrounds"]:
            background_missing.setdefault(label, [])
            if paper["paper_name"] not in background_missing[label]:
                background_missing[label].append(paper["paper_name"])

    paper_text_missing: Dict[str, List[str]] = {}
    for paper in papers:
        for label in paper["labels_missing_across_all_paper_text"]:
            paper_text_missing.setdefault(label, [])
            if paper["paper_name"] not in paper_text_missing[label]:
                paper_text_missing[label].append(paper["paper_name"])

    summary = {
        "paper_count": len(papers),
        "task_count": len(tasks),
        "valid_tasks": sum(1 for task in tasks if task["classification"] == CLASS_VALID),
        "valid_shared_context_tasks": len(shared_tasks),
        "invalid_tasks": len(invalid_tasks),
        "tasks_with_references": sum(1 for task in tasks if task["refs"]),
        "background_empty_tasks": sum(1 for task in tasks if task["background_empty"]),
        "papers_with_invalid_tasks": _unique(
            task["paper_name"] for task in invalid_tasks
        ),
        "papers_with_background_missing_labels": list(background_missing),
        "papers_with_paper_text_missing_labels": list(paper_text_missing),
        "invalid_task_list": invalid_tasks,
        "shared_context_task_list": shared_tasks,
        "labels_missing_across_all_backgrounds": [
            {"label": label, "papers": papers}
            for label, papers in sorted(background_missing.items())
        ],
        "labels_missing_across_all_paper_text": [
            {"label": label, "papers": papers}
            for label, papers in sorted(paper_text_missing.items())
        ],
    }

    return {
        "schema": SCHEMA_AUDIT,
        "dataset": dataset,
        "method": {
            "reads": ["paper_name", "questions", "backgrounds"],
            "ignores": ["answers"],
            "reference_syntax": "\\\\eqref{...}",
            "label_syntax": "\\\\label{...}",
            "task_text": "backgrounds[subtask] + questions[subtask]",
            "classification": {
                CLASS_VALID: "every \\eqref target is defined in the task's own background + question",
                CLASS_SHARED: (
                    "some \\eqref target is absent from the task's own text but every target "
                    "is defined somewhere in the same paper (background or another question)"
                ),
                CLASS_INVALID: "at least one \\eqref target is absent from the whole paper",
            },
            "empty_background": (
                "recorded as dataset design; the Phys rows normally carry one shared "
                "background at subtask 0 and empty backgrounds elsewhere"
            ),
        },
        "papers": papers,
        "summary": summary,
    }


def _paper_eligibility(paper: Dict[str, Any], subtasks: int) -> Dict[str, Any]:
    """Frozen pre-run eligibility rule, evaluated on the first ``subtasks``."""
    if paper["subtask_count"] < subtasks:
        return {
            "eligible": False,
            "reason": f"only {paper['subtask_count']} subtasks (< {subtasks})",
        }
    selected = paper["tasks"][:subtasks]
    invalid = [task for task in selected if task["classification"] != CLASS_VALID]
    if invalid:
        detail = "; ".join(
            f"subtask {task['subtask']} {task['classification']} "
            f"({', '.join(task['missing_refs']) or 'no local label'})"
            for task in invalid
        )
        return {
            "eligible": False,
            "reason": f"selected subtasks are not self-contained: {detail}",
        }
    if not paper["has_shared_background"]:
        return {
            "eligible": False,
            "reason": "paper has no non-empty background to serve as shared context",
        }
    return {
        "eligible": True,
        "reason": (
            f"{paper['subtask_count']} subtasks, first {subtasks} have no unresolved "
            f"\\eqref target, shared background exists at subtask "
            f"{paper['shared_background_subtasks'][0]}"
        ),
    }


def select_minimal(
    audit: Dict[str, Any],
    subtasks: int = DEFAULT_SUBTASKS,
) -> Dict[str, Any]:
    considered: List[Dict[str, Any]] = []
    selected_paper: Optional[Dict[str, Any]] = None
    selected_eligibility: Optional[Dict[str, Any]] = None

    for paper in audit["papers"]:
        eligibility = _paper_eligibility(paper, subtasks)
        considered.append({
            "paper_index": paper["paper_index"],
            "paper_name": paper["paper_name"],
            "subtask_count": paper["subtask_count"],
            "eligible": eligibility["eligible"],
            "reason": eligibility["reason"],
        })
        if eligibility["eligible"]:
            selected_paper = paper
            selected_eligibility = eligibility
            break

    if selected_paper is None:
        return {
            "status": "blocked",
            "rule_version": RULE_VERSION,
            "blocked": True,
            "reason": "no paper satisfies the frozen minimal-set rule",
            "considered": considered,
        }

    selected_tasks = selected_paper["tasks"][:subtasks]
    return {
        "status": "selected",
        "rule_version": RULE_VERSION,
        "blocked": False,
        "paper_index": selected_paper["paper_index"],
        "paper_name": selected_paper["paper_name"],
        "subtask_ids": [task["subtask"] for task in selected_tasks],
        "eligibility": selected_eligibility,
        "selected_tasks": [
            {
                "subtask": task["subtask"],
                "refs": task["refs"],
                "labels": task["labels"],
                "missing_refs": task["missing_refs"],
                "background_empty": task["background_empty"],
                "classification": task["classification"],
                "reason": task["reason"],
            }
            for task in selected_tasks
        ],
        "considered": considered,
    }


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _dump_json(value: Any) -> bytes:
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _write_bytes(path: str, data: bytes) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    temp = f"{path}.tmp"
    with open(temp, "wb") as handle:
        handle.write(data)
    os.replace(temp, path)


def load_rows(path: str) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    with open(path, "r", encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"{path}:{number}: invalid JSON: {error}") from error
            if not isinstance(row, dict):
                raise ValueError(f"{path}:{number}: expected a JSON object")
            rows.append(row)
    if not rows:
        raise ValueError(f"{path}: dataset is empty")
    return rows


def build_manifest(
    audit: Dict[str, Any],
    audit_sha256: str,
    selection: Dict[str, Any],
    invalid_papers: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    manifest: Dict[str, Any] = {
        "schema": SCHEMA_MANIFEST,
        "rule_version": RULE_VERSION,
        "status": selection["status"],
        "blocked": selection["blocked"],
        "rule": {
            "fixed_before_run": True,
            "dataset_order": "ascending paper index",
            "paper_min_subtasks": DEFAULT_MIN_SUBTASKS,
            "subtasks_per_paper": DEFAULT_SUBTASKS,
            "choose": "first paper in dataset order that satisfies every condition below",
            "conditions": [
                f"paper has at least {DEFAULT_MIN_SUBTASKS} subtasks",
                (
                    f"each of the first {DEFAULT_SUBTASKS} subtasks has no unresolved "
                    "\\eqref target in its own background + question"
                ),
                (
                    "the paper has a non-empty shared background; an empty per-subtask "
                    "background is dataset design and is not by itself invalid"
                ),
            ],
            "forbidden_inputs": [
                "answers",
                "expected scores",
                "model performance",
                "post-hoc difficulty",
            ],
            "if_none_match": "report blocked; never force a paper into the minimal set",
        },
        "dataset": audit["dataset"],
        "audit": {
            "schema": audit["schema"],
            "sha256": audit_sha256,
            "path": "docs/quality/0.3.8.1-memoryarena/audit.json",
        },
        "known_invalid": [
            {
                **entry,
                "must_not_be_used_as_success_set": True,
            }
            for entry in invalid_papers
        ],
        "selection": selection if selection["status"] == "selected" else None,
        "considered": selection.get("considered", []),
    }
    if selection["status"] != "selected":
        manifest["selection"] = None
        manifest["blocked_reason"] = selection.get("reason")
    return manifest


def _default_dataset() -> Dict[str, Any]:
    return {
        "name": "ZexueHe/memoryarena",
        "config": "formal_reasoning_phys",
        "split": "test",
        "revision": "da1a37c8b19280e18627ca01cf368195a5e1d92e",
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only MemoryArena Phys validity audit")
    parser.add_argument("--data", required=True, help="Path to formal_reasoning_phys data.jsonl")
    parser.add_argument("--out-audit", required=True, help="Output audit.json path")
    parser.add_argument("--out-manifest", required=True, help="Output minimal-manifest.json path")
    parser.add_argument("--dataset-name", default="ZexueHe/memoryarena")
    parser.add_argument("--dataset-config", default="formal_reasoning_phys")
    parser.add_argument("--dataset-split", default="test")
    parser.add_argument(
        "--dataset-revision",
        default="da1a37c8b19280e18627ca01cf368195a5e1d92e",
        help="HuggingFace dataset revision pinned for this audit",
    )
    parser.add_argument(
        "--expected-sha256",
        default=None,
        help="Fail unless the input data.jsonl has this sha256",
    )
    parser.add_argument(
        "--min-subtasks",
        type=int,
        default=DEFAULT_MIN_SUBTASKS,
        help="Paper eligibility threshold (frozen at 3 for the 0.3.8.1 rule)",
    )
    parser.add_argument(
        "--subtasks",
        type=int,
        default=DEFAULT_SUBTASKS,
        help="Number of subtasks to pre-register (frozen at 3)",
    )
    args = parser.parse_args(argv)

    if args.min_subtasks != DEFAULT_MIN_SUBTASKS or args.subtasks != DEFAULT_SUBTASKS:
        print(
            f"refusing to change the frozen 0.3.8.1 rule "
            f"(min-subtasks={args.min_subtasks}, subtasks={args.subtasks})",
            file=sys.stderr,
        )
        return 2

    with open(args.data, "rb") as handle:
        data_bytes = handle.read()
    dataset_sha256 = _sha256_bytes(data_bytes)
    if args.expected_sha256 and dataset_sha256 != args.expected_sha256:
        print(
            f"dataset sha256 mismatch: expected {args.expected_sha256}, "
            f"got {dataset_sha256}",
            file=sys.stderr,
        )
        return 2

    rows = load_rows(args.data)
    dataset = _default_dataset()
    dataset.update({
        "name": args.dataset_name,
        "config": args.dataset_config,
        "split": args.dataset_split,
        "revision": args.dataset_revision,
        "sha256": dataset_sha256,
        "source_url": (
            "https://huggingface.co/datasets/"
            f"{args.dataset_name}/resolve/{args.dataset_revision}/"
            f"{args.dataset_config}/data.jsonl"
        ),
        "paper_count": len(rows),
        "task_count": sum(len(row.get("questions") or []) for row in rows),
    })

    audit = build_audit(rows, dataset)
    audit_bytes = _dump_json(audit)
    audit_sha256 = _sha256_bytes(audit_bytes)
    _write_bytes(args.out_audit, audit_bytes)

    selection = select_minimal(audit, subtasks=args.subtasks)
    invalid_papers = []
    by_paper: Dict[str, Dict[str, Any]] = {}
    for entry in audit["summary"]["invalid_task_list"]:
        paper = by_paper.setdefault(entry["paper_name"], {
            "paper_index": entry["paper_index"],
            "paper_name": entry["paper_name"],
            "subtasks": [],
            "missing_refs": [],
        })
        paper["subtasks"].append(entry["subtask"])
        for ref in entry["missing_refs"]:
            if ref not in paper["missing_refs"]:
                paper["missing_refs"].append(ref)
    invalid_papers = list(by_paper.values())

    manifest = build_manifest(audit, audit_sha256, selection, invalid_papers)
    _write_bytes(args.out_manifest, _dump_json(manifest))

    summary = audit["summary"]
    print(json.dumps({
        "papers": summary["paper_count"],
        "tasks": summary["task_count"],
        "valid": summary["valid_tasks"],
        "valid_shared_context": summary["valid_shared_context_tasks"],
        "invalid": summary["invalid_tasks"],
        "background_empty": summary["background_empty_tasks"],
        "status": selection["status"],
        "paper": selection.get("paper_name"),
        "subtasks": selection.get("subtask_ids"),
        "audit_sha256": audit_sha256,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
