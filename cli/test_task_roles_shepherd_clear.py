"""SD-L1 CLI contract tests for `relayhall task-roles` Shepherd assignment and clearing."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout
from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-1111-4111-8111-111111111111"
SHEPHERD_ID = "22222222-2222-4222-8222-222222222222"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_task_roles_clear",
        importlib.machinery.SourceFileLoader("relayhall_cli_task_roles_clear", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def run_task_roles(monkeypatch, argv):
    calls = []

    def fake_api(method, path, data=None, **kwargs):
        calls.append((method, path, data))
        return {"success": True, "task": {"id": TASK_ID, "shepherdPrincipalId": (data or {}).get("shepherdPrincipalId")}}

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)
    monkeypatch.setattr(cli, "_resolve_principal_id", lambda value: SHEPHERD_ID)

    out = io.StringIO()
    old_argv = sys.argv
    sys.argv = ["relayhall", "task-roles", TASK_ID] + argv
    try:
        with redirect_stdout(out):
            cli.main()
    finally:
        sys.argv = old_argv
    return calls, out.getvalue()


def test_task_roles_clear_shepherd_flag_sends_null(monkeypatch):
    calls, out = run_task_roles(monkeypatch, ["--clear-shepherd"])
    assert calls == [("PATCH", f"/tasks/{TASK_ID}/roles", {"shepherdPrincipalId": None})]
    assert json.loads(out.split("\n", 1)[1])["task"]["shepherdPrincipalId"] is None


def test_task_roles_shepherd_none_keyword_sends_null(monkeypatch):
    calls, _ = run_task_roles(monkeypatch, ["--shepherd", "none"])
    assert calls == [("PATCH", f"/tasks/{TASK_ID}/roles", {"shepherdPrincipalId": None})]


def test_task_roles_shepherd_uuid_sends_uuid(monkeypatch):
    calls, _ = run_task_roles(monkeypatch, ["--shepherd", SHEPHERD_ID])
    assert calls == [("PATCH", f"/tasks/{TASK_ID}/roles", {"shepherdPrincipalId": SHEPHERD_ID})]
