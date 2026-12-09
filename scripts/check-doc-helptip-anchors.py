#!/usr/bin/env python3
"""Verify every frontend <HelpTip docPath=...> / <HelpLabel docPath=...>
resolves to an existing docs/<slug>.md file and (when present) #anchor."""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOC_PATH_RE = re.compile(r'docPath\s*=\s*["\']([^"\']+)["\']')
HEADING_RE = re.compile(r'^#{1,6}\s+(.+?)\s*$')
EXPLICIT_ID_RE = re.compile(r'(?:<a\s+[^>]*id=["\']?|\{#)([a-z0-9-]+)', re.IGNORECASE)


def github_slug(heading: str) -> str:
    text = re.sub(r'`([^`]*)`', r'\1', heading)
    text = text.strip().lower()
    text = re.sub(r'[^a-z0-9\s-]', '', text)
    text = re.sub(r'\s', '-', text)
    return text.strip('-')


def extract_anchors(markdown: str) -> set[str]:
    anchors: set[str] = set()
    counts: dict[str, int] = {}
    in_fence = False
    for line in markdown.splitlines():
        stripped = line.lstrip()
        if stripped.startswith('```') or stripped.startswith('~~~'):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for m in EXPLICIT_ID_RE.finditer(line):
            anchors.add(m.group(1).lower())
        hm = HEADING_RE.match(line)
        if hm:
            base = github_slug(hm.group(1))
            if not base:
                continue
            n = counts.get(base, 0)
            slug = base if n == 0 else f'{base}-{n}'
            counts[base] = n + 1
            anchors.add(slug)
    return anchors


def find_frontend_doc_paths(frontend_src: Path) -> list[tuple[Path, int, str]]:
    hits: list[tuple[Path, int, str]] = []
    if not frontend_src.exists():
        return hits
    for path in sorted(frontend_src.rglob('*')):
        if not path.is_file() or path.suffix not in ('.ts', '.tsx'):
            continue
        if '__tests__' in path.parts or '.test.' in path.name:
            continue
        text = path.read_text(encoding='utf-8', errors='replace')
        for lineno, line in enumerate(text.splitlines(), 1):
            for m in DOC_PATH_RE.finditer(line):
                hits.append((path, lineno, m.group(1)))
    return hits


def check_root(root: Path) -> tuple[int, list[str]]:
    hits = find_frontend_doc_paths(root / 'frontend' / 'src')
    if not hits:
        return 0, ['no HelpTip docPath references found under frontend/src']
    failures: list[str] = []
    anchor_cache: dict[Path, set[str]] = {}
    for src_path, lineno, doc_path in hits:
        rel = src_path.relative_to(root)
        if not doc_path.startswith('/docs/'):
            failures.append(f'{rel}:{lineno}: docPath must start with /docs/: {doc_path!r}')
            continue
        rest = doc_path[len('/docs/'):]
        slug_part, _, fragment = rest.partition('#')
        slug = slug_part.strip('/')
        if not slug:
            failures.append(f'{rel}:{lineno}: docPath names no article slug: {doc_path!r}')
            continue
        target_doc = root / 'docs' / f'{slug}.md'
        if not target_doc.is_file():
            failures.append(f'{rel}:{lineno}: missing doc article docs/{slug}.md for {doc_path!r}')
            continue
        if fragment:
            if target_doc not in anchor_cache:
                anchor_cache[target_doc] = extract_anchors(target_doc.read_text(encoding='utf-8'))
            if fragment.lower() not in anchor_cache[target_doc]:
                failures.append(f'{rel}:{lineno}: missing #{fragment} in docs/{slug}.md for {doc_path!r}')
    return len(hits), failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT, help='Repository root')
    args = parser.parse_args()
    count, failures = check_root(args.root.resolve())
    if failures:
        for msg in failures:
            print(f'FAIL: {msg}', file=sys.stderr)
        print(f'HelpTip doc-anchor gate failed ({len(failures)} error(s) across {count} reference(s)).', file=sys.stderr)
        return 1
    print(f'HelpTip doc-anchor gate passed ({count} reference(s) resolved cleanly).')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
