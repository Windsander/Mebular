#!/usr/bin/env python3
"""Fetch the pinned official MemoryArena Phys split for the validity audit.

This helper uses only the Python standard library. The dataset is never modified:
the downloaded JSONL is written outside the repository (or wherever ``--out``
points) and verified against the sha256 recorded in the audit manifest.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import urllib.request

DEFAULT_REVISION = "da1a37c8b19280e18627ca01cf368195a5e1d92e"
DEFAULT_SHA256 = "580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6"
DEFAULT_URL = (
    "https://huggingface.co/datasets/ZexueHe/memoryarena/resolve/"
    f"{DEFAULT_REVISION}/formal_reasoning_phys/data.jsonl"
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Fetch the pinned MemoryArena Phys JSONL")
    parser.add_argument("--out", required=True, help="Output data.jsonl path")
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--revision", default=DEFAULT_REVISION)
    parser.add_argument("--expected-sha256", default=DEFAULT_SHA256)
    parser.add_argument("--force", action="store_true", help="Overwrite an existing file")
    args = parser.parse_args(argv)

    if os.path.exists(args.out) and not args.force:
        print(f"refusing to overwrite {args.out} (pass --force)", file=sys.stderr)
        return 2

    with urllib.request.urlopen(args.url, timeout=60) as response:
        data = response.read()

    digest = sha256_bytes(data)
    if digest != args.expected_sha256:
        print(
            f"sha256 mismatch: expected {args.expected_sha256}, got {digest}",
            file=sys.stderr,
        )
        return 2

    rows = 0
    for line in data.decode("utf-8").splitlines():
        if line.strip():
            json.loads(line)  # fail closed on malformed data
            rows += 1

    directory = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(directory, exist_ok=True)
    with open(args.out, "wb") as handle:
        handle.write(data)

    print(json.dumps({
        "path": os.path.abspath(args.out),
        "revision": args.revision,
        "sha256": digest,
        "papers": rows,
        "bytes": len(data),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
