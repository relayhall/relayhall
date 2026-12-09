#!/usr/bin/env python3
"""Mutation drill for CC-2 consent acts (card 82ac79c4).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the live suite (src/__tests__/contentConsentActsLive.test.ts) against a REAL
disposable PostgreSQL through the production Express router, services, and MCP
transport, and requires the suite to go red at EXACTLY the predeclared set of
tests by assertion (never compile failure, suite load error, or timeout).

The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/content-consent-acts-mutations.py --output-dir /tmp/cc2-mut
  python3 scripts/content-consent-acts-mutations.py --describe   # checks every anchor, no database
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
SUITES = ['src/__tests__/contentConsentActsLive.test.ts']
CONSENT_SVC = 'backend/src/services/TaskContentConsentService.ts'
CR_SVC = 'backend/src/services/ChangeRequestService.ts'
SOURCES = [CONSENT_SVC, CR_SVC]

T_EXPLICIT = (
    'CC-2 explicit consent acts (naming, on_approval, confirm) check fingerprints, '
    'refuse stale with 409 CONTENT_CHANGED_SINCE_VIEW, and confirm partial or all differing fields'
)
T_Q12C_UNCONFIRMED = (
    'CC-2 Q12c confirms owner-chain Connector/Agent namings; inherited defaults, CRs, '
    'and out-of-chain Agents start unconfirmed'
)
T_Q5C_PAIRWISE = (
    'CC-2 Q5c pairwise B1 matrix: owner, main Connector, and run Agent edit confirms '
    'ONLY edited field when previously confirmed, never unconfirmed fields'
)
T_STANDING = (
    'CC-2 standing & concealment: owning human session and non-person admin session confirm; '
    '404 concealment outside chain; non-person admin cannot confirm human Connector without root'
)

CONTROLS = [
    (
        'edit-confirms-another-field',
        CONSENT_SVC,
        """      let rowChanged = false;
      for (const fieldKey of uniqueFields) {
        const stored = nextMap[fieldKey];
        const beforeSha = input.beforeSnapshot.fields[fieldKey].sha256;
        const wasConfirmedBeforeEdit = Boolean(
          stored
          && typeof stored.sha256 === 'string'
          && stored.sha256 === beforeSha
          && !stored.keptTextCleared,
        );
        if (!wasConfirmedBeforeEdit) continue;""",
        """      let rowChanged = false;
      for (const fieldKey of SEALED_FIELD_KEYS) {
        const stored = nextMap[fieldKey];
        const beforeSha = input.beforeSnapshot.fields[fieldKey].sha256;
        const wasConfirmedBeforeEdit = Boolean(
          stored
          && typeof stored.sha256 === 'string'
          && stored.sha256 === beforeSha
          && !stored.keptTextCleared,
        );
        if (false && !wasConfirmedBeforeEdit) continue;""",
        {T_Q5C_PAIRWISE},
    ),
    (
        'confirm-without-fingerprints',
        CONSENT_SVC,
        '      validateConsentDigestsAgainstSnapshot(input.consentDigests, snapshot, [...requiredUnion]);',
        '      void input.consentDigests; // mutant: bypass fingerprint validation on confirm',
        {T_EXPLICIT},
    ),
    (
        'approval-without-fingerprints',
        CR_SVC,
        """    if (
      targetType === 'task.connector_selection'
      && String(approved.targetType ?? '') === 'task'
      && (!decideBeforeSid || !decideApprovedSid || decideBeforeSid !== decideApprovedSid)
    ) {""",
        """    if (
      false
      && targetType === 'task.connector_selection'
      && String(approved.targetType ?? '') === 'task'
      && (!decideBeforeSid || !decideApprovedSid || decideBeforeSid !== decideApprovedSid)
    ) {""",
        {T_EXPLICIT},
    ),
    (
        'out-of-chain-agent-confirmed',
        CONSENT_SVC,
        '    if (inChain && input.actorPrincipalId) {',
        '    if ((inChain || true) && input.actorPrincipalId) {',
        {T_Q12C_UNCONFIRMED},
    ),
    (
        'admin-confirms-human-connector',
        CONSENT_SVC,
        "        if (entry.connectorRoot && entry.connectorRoot.kind === 'human') {",
        "        if (entry.connectorRoot && entry.connectorRoot.kind === ('__mut__' as unknown as typeof entry.connectorRoot.kind)) {",
        {T_STANDING},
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
    ci_db = os.environ.get('CI') == 'true' and parsed.hostname == 'postgres' and name == 'relayhall_ci'
    if parsed.scheme not in ('postgres', 'postgresql') or (
        not ci_db
        and (parsed.hostname not in ('127.0.0.1', 'localhost', '::1') or 'test' not in name.lower())
    ):
        raise RuntimeError(f'refusing non-disposable RELAYHALL_TEST_DB_URL {raw!r}')


def check_anchors(tree: Path) -> None:
    seen = set()
    for name, rel, old, new, _expected in CONTROLS:
        if old == new:
            raise RuntimeError(f'control {name!r} is a no-op')
        if (rel, old) in seen:
            raise RuntimeError(f'duplicate anchor in {rel}: {old!r}')
        seen.add((rel, old))
        hits = (tree / rel).read_text(encoding='utf-8').count(old)
        if hits != 1:
            raise RuntimeError(f'anchor for {name!r} in {rel} matched {hits} times (expected 1)')


def fingerprint() -> dict:
    files = set(SOURCES) | {f'backend/{s}' for s in SUITES}
    return {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in sorted(files)
        if (ROOT / rel).is_file()
    }


def run_suites(copy: Path, out: Path, label: str, env: dict) -> dict:
    report = out / f'{label}.json'
    cmd = [
        'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
        '--runTestsByPath', *SUITES,
        f'--cacheDirectory={out / "jest-cache"}',
        '--json', f'--outputFile={report}',
    ]
    with (out / f'{label}.log').open('w', encoding='utf-8') as log:
        subprocess.run(cmd, cwd=copy / 'backend', env=env, stdout=log, stderr=subprocess.STDOUT, check=False)
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict) -> dict:
    if data.get('numRuntimeErrorTestSuites', 0) or not data.get('numTotalTests'):
        messages = ' '.join(r.get('message', '') for r in data.get('testResults', []))[:400]
        raise RuntimeError(f'a suite did not run: {messages}')
    found = {}
    for result in data.get('testResults', []):
        for case in result.get('assertionResults', []):
            if case['title'] in found:
                raise RuntimeError(f'duplicate test title {case["title"]!r}')
            found[case['title']] = (case['status'], ' '.join(case.get('failureMessages') or []))
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir')
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()
    check_anchors(ROOT)
    if args.describe:
        for name, rel, _old, _new, expected in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(expected)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    disposable(raw)
    created_tmp = False
    if args.output_dir:
        out = Path(args.output_dir).resolve()
        out.mkdir(mode=0o700, parents=True, exist_ok=True)
    else:
        out = Path(tempfile.mkdtemp(prefix='cc2-mut-'))
        created_tmp = True

    before = fingerprint()
    copy = out / 'private-copy'
    if copy.exists():
        shutil.rmtree(copy)
    copy.mkdir()

    try:
        tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
        for rel in filter(None, tracked):
            source = ROOT / rel
            if source.is_file():
                (copy / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, copy / rel)
        for rel in SOURCES + ['backend/' + s for s in SUITES]:
            if (ROOT / rel).is_file():
                (copy / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / rel, copy / rel)
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        check_anchors(copy)

        env = {k: v for k, v in os.environ.items() if not k.startswith(('DB_', 'PG')) and k != 'DATABASE_URL'}
        env.update(RELAYHALL_TEST_DB_URL=raw, NODE_ENV='test')

        baseline = outcomes(run_suites(copy, out, 'baseline', env))
        all_tests = set(baseline)
        red = sorted(t for t, (status, _m) in baseline.items() if status != 'passed')
        if red:
            raise RuntimeError(f'baseline is not green: {red}')

        receipts = []
        for index, (name, rel, old, new, expected) in enumerate(CONTROLS, start=1):
            path = copy / rel
            original = path.read_bytes()
            path.write_bytes(path.read_text(encoding='utf-8').replace(old, new, 1).encode('utf-8'))
            try:
                found = outcomes(run_suites(copy, out, f'control-{index:02d}', env))
            finally:
                path.write_bytes(original)
            failed = {t for t, (status, _m) in found.items() if status == 'failed'}
            passed = {t for t, (status, _m) in found.items() if status == 'passed'}
            bad = [t for t in failed if NOT_AN_ASSERTION.search(found[t][1])]
            exact = failed == expected and passed == all_tests - expected and not bad
            receipts.append({
                'control': name, 'file': rel,
                'expected': sorted(expected), 'failed': sorted(failed),
                'notAnAssertion': sorted(bad), 'exact': exact,
            })
            print(('KILLED EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact:
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, bad {sorted(bad)}')

        (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
        after = fingerprint()
        if before != after:
            raise RuntimeError('working tree changed during mutation drill')
        print(f'ALL {len(CONTROLS)}/{len(CONTROLS)} CONTROLS KILLED EXACTLY; workspace hashes clean')
        return 0
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        if created_tmp:
            shutil.rmtree(out, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
