#!/usr/bin/env python3
"""Report whether the official MemoryArena Phys smoke prerequisites exist.

This probe never fakes a score. It only reports environment facts so the Node
runner can write a precise `blocked` artifact.
"""

import importlib.util
import json
import platform
import sys


MODULES = [
    "aiohttp",
    "datasets",
    "dotenv",
    "fastapi",
    "numpy",
    "openai",
    "pydantic",
    "rank_bm25",
    "requests",
    "tiktoken",
    "uvicorn",
]


def main() -> int:
    modules = {}
    for name in MODULES:
        modules[name] = importlib.util.find_spec(name) is not None
    print(json.dumps({
        "python": sys.version.split()[0],
        "python_executable": sys.executable,
        "platform": platform.platform(),
        "modules": modules,
        "all_modules_present": all(modules.values()),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
