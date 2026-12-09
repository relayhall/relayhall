"""Card 9ce0b0b0 (E325 section 9.3, section 12 Q27 (a); train T2 slice S6): `relayhall login --account`.

A person signs in AS ITSELF on POST /auth/session. These run the real CLI as a
separate process against a recording HTTP stub, so what crosses the wire is
measured, not a function seam:

  - the sign-in sends the account and password to /auth/session and keeps ONLY
    the session cookie, in a file its owner alone may read, never printed and
    never written to the break-glass token cache;
  - the kept session is sent as a Cookie, and only by the session verbs
    (`access request`, `approval`): no other verb reads it, so a plain verb
    without a credential still has none;
  - an explicit credential (RELAYHALL_TOKEN) always wins over the session, and
    an `rh_` credential is refused before anything is sent for a login-session
    act: signing in never widens what a configured credential does;
  - a session kept for another API, or expired, is never sent;
  - `relayhall logout` ends the session on the board and forgets it.
"""
import http.server
import json
import os
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

CLI = Path(__file__).with_name('relayhall')
COOKIE = 'drill-session-cookie-value-0001'
APPROVAL = '9ce0b0b0-0000-4000-8000-0000000000a1'


class Stub(http.server.BaseHTTPRequestHandler):
    calls = []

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
        Stub.calls.append({'method': self.command, 'path': self.path, 'body': body,
                           'cookie': self.headers.get('Cookie'), 'authorization': self.headers.get('Authorization')})
        return body

    def do_POST(self):
        body = self._record()
        if self.path == '/auth/session':
            if body == {'account': 'grace', 'password': 'correct horse'}:
                self._answer(200, {'success': True, 'expiresAt': '2099-01-01T00:00:00.000Z', 'principal': {'handle': 'grace'}},
                             {'Set-Cookie': f'relayhall_session={COOKIE}; Path=/; HttpOnly; Secure; SameSite=Lax'})
            else:
                self._answer(401, {'error': 'Unauthorized', 'message': 'Invalid account or password'})
            return
        if self.path == '/auth/step-up':
            self._answer(200, {'success': True, 'stepUpToken': 'step-up-token-1'})
            return
        self._answer(200, {'success': True, 'approval': {'id': APPROVAL, 'status': 'approved'}})

    def do_GET(self):
        self._record()
        self._answer(200, {'success': True, 'approvals': []})

    def do_DELETE(self):
        self._record()
        self._answer(204)


@pytest.fixture()
def board():
    Stub.calls = []
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f'http://127.0.0.1:{server.server_address[1]}'
    server.shutdown()


@pytest.fixture()
def home(tmp_path):
    return tmp_path / 'config'


def cli(api, home, *argv, env=None, password=None):
    environment = {key: value for key, value in os.environ.items()
                   if key not in ('RELAYHALL_TOKEN', 'RELAYHALL_PASSWORD', 'RELAYHALL_API_URL')}
    environment.update({'RELAYHALL_CONFIG_DIR': str(home), 'RELAYHALL_API_URL': api, 'PYTHONUTF8': '1'})
    environment.update(env or {})
    if password is not None:
        return run_on_terminal(list(argv), environment, password)
    return subprocess.run([sys.executable, str(CLI), *argv], capture_output=True, text=True, env=environment, timeout=60)


def run_on_terminal(argv, environment, password, timeout=60):
    """Run the CLI with a pseudo-terminal as its controlling terminal (owner ruling E645: a password is typed at a
    hidden prompt only), answer the prompt once it appears, and capture stdout and stderr separately."""
    if os.name != 'posix':
        pytest.skip('a pseudo-terminal needs POSIX')
    import pty
    import select
    from types import SimpleNamespace
    out_r, out_w = os.pipe()
    err_r, err_w = os.pipe()
    pid, master = pty.fork()
    if pid == 0:  # the child: stdin is the terminal, stdout and stderr are the pipes
        os.dup2(out_w, 1)
        os.dup2(err_w, 2)
        os.execve(sys.executable, [sys.executable, str(CLI), *argv], environment)
    os.close(out_w)
    os.close(err_w)
    captured = {out_r: b'', err_r: b'', master: b''}
    answered = False
    deadline = time.time() + timeout
    open_fds = {out_r, err_r, master}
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
            if fd == master and not answered and b'assword' in captured[master]:
                os.write(master, (password + '\n').encode())
                answered = True
    _, status = os.waitpid(pid, 0)
    for fd in (out_r, err_r, master):
        os.close(fd)
    return SimpleNamespace(returncode=os.waitstatus_to_exitcode(status), stdout=captured[out_r].decode(),
                           stderr=captured[err_r].decode(), terminal=captured[master].decode(errors='replace'),
                           answered=answered)


def sign_in(api, home):
    result = cli(api, home, 'login', '--account', 'grace', password='correct horse')
    assert result.returncode == 0, result.stderr
    return result


