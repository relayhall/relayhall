#!/usr/bin/env python3
"""Mutation drill for the repository map's core half (repository map design,
slice RM-1).

Each control below edits ONE literal anchor in a disposable copy of the tree and
runs the two suites of the slice, the live one against a REAL disposable
PostgreSQL through the production routers:

  backend/src/__tests__/knowledgeRepositoriesLive.test.ts  (records, attach, change requests, concealment, exporter, migration)
  backend/src/__tests__/knowledgeRepositories.test.ts      (the exporter section, the shared fixture, shapes, scopes)

The controls withdraw one guard each: the two-authority direct attach; the
credential ceiling in the service and in the store; the lock in the service and
in the store; the decider arm; the self-decision lift of an unregister; the
read concealment; the exporter's per-record validation, byte budget, grant
budget and grantee filter; the declaration step-up; erase only for an
unregistered record; the ceiling re-check at decide; the attach-request audit
row; and migration 178's target vocabulary. The store controls bite because the
live suite re-applies the migration FILE inside a rolled-back probe.

CodeMap v2, slice RM-1b (owner ruling E961(b), design v2 section 6.3) adds the
eight core mutants: the empty-ceiling registration, the URL prefix boundary,
the release-glob allowlist, the unattached-Project 197 leak, a Steward of one
Group self-approving another, the usableBy gate of discovery, the step-up of
Rebuild now, and a predecessor target dropped from migration 202. Review round
1 adds the CodeMap read's map-reader gate (record authority reads no map), the
Project half of registration standing, the legacy-identity Owner refusal in the
service and in migration 202, and the administrator-only granular sync state.
W142 (owner ruling E995, N4 narrow) adds four: a Steward of one attached
Group detaching, filing a detach of, deciding a detach of, or lifting
self-decision of another Group's attachment (the direct door, the filing, the
decider arm, and the self-decision lift).

Verdicts as in the other drills: RED (exactly the declared tests failed, each at
an expect()), MISS, INCONCLUSIVE (exit status 3). The source tree is never
edited: its bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/knowledge-repository-mutations.py --output-dir /tmp/knowledge-repository-drill
  python3 scripts/knowledge-repository-mutations.py --describe   # checks every anchor, no database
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
LIVE = 'src/__tests__/knowledgeRepositoriesLive.test.ts'
UNIT = 'src/__tests__/knowledgeRepositories.test.ts'
SUITES = [LIVE, UNIT]
SERVICE = 'backend/src/services/KnowledgeRepositoryService.ts'
TARGETS = 'backend/src/services/KnowledgeRepositoryChangeTargets.ts'
EXPORT = 'backend/src/services/KnowledgeRepositoryExport.ts'
CHANGES = 'backend/src/services/ChangeRequestService.ts'
MIGRATION = 'backend/src/migrations/178_knowledge_repositories.sql'
# CodeMap v2 RM-1b (owner ruling E961(b)): the core control-plane addendum.
MIGRATION_202 = 'backend/src/migrations/202_codemap_cq2_cq3_contract.sql'
SCOPEMAP = 'backend/src/utils/scopeMap.ts'

LD = '(D) forge declarations: an administrator login session with a step-up only (design section 3.3) '
LA = '(A) attach: two authorities and the ceiling (design section 3.4) '
LA6 = '(A6) the decider arm: a visible decider who lacks the missing authority is refused (design section 3.4) '
LI = '(I) immutability (design section 3.5) '
LC = '(C) concealment and readers (design sections 3.2 N6 and 4.1) '
LU = '(U) unregister and erase (design sections 9.1-9.2) '
LX = "(X) the exporter's repository section over stored rows (design section 4.3) "
LM = '(M) migration 178 '
LA7 = '(A7) the requester is credited with its own authority only (design section 3.4, section 5.2 rule 3) '
UZ = '(Z) the scope object and the change targets (ruling R10) '
UX = '(X) the repository section of the lifecycle snapshot (design section 4.3) '
LR = '(R) the record: register on a declared host (design sections 3.1-3.3) '
LCM = '(CM) CodeMap v2 RM-1b: binding, ceilings, branch policy, 197 parity, discovery, rebuild (design v2 sections 2.4, 3.1, 4.1-4.3) '
UCM = '(CM) CodeMap v2 RM-1b: the pure halves '

# Each control: (name, file, anchor, replacement, declared failing tests as (describe prefix, test id)).
CONTROLS = [
    # CodeMap v2 RM-1b: CM-M5's Steward of Group A holds the record authority only, so its direct attach of B bites too.
    ('a direct attach needs only one of the two authorities', SERVICE,
     '      if (!record_ || !target_) {\n', '      if (!record_ && !target_) {\n',
     [(LA, 'A1:'), (LCM, 'CM-M5:')]),
    ('the service does not check the credential audience ceiling', SERVICE,
     '      if (binding.credential && !ceilingAdmits(binding.credential, target)) {\n',
     "      if (binding.credential && !ceilingAdmits(binding.credential, target) && binding.credential.name === '') {\n",
     [(LA, 'A2:'), (LA, 'A5:')]),
    # CodeMap v2 RM-1b: CM-M1 probes the store backstop of an empty-ceiling credential too.
    ('the store does not check the credential audience ceiling', MIGRATION,
     "    IF NOT ((NEW.target_type = 'group' AND NEW.target_id = ANY(credential_row.audience_ceiling_groups))\n",
     "    IF false AND NOT ((NEW.target_type = 'group' AND NEW.target_id = ANY(credential_row.audience_ceiling_groups))\n",
     [(LA, 'A2:'), (LCM, 'CM-M1:')]),
    ('the store lets url, branch and credential_ref change once attached', MIGRATION,
     '  IF (NEW.url IS DISTINCT FROM OLD.url OR NEW.branch IS DISTINCT FROM OLD.branch\n',
     '  IF false AND (NEW.url IS DISTINCT FROM OLD.url OR NEW.branch IS DISTINCT FROM OLD.branch\n',
     [(LI, 'I1:')]),
    ('the service does not read the lock before an update', SERVICE,
     '        if (await this.isLocked(client, row.id)) {\n',
     '        if (false && await this.isLocked(client, row.id)) {\n',
     [(LA, 'A3:'), (LI, 'I1:')]),
    ('the decider arm admits every decider who can see the request', TARGETS,
     '  if ((needRecord && !mine.record) || (needTarget && !mine.target) || (!mine.record && !mine.target)) {\n',
     '  if ((needRecord && !mine.record && false) || (needTarget && !mine.target && false) || (!mine.record && !mine.target && false)) {\n',
     [(LA6, 'A6:'), (LA7, 'A7:'), (LA7, 'A8:')]),
    ('the requester is credited with its Account role', TARGETS,
     '  const has = await requesterAuthorities(q, approval, record, target);\n',
     '  const has = await authoritiesOf(q, await accountFacts(q, await chainRoot(q, String(approval.requester_principal_id))), record, target);\n'
     '  void requesterAuthorities;\n',
     [(LA7, 'A7:')]),
    ('a decider holding only the target authority decides a target-only request', TARGETS,
     '  if ((needRecord && !mine.record) || (needTarget && !mine.target) || (!mine.record && !mine.target)) {\n',
     '  if ((needRecord && !mine.record && record.id.length === 0) || (needTarget && !mine.target) || (!mine.record && !mine.target)) {\n',
     [(LA7, 'A7:'), (LA7, 'A8:')]),
    ('an expired compartment read grant still reads the map', SERVICE,
     "              AND (kg.expires_at IS NULL OR kg.expires_at > now())\n",
     "              AND (kg.expires_at IS NULL OR kg.expires_at > now() OR true)\n",
     [(LC, 'C3:')]),
    ('the read rule of the scope map is a prefix again', SCOPEMAP,
     "  { pattern: /^\\/knowledge-repositories(\\/forge-(hosts|credentials)|\\/[^/]+)?$/, methods: ['GET'], scope: 'knowledge-repositories:read' },\n",
     "  { pattern: /^\\/knowledge-repositories(\\/|$)/, methods: ['GET'], scope: 'knowledge-repositories:read' },\n",
     [(UZ, 'Z1:')]),
    # CodeMap v2 RM-1b: the lift reads the record authority (owner, registrant, Steward of an attached Group, 197 admin/manager).
    ('the registrant is never lifted from deciding its own unregister', TARGETS,
     '  if (targetType === REPOSITORY_UNREGISTER_TARGET) return accountHoldsRecordAuthority(q, decider.id, record);\n',
     '  if (targetType === REPOSITORY_UNREGISTER_TARGET) return false;\n',
     [(LU, 'U2:')]),
    # W142 (owner ruling E995): a detach's record authority has no Steward-of-an-attached-Group arm, so a Steward's
    # detach of its own Group's attachment rests on the target authority alone again: C1's and CM-D1's GOWNER,
    # CM-D3's and CM-D4's REGISTRANT (G_REG's Steward), beside C2's Project owner.
    ('the target authority cannot detach a map it does not read', SERVICE,
     '      const viaTarget = target ? await holdsTargetAuthority(client, actor, target) : false;\n',
     "      const viaTarget = target ? (await holdsTargetAuthority(client, actor, target)) && target.id === '' : false;\n",
     [(LC, 'C1:'), (LC, 'C2:'), (LCM, 'CM-D1:'), (LCM, 'CM-D3:'), (LCM, 'CM-D4:'), (LCM, 'CM-D6:')]),
    ('a record whose map the caller cannot read is disclosed', SERVICE,
     '    if (!readable?.ok) throw repositoryNotFound();\n',
     '    if (false && !readable?.ok) throw repositoryNotFound();\n',
     # W142: CM-D5's outsider and 197 user would meet a named 403 instead of the unknown id's 404.
     [(LA, 'A4:'), (LC, 'C1:'), (LC, 'C2:'), (LC, 'C3:'), (LCM, 'CM-M4:'), (LCM, 'CM-M7:'), (LCM, 'CM-D5:')]),
    # CodeMap v2 RM-1b: CM4's row without the binding (a database before 202) is omitted by this check.
    ('the exporter ships an element it did not validate', EXPORT,
     '    if (validateRepositoryElement(element) !== null) {\n',
     '    if (false && validateRepositoryElement(element) !== null) {\n',
     [(UX, 'X2:'), (LX, 'X1:'), (UCM, 'CM4:')]),
    ('the exporter ignores its byte budget', EXPORT,
     '    if (bytes + elementBytes > byteBudget) {\n',
     '    if (false && bytes + elementBytes > byteBudget) {\n',
     [(UX, 'X5:'), (UX, 'X6:')]),
    ('the exporter ignores its grant budget', EXPORT,
     '    if (grantCount + element.grants.length > grantCap) {\n',
     '    if (false && grantCount + element.grants.length > grantCap) {\n',
     [(UX, 'X4:')]),
    ('the exporter ships a Group that is not relevant', EXPORT,
     "        if (exported.groupIds.has(target.id)) add('group', target.id);\n",
     "        add('group', target.id);\n",
     [(UX, 'X3:')]),
    ('a credential reference is changed without a step-up', SERVICE,
     "        action: KNOWLEDGE_REPOSITORY_STEP_UP.credentialChange, targetId: before.id,\n      });\n",
     "        action: KNOWLEDGE_REPOSITORY_STEP_UP.credentialChange, targetId: before.id,\n      }).catch(() => ({ tokenId: 'none', method: 'none' }));\n",
     [(LD, 'D2:'), (LA, 'A5:')]),
    ('erase is filed for a record that is not unregistered', TARGETS,
     "  if (record.state !== 'unregistered') {\n    throw refuse(409, 'REPOSITORY_NOT_UNREGISTERED',",
     "  if (false && record.state !== 'unregistered') {\n    throw refuse(409, 'REPOSITORY_NOT_UNREGISTERED',",
     [(LU, 'U1:'), (LU, 'U3:')]),
    ('the ceiling is not re-checked at decide', TARGETS,
     '  const problem = await knowledgeRepositoryService.attachProblem(q, record, target);\n  return problem ?',
     '  const problem = null as { message: string; code: string } | null;\n  return problem ?',
     [(LA, 'A5:')]),
    ('a filed attach request writes no audit row of its own', CHANGES,
     '        await auditAttachRequest(client, { approvalId, targetId: filing.targetId, requested: filing.requested, actor });\n',
     '        void auditAttachRequest;\n',
     [(LA, 'A3:')]),
    ('migration 178 admits a target type no slice builds', MIGRATION,
     "    'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase'));\n",
     "    'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',\n"
     "    'knowledge.repository_refresh'));\n",
     [(LM, 'M2:'), (LM, 'M3:')]),
    # ── CodeMap design v2 section 6.3, the core mutants of slice RM-1b (owner ruling E961(b)) ──
    ("an empty '{}' audience ceiling admits every Group at registration (the v1 'when non-empty' reading)", SERVICE,
     "      if (binding.credential && !ceilingAdmits(binding.credential, { type: 'group', id: groupId })) {\n",
     "      if (binding.credential && binding.credential.audience_ceiling_groups.length > 0 && !ceilingAdmits(binding.credential, { type: 'group', id: groupId })) {\n",
     [(LCM, 'CM-M1:')]),
    ('a credential URL prefix matches as a bare string prefix (https://forge/org admits https://forge/org-evil)', SERVICE,
     "    return next === '' || next === '/' || next === ':';\n",
     '    return next.length >= 0;\n',
     [(LCM, 'CM-M2:'), (UCM, 'CM1:')]),
    ('a release glob outside the closed allowlist is admitted (release/../feature/*, users/*)', SERVICE,
     '    if (!releaseGlobAdmitted(glob)) {\n',
     '    if (false && !releaseGlobAdmitted(glob)) {\n',
     [(LCM, 'CM-M3:'), (UCM, 'CM2:')]),
    ("a record's own project_id reads the map (an unattached Project leaks through 197)", SERVICE,
     "      OR (ra.target_type = 'project' AND (${projectReadersCondition(accountParam, 'ra.target_id', 'r.service_id')}))))`;\n",
     "      OR (ra.target_type = 'project' AND (${projectReadersCondition(accountParam, 'ra.target_id', 'r.service_id')}))\n"
     "      OR (r.project_id IS NOT NULL AND (${projectReadersCondition(accountParam, 'r.project_id', 'r.service_id')}))))`;\n",
     # W142: CM-D5's 197 user on project_id would read the record and meet a named 403 instead of the unknown id's 404.
     [(LCM, 'CM-M4:'), (LCM, 'CM-M4b:'), (LCM, 'CM-D5:')]),
    ('a live owner row in any Group is the authority over every Group (a Steward of A self-approves attaching B)', SERVICE,
     '      `SELECT EXISTS (SELECT 1 FROM (${live}) live_row WHERE live_row.group_id = $2::uuid) AS owner\n',
     '      `SELECT EXISTS (SELECT 1 FROM (${live}) live_row WHERE live_row.group_id IS NOT NULL OR $2::uuid IS NULL) AS owner\n',
     # W142: every CM-D fixture asserts that GOWNER holds no authority over G_REG.
     [(LCM, 'CM-M5:'), (LR, 'R1:'), (LCM, 'CM-D1:'), (LCM, 'CM-D2:'), (LCM, 'CM-D3:'), (LCM, 'CM-D4:'), (LCM, 'CM-D5:'), (LCM, 'CM-D6:'), (LCM, 'CM-D7:')]),
    ("an org connector's discovery is not gated by usableBy", SERVICE,
     '    if (!administrator && !usable) {\n',
     '    if (false && !administrator && !usable) {\n',
     [(LCM, 'CM-M6:')]),
    ('Rebuild now spends no step-up (a token replayed inside another CLI hand-off is admitted)', SERVICE,
     "      const stepUp = await stepUpService.consume(client, {\n"
     "        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,\n"
     "        action: KNOWLEDGE_REPOSITORY_STEP_UP.rebuild, targetId: record.id,\n      });\n",
     "      const stepUp = { tokenId: 'none', method: 'none' };\n",
     [(LCM, 'CM-M7:')]),
    # CodeMap v2 RM-1b, review round 1 (B1 and N2).
    ('the CodeMap read admits a record authority that is not a map reader (a 197 manager or admin on project_id, a named Owner)', SERVICE,
     '    if (!reader?.ok) throw repositoryNotFound();\n',
     '    if (false && !reader?.ok) throw repositoryNotFound();\n',
     [(LCM, 'CM-M4b:')]),
    ('registration standing judges the Groups only, not the Project', SERVICE,
     "    if (!(await accountHoldsTargetAuthority(q, actor.accountId, { type: 'project', id: binding.projectId }))) {\n",
     "    if (false && !(await accountHoldsTargetAuthority(q, actor.accountId, { type: 'project', id: binding.projectId }))) {\n",
     [(LCM, 'CM-S2:')]),
    ('the service admits a legacy-identity Owner', SERVICE,
     "`SELECT 1 FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active' AND parent_principal_id IS NULL AND NOT legacy_identity`,\n",
     "`SELECT 1 FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active' AND parent_principal_id IS NULL`,\n",
     [(LCM, 'CM-S3:')]),
    ('the store (migration 202) admits a legacy-identity Owner', MIGRATION_202,
     '                    AND p.parent_principal_id IS NULL AND NOT p.legacy_identity) THEN\n',
     '                    AND p.parent_principal_id IS NULL) THEN\n',
     [(LCM, 'CM-S4:')]),
    ('every record authority sees the granular sync error codes, not only administrators', SERVICE,
     '      full: await recordAuthorityOf(pool, actor, row), administrator: isRepositoryAdministrator(actor), sync,\n',
     '      full: await recordAuthorityOf(pool, actor, row), administrator: isRepositoryAdministrator(actor) || await recordAuthorityOf(pool, actor, row), sync,\n',
     [(LCM, 'CM-S1:')]),
    ('migration 202 drops a predecessor target from approvals_target_type_check', MIGRATION_202,
     "    'gateway.venue_bind', 'identity.platform_link_revoke',\n    'knowledge.repository_rebuild'\n",
     "    'gateway.venue_bind',\n    'knowledge.repository_rebuild'\n",
     [(LM, 'M2:'), (LCM, 'CM-M8:'), (UCM, 'CM9:')]),
    # W142 (owner ruling E995, N4 narrow): a Steward of an attached Group detaches only that Group's own attachment.
    # Each control puts the full record authority (its Steward-of-any-attached-Group arm) back at one detach site.
    ("a Steward of any attached Group detaches another Group's or Project's attachment (direct door)", SERVICE,
     '      if (!viaTarget && !(await detachRecordAuthorityOf(client, actor, record))) {\n',
     '      if (!viaTarget && !(await recordAuthorityOf(client, actor, record))) {\n',
     [(LCM, 'CM-D1:'), (LCM, 'CM-D6:')]),
    ("a Steward of any attached Group files a detach of another Group's or Project's attachment (filing)", TARGETS,
     "    const holderViaRecord = ctx.tier !== 'user' || await detachRecordAuthorityOf(q, actorObj, record);\n",
     "    const holderViaRecord = ctx.tier !== 'user' || await accountHoldsRecordAuthority(q, ctx.accountId, record)"
     " || await detachRecordAuthorityOf(q, actorObj, record);\n",
     [(LCM, 'CM-D2:'), (LCM, 'CM-D6:')]),
    ("a Steward of any attached Group decides a detach of another Group's or Project's attachment (decider arm)", TARGETS,
     '    const mineDetach = await detachAuthoritiesOf(q, decider, record, target);\n',
     '    const mineDetach = await authoritiesOf(q, decider, record, target);\n',
     [(LCM, 'CM-D3:'), (LCM, 'CM-D6:')]),
    ("a Steward of any attached Group lifts its own self-decision of another Group's detach (self-decision lift)", TARGETS,
     '  if (targetType === REPOSITORY_DETACH_TARGET) {\n    const d = await detachAuthoritiesOf(q, decider, record, target);\n',
     '  if (targetType === REPOSITORY_DETACH_TARGET) {\n    const d = await authoritiesOf(q, decider, record, target);\n',
     [(LCM, 'CM-D7:')]),
]

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')
NOT_MEASURED = (
    ('a hook or test outlived its budget', r'Exceeded timeout|Test timed out|Hook timed out'),
    ('the source did not compile', r'TS\d{4}'),
    ('a syntax error', r'SyntaxError'),
    ('the suite did not load', r'Test suite failed to run'),
    ('the database was unreachable', r'ECONNREFUSED'),
)
SUITE_RUN_TIMEOUT_SECONDS = 1200
INCONCLUSIVE_EXIT = 3


def once(text, anchor, replacement):
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def fingerprints(tree):
    found = {}
    for path in tree.rglob('*'):
        relative = path.relative_to(tree)
        if path.is_file() and not any(part in IGNORED for part in relative.parts) and not path.name.endswith('.log'):
            found[str(relative)] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def require_disposable_database():
    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search('test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable local test database')


def run_suites(copy, out, label):
    report = out / f'{label}.json'
    timed_out = False
    with (out / f'{label}.log').open('w') as log:
        try:
            code = subprocess.run(
                ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
                 '--runTestsByPath', *SUITES, '--json', f'--outputFile={report}'],
                cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=SUITE_RUN_TIMEOUT_SECONDS).returncode
        except subprocess.TimeoutExpired:
            code, timed_out = None, True
    result = json.loads(report.read_text()) if report.exists() else {}
    backend = os.path.realpath(copy / 'backend')
    tests = [dict(a, fullName=a['fullName'].strip(), suite=os.path.relpath(os.path.realpath(f.get('name', '')), backend))
             for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = re.sub(r'\x1b\[[0-9;]*m', '', ' '.join(str(f.get('message', '')) for f in result.get('testResults', [])))
    return code, tests, suite_messages, timed_out


def at_assertion(test):
    return 'expect(' in re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(test.get('failureMessages', [])))


def verdict(code, tests, names, must_fail, suite_messages, timed_out):
    failing = [t for t in tests if t['status'] == 'failed']
    messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(m for t in failing for m in t.get('failureMessages', [])))
    if timed_out:
        return 'INCONCLUSIVE', f'the runner exceeded {SUITE_RUN_TIMEOUT_SECONDS} s'
    if not tests:
        return 'INCONCLUSIVE', 'no structured assertions: the suites wrote no JSON'
    if {t['fullName'] for t in tests} != names:
        return 'INCONCLUSIVE', 'the suites did not run the tests the baseline ran'
    for reason, pattern in NOT_MEASURED:
        if re.search(pattern, messages + suite_messages):
            return 'INCONCLUSIVE', reason
    thrown = [t for t in failing if not at_assertion(t)]
    if thrown:
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion'
    failed = {t['fullName'] for t in failing}
    if code != 0 and failed == must_fail:
        return 'RED', 'exactly the declared tests failed, each at an assertion'
    if not failed:
        return 'MISS', 'no test failed'
    return 'MISS', f'{len(failed & must_fail)} of {len(must_fail)} declared and {len(failed - must_fail)} undeclared tests failed'


def inconclusive(what, reason):
    print(f'INCONCLUSIVE {what}: {reason}', flush=True)
    raise SystemExit(INCONCLUSIVE_EXIT)


def resolve(declared, names):
    out = set()
    for prefix, ident in declared:
        hits = [n for n in names if n.startswith(prefix + ident)]
        if len(hits) != 1:
            raise SystemExit(f'declared test {prefix + ident!r} matched {len(hits)} tests')
        out.add(hits[0])
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for name, path, anchor, replacement, _ in CONTROLS:
        once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    if len({tuple(sorted(c[4])) for c in CONTROLS}) != len(CONTROLS):
        raise SystemExit('two controls declare the same set of tests')
    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'mustFail': [p + i for p, i in c[4]]} for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    if not (ROOT / 'backend' / 'node_modules').is_dir():
        raise SystemExit('backend/node_modules is missing: run npm ci in backend/ first')
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='knowledge-repository-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline')
        state, reason = verdict(code, tests, {t['fullName'] for t in tests}, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if {t['suite'] for t in tests} != set(SUITES):
            raise SystemExit('the baseline did not run exactly the two suites')
        names = {t['fullName'] for t in tests}
        for index, (name, path, anchor, replacement, declared) in enumerate(CONTROLS, start=1):
            must_fail = resolve(declared, names)
            target = copy / path
            original = target.read_text(encoding='utf-8')
            target.write_text(once(original, anchor, replacement), encoding='utf-8')
            try:
                code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
            finally:
                target.write_text(original, encoding='utf-8')
            restored = hashlib.sha256(target.read_bytes()).hexdigest() == hashlib.sha256(original.encode('utf-8')).hexdigest()
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'file': path, 'mustFail': sorted(must_fail), 'failed': sorted(failed),
                             'red': state == 'RED', 'verdict': state, 'reason': reason, 'restored': restored})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if state == 'RED' else state} {name} -> {len(failed)} failed ({reason})", flush=True)
            if not restored:
                raise SystemExit(f'the mutated file was not restored after control {index}')
            if state == 'INCONCLUSIVE':
                inconclusive(f'control {index} ({name})', reason)
            if state != 'RED':
                for title in sorted(failed ^ must_fail):
                    print(f"   {'undeclared' if title in failed else 'missing'}: {title}", flush=True)
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == fingerprints(ROOT), 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
