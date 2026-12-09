"""CC-1 CLI contract tests for `relayhall task-content-consent` and `task-content-discard`."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-1111-4111-8111-111111111111"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_content_consent",
        importlib.machinery.SourceFileLoader("relayhall_cli_content_consent", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def run_cli(monkeypatch, argv, payload=None):
    calls = []

    def fake_api(method, path, data=None, **kwargs):
        calls.append((method, path, data))
        return payload if payload is not None else {"success": True, "taskId": TASK_ID}

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)

    out = io.StringIO()
    old_argv = sys.argv
    sys.argv = ["relayhall"] + argv
    try:
        with redirect_stdout(out):
            cli.main()
    finally:
        sys.argv = old_argv
    return calls, out.getvalue()


def test_task_content_consent_reads_route_and_prints_json(monkeypatch):
    payload = {
        "success": True,
        "taskId": TASK_ID,
        "records": [{"role": "implementer", "differingFields": ["description"]}],
    }
    calls, out = run_cli(monkeypatch, ["task-content-consent", TASK_ID, "--json"], payload)
    assert calls == [("GET", f"/tasks/{TASK_ID}/content-consent", None)]
    assert json.loads(out)["records"][0]["differingFields"] == ["description"]


def test_task_content_discard_posts_empty_body_by_default(monkeypatch):
    calls, out = run_cli(
        monkeypatch,
        ["task-content-discard", TASK_ID],
        {"success": True, "taskId": TASK_ID, "discardedFields": 2, "updatedRoles": ["implementer"]},
    )
    assert calls == [("POST", f"/tasks/{TASK_ID}/content-consent/discard", {})]
    assert json.loads(out)["discardedFields"] == 2


def test_task_content_discard_forwards_role_and_field_filters(monkeypatch):
    calls, out = run_cli(
        monkeypatch,
        ["task-content-discard", TASK_ID, "--role", "shepherd", "--field", "notes", "--json"],
        {"success": True, "taskId": TASK_ID, "discardedFields": 1, "updatedRoles": ["shepherd"]},
    )
    assert calls == [("POST", f"/tasks/{TASK_ID}/content-consent/discard", {"role": "shepherd", "field": "notes"})]
    assert json.loads(out)["updatedRoles"] == ["shepherd"]


def test_task_content_discard_rejects_invalid_role_before_request(monkeypatch):
    calls = []
    monkeypatch.setattr(cli, "api", lambda *a, **k: calls.append((a, k)))
    old_argv = sys.argv
    sys.argv = ["relayhall", "task-content-discard", TASK_ID, "--role", "owner"]
    try:
        with pytest.raises(SystemExit) as exc:
            cli.main()
    finally:
        sys.argv = old_argv
    assert exc.value.code == 2
    assert calls == []
