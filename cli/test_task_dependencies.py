"""Card a5ff4546 (owner ruling E766, four planes E537): the CLI Dependency verbs.

``add-dep``, ``remove-dep`` and ``deps`` are the CLI lane of the dashboard's
Relations controls and of ``relayhall_task_dependency_add`` / ``_remove``. Each
test drives the real parser and dispatcher (``main()``) and asserts the exact
request: the same POST and DELETE routes the dashboard and the MCP tools send,
so the board door decides for every plane. A refusal from the door is printed
with its stable code and exits 1.
"""
import importlib.util
import io
import json
import sys
import urllib.error
from importlib.machinery import SourceFileLoader
from pathlib import Path

CLI_PATH = Path(__file__).with_name('relayhall')
loader = SourceFileLoader('task_dependencies_cli', str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

T = 'a5ff4546-3f51-411b-be1d-ad3ad8721d63'
D = '11111111-1111-4111-8111-111111111111'


def run(monkeypatch, argv, response=None):
    calls = []

    def api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        calls.append((method, path, data))
        return response if response is not None else {'success': True}

    monkeypatch.setattr(cli, 'api', api)
    monkeypatch.setattr(cli, 'resolve_task_id', lambda value: value)
    monkeypatch.delenv('RELAYHALL_AGENT', raising=False)
    monkeypatch.setattr(sys, 'argv', ['relayhall', *argv])
    code = 0
    try:
        cli.main()
    except SystemExit as exit_:
        code = exit_.code
    return calls, code


def test_add_dep_posts_the_shared_route(monkeypatch, capsys):
    calls, code = run(monkeypatch, ['add-dep', T, D], response={
        'success': True, 'taskId': T, 'blocked': True, 'dependsOn': [{'id': D, 'title': 'Ship the door', 'status': 'todo'}]})
    assert code == 0
    assert calls == [('POST', f'/tasks/{T}/dependencies', {'dependsOn': D})]
    out = capsys.readouterr().out
    assert 'Ship the door [todo]' in out
    assert 'BLOCKED' in out


def test_remove_dep_deletes_the_shared_route(monkeypatch, capsys):
    calls, code = run(monkeypatch, ['remove-dep', T, D], response={'success': True, 'taskId': T, 'removed': D})
    assert code == 0
    assert calls == [('DELETE', f'/tasks/{T}/dependencies/{D}', None)]
    assert 'no longer depends on' in capsys.readouterr().out


def test_deps_reads_both_directions(monkeypatch, capsys):
    calls, code = run(monkeypatch, ['deps', T], response={
        'success': True, 'blocked': False,
        'dependsOn': [{'id': D, 'title': 'Ship the door', 'status': 'completed'}],
        'blockedBy': [{'id': 'bbbbbbbb-0000-4000-8000-000000000000', 'title': 'Waits on this', 'status': 'todo'}]})
    assert code == 0
    assert calls == [('GET', f'/tasks/{T}/dependencies', None)]
    out = capsys.readouterr().out
    assert 'Ship the door' in out
    assert 'Waits on this' in out


def refuse(monkeypatch, status, body):
    """Answer the real ``api`` with an HTTP refusal, as the door sends it."""
    def urlopen(request, timeout=30):
        raise urllib.error.HTTPError(request.full_url, status, 'refused', {}, io.BytesIO(json.dumps(body).encode()))
    monkeypatch.setattr(cli.urllib.request, 'urlopen', urlopen)
    monkeypatch.setattr(cli, 'get_token', lambda: 'rh_test_token')
    monkeypatch.setattr(cli, 'get_api_url', lambda: 'http://board.invalid')
    monkeypatch.setattr(cli, 'resolve_task_id', lambda value: value)
    monkeypatch.delenv('RELAYHALL_AGENT', raising=False)


def run_real(monkeypatch, argv):
    monkeypatch.setattr(sys, 'argv', ['relayhall', *argv])
    try:
        cli.main()
    except SystemExit as exit_:
        return exit_.code
    return 0


def test_a_cycle_refusal_is_printed_with_its_code(monkeypatch, capsys):
    refuse(monkeypatch, 400, {'success': False, 'code': 'CIRCULAR_DEPENDENCY', 'error': f'Circular dependency detected: {T} -> {D}'})
    assert run_real(monkeypatch, ['add-dep', T, D]) == 1
    captured = capsys.readouterr()
    assert '[CIRCULAR_DEPENDENCY]' in captured.err
    assert 'Added dependency' not in captured.out


def test_a_removal_refused_by_the_admin_ceiling_is_printed_with_its_code(monkeypatch, capsys):
    refuse(monkeypatch, 403, {'success': False, 'code': 'FORBIDDEN', 'error': 'This identity is not authorized for the requested resource'})
    assert run_real(monkeypatch, ['remove-dep', T, D]) == 1
    assert '[FORBIDDEN]' in capsys.readouterr().err


def test_a_concealed_task_is_the_same_not_found(monkeypatch, capsys):
    refuse(monkeypatch, 404, {'success': False, 'code': 'RESOURCE_NOT_FOUND', 'error': 'Resource not found'})
    assert run_real(monkeypatch, ['add-dep', T, D]) == 1
    assert '[RESOURCE_NOT_FOUND]' in capsys.readouterr().err
