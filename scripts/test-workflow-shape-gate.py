#!/usr/bin/env python3
"""The control for `check-workflow-shape.py`.

A gate that has never been shown to go red is a gate nobody has measured. This
feeds the checker one malformed workflow PER RULE — including the EXACT welded
step that made card 50e74c1d's branch schedule no CI run at all, and the
no-trigger/null-`run` probe review `a4a748d5` used to demonstrate a false green
— and requires a failure for each, then requires the real repository to pass.

EVERY RULE HAS AT LEAST ONE CASE, and that much is asserted rather than
assumed: every case names the rule it is for, and the run fails unless every
declared rule is named by some case. Round 2's reading of an earlier version
was that `HEADERLESS` and `BOTH_RUN_AND_USES` are opposite violations of the
SAME action-cardinality rule while parse rule 1 had no case at all — true, and
the reason the mapping is data rather than a docstring claim.

WHAT THAT ASSERTION DOES NOT PROVE, said plainly because round 3 found the
earlier wording overstated it (`5b4b197c`, MINOR): the tags are SELF-DECLARED,
several rules carry more than one case, and nothing here binds a tag to the
checker branch that actually emitted the red. What IS measured per case is
real and is the part worth trusting: the checker exits non-zero, and its
stderr contains the phrase that rule's branch is written to produce. So this
control proves each listed defect is caught and each rule has been thought
about; it does not prove a one-to-one mapping, and no longer claims one.

The no-trigger case is the one that would have been easiest to get wrong in the
harmless direction: YAML 1.1 resolves a bare `on:` to the boolean `True`, so a
checker that looks up the STRING 'on' reddens every valid workflow in the
repository. `real_repository_passes` and `well_formed_workflow_passes` are what
stop that from being written, which is why they are assertions and not comments.
"""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile

CHECKER = 'scripts/check-workflow-shape.py'
# Rule 12 (E1169) reads the verdict script's step reader, so every sandbox
# carries it too - unless a case removes it on purpose (see `sandbox_tree`).
VERDICT = 'scripts/ci-step-verdict.py'
# Rule 13 (ci-full 9439): the multi-command wrapper; sandboxes carry it unless a case removes it.
RUN_ALL = 'scripts/ci-run-all.py'

VALID = """name: CI
on:
  push:
    branches: ['**']
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Do the thing
        run: echo hello
"""

# The real defect, reproduced verbatim in shape: the conflict fell between a
# step's header and its body, so one step lost its `run` and the next gained a
# second one.
WELDED = """name: CI
on:
  push:
    branches: ['**']
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Report link authorization
      - name: Telemetry projection authorization
        run: npm run test:report-link
        run: npm run test:telemetry-projection
"""

BOTH_RUN_AND_USES = """name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Two things at once
        uses: actions/checkout@v4
        run: echo hello
"""

UNKNOWN_KEY = """name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Typo
        run: echo hello
        wtih:
          value: 1
"""

NO_STEPS = """name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps: []
"""

HEADERLESS = """name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: A header whose body went missing
      - name: The next step
        run: echo hello
"""

# The review's own probe, verbatim in shape: no `on:` at all, and a `run:` key
# whose value is null. The checker exited 0 on this, and a workflow of this
# shape is scheduled by nothing and would execute nothing if it were.
NO_TRIGGER_NULL_RUN = """name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: A step that runs nothing
        run:
"""

# The two halves of that probe, separately, so a checker that regained one rule
# and lost the other cannot pass on the strength of the case that bundles them.
NO_TRIGGER = """name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

EMPTY_TRIGGER = """name: CI
on:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

# Review round 3's probe, verbatim in shape. `1` is TRUTHY and is not an event,
# and the first version of the trigger rule — which asked only whether the
# value was truthy — passed it.
NUMERIC_TRIGGER = """name: CI
on: 1
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

# The same hole in its other two spellings, so a rule that regained the scalar
# case and kept the container cases open cannot pass on the strength of one.
NONEVENT_LIST_TRIGGER = """name: CI
on: [1, true]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

EMPTY_LIST_TRIGGER = """name: CI
on: []
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

NULL_RUN = """name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: A step that runs nothing
        run:
"""

# Parse rule 1 had no case of its own: an unterminated flow sequence is a file
# the loader refuses outright, which is a file the runner refuses outright.
MALFORMED = """name: CI
on: [push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

# `on:` in its scalar spelling, which YAML resolves to the boolean key just as
# the mapping spelling does. A second WELL-FORMED shape, so the trigger rule is
# measured for false REDS as well as false greens.
VALID_SCALAR_TRIGGER = """name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do the thing
        run: echo hello
"""

# label, content, expected phrases, RULE. The rule tag is asserted below: the
# six rules must be covered exactly once each, so "each case reddens a
# different rule" is measured rather than claimed.
CASES = [
    # The duplicate-key rule fires FIRST and aborts the parse, which is the
    # right order: a file the loader refuses is a file the runner refuses. So
    # this case is expected to redden on that rule alone, and `HEADERLESS`
    # below exercises the one-action rule on its own.
    ('welded step (the 50e74c1d defect)', WELDED, ['duplicate key'], 'duplicate-keys'),
    ('a file the loader cannot parse', MALFORMED, ['does not parse'], 'parses'),
    ('no `on:` trigger at all', NO_TRIGGER, ['names no event'], 'trigger'),
    ('an `on:` key with nothing under it', EMPTY_TRIGGER, ['names no event'], 'trigger'),
    # Round 3's MAJOR, and its two siblings. Truthy is not an event.
    ('a TRUTHY non-event trigger (`on: 1`)', NUMERIC_TRIGGER, ['names no event'], 'trigger'),
    ('a trigger list of non-events', NONEVENT_LIST_TRIGGER, ['are not event names'], 'trigger'),
    ('an empty trigger list', EMPTY_LIST_TRIGGER, ['empty list'], 'trigger'),
    ('a header whose body went missing', HEADERLESS, ['EXACTLY ONE'], 'one-action'),
    ('run and uses together', BOTH_RUN_AND_USES, ['EXACTLY ONE'], 'one-action'),
    ('a `run:` with a null value', NULL_RUN, ['NON-EMPTY STRING'], 'action-value'),
    # The review's probe, whole. It must redden on BOTH rules at once, which is
    # a different assertion from the two above: it is the shape that was
    # measured passing, so it is the shape carried here verbatim.
    ('the review probe: no trigger AND a null run', NO_TRIGGER_NULL_RUN,
     ['names no event', 'NON-EMPTY STRING'], 'review-probe'),
    ('unknown step key', UNKNOWN_KEY, ['unknown step key'], 'known-keys'),
    ('a job with no steps', NO_STEPS, ['has no steps'], 'steps-present'),
]

# Every rule the checker's docstring claims. `review-probe` is deliberately not
# a rule of its own: it is required to redden two of them together. A rule with
# no case is a rule nobody has measured, so the run fails rather than reporting
# a smaller number of passes.
RULES = {'parses', 'duplicate-keys', 'trigger', 'steps-present', 'one-action',
         'action-value', 'known-keys', 'forge-parity', 'gate-census', 'full-tier-unconditional',
         'frontend-shards', 'drill-tier-cadence', 'gate-continuation', 'multi-command-runs-all'}


def run_checker(cwd: pathlib.Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, CHECKER], cwd=cwd, capture_output=True, text=True)


