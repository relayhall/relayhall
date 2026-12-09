#!/usr/bin/env python3
"""Mutation drill for CC-5 Notes, Verifier feedback, contentHold visibility & warnings (card eca91d4c).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the live suite (src/__tests__/contentConsentFeedbackAndVisibilityLive.test.ts)
against a REAL disposable PostgreSQL through the production Express router,
services, MCP transport, and CLI, and requires the suite to go red at EXACTLY
the predeclared set of tests by assertion.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/content-consent-cc5-mutations.py --output-dir /tmp/cc5-mut
  python3 scripts/content-consent-cc5-mutations.py --describe   # checks every anchor, no DB
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITES = ['src/__tests__/contentConsentFeedbackAndVisibilityLive.test.ts']
CONSENT_SVC = 'backend/src/services/TaskContentConsentService.ts'
TASK_MGR = 'backend/src/services/TaskManagerDB.ts'
TASK_ROUTE = 'backend/src/routes/tasks.ts'
BATCH_ROUTE = 'backend/src/routes/tasksBatch.ts'
SOURCES = [CONSENT_SVC, TASK_MGR, TASK_ROUTE, BATCH_ROUTE]

T_NOTES_FEEDBACK = (
    "CC-5 notes hold via POST /notes and plain Verifier notes, while atomic Verifier "
    "return-with-feedback advances only confirmed notes and rejects stranger notes & other fields"
)
T_VISIBILITY = (
    "CC-5 contentHold read projection is byte-identical for non-readers across distinct "
    "owners & Connectors, detailed for Connector readers, and respects enforced=false"
)
T_WARNINGS = (
    "CC-5 outside-run edits emit generic warnings[] across REST, batch, MCP & CLI, "
    "suppressed for owner chain and enforced=false"
)
T_DIFF_CONFIRM = (
    "CC-5 content-consent diff shows kept vs current, attribution & since, supports discard, "
    "409 CONTENT_CHANGED_SINCE_VIEW, and confirm"
)

CONTROLS = [
    (
        'verifier-confirm-stranger-notes',
        CONSENT_SVC,
        """      if (!wasNotesConfirmedBefore) continue;""",
        """      if (false && !wasNotesConfirmedBefore) continue;""",
        {T_NOTES_FEEDBACK},
    ),
    (
        'verifier-feedback-non-return-also-confirms',
        TASK_MGR,
        """        const isWorkerReturn = oldStatus === 'review'
          && (updates.status === 'todo' || updates.status === 'in-progress')
          && updates.archiveReason === undefined;""",
        """        const isWorkerReturn = updates.archiveReason === undefined;""",
        {T_NOTES_FEEDBACK},
    ),
    (
        'post-notes-skips-may-hold-warning',
        TASK_ROUTE,
        """    const noteWarnings = await taskContentConsentService.warningsForSealedEdit(pool, {
      taskId: updated.rows[0].id,
      fields: ['notes'],
    });""",
        """    const noteWarnings = [] as Array<{ code: string; message: string }>;""",
        {T_NOTES_FEEDBACK, T_WARNINGS},
    ),
    (
        'content-hold-leaks-owner-to-non-reader',
        CONSENT_SVC,
        """    if (readableEntries.length === 0) {
      return enforced
        ? { held: true, message: CONTENT_HOLD_GENERIC_MESSAGE }
        : { held: false };
    }""",
        """    if (readableEntries.length === 0) {
      return enforced
        ? { held: true, message: `${CONTENT_HOLD_GENERIC_MESSAGE} (${protectedConnectors.values().next().value?.serviceId ?? ''})` }
        : { held: false };
    }""",
        {T_VISIBILITY},
    ),
    (
        'content-hold-enforced-false-leaks-to-non-reader',
        CONSENT_SVC,
        """    if (readableEntries.length === 0) {
      return enforced
        ? { held: true, message: CONTENT_HOLD_GENERIC_MESSAGE }
        : { held: false };
    }""",
        """    if (readableEntries.length === 0) {
      return { held: true, message: CONTENT_HOLD_GENERIC_MESSAGE };
    }""",
        {T_VISIBILITY},
    ),
    (
        'warnings-omitted-on-outside-run-edit',
        CONSENT_SVC,
        """  async warningsForSealedEdit(
    q: Queryable,
    input: { taskId: string; fields: readonly SealedFieldKey[] },
  ): Promise<ContentHoldWarning[]> {
    if (input.fields.length === 0 || !UUID_PATTERN.test(input.taskId)) return [];""",
        """  async warningsForSealedEdit(
    q: Queryable,
    input: { taskId: string; fields: readonly SealedFieldKey[] },
  ): Promise<ContentHoldWarning[]> {
    if (input.fields.length >= 0 || !UUID_PATTERN.test(input.taskId)) return [];""",
        {T_NOTES_FEEDBACK, T_WARNINGS},
    ),
]


def safe_db_env(url: str) -> dict:
    p = urlparse(url)
    host = (p.hostname or '').lower()
    if host not in {'127.0.0.1', 'localhost', '::1', 'postgres'}:
        raise SystemExit(f'Refusing non-local database host {host!r}')
    name = unquote((p.path or '/').lstrip('/')).split('?')[0]
    if 'test' not in name.lower() and 'ci' not in name.lower():
        raise SystemExit(f'Refusing non-disposable database name {name!r}')
    env = dict(os.environ)
    env.update({
        'RELAYHALL_TEST_DB_URL': url,
        'RELAYHALL_LIVE_REQUIRED': 'true',
        'DB_HOST': host,
        'DB_PORT': str(p.port or 5432),
        'DB_NAME': name,
        'DB_USER': unquote(p.username or ''),
        'DB_PASSWORD': unquote(p.password or ''),
        'CI': 'true',
    })
    return env


def verify_anchors() -> None:
    for mid, rel, target, repl, expected in CONTROLS:
        text = (ROOT / rel).read_text(encoding='utf-8')
        hits = text.count(target)
        assert hits == 1, f'Mutation {mid!r} expected 1 hit in {rel}, found {hits}'
        assert target != repl, f'Mutation {mid!r} is a no-op'
        assert expected, f'Mutation {mid!r} must name >=1 expected failing test'


def clone_tree(dst: Path) -> None:
    def ignore(_dir, entries):
        skip = {'node_modules', '.git', 'dist', 'coverage', '.pytest_cache'}
        return [e for e in entries if e in skip]
    shutil.copytree(ROOT, dst, ignore=ignore, symlinks=True)
    nm_src = ROOT / 'backend' / 'node_modules'
    nm_dst = dst / 'backend' / 'node_modules'
    if nm_src.exists() and not nm_dst.exists():
        nm_dst.symlink_to(nm_src.resolve())


def run_jest(tree: Path, env: dict, report_path: Path):
    cmd = [
        'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
        '--json', '--outputFile', str(report_path),
        '--runTestsByPath', *SUITES,
    ]
    proc = subprocess.run(cmd, cwd=tree / 'backend', env=env, text=True, capture_output=True)
    if not report_path.exists():
        raise RuntimeError(f'Jest produced no JSON report (rc={proc.returncode}): {proc.stdout}\n{proc.stderr}')
    return proc.returncode, json.loads(report_path.read_text(encoding='utf-8'))


def assert_expected_kill(mid: str, rc: int, data: dict, expected: set):
    assert rc != 0 and not data.get('success'), f'Mutation {mid!r} SURVIVED (tests passed)'
    for tr in data.get('testResults', []):
        msg = tr.get('message') or ''
        assert 'Cannot find module' not in msg and 'TS2' not in msg, f'Mutation {mid!r} broke compile/load: {msg}'
    failing = set()
    for tr in data.get('testResults', []):
        for a in tr.get('assertionResults', []):
            if a.get('status') == 'failed':
                failing.add(a.get('title'))
    assert failing == expected, f'Mutation {mid!r}: failing={sorted(failing)} != expected={sorted(expected)}'


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--describe', action='store_true')
    ap.add_argument('--output-dir', default='')
    args = ap.parse_args()

    verify_anchors()
    if args.describe:
        print(f'Verified {len(CONTROLS)}/6 CC-5 mutation anchors.')
        return 0

    db_url = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    if not db_url:
        raise SystemExit('RELAYHALL_TEST_DB_URL required')
    env = safe_db_env(db_url)
    out_dir = Path(args.output_dir) if args.output_dir else Path(tempfile.mkdtemp(prefix='cc5-mut-'))
    out_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix='cc5-mut-src-') as tmp:
        copy = Path(tmp) / 'repo'
        clone_tree(copy)

        base_rc, base_json = run_jest(copy, env, out_dir / 'baseline.json')
        assert base_rc == 0 and base_json.get('success'), 'Baseline failed before mutations'

        for mid, rel, target, repl, expected in CONTROLS:
            fp = copy / rel
            original = fp.read_text(encoding='utf-8')
            try:
                fp.write_text(original.replace(target, repl, 1), encoding='utf-8')
                rc, data = run_jest(copy, env, out_dir / f'{mid}.json')
                assert_expected_kill(mid, rc, data, expected)
                print(f'KILLED {mid} -> {sorted(expected)}')
            finally:
                fp.write_text(original, encoding='utf-8')

    print(f'ALL {len(CONTROLS)}/{len(CONTROLS)} CC-5 MUTATIONS KILLED.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
