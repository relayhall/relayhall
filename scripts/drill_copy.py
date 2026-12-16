"""Disposable repository copy helper for mutation drills (V-89)."""
from __future__ import annotations

import contextlib
import shutil
import subprocess
import tempfile
from pathlib import Path

IGNORED_DIRS = (
    '.git', 'graphify-out', 'node_modules', 'dist', 'coverage',
    'tmp', '__pycache__', '.pytest_cache',
)


@contextlib.contextmanager
def disposable_checkout(
    root: Path,
    *,
    include_frontend: bool = False,
    include_cli: bool = False,
):
    """Create a disposable copy of tracked repo files with symlinked node_modules."""
    copy = Path(tempfile.mkdtemp(prefix='relayhall-drill-'))
    try:
        try:
            raw = subprocess.check_output(['git', 'ls-files', '-z'], cwd=root).decode('utf-8')
            rels = [r for r in raw.split('\0') if r]
        except Exception:
            rels = None

        if rels is not None:
            for rel in rels:
                if not include_frontend and rel.startswith('frontend/') and rel != 'frontend/tsconfig.json':
                    continue
                if not include_cli and rel.startswith('cli/'):
                    continue
                src = root / rel
                if not src.is_file():
                    continue
                dst = copy / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
        else:
            def _ignore(_dir: str, names: list[str]) -> set[str]:
                return {n for n in names if n in IGNORED_DIRS}

            shutil.copytree(root, copy, dirs_exist_ok=True, ignore=_ignore)

        nm_targets = ['backend/node_modules']
        if include_frontend:
            nm_targets.append('frontend/node_modules')
        for nm in nm_targets:
            src_nm = root / nm
            dst_nm = copy / nm
            if src_nm.exists() and not dst_nm.exists():
                dst_nm.parent.mkdir(parents=True, exist_ok=True)
                dst_nm.symlink_to(src_nm.resolve(), target_is_directory=True)

        yield copy
    finally:
        shutil.rmtree(copy, ignore_errors=True)
