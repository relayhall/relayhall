#!/usr/bin/env python3
"""BP-DELETE named safety and authz controls: real PostgreSQL, disposable source copy."""
import argparse, difflib, fnmatch, hashlib, json, os, re, shutil, subprocess, tempfile
from pathlib import Path
from urllib.parse import urlparse, unquote

parser = argparse.ArgumentParser()
parser.add_argument('--output-dir', type=Path)
parser.add_argument('--control', action='append')
parser.add_argument('--describe', action='store_true')
args = parser.parse_args()
os.umask(0o077)
root = Path(__file__).resolve().parents[1]
svc_rel = 'backend/src/services/BlueprintRegistryService.ts'

def once(source, before, after):
    assert source.count(before) == 1, ('Mutation anchor count', source.count(before), before[:80])
    return source.replace(before, after, 1)

controls = [
    {
        'name': 'bp-delete-published-409-to-200',
        'selector': 'refuses 409 BLUEPRINT_PUBLISHED_DELETE_REFUSED when a published version exists',
        'oracle': 'published409-to200',
        'patches': [
            (svc_rel, lambda s: once(s, 'if (state.hasPublishedVersion) {', 'if (false && state.hasPublishedVersion) {')),
        ],
    },
    {
        'name': 'bp-delete-instantiated-409-to-200',
        'selector': 'refuses 409 BLUEPRINT_HAS_INSTANTIATIONS when instantiations exist',
        'oracle': 'instantiated409-to200',
        'patches': [
            (svc_rel, lambda s: once(s, 'if (state.instantiationCount > 0) {', 'if (false && state.instantiationCount > 0) {')),
        ],
    },
    {
        'name': 'bp-delete-unreadable-404-to-403',
        'selector': 'enforces 404 for absent/unreadable Blueprints without leaking existence',
        'oracle': 'unreadable404-to403',
        'patches': [
            (svc_rel, lambda s: once(s, 'if (!canWrite) return blueprintNotFound();', 'if (false && !canWrite) return blueprintNotFound();')),
        ],
    },
    {
        'name': 'bp-delete-nonowner-403-to-200',
        'selector': 'enforces 404 for absent/unreadable Blueprints without leaking existence',
        'oracle': 'nonowner403-to200',
        'patches': [
            (svc_rel, lambda s: once(
                s,
                'if (this.isAccountOwnerWithWrite(ownerPrincipalId, caller)) return true;',
                "if (this.isAccountOwnerWithWrite(ownerPrincipalId, caller) || (!this.isAgentCaller(caller) && !caller.actor.delegation?.links?.[0]?.parentPrincipalId && blueprintScope(caller, 'blueprints:write') && (await authorizationRepository.authorizedIds(caller.actor, 'blueprint', [blueprintId], 'write', queryable)).has(blueprintId))) return true;",
            )),
        ],
    },
]

assert not args.control or set(args.control) <= {c['name'] for c in controls}, 'Unknown control'
selected = [c for c in controls if not args.control or c['name'] in args.control]
for c in selected:
    for rel, fn in c['patches']:
        orig = (root / rel).read_text()
        assert fn(orig) != orig

if args.describe:
    print(json.dumps([
        {'name': c['name'], 'files': [rel for rel, _ in c['patches']], 'selector': c['selector'], 'oracle': c['oracle']}
        for c in selected
    ], indent=2))
    raise SystemExit(0)

assert args.output_dir, '--output-dir is required'
u = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
database = unquote(u.path.lstrip('/'))
assert u.hostname in ['127.0.0.1', 'localhost', '::1', 'postgres'] and database not in ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'] and (re.search('test|contract|fixture', database, re.I) or (u.hostname == 'postgres' and database == 'relayhall_ci')), 'Explicit disposable DB URL required'
out = args.output_dir.resolve()
assert out != root and root not in out.parents, 'Evidence must stay outside source'
out.mkdir(parents=True, exist_ok=False)

digest = lambda b: hashlib.sha256(b).hexdigest()
env = os.environ.copy()
for key in list(env):
    if key.startswith(('DB_', 'PG')) or key in ['DATABASE_URL', 'BOOT_CHECK']:
        env.pop(key, None)
env['NODE_ENV'] = 'test'

def input_hashes(tree):
    ignored = ('__pycache__', '*.log', '.env*')
    files = {str(p.relative_to(tree)): digest(p.read_bytes()) for directory in ['backend/src', 'cli', 'docs/blueprints'] for p in (tree / directory).rglob('*') if p.is_file() and not any(fnmatch.fnmatch(part, pattern) for part in p.relative_to(tree).parts for pattern in ignored)}
    for name in ['package.json', 'package-lock.json', 'tsconfig.json', 'jest.config.js']:
        files['backend/' + name] = digest((tree / 'backend' / name).read_bytes())
    return files

