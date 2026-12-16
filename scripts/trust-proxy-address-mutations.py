#!/usr/bin/env python3
"""W140 (d) real-red controls for trusting proxies by address (card a4ee4a62).

Each control edits backend/src/middleware/trustProxy.ts or the address-list
parser it shares with the first-hop pin (backend/src/middleware/loginRateLimit.ts)
in a disposable copy of the backend, never the worktree, runs src/__tests__/trustProxyAddress.test.ts
and requires EXACTLY the declared tests to fail. A compile or import failure, a
missing or skipped test, an extra failure or a surviving edit fails the drill.
No database.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('--output-dir', type=Path)
parser.add_argument('--describe', action='store_true')
args = parser.parse_args()
if not args.describe and not args.output_dir:
    parser.error('--output-dir is required unless --describe is set')
root = Path(__file__).resolve().parents[1]
backend = root / 'backend'
test = 'src/__tests__/trustProxyAddress.test.ts'
source = 'src/middleware/trustProxy.ts'
addresses = 'src/middleware/loginRateLimit.ts'
tracked = [test, source, addresses, 'src/server.ts']
fingerprints = {p: hashlib.sha256((backend / p).read_bytes()).hexdigest() for p in tracked}
env = dict(os.environ)
for key in list(env):
    if key.startswith(('DB_', 'PG', 'TRUST_PROXY_', 'TRUSTED_PROXY_', 'TRUSTED_EDGE_PROXY_')) or key in ['DATABASE_URL', 'RELAYHALL_TEST_DB_URL']:
        env.pop(key)
env['NODE_ENV'] = 'test'
TOTAL = 22

DIRECT_FORGED = 'direct to the frontend with a forged X-Forwarded-For: keyed on the real peer, never the forged value'
DIRECT_EDGE = 'direct to the frontend naming the edge itself'
INVALID = 'an entry that is not an IP address is dropped'
PIN = "hop 0 is the login throttle's trusted peer"
CEILING = 'the hop count stays a ceiling'
IPV6 = 'an IPv6 edge matches in any spelling'
EDGE_MAPPED = 'an IPv4 edge also matches its IPv4-mapped IPv6 form'
MAPPED_PIN = 'a plain IPv4 pin matches the IPv4-mapped peer'
NONMATCH = 'a pin that names another address leaves the mapped peer untrusted'
PIN_EXCLUDES_HOST = 'TRUSTED_PROXY_IPS wins over TRUSTED_PROXY_HOSTS when the pin excludes'
PIN_ADMITS_HOST = 'TRUSTED_PROXY_IPS wins over TRUSTED_PROXY_HOSTS when the pin admits'

controls = [
    # The reviewer's control: drop the address check and the direct caller's
    # forged X-Forwarded-For becomes its key again.
    ('address-check-dropped', source, '    return edges.has(canonicalAddress(address));\n', '    return true;\n', [DIRECT_FORGED, DIRECT_EDGE, INVALID, IPV6], 4),
    ('hop0-unconditional', source, '    if (hop === 0) return isTrustedPeer(address);\n', '    if (hop === 0) return isTrustedPeer(address) || true;\n', [PIN, NONMATCH, PIN_EXCLUDES_HOST], 3),
    # IPv6 entries compared as typed: an upper-case or uncompressed entry never
    # matches what nginx writes.
    ('ipv6-not-canonical', addresses, '    addresses.add(canonicalAddress(entry));\n', '    addresses.add(entry);\n', [IPV6], 1),
    ('hop-ceiling-dropped', source, '    if (hop >= hops) return false;\n', '', [CEILING], 1),
    # Row 2086785: an IPv4 entry compared without its IPv4-mapped form. Node
    # reports the frontend as ::ffff:x.y.z.w on the backend's dual-stack
    # listener, so a plain IPv4 TRUSTED_PROXY_IPS pin never matched it.
    ('mapped-form-dropped', addresses, '    if (family === 4) addresses.add(canonicalAddress(`::ffff:${entry}`));\n', '', [EDGE_MAPPED, MAPPED_PIN, PIN_ADMITS_HOST], 4),
    # Row 2086794: service name evaluated before the address pin -> pin no longer wins.
    (
        'pin-loses-to-hosts',
        addresses,
        '  const pinned = pinnedProxyAddresses();\n'
        '  if (pinned !== null) return pinned.has(canonical);\n'
        '  // A named proxy is authoritative once resolved: nothing else is trusted, so a\n'
        '  // sibling container on the same docker network cannot choose its own key.\n'
        '  if (proxyHostNames().length > 0) {\n'
        '    return resolvedProxyAddresses.size === 0\n'
        '      ? DEFAULT_TRUSTED_PEER.test(remoteAddress)\n'
        '      : resolvedProxyAddresses.has(canonical);\n'
        '  }',
        '  if (proxyHostNames().length > 0) {\n'
        '    return resolvedProxyAddresses.size === 0\n'
        '      ? DEFAULT_TRUSTED_PEER.test(remoteAddress)\n'
        '      : resolvedProxyAddresses.has(canonical);\n'
        '  }\n'
        '  const pinned = pinnedProxyAddresses();\n'
        '  if (pinned !== null) return pinned.has(canonical);',
        [PIN_EXCLUDES_HOST, PIN_ADMITS_HOST],
        2,
    ),
]
for name, file, old, _new, _expected, _count in controls:
    assert (backend / file).read_text().count(old) == 1, name + ': anchor is not unique'
if args.describe:
    print(json.dumps([{'name': name, 'file': 'backend/' + file, 'expected': expected} for name, file, _, _, expected, _ in controls], indent=2))
    raise SystemExit(0)
out = args.output_dir.resolve()
out.mkdir(parents=True, exist_ok=True)

receipt = []
with tempfile.TemporaryDirectory(prefix='rh-trust-proxy-') as temporary:
    copied = Path(temporary) / 'backend'
    shutil.copytree(backend, copied, ignore=shutil.ignore_patterns('node_modules', 'dist', 'coverage', '.env*', '*.log'))
    (copied / 'node_modules').symlink_to((backend / 'node_modules').resolve(), target_is_directory=True)
    baseline = {p: (copied / p).read_bytes() for p in tracked}

    def run(label):
        result_file = out / (label + '.json')
        with (out / (label + '.log')).open('w') as log:
            proc = subprocess.run(['node', str(copied / 'node_modules/jest/bin/jest.js'), '--runInBand', '--runTestsByPath', test,
                '--json', '--outputFile=' + str(result_file)], cwd=copied, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=180)
        if not result_file.exists():
            raise AssertionError(label + ': runner produced no assertion result')
        result = json.loads(result_file.read_text())
        assertions = [a for suite in result['testResults'] for a in suite['assertionResults']]
        assert len(assertions) == TOTAL and result['numTotalTests'] == TOTAL, label + ': missing tests or compilation/import failure'
        assert all(a['status'] in ['passed', 'failed'] for a in assertions), label + ': skipped/incomplete test'
        failures = sorted(a['fullName'] for a in assertions if a['status'] == 'failed')
        return proc.returncode, failures, [a['fullName'] for a in assertions]

    code, failures, names = run('baseline')
    assert code == 0 and not failures, 'Baseline must be green: ' + repr(failures)
    try:
        for name, file, old, new, prefixes, count in controls:
            expected = sorted(n for n in names if any(prefix in n for prefix in prefixes))
            assert len(expected) == count, name + ': expected-set definition drifted'
            text = (copied / file).read_text()
            assert text.count(old) == 1, name + ': anchor is not unique'
            (copied / file).write_text(text.replace(old, new, 1))
            code, failures, _ = run(name)
            row = {'name': name, 'expected': expected, 'actual': failures, 'returncode': code, 'pass': code != 0 and failures == expected}
            receipt.append(row)
            (out / 'receipt.json').write_text(json.dumps({'source_sha256': fingerprints, 'controls': receipt}, indent=2))
            assert row['pass'], name + ': unexpected failure set or surviving mutant: ' + repr(failures)
            for path, content in baseline.items():
                (copied / path).write_bytes(content)
            print(name + ': RED as declared; copied source restored', flush=True)
        code, failures, _ = run('restored')
        assert code == 0 and not failures, 'Restored source must be green'
    finally:
        for path, content in baseline.items():
            (copied / path).write_bytes(content)
        assert all(hashlib.sha256((backend / p).read_bytes()).hexdigest() == digest for p, digest in fingerprints.items()), 'Live worktree source changed during run; evidence must be revalidated'
print('PASS: ' + str(TOTAL) + ' baseline/restored assertions; ' + str(len(receipt)) + ' exact-set controls; live worktree untouched', flush=True)