def repository_root() -> pathlib.Path:
    return pathlib.Path(subprocess.run(
        ['git', 'rev-parse', '--show-toplevel'],
        capture_output=True, text=True, check=True).stdout.strip())


def sandbox_with(root: pathlib.Path, sandbox: pathlib.Path, content: str) -> subprocess.CompletedProcess:
    """One throwaway repository carrying `content` as BOTH CI copies."""
    subprocess.run(['git', 'init', '--quiet', str(sandbox)], check=True)
    for directory in ('.github/workflows', '.gitea/workflows'):
        target = sandbox / directory
        target.mkdir(parents=True)
        # BOTH copies carry the same file, so a failure is about the shape
        # rather than about the two files differing.
        (target / 'ci.yml').write_text(content, encoding='utf-8')
    (sandbox / 'scripts').mkdir()
    for script in (CHECKER, VERDICT):
        (sandbox / script).write_text(
            (root / script).read_text(encoding='utf-8'), encoding='utf-8')
    return run_checker(sandbox)


def mutated(text: str, old: str, new: str) -> str:
    """`text` with one edit, refusing to return it unchanged: a mutation that
    matched nothing would leave a correct workflow and make its case pass for
    the wrong reason."""
    if old not in text:
        raise SystemExit(f'the mutation target {old!r} is not in the template; fix the control')
    return text.replace(old, new, 1)


# ---------------------------------------------------------------------------
# Rules 7-9 (card 5de6ed89) cannot be expressed as ONE workflow file: they are
# about the relationship BETWEEN the two forges' copies, between the census and
# the tiers, and about a second file. Each case below is a whole throwaway tree.

CENSUS = 'scripts/ci-gate-steps.txt'

MINIMAL = """name: CI
on:
  push:
    branches: ['**']
jobs:
  only:
    runs-on: ubuntu-latest
    steps:
      - id: setup_checkout
        uses: actions/checkout@v4
      - id: gate_first
        name: A gate
        if: ${{ !cancelled() && steps.setup_checkout.outcome == 'success' }}
        run: 'true'
      - id: verdict
        name: Name every red or skipped step
        if: ${{ !cancelled() }}
        working-directory: .
        env:
          STEPS_JSON: ${{ toJSON(steps) }}
        run: python3 scripts/ci-step-verdict.py --workflow ci.yml --job only
"""

# Rule 12 (E1169): a full- or drill-tier job is setup steps, then gate steps
# under the one canonical condition, then the verdict step.
GATE_IF = "${{ !cancelled() && steps.setup_checkout.outcome == 'success' && steps.setup_schema.outcome == 'success' }}"


def tier_job(tier: str, job: str, gate: str) -> str:
    return f"""  {job}:
    runs-on: ubuntu-latest
    steps:
      - id: setup_checkout
        uses: actions/checkout@v4
      - id: setup_schema
        name: Bring up the database
        run: 'true'
      - id: gate_first
        name: {gate}
        if: {GATE_IF}
        run: 'true'
      - id: gate_second
        name: A second gate of {job}
        if: {GATE_IF}
        run: 'true'
      - id: verdict
        name: Name every red or skipped step
        if: ${{{{ !cancelled() }}}}
        working-directory: .
        env:
          STEPS_JSON: ${{{{ toJSON(steps) }}}}
        run: python3 scripts/ci-step-verdict.py --workflow {tier} --job {job}
"""


FULL_TIER_CLEAN = """name: CI (full)
on:
  workflow_dispatch:
jobs:
""" + tier_job('ci-full.yml', 'heavy', 'A heavy gate')

FULL_TIER_CONDITIONAL = FULL_TIER_CLEAN.replace(
    '        name: A heavy gate\n        if: ' + GATE_IF + '\n',
    "        name: A heavy gate\n        if: ${{ github.ref == 'refs/heads/main' }}\n")
assert FULL_TIER_CONDITIONAL != FULL_TIER_CLEAN

# E1230: the drill tier (rule 9 holds for it; rule 11 pins its triggers).
MINIMAL_DRILL_AWARE = MINIMAL.replace("branches: ['**']", "branches: ['**', '!ci-drills/**']")

DRILL_TIER_CLEAN = """name: CI (drills)
on:
  schedule:
    - cron: '30 20 * * *'
  workflow_dispatch:
  push:
    branches:
      - 'ci-drills/**'
jobs:
""" + tier_job('ci-drills.yml', 'drills', 'A drill gate')


def three_tier(drill: str = DRILL_TIER_CLEAN, ci: str = MINIMAL_DRILL_AWARE,
               full: str = FULL_TIER_CLEAN) -> dict:
    return {
        '.github/workflows/ci.yml': ci,
        '.gitea/workflows/ci.yml': ci,
        '.github/workflows/ci-full.yml': full,
        '.gitea/workflows/ci-full.yml': full,
        '.github/workflows/ci-drills.yml': drill,
        '.gitea/workflows/ci-drills.yml': drill,
        CENSUS: '# census\nA gate\nA heavy gate\nA drill gate\n',
    }


