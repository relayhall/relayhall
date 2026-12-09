"""Card 9ce0b0b0 (E325 section 9.3; train T2 slice S6): `relayhall access request` and `relayhall approval`.

A person signed in with `relayhall login --account` files, follows and decides
change requests as itself. Run as a separate process against a recording HTTP
stub, these measure the exact requests the verbs send (method, path, body,
the session cookie), what they refuse before sending, the step-up minted for
a decision (bound to approval.decide and the approval, by the same session),
and the stable exit codes of a refusal.
"""
import http.server
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

CLI = Path(__file__).with_name('relayhall')
COOKIE = 'drill-session-cookie-value-0002'
APPROVAL = '9ce0b0b0-0000-4000-8000-0000000000b1'
TASK = '9ce0b0b0-0000-4000-8000-0000000000c1'
REASON = 'The handover needs read access to this Task for one week.'


class Stub(http.server.BaseHTTPRequestHandler):
    calls = []
    answers = {}

    def log_message(self, *args):
        pass

    def _handle(self):
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length else b''
        Stub.calls.append({'method': self.command, 'path': self.path, 'body': json.loads(raw) if raw else None,
                           'cookie': self.headers.get('Cookie'), 'authorization': self.headers.get('Authorization')})
        status, body = Stub.answers.get((self.command, self.path.split('?')[0]), (200, {'success': True}))
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = do_POST = do_DELETE = _handle


@pytest.fixture()
def board(tmp_path):
    Stub.calls = []
    Stub.answers = {('POST', '/auth/step-up'): (200, {'success': True, 'stepUpToken': 'step-up-token-2'})}
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    api = f'http://127.0.0.1:{server.server_address[1]}'
    home = tmp_path / 'config'
    home.mkdir()
    (home / 'session.json').write_text(json.dumps({
        'api': api, 'account': 'grace', 'cookie': COOKIE, 'expiresAt': '2099-01-01T00:00:00.000Z', 'expiresAtEpoch': time.time() + 3600}))
    yield api, home, tmp_path
    server.shutdown()


def cli(board, *argv, env=None, password=None):
    api, home, _ = board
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


def change_file(board, value):
    path = board[2] / 'change.json'
    path.write_text(json.dumps(value))
    return str(path)


def sent(index=-1):
    call = Stub.calls[index]
    assert call['cookie'] == f'relayhall_session={COOKIE}' and call['authorization'] is None
    return call['method'], call['path'], call['body']


def test_file_sends_one_change_on_the_session_door(board):
    rules = {'rules': [{'resourceType': 'task', 'selectorForm': 'exact', 'selectorIds': [TASK], 'verbs': ['read']}]}
    result = cli(board, 'access', 'request', 'file', '--target-type', 'grant.rows', '--change-file', change_file(board, rules),
                 '--reason', REASON, '--grantee', TASK, '--related-task', TASK)
    assert result.returncode == 0, result.stderr
    assert sent() == ('POST', '/approvals/requests', {
        'kind': 'change', 'targetType': 'grant.rows', 'reason': REASON, 'change': rules,
        'granteePrincipalId': TASK, 'relatedTaskId': TASK})


def test_file_sends_a_group_plane_change_like_any_other(board):
    change = {'action': 'add', 'accountPrincipalId': TASK}
    result = cli(board, 'access', 'request', 'file', '--target-type', 'group.member', '--target-id', APPROVAL,
                 '--change-file', change_file(board, change), '--reason', REASON)
    assert result.returncode == 0, result.stderr
    assert sent() == ('POST', '/approvals/requests', {
        'kind': 'change', 'targetType': 'group.member', 'targetId': APPROVAL, 'reason': REASON, 'change': change})


def test_file_sends_a_plugin_capability_change_like_any_other(board):
    change = {'capability': 'generate'}
    result = cli(board, 'access', 'request', 'file', '--target-type', 'plugin.capability', '--target-id', 'studio',
                 '--change-file', change_file(board, change), '--reason', REASON)
    assert result.returncode == 0, result.stderr
    assert sent() == ('POST', '/approvals/requests', {
        'kind': 'change', 'targetType': 'plugin.capability', 'targetId': 'studio', 'reason': REASON, 'change': change})


