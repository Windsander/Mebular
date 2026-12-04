#!/usr/bin/env python3
"""Minimal benchmark-only HTTP lifecycle wrapper for internal baseline arms.

``none`` is Mebular's custom bare-agent/no-memory control. ``bm25`` imports the
pinned official RAGMemorySystem without copying or modifying its implementation.
No agent, judge, score, credentials, or benchmark task loop lives in this file.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import importlib.util
import inspect
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Dict, Optional, Tuple

OFFICIAL_REPOSITORY = "https://github.com/ZexueHe/MemoryArena.git"
OFFICIAL_COMMIT = "6cd9de14b71915e39ac742a20dc33785e14b6aab"
OFFICIAL_SERVER_PATH = "memory/server.py"
OFFICIAL_SERVER_SHA256 = "9afd21b346ba4b70f1f6a504260f2e4cd4707d918a9040f95e2c31fd00e97211"
OFFICIAL_RAG_PATH = "memory/memory_systems/rag.py"
OFFICIAL_RAG_SHA256 = "241c89a951ebd56d585b9e8ea3ccd261100f61da872a5472ebad415d4f3913f5"
OFFICIAL_CLIENT_PATH = "memory/client.py"
OFFICIAL_CLIENT_SHA256 = "9efc1c037c9b94d4b17e5d69c4ed80bd5ad7c7f982688b56903b7e0116d62bff"
WRAPPER_PATH = "bench/memoryarena/official/baseline_server.py"
ARMS = {"none": "none-control", "bm25": "bm25-official-rag"}


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def official_repo_commit(repo: Path) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
    )
    if result.returncode != 0:
        raise RuntimeError("official MemoryArena checkout has no readable git HEAD")
    return result.stdout.strip()


def dependency_versions() -> Dict[str, Optional[str]]:
    versions: Dict[str, Optional[str]] = {"python": sys.version.split()[0]}
    for distribution, key in (("tiktoken", "tiktoken"), ("rank-bm25", "rank_bm25")):
        try:
            versions[key] = importlib.metadata.version(distribution)
        except importlib.metadata.PackageNotFoundError:
            versions[key] = None
    return versions


def verify_official_client(repo: Path) -> Dict[str, str]:
    commit = official_repo_commit(repo)
    if commit != OFFICIAL_COMMIT:
        raise RuntimeError(
            f"official MemoryArena commit mismatch: expected {OFFICIAL_COMMIT}, got {commit}"
        )
    actual = sha256_file(repo / OFFICIAL_CLIENT_PATH)
    if actual != OFFICIAL_CLIENT_SHA256:
        raise RuntimeError(
            "official source hash mismatch for memory/client.py: "
            f"expected {OFFICIAL_CLIENT_SHA256}, got {actual}"
        )
    return {
        "commit": commit,
        "path": OFFICIAL_CLIENT_PATH,
        "sha256": OFFICIAL_CLIENT_SHA256,
    }


def verify_official_source(repo: Path) -> Dict[str, Any]:
    commit = official_repo_commit(repo)
    if commit != OFFICIAL_COMMIT:
        raise RuntimeError(
            f"official MemoryArena commit mismatch: expected {OFFICIAL_COMMIT}, got {commit}"
        )
    expected = (
        (OFFICIAL_SERVER_PATH, OFFICIAL_SERVER_SHA256),
        (OFFICIAL_RAG_PATH, OFFICIAL_RAG_SHA256),
    )
    for relative, wanted in expected:
        actual = sha256_file(repo / relative)
        if actual != wanted:
            raise RuntimeError(
                f"official source hash mismatch for {relative}: expected {wanted}, got {actual}"
            )
    return {
        "repository": OFFICIAL_REPOSITORY,
        "commit": commit,
        "server": {"path": OFFICIAL_SERVER_PATH, "sha256": OFFICIAL_SERVER_SHA256},
        "rag": {
            "path": OFFICIAL_RAG_PATH,
            "sha256": OFFICIAL_RAG_SHA256,
            "class": "RAGMemorySystem",
        },
        "sourceDiff": "none; pinned files verified byte-for-byte",
    }


def load_official_rag_class(repo: Path):
    """Load only official rag.py, avoiding unrelated optional memory-arm imports."""
    rag_path = (repo / OFFICIAL_RAG_PATH).resolve()
    spec = importlib.util.spec_from_file_location("_memoryarena_pinned_official_rag", rag_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load the pinned official RAG module")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    rag_class = module.RAGMemorySystem
    if Path(module.__file__).resolve() != rag_path:
        raise RuntimeError("RAGMemorySystem did not come from the pinned official rag.py")
    return rag_class


def create_official_bm25(rag_class):
    """Use the official server.py mapping and preserve every other default."""
    return rag_class(retrieval_method="bm25")


class NoneControl:
    """Initialization-only control: adds and history create no retrievable state."""

    def add_chunk(self, chunk: str) -> Dict[str, Any]:
        return {"stored": 0, "record_ids": [], "skipped": "none_control"}

    def wrap_user_prompt(self, prompt: str) -> str:
        return prompt


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class BaselineHTTPServer(HTTPServer):
    def __init__(self, address: Tuple[str, int], baseline: str, repo: Optional[Path]):
        self.baseline = baseline
        self.arm = ARMS[baseline]
        self.repo = repo
        self.systems: Dict[str, Any] = {}
        self.official_source = None
        self.official_client = verify_official_client(repo) if repo is not None else None
        self.rag_class = None
        if baseline == "bm25":
            if repo is None:
                raise RuntimeError("--repo is required for the bm25 baseline")
            self.official_source = verify_official_source(repo)
            self.rag_class = load_official_rag_class(repo)
            signature = inspect.signature(self.rag_class.__init__)
            defaults = {
                name: signature.parameters[name].default
                for name in ("max_tokens", "top_k")
            }
            if defaults != {"max_tokens": 2048, "top_k": 3}:
                raise RuntimeError(f"pinned official RAG defaults changed: {defaults!r}")
        super().__init__(address, BaselineHandler)

    def new_system(self):
        if self.baseline == "none":
            return NoneControl()
        system = create_official_bm25(self.rag_class)
        actual = {
            "retrieval_method": system.retrieval_method,
            "max_tokens": system.max_tokens,
            "top_k": system.top_k,
        }
        expected = {"retrieval_method": "bm25", "max_tokens": 2048, "top_k": 3}
        if actual != expected:
            raise RuntimeError(f"official BM25 instance parameters differ: {actual!r}")
        return system

    def metadata(self) -> Dict[str, Any]:
        common = {
            "arm": self.arm,
            "memorySystem": self.baseline,
            "scope": "internal",
            "official": False,
            "isOfficialBaseline": False,
            "wrapper": "minimal",
            "implementation": {
                "path": WRAPPER_PATH,
                "sha256": sha256_file(Path(__file__).resolve()),
                "diff": "standalone wrapper; pinned official memory server/RAG/client files unchanged",
            },
            "officialClient": self.official_client,
            "dependencies": dependency_versions(),
            "credentialsIncluded": False,
        }
        if self.baseline == "none":
            return {
                **common,
                "semantics": "bare-agent-no-memory",
                "officialSource": False,
                "parameters": {
                    "initialize": "success",
                    "add": "no-retrievable-state",
                    "wrap_user_prompt": "identity",
                    "memoryContextWrapper": False,
                    "historyAffectsFuturePrompts": False,
                },
            }
        return {
            **common,
            "semantics": "official-rag-bm25-internal-control",
            "officialSource": True,
            "officialRepo": self.official_source,
            "officialClass": "memory/memory_systems/rag.py:RAGMemorySystem",
            "parameters": {
                "retrieval_method": "bm25",
                "max_tokens": 2048,
                "top_k": 3,
                "defaultsUsed": {"max_tokens": True, "top_k": True},
            },
        }


class BaselineHandler(BaseHTTPRequestHandler):
    server: BaselineHTTPServer

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[baseline-server] " + (fmt % args) + "\n")

    def _json(self, status: int, value: Dict[str, Any]) -> None:
        payload = (json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(payload)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def _body(self) -> Dict[str, Any]:
        length = int(self.headers.get("content-length", "0"))
        if length <= 0 or length > 64 * 1024 * 1024:
            raise ApiError(400, "request body must be a bounded JSON object")
        try:
            value = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, "request body must be valid JSON") from exc
        if not isinstance(value, dict):
            raise ApiError(400, "request body must be a JSON object")
        return value

    @staticmethod
    def _required(body: Dict[str, Any], key: str) -> str:
        value = body.get(key)
        if not isinstance(value, str) or not value.strip():
            raise ApiError(400, f"{key} must be a non-empty string")
        return value

    def _system(self, body: Dict[str, Any]):
        user_id = self._required(body, "user_id")
        name = self._required(body, "memory_system_name")
        if name != self.server.baseline:
            raise ApiError(400, f"this lifecycle wrapper serves only {self.server.baseline}")
        if user_id not in self.server.systems:
            raise ApiError(404, "User not initialized")
        return user_id, self.server.systems[user_id]

    def do_GET(self) -> None:  # noqa: N802 - stdlib HTTP handler API
        if self.path == "/health":
            self._json(200, {"status": "ok", **self.server.metadata()})
        else:
            self._json(404, {"status": "error", "detail": "Not found"})

    def do_POST(self) -> None:  # noqa: N802 - stdlib HTTP handler API
        try:
            body = self._body()
            if self.path == "/memory/initialize":
                user_id = self._required(body, "user_id")
                name = self._required(body, "memory_system_name")
                if name != self.server.baseline:
                    raise ApiError(400, f"this lifecycle wrapper serves only {self.server.baseline}")
                self.server.systems[user_id] = self.server.new_system()
                self._json(200, {
                    "status": "ok",
                    "user_id": user_id,
                    "memory_system_name": name,
                })
                return
            user_id, system = self._system(body)
            if self.path == "/memory/add":
                chunk = body.get("chunk")
                if not isinstance(chunk, str):
                    raise ApiError(400, "chunk must be a string")
                response = system.add_chunk(chunk)
                self._json(200, {"status": "ok", "user_id": user_id, "response": response})
                return
            if self.path == "/memory/wrap_user_prompt":
                question = body.get("question")
                if not isinstance(question, str):
                    raise ApiError(400, "question must be a string")
                self._json(200, {
                    "status": "ok",
                    "user_id": user_id,
                    "prompt": system.wrap_user_prompt(question),
                })
                return
            self._json(404, {"status": "error", "detail": "Not found"})
        except ApiError as exc:
            self._json(exc.status, {"status": "error", "detail": str(exc)})
        except Exception as exc:  # noqa: BLE001 - HTTP error boundary
            self._json(500, {"status": "error", "detail": f"{type(exc).__name__}: {exc}"})


def create_baseline_server(
    baseline: str,
    repo: Optional[Path],
    host: str = "127.0.0.1",
    port: int = 0,
) -> BaselineHTTPServer:
    if baseline not in ARMS:
        raise ValueError(f"unknown baseline: {baseline}")
    return BaselineHTTPServer((host, port), baseline, repo)


def main() -> int:
    parser = argparse.ArgumentParser(description="Internal MemoryArena baseline lifecycle wrapper")
    parser.add_argument("--baseline", choices=sorted(ARMS), required=True)
    parser.add_argument("--repo", help="Pinned official MemoryArena checkout (required for bm25)")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()

    repo = Path(args.repo).resolve() if args.repo else None
    server = create_baseline_server(args.baseline, repo, args.host, args.port)
    url = f"http://{args.host}:{server.server_address[1]}"

    def stop(signum, frame):  # noqa: ANN001 - signal signature
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(
        "MEMORYARENA_BASELINE_READY "
        + json.dumps({"url": url, "pid": os.getpid(), **server.metadata()}),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