# label, files (path -> content), phrases required in stderr, rule
TREE_CASES = [
    ('a CONDITION inside the drill tier',
     three_tier(mutated(DRILL_TIER_CLEAN, '        name: A drill gate\n        if: ' + GATE_IF,
                        "        name: A drill gate\n        if: ${{ github.event_name == 'schedule' }}")),
     ['ci-drills.yml', 'carries `if:'], 'full-tier-unconditional'),
    ('a condition on a whole drill-tier JOB',
     three_tier(mutated(DRILL_TIER_CLEAN, '  drills:\n    runs-on:',
                        "  drills:\n    if: ${{ github.event_name == 'schedule' }}\n    runs-on:")),
     ['ci-drills.yml', "job 'drills' carries `if:"], 'full-tier-unconditional'),
    ('the drill tier without its nightly schedule',
     three_tier(DRILL_TIER_CLEAN.replace("  schedule:\n    - cron: '30 20 * * *'\n", '')),
     ['DRILL CADENCE'], 'drill-tier-cadence'),
    ('the drill tier also firing on every push',
     three_tier(DRILL_TIER_CLEAN.replace("      - 'ci-drills/**'", "      - '**'")),
     ['DRILL CADENCE', 'push must be exactly'], 'drill-tier-cadence'),
    ('the fast tier also firing on a drill ref',
     three_tier(ci=MINIMAL),
     ['DRILL CADENCE', '!ci-drills/**'], 'drill-tier-cadence'),
    ('a drill gate in BOTH the full and the drill tier',
     {**three_tier(), CENSUS: '# census\nA gate\nA heavy gate\n',
      '.github/workflows/ci-drills.yml': DRILL_TIER_CLEAN.replace('A drill gate', 'A heavy gate'),
      '.gitea/workflows/ci-drills.yml': DRILL_TIER_CLEAN.replace('A drill gate', 'A heavy gate')},
     ['GATE DUPLICATED', 'A heavy gate'], 'gate-census'),
    ('the two forges DIFFER',
     {'.github/workflows/ci.yml': MINIMAL,
      '.gitea/workflows/ci.yml': MINIMAL.replace("run: 'true'", "run: 'false'")},
     ['copies DIFFER'], 'forge-parity'),
    ('a workflow on ONE forge only',
     {'.github/workflows/ci.yml': MINIMAL},
     ['MISSING from'], 'forge-parity'),
    ('a censused gate in NEITHER tier',
     {'.github/workflows/ci.yml': MINIMAL,
      '.gitea/workflows/ci.yml': MINIMAL,
      '.github/workflows/ci-full.yml': FULL_TIER_CLEAN,
      '.gitea/workflows/ci-full.yml': FULL_TIER_CLEAN,
      CENSUS: '# census\nA gate\nA heavy gate\nA gate that was deleted\n'},
     ['GATE LOST', 'A gate that was deleted'], 'gate-census'),
    ('a censused gate in BOTH tiers',
     {'.github/workflows/ci.yml': MINIMAL,
      '.gitea/workflows/ci.yml': MINIMAL,
      '.github/workflows/ci-full.yml': FULL_TIER_CLEAN.replace('A heavy gate', 'A gate'),
      '.gitea/workflows/ci-full.yml': FULL_TIER_CLEAN.replace('A heavy gate', 'A gate'),
      CENSUS: '# census\nA gate\n'},
     ['GATE DUPLICATED'], 'gate-census'),
    ('the full tier deleted while the census still names its gates',
     {'.github/workflows/ci.yml': MINIMAL,
      '.gitea/workflows/ci.yml': MINIMAL,
      CENSUS: '# census\nA gate\nA heavy gate\n'},
     ['ci-full.yml is missing'], 'gate-census'),
    ('a CONDITION inside the full tier',
     {'.github/workflows/ci.yml': MINIMAL,
      '.gitea/workflows/ci.yml': MINIMAL,
      '.github/workflows/ci-full.yml': FULL_TIER_CONDITIONAL,
      '.gitea/workflows/ci-full.yml': FULL_TIER_CONDITIONAL,
      CENSUS: '# census\nA gate\nA heavy gate\n'},
     ['carries `if:', 'will be skipped'], 'full-tier-unconditional'),
    ('an EMPTY census, which would assert nothing',
     {'.github/workflows/ci.yml': MINIMAL,
      '.gitea/workflows/ci.yml': MINIMAL,
      CENSUS: '# nothing but a comment\n'},
     ['names no gate'], 'gate-census'),
]

# ---------------------------------------------------------------------------
# Rule 10 (E473): the Frontend unit tests are sharded, and the workflow must name
# exactly the shards the plan declares. One correct fast-tier workflow, and one
# mutant per way the split can quietly lose a slice of the tests.

SHARD_PLAN = 'scripts/frontend-test-shards.json'
SHARD_PLAN_CONTENT = '{"schema": "frontend-test-shards/1", "shards": 3, "defaultSeconds": 1, "weights": {}}\n'

SHARDED_CI = """name: CI
on:
  push:
    branches: ['**']
jobs:
  changes:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
  frontend:
    name: Frontend build and tests
    needs: changes
    if: ${{ needs.changes.outputs.frontend == 'true' }}
    runs-on: ubuntu-latest
    steps:
      - run: npx tsc --noEmit
      - name: Prove the frontend unit-test shards cover the whole file set
        run: python3 ../scripts/frontend-test-shard.py check
      - run: npm run test:unit:tz
  frontend-unit:
    name: Frontend unit tests (shard ${{ matrix.shard }} of 3)
    needs: changes
    if: ${{ needs.changes.outputs.frontend == 'true' }}
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@v4
      - name: Frontend unit tests (one shard of the file set)
        run: python3 ../scripts/frontend-test-shard.py run --shard ${{ matrix.shard }}/3
"""


def sharded_tree(ci: str, plan: str = SHARD_PLAN_CONTENT) -> dict:
    return {'.github/workflows/ci.yml': ci, '.gitea/workflows/ci.yml': ci, SHARD_PLAN: plan}


