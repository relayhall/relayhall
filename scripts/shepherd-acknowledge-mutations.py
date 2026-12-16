#!/usr/bin/env python3
"""SD-A1 mutation kill harness (§8 named mutants for Task Shepherd Acknowledge)."""
import argparse
import hashlib
import os
import pathlib
from drill_copy import disposable_checkout
import subprocess
import sys

REPO = pathlib.Path(__file__).resolve().parents[1]
BACKEND = REPO / 'backend'
CLI = REPO / 'cli'

MUTANTS = [
    {
        'id': 'M1-drop-work-check',
        'file': 'backend/src/services/TaskManagerDB.ts',
        'old': """        await shepherdAcknowledgeService.enforceInTransaction(client, current, effectiveAckActor, {
          act: ackAct,
          category: ackCategory,
          allowArchived: isRestoreMove,
          verdictEligible: completionAttempt,
          deferFeedEvents: deferredShepherdFeedEvents,
        });""",
        'new': """        /* MUTANT M1: drop work enforcement in updateTask */""",
        'suite': 'live',
    },
    {
        'id': 'M2-drop-claim-check',
        'file': 'backend/src/services/TaskManagerDB.ts',
        'old': """        if (claimedRow && previousOwner !== principalId) {
          await shepherdAcknowledgeService.enforceInTransaction(client, locked, actor, {
            act: 'claim',
            category: 'claim',
            assignedConnectorPrincipalId: locked.assigned_principal ?? null,
          });
        }""",
        'new': """        /* MUTANT M2: drop claim enforcement */""",
        'suite': 'live',
    },
    {
        'id': 'M3-drop-shepherd-act-check',
        'file': 'backend/src/services/TaskManagerDB.ts',
        'old': """      await shepherdAcknowledgeService.enforceInTransaction(client, row, actor, {
        act: 'rearm',
        category: 'shepherd_act',
      });""",
        'new': """      /* MUTANT M3: drop shepherd_act (rearm) enforcement */""",
        'suite': 'live',
    },
    {
        'id': 'M4-drop-blueprint-setup-check',
        'file': 'backend/src/services/BlueprintSetupService.ts',
        'old': """      await shepherdAcknowledgeService.enforceBatchInTransaction(client, tasks as any, setupActor, {
        act: 'blueprint_setup',
        category: 'shepherd_act',
        checkOnly: true,
      });""",
        'new': """      /* MUTANT M4: drop blueprint_setup enforcement */""",
        'suite': 'live',
    },
    {
        'id': 'M5-cli-yes-bypasses',
        'file': 'cli/relayhall',
        'old': """    if (
        _GLOBAL_ACKNOWLEDGE_SHEPHERD
        and method in ("POST", "PATCH", "PUT", "DELETE")""",
        'new': """    if (
        (_GLOBAL_ACKNOWLEDGE_SHEPHERD or _GLOBAL_YES)
        and method in ("POST", "PATCH", "PUT", "DELETE")""",
        'suite': 'cli',
    },
    {
        'id': 'M6-omit-override-record',
        'file': 'backend/src/services/ShepherdAcknowledgeService.ts',
        'old': '    await writeOverrideRecord(client, task, actor, options);\n    return { triggered: true };',
        'new': '    /* MUTANT M6: omit override record */\n    return { triggered: true };',
        'suite': 'live',
    },
    {
        'id': 'M7-shepherd-only-flag-accepted',
        'file': 'backend/src/services/ShepherdAcknowledgeService.ts',
        'old': '    const descriptor = buildShepherdDescriptor(task, principal, actor);\n\n    const isSession = isLoginSessionKind(actor.authMethod);\n    const acknowledged = actor.acknowledgeShepherd === true && !isShepherdOnlyCaller(actor);',
        'new': '    const descriptor = buildShepherdDescriptor(task, principal, actor);\n\n    const isSession = isLoginSessionKind(actor.authMethod);\n    const acknowledged = actor.acknowledgeShepherd === true;',
        'suite': 'live',
    },
    {
        'id': 'M8-leak-kind-without-principals-read',
        'file': 'backend/src/services/ShepherdAcknowledgeService.ts',
        'old': "    ...(canReadKind && principal?.kind ? { kind: principal.kind } : {}),",
        'new': "    ...(principal?.kind ? { kind: principal.kind } : {}),",
        'suite': 'live',
    },
    {
        'id': 'M9-drop-handle-without-principals-read',
        'file': 'backend/src/services/ShepherdAcknowledgeService.ts',
        'old': "  const handle = principal?.handle || 'unknown';",
        'new': "  const handle = (scopesSatisfy(actorScopes(actor), 'principals:read') && principal?.handle) ? principal.handle : 'unknown';",
        'suite': 'live',
    },
    {
        'id': 'M10-expose-shepherd-handle-on-task',
        'file': 'backend/src/services/TaskManagerDB.ts',
        'old': "      shepherdPrincipalId: row.shepherd_principal_id ?? null,",
        'new': "      shepherdPrincipalId: row.shepherd_principal_id ?? null,\n      shepherdHandle: 'leaked-handle',",
        'suite': 'live',
    },
    {
        'id': 'M11-batch-no-prewrite-409',
        'file': 'backend/src/routes/tasksBatch.ts',
        'old': """    await shepherdAcknowledgeService.enforceBatchInTransaction(checkClient, snapRes.rows, actor, {
      act: shepherdShaped ? 'shepherd_patch' : 'batch',
      category: shepherdShaped ? 'shepherd_act' : 'work',
      checkOnly: true,
    });""",
        'new': """    /* MUTANT M11: skip batch pre-write 409 check */""",
        'suite': 'live',
    },
]