def test_login_account_keeps_only_the_cookie_privately_and_never_prints_it(board, home):
    result = sign_in(board, home)
    assert Stub.calls[0]['method'] == 'POST' and Stub.calls[0]['path'] == '/auth/session'
    assert Stub.calls[0]['body'] == {'account': 'grace', 'password': 'correct horse'}
    assert Stub.calls[0]['authorization'] is None
    assert 'grace' in result.stdout
    assert COOKIE not in result.stdout + result.stderr
    kept = json.loads((home / 'session.json').read_text())
    assert kept['cookie'] == COOKIE and kept['account'] == 'grace' and kept['api'] == board
    assert 'password' not in json.dumps(kept) and 'correct horse' not in json.dumps(kept)
    if os.name == 'posix':
        assert stat.S_IMODE((home / 'session.json').stat().st_mode) == 0o600
    # The break-glass token cache is never written by a named-Account sign-in.
    assert not (home / 'token.json').exists()


def test_a_refused_sign_in_keeps_nothing(board, home):
    result = cli(board, home, 'login', '--account', 'grace', password='wrong')
    assert result.returncode == 3
    assert 'Invalid account or password' in result.stderr
    assert not (home / 'session.json').exists()


def test_the_session_is_sent_as_a_cookie_by_the_session_verbs_only(board, home):
    sign_in(board, home)
    listed = cli(board, home, 'approval', 'list', '--status', 'pending')
    assert listed.returncode == 0, listed.stderr
    call = Stub.calls[-1]
    assert (call['method'], call['path']) == ('GET', '/approvals?status=pending')
    assert call['cookie'] == f'relayhall_session={COOKIE}'
    assert call['authorization'] is None
    # Any other verb never reads the session: without a credential it has none.
    before = len(Stub.calls)
    plain = cli(board, home, 'warrants')
    assert plain.returncode != 0
    assert 'No auth token found' in plain.stderr
    assert len(Stub.calls) == before


def test_approval_mine_reads_view_mine_with_every_filter(board, home):
    """My requests (card aa3f2a58, design section 3.2): the session verb reads GET /approvals?view=mine, filters as given."""
    sign_in(board, home)
    listed = cli(board, home, 'approval', 'mine')
    assert listed.returncode == 0, listed.stderr
    assert (Stub.calls[-1]['method'], Stub.calls[-1]['path']) == ('GET', '/approvals?view=mine')
    assert Stub.calls[-1]['cookie'] == f'relayhall_session={COOKIE}'
    listed = cli(board, home, 'approval', 'mine', '--status', 'all', '--kind', 'credential', '--filed-by', 'connectors',
                 '--needs', 'someone-else', '--limit', '20', '--cursor', 'abc_-1', '--target-type', 'warrant.create', '--json')
    assert listed.returncode == 0, listed.stderr
    assert Stub.calls[-1]['path'] == ('/approvals?view=mine&status=all&kind=credential&targetType=warrant.create'
                                      '&filedBy=connectors&needs=someone-else&limit=20&cursor=abc_-1')
    assert json.loads(listed.stdout) == {'success': True, 'approvals': []}
    refused = cli(board, home, 'approval', 'mine', '--status', 'decided')
    assert refused.returncode == 2


def test_an_explicit_credential_wins_and_an_rh_credential_never_decides(board, home):
    sign_in(board, home)
    env = {'RELAYHALL_TOKEN': 'rh_live_drill.secret'}
    listed = cli(board, home, 'approval', 'list', env=env)
    assert listed.returncode == 0, listed.stderr
    assert Stub.calls[-1]['authorization'] == 'Bearer rh_live_drill.secret'
    assert Stub.calls[-1]['cookie'] is None
    before = len(Stub.calls)
    approved = cli(board, home, 'approval', 'approve', APPROVAL, env=env)
    assert approved.returncode == 3
    assert 'login-session act' in approved.stderr
    assert len(Stub.calls) == before
    filed = cli(board, home, 'access', 'request', 'withdraw', APPROVAL, env=env)
    assert filed.returncode == 3
    assert len(Stub.calls) == before


def test_a_session_kept_for_another_api_or_expired_is_never_sent(board, home):
    sign_in(board, home)
    kept = json.loads((home / 'session.json').read_text())
    kept['api'] = 'http://127.0.0.1:1'
    (home / 'session.json').write_text(json.dumps(kept))
    other = cli(board, home, 'approval', 'list')
    assert other.returncode != 0 and 'No auth token found' in other.stderr
    kept['api'] = board
    kept['expiresAtEpoch'] = time.time() - 5
    (home / 'session.json').write_text(json.dumps(kept))
    expired = cli(board, home, 'approval', 'list')
    assert expired.returncode != 0 and 'No auth token found' in expired.stderr
    assert all(call['cookie'] is None for call in Stub.calls[1:])


def test_logout_ends_the_session_on_the_board_and_forgets_it(board, home):
    sign_in(board, home)
    result = cli(board, home, 'logout')
    assert result.returncode == 0, result.stderr
    call = Stub.calls[-1]
    assert (call['method'], call['path'], call['cookie']) == ('DELETE', '/auth/session', f'relayhall_session={COOKIE}')
    assert not (home / 'session.json').exists()
    again = cli(board, home, 'logout')
    assert again.returncode == 0 and 'No named-Account session' in again.stdout