SHARD_CASES = [
    ('a shard missing from the matrix',
     sharded_tree(mutated(SHARDED_CI, 'shard: [1, 2, 3]', 'shard: [1, 2]')),
     ['matrix `shard` is [1, 2]', 'never runs'], 'frontend-shards'),
    ('a shard added to the matrix that the plan does not declare',
     sharded_tree(mutated(SHARDED_CI, 'shard: [1, 2, 3]', 'shard: [1, 2, 3, 4]')),
     ['matrix `shard` is [1, 2, 3, 4]'], 'frontend-shards'),
    ('the plan declares more shards than the matrix names',
     sharded_tree(SHARDED_CI, SHARD_PLAN_CONTENT.replace('"shards": 3', '"shards": 4')),
     ['declares 4 shards'], 'frontend-shards'),
    ('an exclude that drops a shard behind the declared list',
     sharded_tree(mutated(SHARDED_CI, 'shard: [1, 2, 3]', 'shard: [1, 2, 3]\n        exclude:\n          - shard: 3')),
     ['`include` and `exclude`'], 'frontend-shards'),
    ('fail-fast left on, so one red shard hides the others',
     sharded_tree(mutated(SHARDED_CI, 'fail-fast: false', 'fail-fast: true')),
     ['fail-fast: false'], 'frontend-shards'),
    ('the shards skipped on a different condition than the job they belong to',
     sharded_tree(mutated(SHARDED_CI, "    if: ${{ needs.changes.outputs.frontend == 'true' }}\n    runs-on: ubuntu-latest\n    strategy:",
                          "    if: ${{ needs.changes.outputs.cli == 'true' }}\n    runs-on: ubuntu-latest\n    strategy:")),
     ['skipped together'], 'frontend-shards'),
    ('the shard step cut for a different count than the plan',
     sharded_tree(mutated(SHARDED_CI, '--shard ${{ matrix.shard }}/3', '--shard ${{ matrix.shard }}/2')),
     ['exactly one shard step'], 'frontend-shards'),
    ('the shard job without its shard step',
     sharded_tree(mutated(SHARDED_CI,
                          '      - name: Frontend unit tests (one shard of the file set)\n'
                          '        run: python3 ../scripts/frontend-test-shard.py run --shard ${{ matrix.shard }}/3\n',
                          '      - run: echo no tests\n')),
     ['exactly one shard step'], 'frontend-shards'),
    ('the serial unit-test step left in the frontend job',
     sharded_tree(mutated(SHARDED_CI, '      - run: npm run test:unit:tz\n',
                          '      - run: npm run test:unit\n      - run: npm run test:unit:tz\n')),
     ['still runs `npm run test:unit` serially'], 'frontend-shards'),
    ('the coverage proof removed from the frontend job',
     sharded_tree(mutated(SHARDED_CI,
                          '      - name: Prove the frontend unit-test shards cover the whole file set\n'
                          '        run: python3 ../scripts/frontend-test-shard.py check\n', '')),
     ['exactly once', 'the coverage proof'], 'frontend-shards'),
    ('the shards waiting on a different job than the frontend job does',
     sharded_tree(mutated(SHARDED_CI,
                          "    needs: changes\n    if: ${{ needs.changes.outputs.frontend == 'true' }}\n    runs-on: ubuntu-latest\n    strategy:",
                          "    needs: [changes, frontend]\n    if: ${{ needs.changes.outputs.frontend == 'true' }}\n    runs-on: ubuntu-latest\n    strategy:")),
     ['skipped together', '`needs`'], 'frontend-shards'),
    ('the shard job named for a different count than the plan',
     sharded_tree(mutated(SHARDED_CI, 'name: Frontend unit tests (shard ${{ matrix.shard }} of 3)',
                          'name: Frontend unit tests (shard ${{ matrix.shard }} of 4)')),
     ['is named', 'expected'], 'frontend-shards'),
    ('the plan file declares one shard, which is not a split',
     sharded_tree(SHARDED_CI, SHARD_PLAN_CONTENT.replace('"shards": 3', '"shards": 1')),
     ['it must be an integer of at least 2'], 'frontend-shards'),
    ('the frontend job deleted outright',
     sharded_tree(mutated(SHARDED_CI, '  frontend:\n    name: Frontend build and tests\n', '  frontend-other:\n    name: Something else\n')),
     ["job 'frontend' is missing"], 'frontend-shards'),
    ('continue-on-error on the shard job, so a red shard leaves the run green',
     sharded_tree(mutated(SHARDED_CI,
                          "    runs-on: ubuntu-latest\n    strategy:",
                          "    runs-on: ubuntu-latest\n    continue-on-error: true\n    strategy:")),
     ["job 'frontend-unit' sets `continue-on-error`", 'no longer gate anything'], 'frontend-shards'),
    ('continue-on-error on the shard step, so a red shard leaves the run green',
     sharded_tree(mutated(SHARDED_CI,
                          "        run: python3 ../scripts/frontend-test-shard.py run --shard ${{ matrix.shard }}/3\n",
                          "        run: python3 ../scripts/frontend-test-shard.py run --shard ${{ matrix.shard }}/3\n"
                          "        continue-on-error: true\n")),
     ["step 'Frontend unit tests (one shard of the file set)' sets `continue-on-error`"], 'frontend-shards'),
    ('the shard job deleted outright',
     sharded_tree(SHARDED_CI.split('  frontend-unit:')[0]),
     ["job 'frontend-unit' is missing"], 'frontend-shards'),
]
TREE_CASES += SHARD_CASES

# ---------------------------------------------------------------------------
# Rule 12 (E1169): a red gate step does not hide the gates after it and still
# fails its job; a red setup step stops the job. One mutant per clause.

HEAVY_IF = '        name: A heavy gate\n        if: ' + GATE_IF + '\n'
VERDICT_BLOCK = (
    '      - id: verdict\n'
    '        name: Name every red or skipped step\n'
    '        if: ${{ !cancelled() }}\n'
    '        working-directory: .\n'
    '        env:\n'
    '          STEPS_JSON: ${{ toJSON(steps) }}\n'
    '        run: python3 scripts/ci-step-verdict.py --workflow ci-full.yml --job heavy\n')


def full_mutant(old: str, new: str) -> dict:
    return three_tier(full=mutated(FULL_TIER_CLEAN, old, new))


