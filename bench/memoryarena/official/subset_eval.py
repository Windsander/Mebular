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

from subset_plan import plan_subset  # noqa: E402
from full_valid_manifest import task_selectors_from_manifest  # noqa: E402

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
    if not os.path.isfile(os.path.join(repo, "run_math.py")):
        print(f"official repo does not contain run_math.py: {repo}", file=sys.stderr)
        return 2

    config_path = os.path.abspath(args.config)
    with open(config_path, "r", encoding="utf-8") as handle:
        cfg = json.load(handle)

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

    dataset_cfg = cfg["task_specific"]["dataset"]
    dataset = load_dataset(
        dataset_cfg["hf_dataset"],
        dataset_cfg["hf_config"],
        split=dataset_cfg["hf_split"],
    )
    rows = _paper_rows(dataset)
    explicit_tasks = []
    task_manifest_sha256 = None
    if args.task_manifest:
        with open(os.path.abspath(args.task_manifest), "rb") as handle:
            task_manifest_bytes = handle.read()
        task_manifest_sha256 = hashlib.sha256(task_manifest_bytes).hexdigest()
        task_manifest = json.loads(task_manifest_bytes.decode("utf-8"))
        if task_manifest.get("schema") != "mebular.memoryarena.full_valid_manifest.v1":
            print(
                f"unsupported task manifest schema: {task_manifest.get('schema')}",
                file=sys.stderr,
            )
            return 2
        explicit_tasks.extend(task_selectors_from_manifest(task_manifest))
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
            print(f"invalid --subtasks value: {args.subtasks}", file=sys.stderr)
            return 2
        if not explicit_subtasks:
            print("--subtasks must contain at least one index", file=sys.stderr)
            return 2
    planned = plan_subset(
        rows,
        max_papers=args.max_papers,
        max_subtasks=args.max_subtasks,
        selectors=args.paper,
        subtask_indices=explicit_subtasks,
        task_selectors=explicit_tasks or None,
    )

    if args.plan_only:
        plan_output = {
            "papers": planned,
            "max_papers": args.max_papers,
            "max_subtasks": args.max_subtasks,
            "paper_selectors": args.paper,
            "task_selectors": explicit_tasks,
            "subtask_indices": explicit_subtasks,
            "task_manifest": os.path.abspath(args.task_manifest) if args.task_manifest else None,
        }
        if args.memory_arm in {"none-control", "bm25-official-rag"}:
            plan_output["task_manifest_sha256"] = task_manifest_sha256
            plan_output["memory_arm"] = args.memory_arm
        print(json.dumps(plan_output, indent=2))
        return 0

    memory_system = cfg["memory"]["memory_system_name"]
    json_output_dir = _get_json_output_dir(cfg)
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
            "papers": planned,
        },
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
    if args.memory_arm in {"none-control", "bm25-official-rag"}:
        manifest["memoryArm"] = args.memory_arm
        manifest["subset"]["task_manifest_sha256"] = task_manifest_sha256

    completed = 0
    for paper in planned:
        index = paper["index"]
        paper_name = paper["paper_name"]
        subtask_indices = paper["subtask_indices"]
        row = dataset[index]
        tasks = [
            (row["questions"][i], row["answers"][i], row["backgrounds"][i])
            for i in subtask_indices
        ]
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
            "resultPath": result_file,
            "status": "pending",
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
                entry["status"] = "completed"
                completed += 1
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
            with open(result_file, "r", encoding="utf-8") as handle:
                entry["resultLines"] = sum(1 for line in handle if line.strip())
        manifest["papers"].append(entry)

    manifest["completedPapers"] = completed
    manifest["memorizedSubtasks"] = sum(
        entry.get("resultLines", 0) for entry in manifest["papers"]
    )

    if completed == 0:
        manifest["status"] = "failed"
        manifest["failure"] = "no paper completed; official eval not run"
        manifest["finishedAt"] = time.time()
        if args.manifest:
            _write_json(args.manifest, manifest)
        return 2

    # Official scoring only. eval_and_print_result scans the method directory,
    # reads result.jsonl, and writes all_results.json. This driver never
    # recomputes or edits those numbers.
    logger.info("Running official eval_and_print_result...")
    eval_started = time.time()
    eval_and_print_result(cfg, logger)
    manifest["evalDurationSeconds"] = round(time.time() - eval_started, 3)

    # _get_json_output_dir already ends with the memory-system directory.
    summary_path = os.path.join(json_output_dir, "all_results.json")
    if not os.path.isfile(summary_path):
        manifest["status"] = "failed"
        manifest["failure"] = "official eval produced no all_results.json"
        manifest["finishedAt"] = time.time()
        if args.manifest:
            _write_json(args.manifest, manifest)
        return 3

    with open(summary_path, "r", encoding="utf-8") as handle:
        manifest["evalSummary"] = json.load(handle)
    manifest["evalSummaryPath"] = summary_path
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
        "evalSummaryPath": summary_path,
        "durationSeconds": manifest["durationSeconds"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