def check_anchors():
    for m in MUTANTS:
        target = REPO / m['file']
        if not target.exists():
            raise SystemExit(f"Missing target file {m['file']} for {m['id']}")
        text = target.read_text(encoding='utf-8')
        count = text.count(m['old'])
        if count != 1:
            raise SystemExit(f"Anchor mismatch in {m['file']} for {m['id']}: count={count}")


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_suite(work_root: pathlib.Path, suite: str, env: dict) -> subprocess.CompletedProcess:
    if suite == 'cli':
        return subprocess.run(
            ['python3', '-m', 'pytest', '-q', 'test_task_shepherd_ack.py'],
            cwd=str(work_root / 'cli'),
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
    return subprocess.run(
        ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/', '--runTestsByPath', 'src/__tests__/taskShepherdAckCensus.test.ts', 'src/__tests__/shepherdAcknowledgeLive.test.ts'],
        cwd=str(work_root / 'backend'),
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
    )


def main():
    parser = argparse.ArgumentParser(description='SD-A1 shepherded-Task acknowledge mutation kill drill')
    parser.add_argument('--describe', action='store_true', help='Verify every anchor without modifying files or needing DB')
    args = parser.parse_args()

    check_anchors()
    if args.describe:
        for m in MUTANTS:
            print(f"{m['id']}: {m['file']} ({m['suite']})")
        print(f"All {len(MUTANTS)} anchors verified.")
        return

    env = os.environ.copy()
    if not env.get('RELAYHALL_TEST_DB_URL'):
        raise SystemExit('RELAYHALL_TEST_DB_URL must be set for live mutation runs (or use --describe)')

    watched = sorted({REPO / m['file'] for m in MUTANTS})
    before_hashes = {p: sha256(p) for p in watched}

    with disposable_checkout(REPO, include_cli=True) as work:
        killed = 0
        for m in MUTANTS:
            target = work / m['file']
            orig = target.read_text(encoding='utf-8')
            try:
                target.write_text(orig.replace(m['old'], m['new'], 1), encoding='utf-8')
                proc = run_suite(work, m['suite'], env)
                if proc.returncode != 0:
                    killed += 1
                    print(f"[KILLED] {m['id']} (rc={proc.returncode})")
                else:
                    print(f"[SURVIVED] {m['id']} (rc=0)")
            finally:
                target.write_text(orig, encoding='utf-8')

    after_hashes = {p: sha256(p) for p in watched}
    if before_hashes != after_hashes:
        raise SystemExit('ERROR: source tree hash changed after cleanup!')

    print(f"Summary: {killed}/{len(MUTANTS)} mutants killed; source hashes verified clean.")
    sys.exit(0 if killed == len(MUTANTS) else 1)


if __name__ == '__main__':
    main()
