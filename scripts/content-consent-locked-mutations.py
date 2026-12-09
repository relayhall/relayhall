#!/usr/bin/env python3
"""Mutation drill for CC-4 text locked while claimed (card 15ca2b1d).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the live suite (src/__tests__/contentConsentLockedLive.test.ts) against a REAL
disposable PostgreSQL through the production Express router, services, MCP
transport, and CLI, and requires the suite to go red at EXACTLY the predeclared
set of tests by assertion (never compile failure, suite load error, or timeout).

Usage (from repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/content-consent-locked-mutations.py --output-dir /tmp/cc4-mut
  python3 scripts/content-consent-locked-mutations.py --describe   # checks every anchor, no database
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
SUITES = ['src/__tests__/contentConsentLockedLive.test.ts']
CONSENT_SVC = 'backend/src/services/TaskContentConsentService.ts'
TASK_MGR = 'backend/src/services/TaskManagerDB.ts'
TASK_ROUTE = 'backend/src/routes/tasks.ts'
BATCH_ROUTE = 'backend/src/routes/tasksBatch.ts'
SOURCES = [CONSENT_SVC, TASK_MGR, TASK_ROUTE, BATCH_ROUTE]

T_SEALED_DOORS = (
    'CC-4 refuses all 11 sealed fields via REST/MCP/CLI across personal & on_approval claims for '
    'outsiders, Task owner, admin & root (E1383) with §3.7 concealment'
)
T_BATCH_DOOR = (
    'CC-4 batch door (PATCH /tasks/batch) reports per-row TASK_TEXT_LOCKED_WHILE_CLAIMED without '
    'failing unaffected tasks'
)
T_CHAIN_UNAFFECTED = (
    'CC-4 never refuses claimed Connector owner chain or unaffected status/tick/stream/guide/role/lifecycle acts'
)
T_UNLOCKED_STATES = (
    'CC-4 unlocks cleanly for human claims, shared Connector claims (E1382), enforced=false, '
    'finish/reject, release, and lease expiry, and post-release edit holds under CC-3'
)

CONTROLS = [
    (
        'exempt-admin',
        CONSENT_SVC,
        """    const canReadConnector = await this.canCallerReadLockedConnector(q, input.caller, lock);
    throw new TaskTextLockedWhileClaimedError(""",
        """    const canReadConnector = await this.canCallerReadLockedConnector(q, input.caller, lock);
    if (await isCallerAdministrator(input.caller!)) return;
    throw new TaskTextLockedWhileClaimedError(""",
        {T_SEALED_DOORS, T_UNLOCKED_STATES},
    ),
    (
        'refuse-on-shared-connector-claim',
        CONSENT_SVC,
        """      if (sel !== 'personal' && sel !== 'on_approval') {
        return empty(taskId);
      }""",
        """      if (sel !== 'personal' && sel !== 'on_approval' && sel !== 'shared') {
        return empty(taskId);
      }""",
        {T_UNLOCKED_STATES},
    ),
    (
        'refuse-status-move',
        TASK_MGR,
        """      if (activeClaimLock.locked && editedSealedFields.length > 0 && beforeConsentSnapshot) {
        const lockCheckFields = (updates.status === 'archived' && updates.notes === undefined)
          ? editedSealedFields.filter((f) => f !== 'notes')
          : editedSealedFields;
        if (lockCheckFields.length > 0) {
          await taskContentConsentService.assertTaskTextUnlockedForEditWithin(client, {
            taskId: id,
            caller: consentCallerFromActor(actor),
            fields: lockCheckFields,
            beforeSnapshot: beforeConsentSnapshot,
            preResolvedLock: activeClaimLock,
          });
        }
      }""",
        """      if (activeClaimLock.locked && (editedSealedFields.length > 0 || updates.status !== undefined) && beforeConsentSnapshot) {
        const lockCheckFields = editedSealedFields.length > 0 ? editedSealedFields : (['title'] as SealedFieldKey[]);
        await taskContentConsentService.assertTaskTextUnlockedForEditWithin(client, {
          taskId: id,
          caller: consentCallerFromActor(actor),
          fields: lockCheckFields,
          beforeSnapshot: updates.status !== undefined ? null : beforeConsentSnapshot,
          preResolvedLock: activeClaimLock,
        });
      }""",
        {T_CHAIN_UNAFFECTED},
    ),
    (
        'drop-notes-append-lock',
        TASK_ROUTE,
        """      await taskContentConsentService.assertTaskTextUnlockedForEditWithin(client, {
        taskId: req.params.id,
        caller: consentCallerOf(req),
        fields: ['notes'],
      });""",
        """      // MUTATED: dropped notes append lock""",
        {T_SEALED_DOORS},
    ),
    (
        'drop-subtask-structure-lock',
        TASK_MGR,
        """      if (activeClaimLock.locked && beforeConsentSnapshot) {
        await taskContentConsentService.assertTaskTextUnlockedForEditWithin(client, {
          taskId,
          caller: consentCallerFromActor(actor),
          fields: ['subtasks'],
          beforeSnapshot: beforeConsentSnapshot,
          preResolvedLock: activeClaimLock,
        });
      }""",
        """      // MUTATED: dropped subtask structure lock""",
        {T_SEALED_DOORS},
    ),
    (
        'leak-connector-in-409',
        CONSENT_SVC,
        """    throw new TaskTextLockedWhileClaimedError(
      lock.taskId,
      canReadConnector && lock.serviceId
        ? { serviceId: lock.serviceId, ownerPrincipalId: lock.connectorOwnerRootId }
        : undefined,
    );""",
        """    throw new TaskTextLockedWhileClaimedError(
      lock.taskId,
      (canReadConnector || !canReadConnector) && lock.serviceId
        ? { serviceId: lock.serviceId, ownerPrincipalId: lock.connectorOwnerRootId }
        : undefined,
    );""",
        {T_SEALED_DOORS, T_BATCH_DOOR},
    ),
    (
        'drop-batch-lock-code',
        BATCH_ROUTE,
        """      if (err instanceof TaskTextLockedWhileClaimedError) {
        results.push({
          id,
          success: false,
          code: err.code,
          error: err.message,
          details: err.details,
        });
        continue;
      }""",
        """      if (err instanceof TaskTextLockedWhileClaimedError) {
        results.push({
          id,
          success: false,
          code: 'TASK_UPDATE_FAILED',
          error: err.message,
          details: err.details,
        });
        continue;
      }""",
        {T_BATCH_DOOR},
    ),
    (
        'lock-after-run-ended',
        CONSENT_SVC,
        """    if (!hasOpenRun && !hasActiveLease && (totalRuns > 0 || totalLeases > 0)) {
      return empty(taskId);
    }""",
        """    if (false && !hasOpenRun && !hasActiveLease && (totalRuns > 0 || totalLeases > 0)) {
      return empty(taskId);
    }""",
        {T_UNLOCKED_STATES},
    ),
]