CONTINUATION_CASES = [
    ('a gate without its condition, so the first red gate stops the job (run 9418)',
     full_mutant(HEAVY_IF, '        name: A heavy gate\n'),
     ['GATE CONTINUATION', 'A heavy gate', 'it must be exactly'], 'gate-continuation'),
    ('a gate condition missing one setup outcome, so it runs on a broken setup',
     full_mutant(HEAVY_IF, HEAVY_IF.replace(" && steps.setup_schema.outcome == 'success'", '')),
     ['GATE CONTINUATION', 'runs on a broken setup'], 'gate-continuation'),
    ('always() in place of !cancelled(), so gates run on after a cancel',
     full_mutant(HEAVY_IF, HEAVY_IF.replace('!cancelled()', 'always()')),
     ['GATE CONTINUATION', 'it must be exactly'], 'gate-continuation'),
    ('a bare continue-on-error on a gate, which concludes the job green',
     full_mutant(HEAVY_IF, HEAVY_IF + '        continue-on-error: true\n'),
     ['GATE CONTINUATION', 'GREEN JOB'], 'gate-continuation'),
    ('continue-on-error on the whole job',
     full_mutant('  heavy:\n    runs-on: ubuntu-latest\n',
                 '  heavy:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n'),
     ['GATE CONTINUATION', 'GREEN JOB'], 'gate-continuation'),
    ('a setup step that can be skipped',
     full_mutant('        name: Bring up the database\n',
                 '        name: Bring up the database\n        if: ${{ always() }}\n'),
     ['GATE CONTINUATION', 'must never be skipped'], 'gate-continuation'),
    ('a setup step after the first gate',
     full_mutant(VERDICT_BLOCK, "      - id: setup_late\n        run: 'true'\n" + VERDICT_BLOCK),
     ['GATE CONTINUATION', 'one last `verdict`'], 'gate-continuation'),
    ('no verdict step, so nobody names the red steps',
     full_mutant(VERDICT_BLOCK, ''),
     ['GATE CONTINUATION', 'one last `verdict`'], 'gate-continuation'),
    ('a gate after the verdict step',
     full_mutant(VERDICT_BLOCK, VERDICT_BLOCK + "      - id: gate_late\n        name: Late\n        if: " + GATE_IF
                 + "\n        run: 'true'\n"),
     ['GATE CONTINUATION', 'one last `verdict`'], 'gate-continuation'),
    ('a step without an id, whose outcome no condition or verdict can read',
     full_mutant('      - id: setup_checkout\n        uses: actions/checkout@v4\n',
                 '      - uses: actions/checkout@v4\n'),
     ['GATE CONTINUATION', 'every step needs an `id`'], 'gate-continuation'),
    ('a verdict that names another job',
     full_mutant('--job heavy\n', '--job other\n'),
     ['GATE CONTINUATION', 'the verdict step is'], 'gate-continuation'),
    ('a verdict that runs on after a cancel',
     full_mutant("        if: ${{ !cancelled() }}\n", "        if: ${{ always() }}\n"),
     ['GATE CONTINUATION', 'the verdict step is'], 'gate-continuation'),
    ('a step name the verdict reader would misread',
     full_mutant('        name: A second gate of heavy\n', '        name: >-\n          A second gate of heavy\n'),
     ['GATE CONTINUATION', 'reads its steps as'], 'gate-continuation'),
    ('the verdict script deleted',
     {**three_tier(), VERDICT: None},
     ['GATE CONTINUATION', 'is missing'], 'gate-continuation'),
    ('a drill-tier gate without its condition',
     three_tier(mutated(DRILL_TIER_CLEAN, '        name: A drill gate\n        if: ' + GATE_IF + '\n',
                        '        name: A drill gate\n')),
     ['GATE CONTINUATION', 'ci-drills.yml', 'A drill gate'], 'gate-continuation'),
]
TREE_CASES += CONTINUATION_CASES

# ---------------------------------------------------------------------------
# Rule 13 (ci-full 9439): a gate step with several test commands runs them all.
HEAVY_RUN = '        name: A heavy gate\n        if: ' + GATE_IF + "\n        run: 'true'\n"
WRAPPED_RUN = ('        name: A heavy gate\n        if: ' + GATE_IF + '\n        run: |\n'
               "          python3 ../scripts/ci-run-all.py \\\n"
               "            'npm run test:first' \\\n"
               "            'npm run test:second'\n")
MULTI_COMMAND_CASES = [
    ('two bare test commands in one gate step, so the first red one hides the second (ci-full 9439)',
     full_mutant(HEAVY_RUN, '        name: A heavy gate\n        if: ' + GATE_IF
                 + '\n        run: |\n          npm run test:first\n          npm run test:second\n'),
     ['MULTI-COMMAND GATE', 'A heavy gate', 'STOPS AT FIRST'], 'multi-command-runs-all'),
    ('two test commands chained with && on one line',
     full_mutant(HEAVY_RUN, '        name: A heavy gate\n        if: ' + GATE_IF
                 + '\n        run: npx jest a.test.ts && python3 ../scripts/drill-mutations.py\n'),
     ['MULTI-COMMAND GATE', 'STOPS AT FIRST'], 'multi-command-runs-all'),
    ('a drill-tier gate with two bare drill commands after a setup line',
     three_tier(mutated(DRILL_TIER_CLEAN,
                        '        name: A drill gate\n        if: ' + GATE_IF + "\n        run: 'true'\n",
                        '        name: A drill gate\n        if: ' + GATE_IF + '\n        run: |\n'
                        '          proof_dir="$(mktemp -d)"\n'
                        '          python3 ../scripts/x-mutations.py --output-dir "$proof_dir/a"\n'
                        '          python3 ../scripts/x-mutations.py --suite b --output-dir "$proof_dir/b"\n')),
     ['MULTI-COMMAND GATE', 'ci-drills.yml', 'A drill gate'], 'multi-command-runs-all'),
    ('the wrapper called while the tree lacks it',
     {**full_mutant(HEAVY_RUN, WRAPPED_RUN), RUN_ALL: None},
     ['MULTI-COMMAND GATE', 'is missing'], 'multi-command-runs-all'),
]


def heavy_run(body: str) -> dict:
    """The heavy gate with `body` (one shell line per list item) as its literal block `run:`."""
    block = ''.join(f'          {line}\n' for line in body.split('\n'))
    return full_mutant(HEAVY_RUN, '        name: A heavy gate\n        if: ' + GATE_IF + '\n        run: |\n' + block)


WRAPPER_CALL = "python3 ../scripts/ci-run-all.py 'npm run test:first' 'npm run test:second'"
# V-99 C1: each form a test command can take in a step body, twice, so the step stops at first.
# label, body, the counterpart body (the same form once) that must pass.
TEST_COMMAND_FORMS = [
    ('npm test', 'npm test\nnpm test -- --second', None),
    ('./script', './run-a.sh\n./run-b.sh', './run-a.sh'),
    ('bash script', 'bash ../scripts/a.sh\nbash ../scripts/b.sh', 'bash ../scripts/a.sh'),
    ('python -m pytest', 'python -m pytest -q a\npython3 -m pytest -q b', 'python -m pytest -q a'),
    ('plain node file', 'node ../scripts/a.mjs\nnode ../scripts/b.mjs', 'node ../scripts/a.mjs'),
    ('if/then block', 'if npm run test:first; then\n  npm run test:second\nfi', 'if ./run-a.sh; then echo ok; fi'),
    ('time prefix', 'time npm run test:first\ntime npm run test:second', 'time ./run-a.sh'),
    ('quoted env prefix', 'FOO="a b" npm run test:first\nBAR=\'c d\' npx jest b', 'FOO="a b" python -m pytest -q a'),
    ('for loop', 'for s in first second; do\n  npm run test:$s\ndone', None),
    ('one-line for loop', 'for s in first second; do npm run test:$s; done', None),
    ('pipe stage', 'npm run test:first | tee a.log\nnpm run test:second', './run-a.sh | tee a.log'),
]
for form, body, _counterpart in TEST_COMMAND_FORMS:
    MULTI_COMMAND_CASES.append((f'two test commands as {form}', heavy_run(body),
                                ['MULTI-COMMAND GATE', 'STOPS AT FIRST'], 'multi-command-runs-all'))