def execute(label, selector, copied):
    report = out / (label + '.json')
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/', '--runTestsByPath', 'src/__tests__/blueprintLiveContract.test.ts', '--testNamePattern', re.escape(selector), '--json', '--outputFile=' + str(report)]
    with (out / (label + '.log')).open('w') as log:
        run = subprocess.run(command, cwd=copied / 'backend', env=env, stdout=log, stderr=subprocess.STDOUT, timeout=240)
    result = json.loads(report.read_text()) if report.exists() else {}
    assertions = [a for t in result.get('testResults', []) for a in t.get('assertionResults', []) if a.get('status') != 'pending']
    return run.returncode, result, assertions

def intended(control, assertions):
    failed = [a for a in assertions if a.get('status') == 'failed']
    if len(failed) != 1 or control['selector'] not in failed[0].get('fullName', ''):
        return False
    text = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(failed[0].get('failureMessages', [])))
    if re.search(r'TS\d{4}|Test suite failed to run|SyntaxError|22P02|23514|Exceeded timeout', text):
        return False
    oracle = control['oracle']
    if oracle == 'published409-to200':
        return 'Expected: 409' in text and 'Received: 200' in text
    if oracle == 'instantiated409-to200':
        return 'Expected: 409' in text and 'Received: 503' in text
    if oracle == 'unreadable404-to403':
        return 'Expected: 404' in text and 'Received: 403' in text
    if oracle == 'nonowner403-to200':
        return 'Expected: 403' in text and 'Received: 200' in text
    return False

copied = Path(tempfile.mkdtemp(prefix='blueprint-delete-copy-', dir=out)).resolve()
receipts = []
try:
    for directory in ['backend/src', 'cli', 'docs/blueprints']:
        shutil.copytree(root / directory, copied / directory, ignore=shutil.ignore_patterns('__pycache__', '*.log', '.env*'))
    for name in ['package.json', 'package-lock.json', 'tsconfig.json', 'jest.config.js']:
        shutil.copy2(root / 'backend' / name, copied / 'backend' / name)
    (copied / 'backend/node_modules').symlink_to((root / 'backend/node_modules').resolve(), target_is_directory=True)
    inputs = input_hashes(copied)
    assert input_hashes(root) == inputs, 'Source changed while snapshotting'
    baseline = {}
    for control in selected:
        name = control['name']
        selector = control['selector']
        if selector not in baseline:
            baseline[selector] = (name + '-baseline', execute(name + '-baseline', selector, copied))
        baseline_label, (code, result, assertions) = baseline[selector]
        assert code == 0 and result.get('numPassedTests') == 1 and result.get('numFailedTests') == 0, (name, 'Baseline not green')
        originals = [(rel, copied / rel, (copied / rel).read_bytes()) for rel, _ in control['patches']]
        diffs = []
        modified_pairs = []
        for (rel, src_path, orig_bytes), (_, fn) in zip(originals, control['patches']):
            mod_bytes = fn(orig_bytes.decode()).encode()
            modified_pairs.append((src_path, mod_bytes))
            diffs.extend(difflib.unified_diff(orig_bytes.decode().splitlines(True), mod_bytes.decode().splitlines(True), fromfile=rel, tofile=rel))
        (out / (name + '.diff')).write_text(''.join(diffs))
        row = {
            'name': name,
            'files': [rel for rel, _ in control['patches']],
            'selector': selector,
            'oracle': control['oracle'],
            'sourceSha256s': {rel: digest(orig_bytes) for rel, _, orig_bytes in originals},
            'baseline': baseline_label,
            'baselineGreen': True,
        }
        try:
            for src_path, mod_bytes in modified_pairs:
                src_path.write_bytes(mod_bytes)
            code, result, assertions = execute(name + '-red', selector, copied)
            row.update(redExit=code, red=code != 0 and intended(control, assertions), failedTests=result.get('numFailedTests'))
        finally:
            for _, src_path, orig_bytes in originals:
                src_path.write_bytes(orig_bytes)
        code, result, _ = execute(name + '-restored', selector, copied)
        row.update(
            restoredGreen=code == 0 and result.get('numPassedTests') == 1 and result.get('numFailedTests') == 0,
            copyRestored=all(src_path.read_bytes() == orig_bytes for _, src_path, orig_bytes in originals),
        )
        row['builderUnchanged'] = input_hashes(root) == inputs
        receipts.append(row)
        (out / 'summary.json').write_text(json.dumps(receipts, indent=2))
        print(json.dumps({k: row[k] for k in ('name', 'red', 'restoredGreen', 'copyRestored', 'builderUnchanged')}), flush=True)
        assert all(row[k] for k in ('red', 'restoredGreen', 'copyRestored', 'builderUnchanged')), (name, 'Rejected control evidence')
finally:
    shutil.rmtree(copied, ignore_errors=True)