def test_file_refuses_a_short_reason_or_a_non_object_change_before_sending(board):
    short = cli(board, 'access', 'request', 'file', '--target-type', 'grant.rows', '--change-file', change_file(board, {}),
                '--reason', 'too short')
    assert short.returncode == 2
    listed = cli(board, 'access', 'request', 'file', '--target-type', 'grant.rows', '--change-file', change_file(board, [1]),
                 '--reason', REASON)
    assert listed.returncode == 2
    assert Stub.calls == []


def test_preview_status_and_withdraw_read_and_write_the_session_door(board):
    assert cli(board, 'access', 'request', 'preview', '--object-type', 'project', '--target-id', TASK).returncode == 0
    assert sent() == ('GET', f'/approvals/requests/preview?targetId={TASK}&objectType=project', None)
    assert cli(board, 'access', 'request', 'status').returncode == 0
    assert sent() == ('GET', '/approvals?kind=change', None)
    assert cli(board, 'access', 'request', 'status', '--status', 'approved').returncode == 0
    assert sent() == ('GET', '/approvals?kind=change&status=approved', None)
    # KA-4 part C: a request for a new source closes as fulfilled.
    assert cli(board, 'access', 'request', 'status', '--status', 'fulfilled').returncode == 0
    assert sent() == ('GET', '/approvals?kind=change&status=fulfilled', None)
    assert cli(board, 'access', 'request', 'status', APPROVAL).returncode == 0
    assert sent() == ('GET', f'/approvals/{APPROVAL}', None)
    assert cli(board, 'access', 'request', 'withdraw', APPROVAL).returncode == 0
    assert sent() == ('POST', f'/approvals/{APPROVAL}/withdraw', {})


def test_approve_mints_one_step_up_bound_to_the_decision_then_decides_with_it(board):
    narrowed = {'rules': [{'resourceType': 'task', 'selectorForm': 'exact', 'selectorIds': [TASK], 'verbs': ['read']}]}
    result = cli(board, 'approval', 'approve', APPROVAL, '--change-file', change_file(board, narrowed), password='correct horse')
    assert result.returncode == 0, result.stderr
    assert sent(-2) == ('POST', '/auth/step-up', {'password': 'correct horse', 'action': 'approval.decide', 'targetId': APPROVAL})
    assert sent(-1) == ('POST', f'/approvals/{APPROVAL}/approve', {'editedChange': narrowed, 'stepUpToken': 'step-up-token-2'})
    assert 'correct horse' not in result.stdout + result.stderr


def test_deny_carries_its_reason_and_the_step_up(board):
    result = cli(board, 'approval', 'deny', APPROVAL, '--reason', 'not for this run', password='correct horse')
    assert result.returncode == 0, result.stderr
    assert sent(-1) == ('POST', f'/approvals/{APPROVAL}/deny', {'reason': 'not for this run', 'stepUpToken': 'step-up-token-2'})


def test_a_refused_step_up_decides_nothing(board):
    Stub.answers[('POST', '/auth/step-up')] = (401, {'error': 'Unauthorized', 'message': 'Invalid password'})
    result = cli(board, 'approval', 'approve', APPROVAL, password='wrong')
    assert result.returncode == 3
    assert 'Invalid password' in result.stderr
    assert [call['path'] for call in Stub.calls] == ['/auth/step-up']


def test_a_refusal_prints_its_code_and_exits_with_the_stable_code(board):
    Stub.answers[('POST', f'/approvals/{APPROVAL}/approve')] = (403, {
        'code': 'SELF_DECISION_REFUSED', 'message': 'you may not decide this change', 'rule': 'section 5.5'})
    result = cli(board, 'approval', 'approve', APPROVAL, password='correct horse')
    assert result.returncode == 3
    assert '[SELF_DECISION_REFUSED]' in result.stderr
    Stub.answers[('GET', f'/approvals/{APPROVAL}')] = (404, {'code': 'APPROVAL_NOT_FOUND', 'message': 'No such approval'})
    assert cli(board, 'approval', 'show', APPROVAL).returncode == 4
    Stub.answers[('POST', '/approvals/requests')] = (409, {'code': 'CHANGE_PENDING', 'message': 'pending'})
    filed = cli(board, 'access', 'request', 'file', '--target-type', 'grant.rows', '--change-file', change_file(board, {}), '--reason', REASON)
    assert filed.returncode == 5
    raw = cli(board, 'approval', 'show', APPROVAL, '--json')
    assert raw.returncode == 4 and json.loads(raw.stdout)['code'] == 'APPROVAL_NOT_FOUND'


