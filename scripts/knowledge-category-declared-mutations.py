#!/usr/bin/env python3
"""Mutation drill for SOURCE_CATEGORY_NOT_DECLARED (card a0a83e3e-02b8-4d06-ac39-72ca2b9135f7).

Mutates real production code in a disposable copy of the tree and verifies that
backend REST/MCP/audit tests and frontend reader Vitest suites kill every mutant.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

CONTROLS = [
    (
        'executor collapses undeclared category into source_protocol_error',
        'backend/src/services/KnowledgeGetExecutor.ts',
        """  if (!descriptorCategories.includes(category)) {
    return {
      ok: false,
      refused: 'SOURCE_CATEGORY_NOT_DECLARED',
      message: `Source answer category "${category}" is not declared by pinned descriptor version ${payload.dv}.`,
    };
  }""",
        '  if (!descriptorCategories.includes(category)) return invalid();',
        'backend',
        ['npx', 'jest', '--runInBand', 'src/__tests__/knowledgeCategoryNotDeclared.test.ts'],
    ),
    (
        'route omits outcome.message from 403 refusal envelope',
        'backend/src/routes/knowledge.ts',
        '        ...(outcome.message ? { error: outcome.message, message: outcome.message } : {}),',
        '',
        'backend',
        ['npx', 'jest', '--runInBand', 'src/__tests__/knowledgeCategoryNotDeclared.test.ts'],
    ),
    (
        'frontend classifier drops SOURCE_CATEGORY_NOT_DECLARED branch',
        'frontend/src/components/knowledge/knowledgeModel.ts',
        """    if (code === 'SOURCE_CATEGORY_NOT_DECLARED') {
      const detail = typeof record.message === 'string' && record.message
        ? record.message
        : typeof record.error === 'string' && record.error
          ? record.error
          : 'The source answered with a category that is not declared by the link\\'s pinned descriptor version.';
      return make('request', detail.includes(code) ? detail : `${detail} (${code})`, false);
    }""",
        '',
        'frontend',
        [
            'npx',
            'vitest',
            'run',
            'src/components/knowledge/KnowledgeReader.test.tsx',
            'src/pages/KnowledgeReadPage.test.tsx',
        ],
    ),
]


def clean_env():
    env = dict(os.environ)
    for k in ('RELAYHALL_TEST_DB_URL', 'RELAYHALL_LIVE_REQUIRED', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'):
        env.pop(k, None)
    return env


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()
    for name, rel, target, _rep, _pkg, _cmd in CONTROLS:
        text = (ROOT / rel).read_text(encoding='utf-8')
        count = text.count(target)
        if count != 1:
            print(f'ANCHOR ERROR ({name}): expected 1 match in {rel}, got {count}', file=sys.stderr)
            return 2
    if args.describe:
        print(json.dumps([{'control': name, 'file': rel} for name, rel, *_ in CONTROLS], indent=2))
        return 0

    tmp = Path(tempfile.mkdtemp(prefix='kc_cat_mut_'))
    try:
        copy = tmp / 'repo'
        shutil.copytree(
            ROOT,
            copy,
            ignore=shutil.ignore_patterns('node_modules', '.git', 'dist', 'build', '.cache'),
            symlinks=True,
        )
        for pkg in ('backend', 'frontend'):
            nm = ROOT / pkg / 'node_modules'
            if nm.exists():
                os.symlink(nm, copy / pkg / 'node_modules')

        env = clean_env()
        killed = 0
        for name, rel, target, replacement, pkg, cmd in CONTROLS:
            fpath = copy / rel
            orig = fpath.read_text(encoding='utf-8')
            try:
                fpath.write_text(orig.replace(target, replacement, 1), encoding='utf-8')
                res = subprocess.run(cmd, cwd=copy / pkg, env=env, capture_output=True, text=True, timeout=180)
                if res.returncode == 0:
                    print(f'SURVIVED: {name}', file=sys.stderr)
                else:
                    killed += 1
                    print(f'KILLED: {name}')
            finally:
                fpath.write_text(orig, encoding='utf-8')

        print(f'{killed}/{len(CONTROLS)} controls killed')
        return 0 if killed == len(CONTROLS) else 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    raise SystemExit(main())
