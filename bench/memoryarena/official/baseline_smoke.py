#!/usr/bin/env python3
"""Bounded official-MemoryClient smoke for the two internal baseline arms."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import sys
import threading
from typing import Any, Dict, List

# The benchmark lock covers source files only; do not leave import bytecode in it.
sys.dont_write_bytecode = True

from baseline_server import (
    ARMS,
    create_baseline_server,
    official_repo_commit,
    verify_official_client,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_TASK_MANIFEST = REPO_ROOT / "docs/quality/0.3.9-memoryarena/full-valid-manifest.json"


def check(checks: List[Dict[str, Any]], name: str, ok: bool) -> None:
    checks.append({"name": name, "ok": ok is True})


def distribution_version(name: str) -> str:
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return "not-installed"


def manifest_path_label(path: Path) -> str:
    try:
        return path.relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return "<external-task-manifest>"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Pinned official MemoryArena checkout")
    parser.add_argument("--baseline", choices=sorted(ARMS), required=True)
    parser.add_argument("--task-manifest", default=str(DEFAULT_TASK_MANIFEST))
    parser.add_argument("--output", help="Optional evidence JSON output path")
    args = parser.parse_args()

    repo = Path(args.repo).resolve()
    verified_client = verify_official_client(repo)
    sys.path.insert(0, str(repo))
    from memory.client import MemoryClient  # noqa: E402

    server = create_baseline_server(args.baseline, repo)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    checks: List[Dict[str, Any]] = []
    user_id = f"baseline-smoke-{args.baseline}"
    try:
        base_url = f"http://127.0.0.1:{server.server_address[1]}"
        client = MemoryClient(
            user_id,
            memory_system_name=args.baseline,
            base_url=base_url,
            timeout=30,
        )
        check(checks, "official MemoryClient initialize succeeds", True)
        question = "Where does Bob live?"
        first_add = client.add("Bob lives in Boston and his favorite color is teal.")
        second_add = client.add("Alice lives in Santa Clara and prefers the metric system.")
        prompt = client.wrap_user_prompt(question)
        second_prompt = client.wrap_user_prompt("What unit system does Alice prefer?")

        if args.baseline == "none":
            check(checks, "none adds report zero stored records", all(
                entry.get("response", {}).get("stored") == 0
                for entry in (first_add, second_add)
            ))
            check(checks, "none returns the prompt byte-for-byte unchanged", prompt == question)
            check(checks, "none history cannot affect future prompts", (
                second_prompt == "What unit system does Alice prefer?"
                and prompt == question
            ))
            check(checks, "none emits no memory_context wrapper", (
                "<memory_context>" not in prompt and "</memory_context>" not in prompt
            ))
        else:
            system = server.systems[user_id]
            check(checks, "official BM25 defaults are preserved on the instance", (
                system.retrieval_method == "bm25"
                and system.max_tokens == 2048
                and system.top_k == 3
            ))
            check(checks, "official BM25 retrieval returns the relevant added chunk", (
                "<memory_context>" in prompt
                and "<memory>Bob lives in Boston" in prompt
                and "User: Where does Bob live?" in prompt
            ))
            check(checks, "official RAG prompt template remains in use", (
                prompt.startswith("<memory_context>\n")
                and "</memory_context>" in prompt
            ))

        metadata = server.metadata()
        manifest_path = Path(args.task_manifest).resolve()
        manifest_bytes = manifest_path.read_bytes()
        manifest = json.loads(manifest_bytes.decode("utf-8"))
        result = {
            "status": "ok" if all(entry["ok"] for entry in checks) else "failed",
            "kind": "baseline-official-client-smoke",
            "scope": "internal",
            "official": False,
            "arm": ARMS[args.baseline],
            "memorySystem": args.baseline,
            "isOfficialBaseline": False,
            "semantics": metadata["semantics"],
            "officialSource": metadata["officialSource"],
            "wrapper": "minimal",
            "implementation": metadata["implementation"],
            "parameters": metadata["parameters"],
            "officialRepo": {
                "commit": official_repo_commit(repo),
                **({"source": metadata["officialRepo"]} if metadata.get("officialRepo") else {}),
                "client": verified_client,
            },
            "dependencies": {
                **metadata["dependencies"],
                "requests": distribution_version("requests"),
            },
            "dataset": {
                "name": manifest["dataset"]["name"],
                "config": manifest["dataset"]["config"],
                "split": manifest["dataset"]["split"],
                "revision": manifest["dataset"]["revision"],
                "sha256": manifest["dataset"]["sha256"],
            },
            "taskManifest": {
                "path": manifest_path_label(manifest_path),
                "sha256": hashlib.sha256(manifest_bytes).hexdigest(),
                "primaryTaskCount": manifest["counts"]["primary_valid"],
            },
            "client": "official memory/client.py MemoryClient -> baseline HTTP wrapper",
            "benchmarkTasksRun": 0,
            "agentRun": False,
            "judgeRun": False,
            "officialScoreClaim": False,
            "credentialsIncluded": False,
            "checks": checks,
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

    rendered = json.dumps(result, indent=2, ensure_ascii=False) + "\n"
    if args.output:
        output = Path(args.output)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(rendered, encoding="utf-8")
    sys.stdout.write(rendered)
    return 0 if result["status"] == "ok" else 2


if __name__ == "__main__":
    sys.exit(main())
