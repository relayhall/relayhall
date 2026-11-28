"""Card 4d822b40: `relayhall task-agent-writes ID...` reads GET /tasks/agent-writes.

In-process tests drive the real parser and dispatcher with a recording
``resource_api`` double and read what the verb prints. The wire tests run the CLI
as its own process against an HTTP stub that answers fixed bytes, so the
``--json`` passthrough and the refusal codes are proved across the wire.
"""
import http.server
import importlib.util
import json
import os
import subprocess
import sys
import threading
import unicodedata
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).with_name('relayhall')
loader = SourceFileLoader('task_agent_writes_cli', str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

A = '4d822b40-0000-4000-8000-00000000000a'
B = '4d822b40-0000-4000-8000-00000000000b'
C = '4d822b40-0000-4000-8000-00000000000c'
OBSERVED = '2026-11-13T10:00:00.000Z'


def ids(count):
    return [f'4d822b40-0000-4000-8000-{n:012x}' for n in range(1, count + 1)]


def write(task_id, state, at=None, by=None):
    return {'taskId': task_id, 'state': state, 'at': at, 'by': by}


def envelope(*writes):
    return {'success': True, 'observedAt': OBSERVED, 'staleAfterMs': 540000, 'writes': list(writes)}


def run(monkeypatch, capsys, argv, status=200, body=None):
    calls = []

    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, body if isinstance(body, str) else json.dumps(body if body is not None else envelope())

    monkeypatch.setattr(cli, 'resource_api', resource_api)
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'task-agent-writes', *argv])
    code = 0
    try:
        cli.main()
    except SystemExit as exit_:
        code = exit_.code
    captured = capsys.readouterr()
    return calls, code, captured.out, captured.err


def test_the_request_is_one_get_with_the_ids_in_order(monkeypatch, capsys):
    calls, code, _, _ = run(monkeypatch, capsys, [A, B])
    assert code == 0
    assert calls == [('GET', f'/tasks/agent-writes?ids={A},{B}', None)]