NOT_AN_ASSERTION = re.compile(
    r'TS\d{4}:|error TS|SyntaxError|Cannot find module|Exceeded timeout|timeout of \d+ms|Unable to compile'
)


def disposable(raw: str) -> None:
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL must be set')
    parsed = urlparse(raw)
    name = unquote((parsed.path or '').lstrip('/'))
    if (
        parsed.scheme not in ('postgres', 'postgresql')
        or parsed.hostname not in ('127.0.0.1', 'localhost', '::1')
        or 'test' not in name.lower()
    ):
        raise RuntimeError(f'Refusing non-local or non-test database: {raw!r}')


def fingerprints() -> dict[str, str]:
    return {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in SOURCES}


def make_copy(work: Path) -> Path:
    tree = work / 'repo'
    shutil.copytree(
        ROOT / 'backend/src',
        tree / 'backend/src',
        ignore=shutil.ignore_patterns('__pycache__', '.DS_Store'),
    )
    shutil.copytree(ROOT / 'cli', tree / 'cli', ignore=shutil.ignore_patterns('__pycache__', '.pytest_cache'))
    for f in ('package.json', 'tsconfig.json', 'jest.config.js'):
        src = ROOT / 'backend' / f
        if src.exists():
            shutil.copy2(src, tree / 'backend' / f)
    nm_src = ROOT / 'backend/node_modules'
    if nm_src.exists():
        (tree / 'backend/node_modules').symlink_to(nm_src, target_is_directory=True)
    return tree


