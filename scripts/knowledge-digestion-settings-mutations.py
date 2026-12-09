#!/usr/bin/env python3
"""Mutation drill for ATT-B5 deployment digestion settings (E1259).

Each control mutates one exact anchor in a disposable copy of the tree and
executes both the mocked unit suite and the live PG16 suite, asserting that the
declared tests fail at expect() while the source tree remains untouched.

Usage:
  python3 scripts/knowledge-digestion-settings-mutations.py --describe
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<test_db> \
    python3 scripts/knowledge-digestion-settings-mutations.py
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITES = [
    'src/__tests__/knowledgeDigestionSettings.test.ts',
    'src/__tests__/knowledgeDigestionSettingsLive.test.ts',
]

ROUTES = 'backend/src/routes/knowledgeDigestion.ts'
SERVICE = 'backend/src/services/KnowledgeDigestionSettingsService.ts'

G = 'ATT-B5 deployment digestion settings live (PostgreSQL 16 + routers + step-up + audit) (G) enforces administrator login session, single-use step-up, and E1259 external acts before commit'
A = 'ATT-B5 deployment digestion settings live (PostgreSQL 16 + routers + step-up + audit) (A) preview warns before commit, PUT publishes new descriptor + audit row, and step-up cannot replay'
U_E1259 = 'ATT-B5 KnowledgeDigestionSettingsService validation, badges, and E1259 checks enforces E1259: forbids inline secrets and requires egressRule + secretRef + https endpoint for external providers'

CONTROLS = [
    (
        'm1-admit-bearer-on-digestion-write',
        ROUTES,
        "  if (!isLoginSessionKind(req.authMethod) || req.authMethod === 'cli_session') {",
        "  if (false && (!isLoginSessionKind(req.authMethod) || req.authMethod === 'cli_session')) {",
        [G],
    ),
    (
        'm2-skip-step-up-consume',
        SERVICE,
        """      const consumedStepUp = await stepUpService.consume(client, {
        token: opts.stepUpToken,
        principalId: opts.principalId,
        action: KNOWLEDGE_DIGESTION_STEP_UP_ACTION,
        targetId: service.id.toLowerCase(),
        authMethod: opts.actor.authMethod,
      });""",
        """      void stepUpService; const consumedStepUp = { tokenId: '00000000-0000-0000-0000-000000000000', method: 'password' };""",
        [A],
    ),
    (
        'm3-allow-external-without-egress-rule',
        SERVICE,
        "        egressRule: validateEgressRule(emb.egressRule, 'embeddings.egressRule'),",
        "        egressRule: typeof emb.egressRule === 'string' ? emb.egressRule.trim() : null,",
        [U_E1259, G, A],
    ),
]


def once(text: str, anchor: str, replacement: str) -> str:
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def copy_tree(dst: Path) -> None:
    for top in ('backend/src', 'backend/package.json', 'backend/tsconfig.json', 'backend/jest.config.js'):
        src = ROOT / top
        out = dst / top
        if src.is_dir():
            shutil.copytree(src, out, symlinks=True)
        else:
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, out)
    (dst / 'backend' / 'node_modules').symlink_to(ROOT / 'backend' / 'node_modules')


def run_suites(copy: Path, report: Path) -> tuple[int, list[dict]]:
    res = subprocess.run(
        [
            'node', 'node_modules/jest/bin/jest.js', '--runInBand',
            '--testPathIgnorePatterns=/node_modules/',
            '--runTestsByPath', *SUITES, '--json', f'--outputFile={report}',
        ],
        cwd=copy / 'backend',
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=180,
    )
    data = json.loads(report.read_text()) if report.exists() else {}
    tests = [
        dict(a, fullName=a['fullName'].strip())
        for f in data.get('testResults', [])
        for a in f.get('assertionResults', [])
    ]
    return res.returncode, tests


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for _, rel, anchor, repl, _ in CONTROLS:
        once((ROOT / rel).read_text(encoding='utf-8'), anchor, repl)

    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'mustFail': c[4]} for c in CONTROLS], indent=2))
        return

    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    if url.scheme not in ('postgres', 'postgresql') or not re.search(r'test|contract|fixture', name):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable test database')

    before_hashes = {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in {ROUTES, SERVICE}
    }

    with tempfile.TemporaryDirectory(prefix='digestion-mut-') as tmp:
        work = Path(tmp) / 'repo'
        copy_tree(work)
        base_code, base_tests = run_suites(work, Path(tmp) / 'base.json')
        if base_code != 0:
            raise SystemExit(f'baseline failed (exit {base_code})')

        for name_c, rel, anchor, repl, must_fail in CONTROLS:
            mutant_dir = Path(tmp) / name_c
            copy_tree(mutant_dir)
            target = mutant_dir / rel
            target.write_text(once(target.read_text(encoding='utf-8'), anchor, repl), encoding='utf-8')
            code, tests = run_suites(mutant_dir, Path(tmp) / f'{name_c}.json')
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            if code == 0 or failed != set(must_fail):
                raise SystemExit(f'{name_c}: expected fail={must_fail}, got exit={code}, failed={sorted(failed)}')
            print(f'RED {name_c}: {len(must_fail)} declared test(s) failed')

    after_hashes = {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in {ROUTES, SERVICE}
    }
    assert before_hashes == after_hashes, 'source tree mutated!'
    print(f'PASS: {len(CONTROLS)}/{len(CONTROLS)} mutants killed; source hashes clean')


if __name__ == '__main__':
    main()
