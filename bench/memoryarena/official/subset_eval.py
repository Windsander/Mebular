#!/usr/bin/env python3
"""Bounded subset driver for the official MemoryArena Phys harness.

The official project (ZexueHe/MemoryArena) owns the dataset, the task loop
(``run_math.run_task_with_memory_and_env``), the environment/judge, and the
scoring code (``env_systems/formal_reasoning_env/eval.py``). This driver only:

  1. loads the official dataset/config,
  2. selects a bounded set of papers/subtasks,
  3. calls the official task loop once per paper,
  4. calls the official ``eval_and_print_result`` to produce
     ``all_results.json``,
  5. records the exact subset and reads the score back from that file.

It never computes SR/PS, rewrites ``result.jsonl``, or invents a score.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import signal
import sys
import time
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from subset_plan import (  # noqa: E402
    CONTEXT_POLICY_VERSION,
    context_counts,
    plan_subset,
    resolve_planned_contexts,
    tasks_with_resolved_context,
)
from full_valid_manifest import (  # noqa: E402
    REQUIRED_RELEASE_VERSION,
    task_selectors_from_manifest,
    validate_full_valid_manifest,
)

BENCH_ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
COMMITTED_AUDIT_PATH = os.path.join(
    BENCH_ROOT, "docs", "quality", "0.3.8.1-memoryarena", "audit.json"
)

logger = logging.getLogger("memoryarena.subset")


class PaperTimeout(Exception):
    """Raised when a single paper exceeds the configured wall-clock budget."""


def _paper_rows(dataset) -> List[Dict[str, Any]]:
    rows = []
    for index in range(len(dataset)):
        row = dataset[index]
        rows.append({
            "index": index,
            "paper_name": str(row["paper_name"]),
            "subtask_count": len(row["questions"]),
        })
    return rows


def _write_json(path: str, value: Any) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    os.replace(tmp, path)


def _install_timeout(seconds: float):
    if seconds <= 0:
        return lambda: None

    def _handler(signum, frame):  # noqa: ANN001 - signal signature
        raise PaperTimeout(f"paper exceeded {seconds:.0f}s")

    previous = signal.signal(signal.SIGALRM, _handler)
    signal.setitimer(signal.ITIMER_REAL, seconds)

    def _clear():
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)

    return _clear


def _validate_manifest_contexts(
    planned: List[Dict[str, Any]], task_manifest: Optional[Dict[str, Any]]
) -> None:
    if task_manifest is None:
        return
    primary = task_manifest["primary_valid"]
    expected = [
        (
            int(entry["paper_index"]), str(entry["paper_name"]),
            int(entry["subtask"]), entry["contextSource"],
            int(entry["backgroundIndex"]),
        )
        for entry in primary
    ]
    actual = [
        (
            int(paper["index"]), str(paper["paper_name"]),
            int(source["subtask"]), source["contextSource"],
            int(source["backgroundIndex"]),
        )
        for paper in planned
        for source in paper["contextSources"]
    ]
    expected_keys = [(entry[0], entry[2]) for entry in expected]
    actual_keys = [(entry[0], entry[2]) for entry in actual]
    if (
        actual != expected
        or len(actual) != len(primary)
        or len(set(actual_keys)) != len(actual)
        or set(actual_keys) != set(expected_keys)
        or len(set(expected_keys)) != len(expected)
    ):
        raise ValueError(
            "official dataset plan/context resolution does not exactly match "
            "the 71 distinct pre-registered paper_index/paper_name/subtask rows"
        )


def _configured_method_output_dir(cfg: Dict[str, Any], repo: str) -> str:
    output_root = os.path.abspath(os.path.join(
        repo, str(cfg["output"]["json_output_dir"])
    ))
    return os.path.join(
        output_root, str(cfg["memory"]["memory_system_name"])
    )


def _clear_output_artifacts_at(output_dir: str) -> None:
    """Remove every score/result that official eval could scan for this method."""
    if not os.path.isdir(output_dir):
        return
    for root, directories, files in os.walk(output_dir, followlinks=False):
        directories.sort()
        for name in sorted(files):
            if name == "all_results.json" or name.startswith("result.jsonl"):
                os.remove(os.path.join(root, name))


def _clear_configured_output_artifacts(cfg: Dict[str, Any], repo: str) -> None:
    _clear_output_artifacts_at(_configured_method_output_dir(cfg, repo))


def _write_early_failure_manifest(args: Any, failure: str) -> None:
    if args.plan_only or not args.manifest:
        return
    finished_at = time.time()
    _write_json(args.manifest, {
        "driver": "bench/memoryarena/official/subset_eval.py",
        "official": False,
        "scope": "internal",
        "status": "failed",
        "failure": failure,
        "releaseVersion": args.release_version,
        "memoryArm": args.memory_arm,
        "resultSetComplete": False,
        "completedPapers": 0,
        "memorizedSubtasks": 0,
        "papers": [],
        "evalSummaryPath": None,
        "evalSummary": None,
        "finishedAt": finished_at,
    })


def _early_failure(
    args: Any,
    cfg: Optional[Dict[str, Any]],
    repo: str,
    message: str,
    code: int = 2,
    output_dir: Optional[str] = None,
) -> int:
    failure = message
    if not args.plan_only:
        try:
            if output_dir is not None:
                _clear_output_artifacts_at(output_dir)
            elif cfg is not None:
                _clear_configured_output_artifacts(cfg, repo)
        except OSError as error:
            failure = f"{message}; output cleanup also failed: {error}"
        _write_early_failure_manifest(args, failure)
    print(message, file=sys.stderr)
    return code


def _fail_run(
    manifest: Dict[str, Any], failure: str, started_at: float, args: Any, code: int = 2
) -> int:
    manifest["status"] = "failed"
    manifest["failure"] = failure
    manifest["evalSummaryPath"] = None
    manifest["evalSummary"] = None
    manifest["resultSetComplete"] = False
    manifest["finishedAt"] = time.time()
    manifest["durationSeconds"] = round(manifest["finishedAt"] - started_at, 3)
    if args.manifest:
        _write_json(args.manifest, manifest)
    print(json.dumps({
        "status": "failed",
        "failure": failure,
        "papers": len(manifest.get("papers", [])),
        "completedPapers": manifest.get("completedPapers", 0),
        "resultSetComplete": False,
    }, indent=2))
    return code


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Official MemoryArena Phys subset evaluation")
    parser.add_argument("--repo", required=True, help="Path to the official MemoryArena checkout")
    parser.add_argument("--config", required=True, help="Official harness JSON config")
    parser.add_argument("--max-papers", type=int, default=1)
    parser.add_argument("--max-subtasks", type=int, default=0, help="0 = all subtasks of the selected papers")
    parser.add_argument("--paper", action="append", default=[], help="Paper index or paper_name (repeatable/comma-separated)")
    parser.add_argument(
        "--task",
        action="append",
        default=[],
        help=(
            "Explicit paper:subtask selector (repeatable/comma-separated), "
            "e.g. 2507.7811:5. Arbitrary indices, not only a prefix."
        ),
    )
    parser.add_argument(
        "--subtasks",
        default=None,
        help="Comma-separated explicit subtask indices applied to every selected paper",
    )
    parser.add_argument(
        "--task-manifest",
        default=None,
        help="Full-valid manifest: run exactly its primary_valid paper:subtask set",
    )
    parser.add_argument(
        "--release-version",
        default=None,
        help=(
            "Exact Mebular release pin recorded for this run; real full-valid "
            "runs require explicit 0.3.9 (plan-only may omit it)"
        ),
    )
    parser.add_argument("--timeout-seconds", type=float, default=0, help="Per-paper wall-clock budget (0 = none)")
    parser.add_argument(
        "--memory-arm",
        default="mcp",
        help="Evidence label only; the HTTP memory system remains cfg.memory.memory_system_name",
    )
    parser.add_argument("--manifest", default=None, help="Write the subset/result manifest here")
    parser.add_argument("--plan-only", action="store_true", help="Print the planned subset and exit")
    args = parser.parse_args(argv)
    repo = os.path.abspath(args.repo)
    config_path = os.path.abspath(args.config)
    if args.manifest:
        output_manifest = os.path.abspath(args.manifest)
        protected_inputs = [config_path]
        if args.task_manifest:
            protected_inputs.append(os.path.abspath(args.task_manifest))
        if output_manifest in protected_inputs:
            print("--manifest must not overwrite --config or --task-manifest", file=sys.stderr)
            return 2
    if not args.plan_only:
        # Invalidate prior run evidence before any validation can return. Until
        # the final write, an interrupted invocation is a failed run, never an
        # old completed result.
        if args.manifest and os.path.isfile(args.manifest):
            try:
                os.remove(args.manifest)
            except OSError as error:
                return _early_failure(
                    args, None, repo, f"could not invalidate prior manifest: {error}"
                )
        _write_early_failure_manifest(args, "run initialized but did not complete")

    cfg = None
    try:
        with open(config_path, "r", encoding="utf-8") as handle:
            cfg = json.load(handle)
    except (OSError, ValueError) as error:
        return _early_failure(
            args, None, repo, f"could not load official config: {error}"
        )

    if not args.plan_only:
        try:
            _clear_configured_output_artifacts(cfg, repo)
        except (OSError, KeyError, TypeError) as error:
            return _early_failure(
                args, None, repo, f"could not clean prior official output: {error}"
            )

    if not os.path.isfile(os.path.join(repo, "run_math.py")):
        return _early_failure(
            args, cfg, repo, f"official repo does not contain run_math.py: {repo}"
        )

    task_manifest = None
    task_manifest_sha256 = None
    task_audit_sha256 = None
    explicit_tasks: List[str] = []
    if args.task_manifest and (args.task or args.subtasks or args.paper):
        return _early_failure(
            args,
            cfg,
            repo,
            "--task-manifest cannot be combined with --task, --subtasks or --paper; "
            "the pre-registered primary set must run exactly",
        )
    if args.task and args.subtasks:
        return _early_failure(
            args, cfg, repo, "--task and --subtasks are mutually exclusive"
        )
    if args.task_manifest:
        try:
            with open(os.path.abspath(args.task_manifest), "rb") as handle:
                task_manifest_bytes = handle.read()
            task_manifest_sha256 = hashlib.sha256(task_manifest_bytes).hexdigest()
            task_manifest = json.loads(task_manifest_bytes.decode("utf-8"))
            with open(COMMITTED_AUDIT_PATH, "rb") as handle:
                audit_bytes = handle.read()
            task_audit_sha256 = hashlib.sha256(audit_bytes).hexdigest()
            audit = json.loads(audit_bytes.decode("utf-8"))
            validate_full_valid_manifest(
                task_manifest, audit, task_audit_sha256
            )
            explicit_tasks.extend(task_selectors_from_manifest(task_manifest))
        except (OSError, ValueError, KeyError, TypeError) as error:
            return _early_failure(
                args, cfg, repo, f"task manifest validation failed: {error}"
            )
        if not args.plan_only and args.release_version is None:
            return _early_failure(
                args,
                cfg,
                repo,
                "real full-valid runs require an explicit --release-version "
                f"{REQUIRED_RELEASE_VERSION}; plan-only may omit it",
            )
        if not args.plan_only and args.release_version != REQUIRED_RELEASE_VERSION:
            return _early_failure(
                args,
                cfg,
                repo,
                f"full-valid release pin mismatch: expected {REQUIRED_RELEASE_VERSION}, "
                f"got {args.release_version}",
            )

    sys.path.insert(0, repo)
    os.chdir(repo)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
    )

    from datasets import load_dataset  # noqa: E402
    from run_math import (  # noqa: E402
        _get_json_output_dir,
        _get_paper_result_file,
        run_task_with_memory_and_env,
    )
    from env.env_systems.formal_reasoning_env.eval import eval_and_print_result  # noqa: E402

    memory_system = cfg["memory"]["memory_system_name"]
    json_output_dir = _get_json_output_dir(cfg)
    if not args.plan_only:
        try:
            _clear_output_artifacts_at(json_output_dir)
        except OSError as error:
            return _early_failure(
                args,
                cfg,
                repo,
                f"could not clean official method output: {error}",
                output_dir=json_output_dir,
            )

    dataset_cfg = cfg["task_specific"]["dataset"]
    dataset = load_dataset(
        dataset_cfg["hf_dataset"],
        dataset_cfg["hf_config"],
        split=dataset_cfg["hf_split"],
    )
    rows = _paper_rows(dataset)
    explicit_tasks.extend(args.task or [])
    explicit_subtasks = None
    if args.subtasks:
        try:
            explicit_subtasks = [
                int(piece.strip())
                for piece in str(args.subtasks).split(",")
                if piece.strip()
            ]
        except ValueError:
            return _early_failure(
                args, cfg, repo, f"invalid --subtasks value: {args.subtasks}",
                output_dir=json_output_dir,
            )
        if not explicit_subtasks:
            return _early_failure(
                args, cfg, repo, "--subtasks must contain at least one index",
                output_dir=json_output_dir,
            )
    try:
        planned = plan_subset(
            rows,
            max_papers=args.max_papers,
            max_subtasks=args.max_subtasks,
            selectors=args.paper,
            subtask_indices=explicit_subtasks,
            task_selectors=explicit_tasks or None,
        )
        planned = resolve_planned_contexts(planned, dataset)
        _validate_manifest_contexts(planned, task_manifest)
    except (ValueError, KeyError, IndexError, TypeError) as error:
        return _early_failure(
            args, cfg, repo, f"subset planning failed: {error}",
            output_dir=json_output_dir,
        )
    selected_context_counts = context_counts(planned)

    if args.plan_only:
        plan_output = {
            "papers": planned,
            "max_papers": args.max_papers,
            "max_subtasks": args.max_subtasks,
            "paper_selectors": args.paper,
            "task_selectors": explicit_tasks,
            "subtask_indices": explicit_subtasks,
            "task_manifest": os.path.abspath(args.task_manifest) if args.task_manifest else None,
            "task_manifest_sha256": task_manifest_sha256,
            "audit_sha256": task_audit_sha256,
            "release_version": args.release_version,
            "context_policy": CONTEXT_POLICY_VERSION,
            "context_counts": selected_context_counts,
            "memory_arm": args.memory_arm,
        }
        print(json.dumps(plan_output, indent=2))
        return 0

    summary_path = os.path.join(json_output_dir, "all_results.json")
    started_at = time.time()
    manifest: Dict[str, Any] = {
        "driver": "bench/memoryarena/official/subset_eval.py",
        "official": False,
        "scope": "internal",
        "dataset": {
            "name": dataset_cfg["hf_dataset"],
            "config": dataset_cfg["hf_config"],
            "split": dataset_cfg["hf_split"],
            "paper_count": len(dataset),
        },
        "subset": {
            "max_papers": args.max_papers,
            "max_subtasks": args.max_subtasks,
            "paper_selectors": args.paper,
            "task_selectors": explicit_tasks,
            "subtask_indices": explicit_subtasks,
            "task_manifest": os.path.abspath(args.task_manifest) if args.task_manifest else None,
            "task_manifest_sha256": task_manifest_sha256,
            "audit_sha256": task_audit_sha256,
            "context_policy": CONTEXT_POLICY_VERSION,
            "context_counts": selected_context_counts,
            "papers": planned,
        },
        "releaseVersion": args.release_version,
        "memoryArm": args.memory_arm,
        "resultSetComplete": False,
        "agent": {
            "model": cfg["agent"]["model_name"],
            "backend": cfg["agent"]["backend"],
            "base_url": cfg["agent"].get("base_url"),
            "reasoning_effort": os.getenv("MEMORYARENA_REASONING_EFFORT"),
        },
        "judge": {
            "model": cfg["env"]["env_config"]["model_name"],
            "backend": cfg["env"]["env_config"]["backend"],
            "base_url": cfg["env"]["env_config"].get("base_url"),
        },
        "memory_system": memory_system,
        "startedAt": started_at,
        "papers": [],
        "evalSummaryPath": None,
        "evalSummary": None,
    }
    completed = 0
    for paper in planned:
        index = paper["index"]
        paper_name = paper["paper_name"]
        subtask_indices = paper["subtask_indices"]
        row = dataset[index]
        tasks = tasks_with_resolved_context(row, paper)
        result_file = _get_paper_result_file(cfg, paper_name)
        paper_dir = os.path.dirname(result_file)
        # Fresh per-paper result file: never blend a previous run into this subset.
        if os.path.isdir(paper_dir):
            for name in os.listdir(paper_dir):
                if name.startswith("result.jsonl"):
                    os.remove(os.path.join(paper_dir, name))

        entry: Dict[str, Any] = {
            "index": index,
            "paper_name": paper_name,
            "subtask_indices": subtask_indices,
            "subtask_count": len(tasks),
            "contextPolicy": paper["contextPolicy"],
            "sharedBackgroundIndex": paper["sharedBackgroundIndex"],
            "contextSources": paper["contextSources"],
            "contextSourceCounts": paper["contextSourceCounts"],
            "resultPath": result_file,
            "status": "pending",
            "resultLines": 0,
            "durationSeconds": None,
            "error": None,
        }
        logger.info(
            "Subset paper %s (%s/%s): subtasks %s",
            paper_name,
            index + 1,
            len(dataset),
            subtask_indices,
        )
        clear_timeout = _install_timeout(args.timeout_seconds)
        paper_started = time.time()
        try:
            logs = run_task_with_memory_and_env(cfg=cfg, tasks=tasks, paper_key=paper_name)
            if logs is None or len(logs) == 0:
                entry["status"] = "skipped"
            else:
                # Provisional only: the official result file must contain one
                # non-empty line per selected subtask before this paper counts.
                entry["status"] = "completed"
        except PaperTimeout as error:
            entry["status"] = "timeout"
            entry["error"] = str(error)
            logger.error("Paper %s timed out: %s", paper_name, error)
        except Exception as error:  # noqa: BLE001 - record and continue the subset
            entry["status"] = "error"
            entry["error"] = f"{type(error).__name__}: {error}"
            logger.exception("Paper %s failed: %s", paper_name, error)
        finally:
            clear_timeout()
            entry["durationSeconds"] = round(time.time() - paper_started, 3)

        entry["resultExists"] = os.path.isfile(result_file)
        if entry["resultExists"]:
            try:
                with open(result_file, "r", encoding="utf-8") as handle:
                    entry["resultLines"] = sum(1 for line in handle if line.strip())
            except (OSError, UnicodeError) as error:
                entry["status"] = "error"
                entry["error"] = f"could not read official result file: {error}"
        if entry["status"] == "completed":
            expected_lines = len(subtask_indices)
            if entry["resultLines"] != expected_lines:
                entry["status"] = "partial"
                entry["error"] = (
                    f"official result line mismatch: expected {expected_lines}, "
                    f"got {entry['resultLines']}"
                )
            else:
                completed += 1
        manifest["papers"].append(entry)

    manifest["completedPapers"] = completed
    manifest["memorizedSubtasks"] = sum(
        entry.get("resultLines", 0) for entry in manifest["papers"]
    )

    incomplete = [
        entry for entry in manifest["papers"]
        if entry["status"] != "completed"
        or entry["resultLines"] != len(entry["subtask_indices"])
    ]
    if len(manifest["papers"]) != len(planned) or incomplete:
        detail = ", ".join(
            f"{entry['paper_name']}:{entry['status']}"
            f"({entry['resultLines']}/{len(entry['subtask_indices'])})"
            for entry in incomplete
        ) or "planned paper count mismatch"
        return _fail_run(
            manifest,
            f"incomplete subset; official eval not run: {detail}",
            started_at,
            args,
        )

    # Official scoring only. eval_and_print_result scans the method directory,
    # reads result.jsonl, and writes all_results.json. This driver never
    # recomputes or edits those numbers. It is reached only when every planned
    # paper completed with exactly one result line per selected subtask.
    logger.info("Running official eval_and_print_result...")
    eval_started = time.time()
    try:
        eval_and_print_result(cfg, logger)
    except Exception as error:  # noqa: BLE001 - scoring failure must fail closed
        manifest["evalDurationSeconds"] = round(time.time() - eval_started, 3)
        if os.path.isfile(summary_path):
            os.remove(summary_path)
        return _fail_run(
            manifest,
            f"official eval failed: {type(error).__name__}: {error}",
            started_at,
            args,
            code=3,
        )
    manifest["evalDurationSeconds"] = round(time.time() - eval_started, 3)

    # _get_json_output_dir already ends with the memory-system directory.
    if not os.path.isfile(summary_path):
        return _fail_run(
            manifest,
            "official eval produced no all_results.json",
            started_at,
            args,
            code=3,
        )

    try:
        with open(summary_path, "r", encoding="utf-8") as handle:
            manifest["evalSummary"] = json.load(handle)
    except (OSError, ValueError) as error:
        if os.path.isfile(summary_path):
            os.remove(summary_path)
        return _fail_run(
            manifest,
            f"official eval summary could not be read: {error}",
            started_at,
            args,
            code=3,
        )
    manifest["evalSummaryPath"] = summary_path
    manifest["resultSetComplete"] = True
    manifest["status"] = "completed"
    manifest["finishedAt"] = time.time()
    manifest["durationSeconds"] = round(manifest["finishedAt"] - started_at, 3)

    if args.manifest:
        _write_json(args.manifest, manifest)

    print(json.dumps({
        "status": manifest["status"],
        "papers": len(manifest["papers"]),
        "completedPapers": completed,
        "memorizedSubtasks": manifest["memorizedSubtasks"],
        "resultSetComplete": True,
        "evalSummaryPath": summary_path,
        "durationSeconds": manifest["durationSeconds"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
