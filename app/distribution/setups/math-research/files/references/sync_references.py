#!/usr/bin/env python3
"""Clone the reference repositories that are missing and update the live ones."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPOSITORIES = {
    "solved-conjectures": ("https://github.com/1337isnot1337/solved-conjectures.git", True),
    "open-problems-catalog": ("https://github.com/10m-u/open-problems-catalog.git", False),
    "Graph-Theory-LLM-Proofs": ("https://github.com/graph-theory-AI/Graph-Theory-LLM-Proofs.git", False),
}


def sync(name: str, url: str, live: bool) -> None:
    target = ROOT / name
    if not (target / ".git").is_dir():
        subprocess.run(["git", "clone", "--depth", "1", url, str(target)], check=True)
    elif live:
        subprocess.run(["git", "-C", str(target), "pull", "--ff-only"], check=True)


def main() -> int:
    failed = []
    for name, (url, live) in REPOSITORIES.items():
        try:
            sync(name, url, live)
        except subprocess.CalledProcessError as error:
            failed.append(f"{name}: {error}")
    for line in failed:
        print(f"ERROR: {line}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