def test_the_lifetime_flags_send_the_lifetime_on_filing_and_on_approval(board):
    rules = {'rules': [{'resourceType': 'task', 'selectorForm': 'exact', 'selectorIds': [TASK], 'verbs': ['read']}]}
    filed = cli(board, 'access', 'request', 'file', '--target-type', 'grant.rows', '--change-file', change_file(board, rules),
                '--reason', REASON, '--related-task', TASK, '--lifetime', 'until-task')
    assert filed.returncode == 0, filed.stderr
    assert sent()[2]['lifetime'] == {'choice': 'until-task'}
    approved = cli(board, 'approval', 'approve', APPROVAL, '--lifetime', 'until-date', '--revert-at', '2099-01-01T00:00:00Z',
                   password='correct horse')
    assert approved.returncode == 0, approved.stderr
    assert sent(-1) == ('POST', f'/approvals/{APPROVAL}/approve',
                        {'lifetime': {'choice': 'until-date', 'revertAt': '2099-01-01T00:00:00Z'}, 'stepUpToken': 'step-up-token-2'})


def test_a_revert_date_without_a_lifetime_is_a_usage_error_and_sends_nothing(board):
    result = cli(board, 'access', 'request', 'file', '--target-type', 'identity.role', '--change-file', change_file(board, {'role': 'user'}),
                 '--reason', REASON, '--revert-at', '2099-01-01T00:00:00Z')
    assert result.returncode == 2
    assert Stub.calls == []


def test_session_bulk_access_request_and_shown_digest_approval(board, tmp_path):
    change = str(tmp_path / 'change.json')
    Path(change).write_text(json.dumps({'verifierPrincipalId': TASK}), encoding='utf-8')
    selector = str(tmp_path / 'selector.json')
    Path(selector).write_text(json.dumps({'scopeType': 'task', 'projectId': TASK}), encoding='utf-8')
    digest = 'b' * 64

    prev = cli(board, 'access', 'request', 'preview-bulk', '--target-type', 'task.roles',
               '--target-ids', TASK, '--change-file', change, '--on-ineligible', 'skip')
    assert prev.returncode == 0, prev.stderr
    assert sent() == ('POST', '/approvals/requests/preview-bulk', {
        'targetType': 'task.roles', 'change': {'verifierPrincipalId': TASK},
        'targetIds': [TASK], 'onIneligible': 'skip',
    })

    filed = cli(board, 'access', 'request', 'file-bulk', '--target-type', 'task.roles',
                '--selector-file', selector, '--change-file', change, '--reason', REASON,
                '--expected-preview-hash', digest)
    assert filed.returncode == 0, filed.stderr
    assert sent() == ('POST', '/approvals/requests/bulk', {
        'targetType': 'task.roles', 'change': {'verifierPrincipalId': TASK},
        'selector': {'scopeType': 'task', 'projectId': TASK},
        'reason': REASON, 'expectedPreviewHash': digest,
    })

    items = cli(board, 'access', 'request', 'bulk-items', APPROVAL, '--cursor', '0', '--limit', '10', '--filter', 'all')
    assert items.returncode == 0, items.stderr
    assert sent() == ('GET', f'/approvals/{APPROVAL}/bulk-items?cursor=0&limit=10&filter=all', None)

    approved = cli(board, 'approval', 'approve', APPROVAL, '--shown-digest', digest, password='correct horse')
    assert approved.returncode == 0, approved.stderr
    assert sent(-1) == ('POST', f'/approvals/{APPROVAL}/approve', {'shownDigest': digest, 'stepUpToken': 'step-up-token-2'})

    bad_uuid = cli(board, 'access', 'request', 'bulk-items', 'not-a-uuid')
    assert bad_uuid.returncode == 2
    bad_digest = cli(board, 'approval', 'approve', APPROVAL, '--shown-digest', 'not-hex64', password='correct horse')
    assert bad_digest.returncode == 2