MULTI_COMMAND_CASES += [
    ('the wrapper, then a bare test command after it (a red wrapper stops the step before it)',
     heavy_run(WRAPPER_CALL + '\nnpm run test:third'),
     ['MULTI-COMMAND GATE', 'ALSO runs'], 'multi-command-runs-all'),
    ('a bare test command, then the wrapper',
     heavy_run('npm run test:zero\n' + WRAPPER_CALL),
     ['MULTI-COMMAND GATE', 'ALSO runs'], 'multi-command-runs-all'),
    ('the wrapper and a bare test command on one line',
     heavy_run(WRAPPER_CALL + ' && ./more-tests.sh'),
     ['MULTI-COMMAND GATE', 'ALSO runs'], 'multi-command-runs-all'),
    ('a single bare npm test gate without ci-run-all.py (V-99 uniform zero-test check)',
     heavy_run('npm test'),
     ['UNWRAPPED JEST/NODE_TEST GATE'], 'multi-command-runs-all'),
    ('a single bare npm run test:* gate without ci-run-all.py (V-99 uniform zero-test check)',
     heavy_run('npm run test:first'),
     ['UNWRAPPED JEST/NODE_TEST GATE'], 'multi-command-runs-all'),
    ('a single bare npx jest gate without ci-run-all.py',
     heavy_run('npx jest src/foo.test.ts'),
     ['UNWRAPPED JEST/NODE_TEST GATE'], 'multi-command-runs-all'),
    ('a single bare node --test gate without ci-run-all.py',
     heavy_run('node --test scripts/foo.test.mjs'),
     ['UNWRAPPED JEST/NODE_TEST GATE'], 'multi-command-runs-all'),
    ('a fast-tier gate without its continuation condition (V-99)',
     three_tier(ci=mutated(MINIMAL_DRILL_AWARE, "        if: ${{ !cancelled() && steps.setup_checkout.outcome == 'success' }}\n", '')),
     ['GATE CONTINUATION', 'ci.yml'], 'gate-continuation'),
]
# The partners: single non-jest/non-node--test forms, and the wrapper with only setup around it, are accepted.
RULE_13_VALID = [(f'one test command as {form}', heavy_run(counterpart))
                 for form, _body, counterpart in TEST_COMMAND_FORMS if counterpart]
RULE_13_VALID += [
    ('the wrapper with setup and evidence lines around it',
     heavy_run('export proof_dir="$(mktemp -d)"\nnpm run build\n' + WRAPPER_CALL
               + '\ncat "$proof_dir/closure.json"')),
    ('a quoted argument that mentions a test command', heavy_run("echo 'npm run test:x; ./y.sh'\npython -m pytest -q")),
]
TREE_CASES += MULTI_COMMAND_CASES

# The non-vacuity partner for the cases above: the same shape, correct.
TREE_VALID = {
    '.github/workflows/ci.yml': MINIMAL,
    '.gitea/workflows/ci.yml': MINIMAL,
    '.github/workflows/ci-full.yml': FULL_TIER_CLEAN,
    '.gitea/workflows/ci-full.yml': FULL_TIER_CLEAN,
    CENSUS: '# census\nA gate\nA heavy gate\n',
}


def sandbox_tree(root: pathlib.Path, sandbox: pathlib.Path, files: dict) -> subprocess.CompletedProcess:
    """One throwaway repository carrying an arbitrary set of files."""
    subprocess.run(['git', 'init', '--quiet', str(sandbox)], check=True)
    for relative, content in files.items():
        if content is None:
            continue
        target = sandbox / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding='utf-8')
    (sandbox / 'scripts').mkdir(exist_ok=True)
    (sandbox / CHECKER).write_text(
        (root / CHECKER).read_text(encoding='utf-8'), encoding='utf-8')
    # A case maps VERDICT to None to remove it; otherwise the real script goes in.
    if files.get(VERDICT, '') is not None:
        (sandbox / VERDICT).write_text((root / VERDICT).read_text(encoding='utf-8'), encoding='utf-8')
    if files.get(RUN_ALL, '') is not None:
        (sandbox / RUN_ALL).write_text((root / RUN_ALL).read_text(encoding='utf-8'), encoding='utf-8')
    return run_checker(sandbox)


# The verdict script itself (E1169), run as the runner runs it: from a tree
# root, the workflow file present, the outcomes in STEPS_JSON. label, outcomes
# (id -> outcome; absent = not in the context), exit code, phrases in stdout.
def _outcomes(**ids: str) -> dict:
    return {step_id: {'outcome': outcome, 'conclusion': outcome, 'outputs': {}} for step_id, outcome in ids.items()}


GREEN = dict(setup_checkout='success', setup_schema='success', gate_first='success', gate_second='success')
VERDICT_CASES = [
    ('a red gate, the later gate green: named, and the step fails',
     _outcomes(**{**GREEN, 'gate_first': 'failure'}), 1,
     ['RED      gate   A heavy gate  [gate_first: failure]', '1 red, 0 skipped or not run, 3 green']),
    ('a red setup step: named, and every gate named as skipped',
     _outcomes(setup_checkout='success', setup_schema='failure', gate_first='skipped', gate_second='skipped'), 1,
     ['RED      setup  Bring up the database', 'SKIPPED  gate   A heavy gate', 'SKIPPED  gate   A second gate of heavy']),
    ('a gate missing from the outcomes counts as not run, never as green',
     _outcomes(**{k: v for k, v in GREEN.items() if k != 'gate_second'}), 1,
     ['SKIPPED  gate   A second gate of heavy  [gate_second: not run]']),
    ('every step green: exit 0',
     _outcomes(**GREEN), 0, ['0 red, 0 skipped or not run, 4 green']),
]