def run_suite(tree: Path, env: dict[str, str], label: str, out_dir: Path) -> dict:
    report = out_dir / f'{label}-jest.json'
    cmd = [
        'npx', 'jest', '--runInBand', '--no-cache',
        '--testPathIgnorePatterns=/node_modules/',
        '--runTestsByPath', *SUITES,
        '--json', f'--outputFile={report}',
    ]
    proc = subprocess.run(cmd, cwd=tree / 'backend', env=env, capture_output=True, text=True, timeout=360)
    data = json.loads(report.read_text()) if report.exists() else {}
    failed, passed = [], []
    assertion_failures = []
    for suite in data.get('testResults', []):
        for a in suite.get('assertionResults', []):
            name = a.get('title')
            if a.get('status') == 'failed':
                failed.append(name)
                msgs = '\n'.join(a.get('failureMessages', []))
                if not NOT_AN_ASSERTION.search(msgs):
                    assertion_failures.append(name)
            elif a.get('status') == 'passed':
                passed.append(name)
    return {
        'label': label,
        'returncode': proc.returncode,
        'numPassedTests': data.get('numPassedTests', 0),
        'numFailedTests': data.get('numFailedTests', 0),
        'failed': failed,
        'passed': passed,
        'assertionFailures': assertion_failures,
        'stderrHead': proc.stderr[:800],
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--describe', action='store_true')
    ap.add_argument('--output-dir', default='')
    args = ap.parse_args()

    for name, rel, target, _, expected in CONTROLS:
        text = (ROOT / rel).read_text()
        c = text.count(target)
        if c != 1:
            raise RuntimeError(f'{name} ({rel}): expected 1 anchor match, got {c}')
        if args.describe:
            print(f'anchor OK: {name} -> {rel} expects {sorted(expected)}')
    if args.describe:
        return 0

    raw_db = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    disposable(raw_db)
    out_dir = Path(args.output_dir or tempfile.mkdtemp(prefix='cc4-mut-'))
    out_dir.mkdir(parents=True, exist_ok=True)
    before_fp = fingerprints()

    env = dict(os.environ)
    env['RELAYHALL_TEST_DB_URL'] = raw_db

    with tempfile.TemporaryDirectory(prefix='cc4-mut-work-') as tmp:
        work = Path(tmp)
        baseline_tree = make_copy(work / 'baseline')
        baseline = run_suite(baseline_tree, env, 'baseline', out_dir)
        if baseline['returncode'] != 0 or baseline['numFailedTests'] != 0 or baseline['numPassedTests'] == 0:
            print(json.dumps({'baseline': baseline}, indent=2))
            return 1

        results = []
        for idx, (name, rel, target, repl, expected) in enumerate(CONTROLS):
            c_tree = make_copy(work / f'c-{idx}-{name}')
            f = c_tree / rel
            f.write_text(f.read_text().replace(target, repl, 1))
            res = run_suite(c_tree, env, name, out_dir)
            ok = (
                res['returncode'] != 0
                and set(res['failed']) == expected
                and set(res['assertionFailures']) == expected
            )
            results.append({'control': name, 'ok': ok, 'expected': sorted(expected), **res})
            print(f'{name}: ok={ok} failed={res["failed"]} expected={sorted(expected)}')

    after_fp = fingerprints()
    clean = before_fp == after_fp
    summary = {'cleanSource': clean, 'baseline': baseline, 'controls': results}
    (out_dir / 'summary.json').write_text(json.dumps(summary, indent=2))
    if not clean or not all(r['ok'] for r in results):
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
