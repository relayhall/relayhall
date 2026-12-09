#!/usr/bin/env python3
"""Container packaging gate (F5 N8, E1115):
  1. All Node Dockerfiles use `npm ci` (never `npm install`).
  2. Non-Node base images (nginx, postgres) in Dockerfiles and compose files
     pin an exact release tag and @sha256 digest.
  3. All Dockerfiles carry required org.opencontainers.image.* OCI labels, and
     backend/Dockerfile & frontend/Dockerfile final stage record created=$RELEASE_BUILT_AT.
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

NODE_DOCKERFILES = (
    "backend/Dockerfile",
    "backend/Dockerfile.dev",
    "frontend/Dockerfile",
    "frontend/Dockerfile.dev",
)
LABELED_DOCKERFILES = (
    "backend/Dockerfile",
    "frontend/Dockerfile",
    "docs/example-plugin/Dockerfile",
)
CREATED_DOCKERFILES = (
    "backend/Dockerfile",
    "frontend/Dockerfile",
)
REQUIRED_OCI_LABELS = (
    "org.opencontainers.image.title",
    "org.opencontainers.image.description",
    "org.opencontainers.image.licenses",
    "org.opencontainers.image.url",
)
DIGEST_PINNED_NON_NODE = re.compile(
    r"^(?:(?:index\.)?docker\.io/)?(?:library/)?(nginx|postgres):(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?)@sha256:[0-9a-f]{64}$"
)
NON_NODE_TOKEN = re.compile(
    r"^(?:(?:index\.)?docker\.io/)?(?:library/)?(nginx|postgres)(?::[^\s@#]+)?(?:@[^\s]+)?$"
)


def tracked_files(root: Path) -> list[str]:
    if (root / ".git").exists():
        out = subprocess.run(["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True).stdout
        return sorted(p for p in out.decode("utf-8").split("\0") if p)
    return sorted(
        str(p.relative_to(root)).replace("\\", "/")
        for p in root.rglob("*")
        if p.is_file() and ".git" not in p.parts
    )


def check(root: Path) -> list[str]:
    failures: list[str] = []

    for rel in NODE_DOCKERFILES:
        path = root / rel
        if not path.is_file():
            failures.append(f"missing Dockerfile: {rel}")
            continue
        lines = path.read_text(encoding="utf-8").splitlines()
        has_npm_ci = False
        for lineno, line in enumerate(lines, 1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if re.search(r"\bnpm\s+(?:install|i)\b", stripped):
                failures.append(f"{rel}:{lineno}: uses npm install instead of npm ci (E1115)")
            if re.search(r"\bnpm\s+ci\b", stripped):
                has_npm_ci = True
        if not has_npm_ci:
            failures.append(f"{rel}: missing `npm ci` install step")

    for rel in LABELED_DOCKERFILES:
        path = root / rel
        if not path.is_file():
            failures.append(f"missing Dockerfile: {rel}")
            continue
        text = path.read_text(encoding="utf-8")
        for label in REQUIRED_OCI_LABELS:
            if f"LABEL {label}=" not in text:
                failures.append(f"{rel}: missing OCI label {label}")
        if 'org.opencontainers.image.licenses="MIT"' not in text:
            failures.append(f"{rel}: org.opencontainers.image.licenses must be \"MIT\"")

    for rel in CREATED_DOCKERFILES:
        path = root / rel
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        last_from = text.rfind("\nFROM ")
        final_stage = text[last_from:] if last_from >= 0 else text
        if "ARG RELEASE_BUILT_AT=" not in final_stage:
            failures.append(f"{rel}: final stage missing ARG RELEASE_BUILT_AT=unknown")
        if "LABEL org.opencontainers.image.created=$RELEASE_BUILT_AT" not in final_stage:
            failures.append(f"{rel}: final stage missing LABEL org.opencontainers.image.created=$RELEASE_BUILT_AT")

    # Check nginx and postgres base image pins in Dockerfiles and docker-compose*.yml
    for rel in tracked_files(root):
        name = rel.rsplit("/", 1)[-1]
        is_df = name == "Dockerfile" or name.startswith("Dockerfile.") or name.endswith(".Dockerfile")
        is_compose = (name.startswith("docker-compose") or name.startswith("compose")) and name.endswith((".yml", ".yaml"))
        if not (is_df or is_compose):
            continue
        path = root / rel
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            token = None
            if is_df and stripped.upper().startswith("FROM "):
                parts = stripped.split()
                for part in parts[1:]:
                    if part.startswith("--"):
                        continue
                    token = part
                    break
            elif is_compose:
                m = re.match(r"^(?:-\s+)?image\s*:\s*[\"']?([^\s\"'#]+)", stripped)
                if m:
                    token = m.group(1)
            if token and NON_NODE_TOKEN.match(token):
                if not DIGEST_PINNED_NON_NODE.match(token):
                    failures.append(
                        f"{rel}:{lineno}: non-Node image {token!r} must pin exact MAJOR.MINOR[.PATCH] tag and @sha256:<digest>"
                    )

    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args()
    failures = check(args.root.resolve())
    if failures:
        print("Container image packaging gate failed:", file=sys.stderr)
        for item in failures:
            print(f"- {item}", file=sys.stderr)
        return 1
    print("Container image packaging gate passed: npm ci, non-Node digest pins, and OCI labels verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