def verdict_script_cases(root: pathlib.Path) -> int:
    failures = 0
    with tempfile.TemporaryDirectory() as raw:
        sandbox = pathlib.Path(raw)
        (sandbox / '.gitea/workflows').mkdir(parents=True)
        (sandbox / '.gitea/workflows/ci-full.yml').write_text(FULL_TIER_CLEAN, encoding='utf-8')
        script = str(root / VERDICT)
        for label, outcomes, code, phrases in VERDICT_CASES + [('no outcomes at all', None, 2, [])]:
            env = {**os.environ, 'STEPS_JSON': json.dumps(outcomes) if outcomes is not None else ''}
            result = subprocess.run([sys.executable, script, '--workflow', 'ci-full.yml', '--job', 'heavy'],
                                    cwd=sandbox, env=env, capture_output=True, text=True)
            missing = [phrase for phrase in phrases if phrase not in result.stdout]
            if result.returncode != code or missing:
                print(f'VERDICT SCRIPT WRONG: {label}: exit {result.returncode} (want {code}), missing {missing}',
                      file=sys.stderr)
                print(result.stdout + result.stderr, file=sys.stderr)
                failures += 1
            else:
                print(f'verdict_case={label.replace(" ", "_")} exit={code}')
    return failures


# The wrapper itself (rule 13), run as a step runs it. A fake `jest` on PATH prints the
# output named for it and exits with the code named for it, so each verdict is exercised
# without a database. label, commands, exit code, phrases in stdout+stderr, phrases absent.
FAKE_TOOL = '#!/bin/sh\nfor a; do last=$a; done\ncat "$FAKE_DIR/$last.out"\nexit "$(cat "$FAKE_DIR/$last.rc")"\n'
FAKE_RUNS = {
    'refused': ('Test suite failed to run\nRefusing non-local/non-test DB URL: postgres/relayhall_ci\n'
                'Test Suites: 1 failed, 1 total\nTests:       0 total\n', 1),
    'passing': ('Test Suites: 1 passed, 1 total\nTests:       4 passed, 4 total\n', 0),
    'zero': ('Test Suites: 0 total\nTests:       0 total\n', 0),
    'skipped': ('Test Suites: 1 skipped, 0 of 1 total\nTests:       3 skipped, 3 total\n', 0),
    'silent': ('nothing ran\n', 0),
    'node-empty': ('# tests 0\n# pass 0\n# fail 0\n', 0),
    'node-passing': ('# tests 2\n# pass 2\n# fail 0\n', 0),
    'nothing-found': ('No tests found, exiting with code 0\n', 0),
}
JEST = 'npx jest --runInBand --runTestsByPath '

RUN_ALL_CASES = [
    ('one red command among three: the later ones still run, the step fails naming the red one',
     ['echo first-ran', 'echo second-ran; exit 3', 'echo third-ran'], 1,
     ['first-ran', 'second-ran', 'third-ran', 'RED    echo second-ran; exit 3  (exit 3)', '1 of 3 command(s) red'],
     ['RED    echo third-ran']),
    ('a suite refused by its database guard: red, and the next suite still runs and is green',
     [JEST + 'refused', JEST + 'passing'], 1,
     ['RED    ' + JEST + 'refused  (exit 1)', 'green  ' + JEST + 'passing', '1 of 2 command(s) red'], []),
    ('a jest run that ran 0 tests and exited 0: red',
     [JEST + 'zero'], 1, ['a jest run passed no test'], []),
    ('a jest run whose every test was skipped: red',
     [JEST + 'skipped'], 1, ['a jest run passed no test'], []),
    ('a jest run with no summary at all: red',
     ['CI=true ' + JEST + 'silent'], 1, ['no jest "Tests:" summary'], []),
    ('a node --test run with no passing test: red',
     ['node --test node-empty'], 1, ['a node --test run passed no test'], []),
    ('two jest runs in one command, the second finding no tests: red',
     [JEST + 'passing && ' + JEST + 'nothing-found'], 1, ['a jest run found no tests'], []),
    ('two node --test runs in one command, the second passing none: red',
     ['node --test node-passing && node --test node-empty'], 1, ['a node --test run passed no test'], []),
    ('a red stage hidden by a green pipe stage (pipefail): red',
     ['echo before; exit 4 | cat'], 1, ['(exit 4)'], []),
    ('a suite that failed to load, exit code masked: red',
     [JEST + 'refused || true'], 1, ['a jest suite failed to run'], []),
    ('jest behind a cd prefix and a quoted env value is still checked',
     ["cd . && FOO='a b' " + JEST + 'zero'], 1, ['a jest run passed no test'], []),
    ('npm test is checked as jest',
     ['npm test -- zero'], 1, ['a jest run passed no test'], []),
    ('command not found: red, and named',
     ['no-such-command-ci-run-all'], 1, ['exit 127 (command not found)'], []),
    ('every command green: exit 0',
     ['echo plain', JEST + 'passing', 'node --test node-passing'], 0, ['green  echo plain'], ['RED']),
]


def run_all_cases(root: pathlib.Path) -> int:
    failures = 0
    with tempfile.TemporaryDirectory() as raw:
        bin_dir = pathlib.Path(raw)
        for tool in ('jest', 'npx', 'node', 'npm'):
            fake = bin_dir / tool
            fake.write_text(FAKE_TOOL, encoding='utf-8')
            fake.chmod(0o755)
        for name, (out, rc) in FAKE_RUNS.items():
            (bin_dir / f'{name}.out').write_text(out, encoding='utf-8')
            (bin_dir / f'{name}.rc').write_text(str(rc), encoding='utf-8')
        env = {**os.environ, 'FAKE_DIR': str(bin_dir),
               'PATH': f'{bin_dir}{os.pathsep}{os.environ.get("PATH", "")}'}
        for label, commands, code, present, absent in RUN_ALL_CASES:
            result = subprocess.run([sys.executable, str(root / RUN_ALL), *commands],
                                    cwd=bin_dir, env=env, capture_output=True, text=True)
            output = result.stdout + result.stderr
            missing = [phrase for phrase in present if phrase not in output]
            unwanted = [phrase for phrase in absent if phrase in output]
            if result.returncode != code or missing or unwanted:
                print(f'RUN-ALL WRAPPER WRONG: {label}: exit {result.returncode} (want {code}), '
                      f'missing {missing}, unwanted {unwanted}', file=sys.stderr)
                print(output, file=sys.stderr)
                failures += 1
            else:
                print(f'run_all_case={label.replace(" ", "_")} exit={code}')
    return failures


