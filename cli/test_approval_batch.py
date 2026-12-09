"""E1530 (`ba60e4d8`): `relayhall approval approve-batch` CLI tests."""
import hashlib
import http.server
import json
import os
import pty
import select
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

CLI = Path(__file__).with_name('relayhall')
COOKIE = 'batch-session-cookie-0001'
ID_1 = 'ba60e4d8-0000-4000-8000-000000000001'
ID_2 = 'ba60e4d8-0000-4000-8000-000000000002'
DIGEST_1 = '1' * 64
DIGEST_2 = '2' * 64


def expected_manifest_hash(items):
    pairs = sorted([[x['approvalId'].lower(), x['decisionDigest'].lower()] for x in items], key=lambda p: p[0])
    return hashlib.sha256(json.dumps(pairs, separators=(',', ':')).encode()).hexdigest()


class Stub(http.server.BaseHTTPRequestHandler):
    calls = []
    methods = ['password']
    offers = {}
    approve_overrides = {}

    def log_message(self, *args):
        pass

    def _answer(self, status, body=None, headers=None):
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        payload = b'' if body is None else json.dumps(body).encode()
        if body is not None:
            self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _record(self):
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length else b''
        body = json.loads(raw) if raw else None
        Stub.calls.append({
            'method': self.command,
            'path': self.path,
            'body': body,
            'cookie': self.headers.get('Cookie'),
            'authorization': self.headers.get('Authorization'),
            'user_agent': self.headers.get('User-Agent'),
        })
        return body

    def do_GET(self):
        self._record()
        if self.path == '/auth/step-up/methods':
            return self._answer(200, {'success': True, 'methods': Stub.methods, 'preferred': Stub.methods[0] if Stub.methods else None})
        if self.path.startswith('/approvals/'):
            aid = self.path.split('/approvals/', 1)[1].split('?', 1)[0]
            offer = Stub.offers.get(aid)
            if offer is None:
                return self._answer(200, {'success': True, 'approval': {'id': aid, 'kind': 'agent-mint', 'status': 'pending'}})
            return self._answer(200, {
                'success': True,
                'approval': {'id': aid, 'kind': 'change', 'targetType': 'project.goal', 'status': 'pending'},
                'stepUpOffer': offer,
            })
        return self._answer(404, {'code': 'NOT_FOUND'})

    def do_POST(self):
        body = self._record()
        if self.path == '/auth/session':
            if body.get('password') != 'correct horse':
                return self._answer(401, {'code': 'INVALID_CREDENTIALS', 'message': 'Invalid account or password'})
            return self._answer(
                200,
                {'success': True, 'expiresAt': '2099-01-01T00:00:00.000Z', 'principal': {'handle': body['account']}},
                {'Set-Cookie': f'relayhall_session={COOKIE}; HttpOnly; Path=/'},
            )
        if self.path == '/auth/step-up':
            if body.get('password') != 'correct horse':
                return self._answer(401, {'code': 'INVALID_PASSWORD', 'message': 'Invalid password'})
            manifest = body.get('manifest') or []
            return self._answer(200, {
                'success': True,
                'method': 'password',
                'provenance': 'batch',
                'manifestHash': expected_manifest_hash(manifest),
                'batch': [
                    {'approvalId': item['approvalId'], 'stepUpToken': f"rhsu_batch_{idx}", 'expiresAt': '2099-01-01T00:05:00.000Z'}
                    for idx, item in enumerate(manifest)
                ],
            })
        if self.path.startswith('/approvals/') and self.path.endswith('/approve'):
            aid = self.path[len('/approvals/'):-len('/approve')]
            override = Stub.approve_overrides.get(aid)
            if override:
                return self._answer(*override)
            return self._answer(200, {'success': True, 'approval': {'id': aid, 'status': 'approved'}})
        return self._answer(404, {'code': 'NOT_FOUND'})


@pytest.fixture
def board():
    Stub.calls = []
    Stub.methods = ['password']
    Stub.offers = {
        ID_1: {'class': 'L', 'decisionDigest': DIGEST_1, 'grace': True, 'batch': True, 'verifierFlags': []},
        ID_2: {'class': 'B', 'decisionDigest': DIGEST_2, 'grace': False, 'batch': True, 'verifierFlags': ['requester_as_verifier']},
    }
    Stub.approve_overrides = {}
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f'http://127.0.0.1:{server.server_address[1]}'
    server.shutdown()
    server.server_close()


@pytest.fixture
def home(tmp_path):
    d = tmp_path / 'cfg'
    d.mkdir(mode=0o700)
    return d


def run_pty(api, home, *argv, password='correct horse', extra_env=None):
    env = {k: v for k, v in os.environ.items() if k != 'RELAYHALL_TOKEN'}
    env['RELAYHALL_API_URL'] = api
    env['RELAYHALL_CONFIG_DIR'] = str(home)
    if extra_env:
        env.update(extra_env)
    out_r, out_w = os.pipe()
    err_r, err_w = os.pipe()
    pid, master = pty.fork()
    if pid == 0:
        os.dup2(out_w, 1)
        os.dup2(err_w, 2)
        for fd in (out_r, out_w, err_r, err_w):
            os.close(fd)
        os.execve(sys.executable, [sys.executable, str(CLI), *argv], env)
    for fd in (out_w, err_w):
        os.close(fd)
    captured = {out_r: b'', err_r: b'', master: b''}
    open_fds = {out_r, err_r, master}
    answered = False
    deadline = time.time() + 15
    while open_fds and time.time() < deadline:
        ready, _, _ = select.select(list(open_fds), [], [], 0.2)
        for fd in ready:
            try:
                data = os.read(fd, 4096)
            except OSError:
                data = b''
            if not data:
                open_fds.discard(fd)
                continue
            captured[fd] += data
            if fd == master and not answered and password is not None and b'assword' in captured[master]:
                os.write(master, (password + '\n').encode())
                answered = True
    _, status = os.waitpid(pid, 0)
    for fd in (out_r, err_r, master):
        os.close(fd)
    return SimpleNamespace(
        returncode=os.waitstatus_to_exitcode(status),
        stdout=captured[out_r].decode(),
        stderr=captured[err_r].decode(),
        answered=answered,
    )