def test_active_state_time_and_connector_label(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:58:30.000Z', {'kind': 'connector', 'label': 'Turbo Claude Code'}))
    _, code, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert code == 0
    assert f'{A}  active  1 min ago, 2026-11-13T09:58:30.000Z  by Turbo Claude Code' in out


def test_agent_kind_prints_the_label_the_server_sent(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:58.000Z', {'kind': 'agent', 'label': 'Turbo run agent'}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert 'just now, 2026-11-13T09:59:58.000Z  by Turbo run agent' in out


def test_stale_state_shows_age_and_exact_time(monkeypatch, capsys):
    body = envelope(write(A, 'stale', '2026-11-13T09:30:00.000Z', {'kind': 'connector', 'label': 'Turbo'}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert f'{A}  stale  30 min ago, 2026-11-13T09:30:00.000Z  by Turbo' in out


def test_none_state_has_no_time_and_no_who(monkeypatch, capsys):
    _, _, out, _ = run(monkeypatch, capsys, [A], body=envelope(write(A, 'none')))
    assert f'  {A}  none\n' in out
    assert ' by ' not in out
    assert ' ago' not in out


def test_hidden_label_prints_an_agent_and_nothing_else_about_who(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:00.000Z', {'kind': 'hidden', 'label': None}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert '  by an agent\n' in out
    assert 'null' not in out.lower() and 'None' not in out


def test_a_connector_with_no_label_is_not_given_a_name(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:00.000Z', {'kind': 'connector', 'label': None}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert 'by no label sent' in out


def test_an_omitted_id_is_not_shown_and_never_called_none_or_missing(monkeypatch, capsys):
    body = envelope(write(A, 'none'))
    _, code, out, _ = run(monkeypatch, capsys, [A, B], body=body)
    assert code == 0
    line = [row for row in out.splitlines() if B in row][0]
    assert 'not shown' in line
    assert 'none' not in line
    low = line.lower()
    assert 'does not exist' not in low and 'no such' not in low and 'not found' not in low


def test_an_empty_answer_shows_every_requested_id_as_not_shown(monkeypatch, capsys):
    _, _, out, _ = run(monkeypatch, capsys, [A, B], body=envelope())
    assert out.count('not shown') == 2


def test_one_hundred_ids_are_sent_and_one_hundred_and_one_are_refused_locally(monkeypatch, capsys):
    calls, code, _, _ = run(monkeypatch, capsys, ids(100))
    assert code == 0 and len(calls) == 1
    calls, code, out, err = run(monkeypatch, capsys, ids(101))
    assert code == 2 and calls == []
    assert 'up to 100 Task UUIDs' in err and 'got 101' in err and out == ''


def test_the_limit_counts_raw_ids_as_the_board_does(monkeypatch, capsys):
    raw = ids(100) + [ids(1)[0]]
    calls, code, _, err = run(monkeypatch, capsys, raw)
    assert code == 2 and calls == [] and 'got 101' in err


def test_duplicate_ids_are_sent_once_and_printed_once(monkeypatch, capsys):
    body = envelope(write(A, 'none'))
    calls, _, out, _ = run(monkeypatch, capsys, [A, B, A.upper()], body=body)
    assert calls[0][1] == f'/tasks/agent-writes?ids={A},{B}'
    assert out.count(B) == 1 and out.count(f'  {A}') == 1


def test_commas_inside_one_argument_also_split(monkeypatch, capsys):
    calls, _, _, _ = run(monkeypatch, capsys, [f'{A},{B}', C])
    assert calls[0][1] == f'/tasks/agent-writes?ids={A},{B},{C}'


@pytest.mark.parametrize('bad', ['not-a-uuid', 'd56e58e1', A[:-1], f'{A}x', '../etc', f'{A}&x=1'])
def test_a_malformed_id_is_a_usage_error_and_nothing_is_sent(monkeypatch, capsys, bad):
    calls, code, _, err = run(monkeypatch, capsys, [A, bad])
    assert code == 2 and calls == []
    assert 'exact UUID' in err


def test_a_refusal_prints_message_and_code_as_sent_with_the_validation_exit(monkeypatch, capsys):
    body = {'success': False, 'code': 'INVALID_ACTIVITY_IDS', 'error': 'ids must be a comma-separated list of up to 100 Task UUIDs'}
    _, code, out, err = run(monkeypatch, capsys, [A], status=400, body=body)
    assert code == 6 and out == ''
    assert 'ids must be a comma-separated list of up to 100 Task UUIDs [INVALID_ACTIVITY_IDS]' in err


def test_the_503_is_shown_as_sent(monkeypatch, capsys):
    body = {'success': False, 'code': 'TASK_AGENT_WRITES_UNAVAILABLE', 'error': 'Task agent writes could not be read', 'errorId': 'e1'}
    _, code, out, err = run(monkeypatch, capsys, [A], status=503, body=body)
    assert code == 7 and out == ''
    assert 'Task agent writes could not be read [TASK_AGENT_WRITES_UNAVAILABLE]' in err


def test_json_prints_the_servers_bytes_unchanged(monkeypatch, capsys):
    raw = ('{"success":true,  "observedAt":"x","writes":[{"taskId":"%s","state":"none","at":null,"by":null}],'
           '"extra":"\\u001b[31m"}') % A
    _, code, out, _ = run(monkeypatch, capsys, [A, '--json'], body=raw)
    assert code == 0
    assert out == raw + '\n'


HOSTILE = 'evil\x1b[31m\x1b]0;pwned\x07<script>alert(1)</script>[x](http://e.example) **b**‮ \r\x00end'


def test_a_label_with_control_characters_and_markup_is_rendered_inert(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:00.000Z', {'kind': 'connector', 'label': HOSTILE}))
    _, code, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert code == 0
    assert '\x1b' not in out and '\x07' not in out and '\r' not in out and '\x00' not in out
    assert all(unicodedata.category(ch) not in ('Cc', 'Cf', 'Zl', 'Zp') for ch in out if ch != '\n')
    assert '<script>alert(1)</script>[x](http://e.example) **b**' in out
    assert out.count('\n') == 2


def test_other_server_strings_are_cleaned_too_and_a_long_label_is_cut(monkeypatch, capsys):
    body = envelope(write('x\x1b[2Jid', 'act\x1bive', '2026-11-13T09:59:00.000Z', {'kind': 'connector', 'label': 'L' * 500}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert '\x1b' not in out
    assert 'L' * 201 not in out and 'L' * 150 in out


def test_the_label_never_executes_as_a_format_string(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:00.000Z', {'kind': 'connector', 'label': '{0} %s {x}'}))
    _, code, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert code == 0 and 'by {0} %s {x}' in out


def test_an_unreadable_time_is_printed_without_an_invented_age(monkeypatch, capsys):
    body = envelope(write(A, 'active', 'yesterday-ish', {'kind': 'connector', 'label': 'T'}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert f'{A}  active  yesterday-ish  by T' in out


# -- across the wire ---------------------------------------------------------

class _Stub(http.server.BaseHTTPRequestHandler):
    seen = []
    reply = (200, b'{}')

    def do_GET(self):
        type(self).seen.append((self.path, self.headers.get('Authorization')))
        status, raw = type(self).reply
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *args):
        pass


@pytest.fixture
def stub(tmp_path):
    _Stub.seen = []
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), _Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = {k: v for k, v in os.environ.items() if not k.startswith('RELAYHALL_')}
    env.update({'RELAYHALL_TOKEN': 'stub-token', 'RELAYHALL_CONFIG_DIR': str(tmp_path), 'HOME': str(tmp_path)})

    def call(*argv):
        return subprocess.run([sys.executable, str(CLI_PATH), '--api', f'http://127.0.0.1:{server.server_address[1]}', *argv],
                              capture_output=True, text=True, env=env, timeout=60)
    yield call
    server.shutdown()


def test_wire_503_is_shown_as_sent(stub):
    _Stub.reply = (503, json.dumps({'success': False, 'code': 'TASK_AGENT_WRITES_UNAVAILABLE',
                                    'error': 'Task agent writes could not be read'}).encode())
    result = stub('task-agent-writes', A)
    assert result.returncode == 7
    assert 'Task agent writes could not be read [TASK_AGENT_WRITES_UNAVAILABLE]' in result.stderr
    assert _Stub.seen == [(f'/tasks/agent-writes?ids={A}', 'Bearer stub-token')]


def test_wire_json_is_the_response_body_unchanged(stub):
    raw = b'{"success":true,"observedAt":"%s","staleAfterMs":540000,"writes":[]}' % OBSERVED.encode()
    _Stub.reply = (200, raw)
    result = stub('task-agent-writes', A, '--json')
    assert result.returncode == 0
    assert result.stdout == raw.decode() + '\n'


def test_wire_human_output_end_to_end(stub):
    _Stub.reply = (200, json.dumps(envelope(write(A, 'active', '2026-11-13T09:59:00.000Z',
                                                  {'kind': 'hidden', 'label': None}))).encode())
    result = stub('task-agent-writes', A, B)
    assert result.returncode == 0, result.stderr
    assert f'{A}  active  1 min ago, 2026-11-13T09:59:00.000Z  by an agent' in result.stdout
    assert f'{B}  not shown' in result.stdout


# -- round 2 (reviewer's blocker and leftovers on this verb) -----------------

HOSTILE_ERR = ('\x1b[31mRED\x1b[0m\x1b]0;TITLE\x07\x1b]52;c;ZXZpbA==\x07\x1b]8;;http://evil\x1b\\link\x1b]8;;\x1b\\'
               '\x1b[2J\x9b31m\r\bOVER‮RTL⁦iso⁩​zw ls\x00nul\x7fdel')


def assert_inert(text):
    """Nothing a terminal would act on: no control, format, separator or surrogate character (newline and tab aside)."""
    bad = sorted({hex(ord(ch)) for ch in text
                  if ch not in '\n\t' and unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp', 'Cs')})
    assert bad == [], bad


def hostile_envelope(code):
    return {'success': False, 'code': code + HOSTILE_ERR, 'error': HOSTILE_ERR, 'message': HOSTILE_ERR,
            'suggestion': HOSTILE_ERR, 'file': {'targetType': HOSTILE_ERR, 'cli': HOSTILE_ERR},
            'errorId': HOSTILE_ERR}


@pytest.mark.parametrize('status,code', [(400, 'INVALID_ACTIVITY_IDS'), (503, 'TASK_AGENT_WRITES_UNAVAILABLE'),
                                         (401, 'X'), (403, 'X'), (500, 'X')])
def test_a_hostile_refusal_reaches_stderr_as_inert_text(monkeypatch, capsys, status, code):
    _, rc, out, err = run(monkeypatch, capsys, [A], status=status, body=hostile_envelope(code))
    assert rc != 0 and out == ''
    assert_inert(err)
    assert 'RED' in err and '[31m' in err and 'nul' in err and 'del' in err
    assert code in err


def test_the_shared_strip_does_not_cut_a_long_error_message(monkeypatch, capsys):
    _, _, _, err = run(monkeypatch, capsys, [A], status=400, body={'success': False, 'error': 'M' * 600})
    assert 'M' * 600 in err


def test_plain_error_text_is_printed_exactly_as_before(monkeypatch, capsys):
    body = {'success': False, 'code': 'INVALID_ACTIVITY_IDS', 'error': 'ids must be a list', 'suggestion': 'try again'}
    _, _, _, err = run(monkeypatch, capsys, [A], status=400, body=body)
    assert err == '❌ ids must be a list [INVALID_ACTIVITY_IDS]\n   \U0001f4a1 try again\n'


def test_a_newline_in_error_text_prints_as_a_visible_mark_on_one_line(monkeypatch, capsys):
    # Round 3: the board's error text stays on the line the CLI's marker starts (a newline was kept in round 2).
    body = {'success': False, 'code': 'INVALID_ACTIVITY_IDS', 'error': 'two\nlines\tand a tab', 'suggestion': 'try again'}
    _, _, _, err = run(monkeypatch, capsys, [A], status=400, body=body)
    assert err == '❌ two ⏎ lines and a tab [INVALID_ACTIVITY_IDS]\n   \U0001f4a1 try again\n'


def test_a_lone_surrogate_in_a_label_is_stripped_and_the_run_ends_normally(monkeypatch, capsys):
    body = json.dumps(envelope(write(A, 'active', '2026-11-13T09:59:00.000Z', {'kind': 'connector', 'label': 'a\ud800b'})))
    _, code, out, err = run(monkeypatch, capsys, [A], body=body)
    assert code == 0 and 'by ab' in out and 'Traceback' not in err
    out.encode('utf-8')  # the whole output is encodable


def test_a_naive_time_against_an_aware_clock_does_not_raise(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:00', {'kind': 'connector', 'label': 'T'}))
    _, code, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert code == 0
    assert f'{A}  active  2026-11-13T09:59:00  by T' in out


def test_a_time_later_than_the_clock_beyond_the_skew_is_not_just_now(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T11:00:00.000Z', {'kind': 'connector', 'label': 'T'}))
    _, code, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert code == 0
    assert 'just now' not in out and ' ago' not in out
    assert f'{A}  active  2026-11-13T11:00:00.000Z  by T' in out


def test_a_time_within_the_skew_tolerance_is_still_just_now(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T10:00:04.000Z', {'kind': 'connector', 'label': 'T'}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert 'just now, 2026-11-13T10:00:04.000Z' in out


def test_kind_hidden_with_a_label_still_prints_an_agent(monkeypatch, capsys):
    body = envelope(write(A, 'active', '2026-11-13T09:59:00.000Z', {'kind': 'hidden', 'label': 'SECRETNAME'}))
    _, _, out, _ = run(monkeypatch, capsys, [A], body=body)
    assert '  by an agent\n' in out and 'SECRETNAME' not in out


@pytest.mark.parametrize('raw', [
    b'\xff\xfe{"success":true,"writes":[]}',
    b'[1, 2]',
    b'\x1b[31mnot json',
    b'{"success":false,"writes":[]}',
    b'{"success":true}',
    b'{"success":true,"writes":["x"]}',
    b'null',
])
def test_wire_an_unexpected_200_is_an_error_not_every_id_not_shown(stub, raw):
    _Stub.reply = (200, raw)
    result = stub('task-agent-writes', A)
    assert result.returncode == 7
    assert result.stdout == ''
    assert "not an agent-writes answer" in result.stderr and 'Traceback' not in result.stderr
    assert_inert(result.stderr)


def test_wire_invalid_utf8_in_a_refusal_is_the_same_error(stub):
    _Stub.reply = (500, b'{"error":"\xff"}')
    result = stub('task-agent-writes', A)
    assert result.returncode == 7 and 'Traceback' not in result.stderr


def test_wire_a_lone_surrogate_label_ends_normally(stub):
    _Stub.reply = (200, b'{"success":true,"observedAt":"2026-11-13T10:00:00Z","writes":[{"taskId":"' + A.encode()
                   + b'","state":"active","at":"2026-11-13T09:59:00Z","by":{"kind":"connector","label":"a\\ud800b"}}]}')
    result = stub('task-agent-writes', A)
    assert result.returncode == 0 and 'Traceback' not in result.stderr and 'by ab' in result.stdout


def test_wire_a_surrogate_in_a_refusal_message_does_not_crash(stub):
    _Stub.reply = (400, b'{"error":"a\\ud800b","code":"INVALID_ACTIVITY_IDS"}')
    result = stub('task-agent-writes', A)
    assert result.returncode == 6 and 'Traceback' not in result.stderr
    assert 'ab [INVALID_ACTIVITY_IDS]' in result.stderr


# the shared fix: other verbs' error paths are inert too

def wire_hostile(stub, status, *argv):
    _Stub.reply = (status, json.dumps(hostile_envelope('REFUSED')).encode())
    return stub(*argv)


def test_wire_the_resource_family_error_path_is_inert(stub):
    result = wire_hostile(stub, 400, 'services')
    assert result.returncode == 6
    assert_inert(result.stderr)
    assert 'RED' in result.stderr


def test_wire_the_api_helper_error_path_is_inert(stub):
    result = wire_hostile(stub, 400, 'task-stream', A)
    assert result.returncode == 1
    assert_inert(result.stderr)
    assert 'RED' in result.stderr


def test_wire_the_api_helper_non_json_error_body_is_inert(stub):
    _Stub.reply = (500, b'\x1b]0;pwn\x07oops\x1b[2J')
    result = stub('task-stream', A)
    assert result.returncode == 1
    assert_inert(result.stderr)
    assert 'oops' in result.stderr


def test_the_named_session_family_error_path_is_inert(capsys):
    sys.path.insert(0, str(CLI_PATH.parent))
    import relayhall_session
    with pytest.raises(SystemExit) as stopped:
        relayhall_session.finish(400, json.dumps(hostile_envelope('REFUSED') | {'rule': HOSTILE_ERR}), False)
    assert stopped.value.code != 0
    err = capsys.readouterr().err
    assert_inert(err)
    assert 'RED' in err and 'REFUSED' in err


def test_the_handoff_refusal_text_is_inert():
    sys.path.insert(0, str(CLI_PATH.parent))
    import relayhall_handoff
    failure = relayhall_handoff.refusal_of(400, json.dumps({'error': HOSTILE_ERR}), 'brief')
    assert_inert(str(failure))
    assert 'RED' in str(failure)


def test_the_connector_refusal_text_is_inert():
    sys.path.insert(0, str(CLI_PATH.parent))
    import relayhall_connector
    text = relayhall_connector._refusal({'error': HOSTILE_ERR})
    assert_inert(text)
    assert 'RED' in text