def main() -> int:
    root = repository_root()
    failures = 0

    # Coverage of the rule set, before anything is run. A rule that lost its
    # case would otherwise show up as a shorter list of passes, which is what a
    # green run looks like. This asserts AT LEAST ONE case per rule — see the
    # module docstring for what it deliberately does not claim.
    all_cases = CASES + TREE_CASES
    covered = {rule for _, _, _, rule in all_cases if rule in RULES}
    uncovered = sorted(RULES - covered)
    unknown_rules = sorted({rule for _, _, _, rule in all_cases} - RULES - {'review-probe'})
    if uncovered or unknown_rules:
        print(f'rule coverage is wrong: uncovered={uncovered} unknown={unknown_rules}', file=sys.stderr)
        failures += 1
    else:
        print(f'rules_with_at_least_one_case={len(RULES)} cases={len(all_cases)}')

    real = run_checker(root)
    if real.returncode != 0:
        print('the REAL repository does not satisfy its own workflow gate:', file=sys.stderr)
        print(real.stderr, file=sys.stderr)
        failures += 1
    else:
        print('real_repository_passes=pass')

    for label, content, expected, rule in CASES:
        with tempfile.TemporaryDirectory() as raw:
            result = sandbox_with(root, pathlib.Path(raw), content)
            if result.returncode == 0:
                print(f'MUTATION NOT CAUGHT: {label} (rule {rule})', file=sys.stderr)
                failures += 1
                continue
            missing = [phrase for phrase in expected if phrase not in result.stderr]
            if missing:
                print(f'{label}: went red for the wrong reason; missing {missing}', file=sys.stderr)
                print(result.stderr, file=sys.stderr)
                failures += 1
                continue
            print(f'mutation_caught={label.replace(" ", "_")} rule={rule}')

    # Non-vacuity: the VALID workflows must pass, or every assertion above is
    # satisfied by a checker that refuses everything. BOTH trigger spellings
    # are here on purpose — YAML resolves a bare `on` to a boolean, so a
    # trigger rule written against the string 'on' reddens every real workflow
    # in this repository, and this is the assertion that catches that.
    for label, content in (('mapping_trigger', VALID), ('scalar_trigger', VALID_SCALAR_TRIGGER)):
        with tempfile.TemporaryDirectory() as raw:
            result = sandbox_with(root, pathlib.Path(raw), content)
            if result.returncode != 0:
                print(f'a WELL-FORMED workflow ({label}) was refused — the gate refuses everything:', file=sys.stderr)
                print(result.stderr, file=sys.stderr)
                failures += 1
            else:
                print(f'well_formed_workflow_passes={label}')

    # Rules 7-9. Whole-tree cases, each with its own throwaway repository.
    for label, files, expected, rule in TREE_CASES:
        with tempfile.TemporaryDirectory() as raw:
            result = sandbox_tree(root, pathlib.Path(raw), files)
            if result.returncode == 0:
                print(f'MUTATION NOT CAUGHT: {label} (rule {rule})', file=sys.stderr)
                failures += 1
                continue
            missing = [phrase for phrase in expected if phrase not in result.stderr]
            if missing:
                print(f'{label}: went red for the wrong reason; missing {missing}', file=sys.stderr)
                print(result.stderr, file=sys.stderr)
                failures += 1
                continue
            print(f'mutation_caught={label.replace(" ", "_")} rule={rule}')

    with tempfile.TemporaryDirectory() as raw:
        result = sandbox_tree(root, pathlib.Path(raw), TREE_VALID)
        if result.returncode != 0:
            print('a WELL-FORMED two-tier tree was refused — rules 7-9 refuse everything:',
                  file=sys.stderr)
            print(result.stderr, file=sys.stderr)
            failures += 1
        else:
            print('well_formed_two_tier_tree_passes=pass')

    with tempfile.TemporaryDirectory() as raw:
        result = sandbox_tree(root, pathlib.Path(raw), three_tier())
        if result.returncode != 0:
            print('a WELL-FORMED three-tier tree was refused - rules 9 and 11 refuse every drill tier:',
                  file=sys.stderr)
            print(result.stderr, file=sys.stderr)
            failures += 1
        else:
            print('well_formed_three_tier_tree_passes=pass')

    # FAIL CLOSED ON THE CENSUS ITSELF. Rules 8 and 9 are keyed on the census
    # file's presence, which is what lets the cases above use throwaway trees
    # that have none. That key is also the way to switch both rules off, so the
    # REAL repository is required to carry a non-empty census here. Deleting
    # `scripts/ci-gate-steps.txt` reddens this control rather than quietly
    # retiring the rule that says no gate was lost.
    # Rule 10 is keyed on the plan file the same way, so the same fail-closed
    # requirement applies: the real repository carries it, and a correct sharded
    # workflow is accepted (otherwise every red above could be a checker that
    # refuses any workflow with a matrix).
    with tempfile.TemporaryDirectory() as raw:
        result = sandbox_tree(root, pathlib.Path(raw), sharded_tree(SHARDED_CI))
        if result.returncode != 0:
            print('a WELL-FORMED sharded workflow was refused - rule 10 refuses everything:',
                  file=sys.stderr)
            print(result.stderr, file=sys.stderr)
            failures += 1
        else:
            print('well_formed_sharded_workflow_passes=pass')
    if not (root / SHARD_PLAN).exists():
        print(f'the REAL repository has no shard plan at {SHARD_PLAN} - rule 10 is keyed on it, '
              'so without it the Frontend shards are not protected from losing a slice',
              file=sys.stderr)
        failures += 1
    else:
        print('real_repository_shard_plan=present')

    failures += verdict_script_cases(root)
    failures += run_all_cases(root)

    # Rule 13's non-vacuity partners: several test commands through the wrapper, and each
    # test-command form used once, are accepted.
    for label, files in [('wrapped multi-command gate', full_mutant(HEAVY_RUN, WRAPPED_RUN))] + RULE_13_VALID:
        with tempfile.TemporaryDirectory() as raw:
            result = sandbox_tree(root, pathlib.Path(raw), files)
            if result.returncode != 0:
                print(f'rule 13 refused a correct gate step ({label}) - it refuses the shape it asks for:',
                      file=sys.stderr)
                print(result.stderr, file=sys.stderr)
                failures += 1
            else:
                print(f'rule_13_accepts={label.replace(" ", "_")}')

    census = root / CENSUS
    listed = []
    if census.exists():
        listed = [line.strip() for line in census.read_text(encoding='utf-8').splitlines()
                  if line.strip() and not line.lstrip().startswith('#')]
    if not listed:
        print(f'the REAL repository has no gate census at {CENSUS} — rules 8 and 9 '
              f'are keyed on it, so without it no gate is protected from being '
              f'dropped between the tiers', file=sys.stderr)
        failures += 1
    else:
        print(f'real_repository_gate_census={len(listed)}')

    return 1 if failures else 0


if __name__ == '__main__':
    raise SystemExit(main())