def sign_in(api, home):
    res = run_pty(api, home, 'login', '--account', 'grace')
    assert res.returncode == 0, res.stderr


def test_approve_batch_sends_canonical_manifest_and_identical_device_headers(board, home):
    sign_in(board, home)
    Stub.calls.clear()
    res = run_pty(board, home, 'approval', 'approve-batch', ID_2, ID_1, '--json')
    assert res.returncode == 0, res.stderr
    assert res.answered
    payload = json.loads(res.stdout)
    expected_hash = expected_manifest_hash([
        {'approvalId': ID_2, 'decisionDigest': DIGEST_2},
        {'approvalId': ID_1, 'decisionDigest': DIGEST_1},
    ])
    assert payload['success'] is True
    assert payload['manifestHash'] == expected_hash
    assert payload['approvedCount'] == 2
    assert payload['totalCount'] == 2

    # Same Cookie and deterministic User-Agent on step-up and every per-item approve
    step_up_call = [c for c in Stub.calls if c['path'] == '/auth/step-up'][0]
    approve_calls = [c for c in Stub.calls if c['path'].endswith('/approve')]
    assert step_up_call['body']['action'] == 'approval.decide_batch'
    assert step_up_call['body']['targetId'] == expected_hash
    assert len(approve_calls) == 2
    for c in [step_up_call, *approve_calls]:
        assert c['cookie'] == f'relayhall_session={COOKIE}'
        assert c['user_agent'] == 'relayhall-cli/1.0'


def test_approve_batch_fails_fast_on_sso_only_without_prompting(board, home):
    sign_in(board, home)
    Stub.methods = ['sso']
    Stub.calls.clear()
    res = run_pty(board, home, 'approval', 'approve-batch', ID_1)
    assert res.returncode == 3
    assert not res.answered
    assert 'SSO step-up only' in res.stderr
    assert [c['path'] for c in Stub.calls] == ['/auth/step-up/methods']


def test_approve_batch_refuses_break_glass_jwt_and_rh_credentials(board, home):
    res_jwt = run_pty(board, home, 'approval', 'approve-batch', ID_1, extra_env={'RELAYHALL_TOKEN': 'eyJ.breakglass.jwt'})
    assert res_jwt.returncode == 3
    assert not res_jwt.answered
    assert 'stored login session' in res_jwt.stderr

    res_rh = run_pty(board, home, 'approval', 'approve-batch', ID_1, extra_env={'RELAYHALL_TOKEN': 'rh_connector.secret'})
    assert res_rh.returncode == 3
    assert not res_rh.answered
    assert Stub.calls == []


def test_approve_batch_validation_and_terminal_guards(board, home, tmp_path):
    sign_in(board, home)
    Stub.calls.clear()

    # Over 10 items, duplicates, invalid UUID, and --password are refused before any call
    eleven = [f'ba60e4d8-0000-4000-8000-{i:012d}' for i in range(11)]
    assert run_pty(board, home, 'approval', 'approve-batch', *eleven).returncode == 2
    assert run_pty(board, home, 'approval', 'approve-batch', ID_1, ID_1).returncode == 2
    assert run_pty(board, home, 'approval', 'approve-batch', 'not-a-uuid').returncode == 2
    assert run_pty(board, home, 'approval', 'approve-batch', ID_1, '--password', 'pw').returncode == 2

    # Non-TTY pipe refuses without sending anything
    pipe = subprocess.run(
        [sys.executable, str(CLI), 'approval', 'approve-batch', ID_1],
        input='correct horse\n',
        text=True,
        capture_output=True,
        env={**os.environ, 'RELAYHALL_API_URL': board, 'RELAYHALL_CONFIG_DIR': str(home)},
    )
    assert pipe.returncode == 2
    assert 'terminal' in pipe.stderr
    assert Stub.calls == []

    # --manifest-file works without fetching GET /approvals/:id
    mf = tmp_path / 'manifest.json'
    mf.write_text(json.dumps([{'approvalId': ID_1, 'decisionDigest': DIGEST_1}]))
    res_mf = run_pty(board, home, 'approval', 'approve-batch', '--manifest-file', str(mf), '--json')
    assert res_mf.returncode == 0
    assert not any(c['path'].startswith('/approvals/') and c['method'] == 'GET' for c in Stub.calls)


def test_approve_batch_continues_past_mid_batch_409_and_exits_5(board, home):
    sign_in(board, home)
    Stub.approve_overrides[ID_1] = (409, {'code': 'APPROVAL_CHANGED_SINCE_SHOWN', 'message': 'changed'})
    res = run_pty(board, home, 'approval', 'approve-batch', ID_1, ID_2, '--json')
    assert res.returncode == 5
    payload = json.loads(res.stdout)
    assert payload['success'] is False
    assert payload['approvedCount'] == 1
    assert payload['totalCount'] == 2
    assert [r['status'] for r in payload['results']] == [409, 200]
