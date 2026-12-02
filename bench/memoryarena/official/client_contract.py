#!/usr/bin/env python3
"""Exercise the adapter through the official MemoryArena MemoryClient.

Usage:
  python3 client_contract.py --repo /path/to/MemoryArena --base-url URL --user-id ID

Only the official `memory/client.py` is imported. No benchmark environment,
agent, or judge model is involved.
"""

import argparse
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--user-id", required=True)
    parser.add_argument("--memory-system", default="mebular")
    args = parser.parse_args()

    sys.path.insert(0, args.repo)
    from memory.client import MemoryClient  # noqa: E402

    client = MemoryClient(
        args.user_id,
        memory_system_name=args.memory_system,
        base_url=args.base_url,
        timeout=120,
    )
    first = client.add("Bob lives in Boston and his favorite color is teal.")
    second = client.add("Alice lives in Santa Clara and prefers the metric system.")
    prompt = client.wrap_user_prompt("where does Bob live?")

    result = {
        "status": "ok",
        "client": "official MemoryArena memory/client.py",
        "memory_system": args.memory_system,
        "initialize": "ok",
        "add": [first, second],
        "prompt": prompt,
        "assertions": {
            "has_memory_context_open": "<memory_context>" in prompt,
            "has_memory_context_close": "</memory_context>" in prompt,
            "recalls_boston": "Boston" in prompt,
            "keeps_user_question": "User:" in prompt,
        },
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if all(result["assertions"].values()) else 2


if __name__ == "__main__":
    sys.exit(main())
