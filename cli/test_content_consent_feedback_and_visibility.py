"""CC-5 CLI contract tests for Verifier move --notes atomic feedback, contentHold visibility, diff display, and warnings[] on edits."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-1111-4111-8111-111111111111"
SUBTASK_ID = "22222222-2222-4222-8222-222222222222"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_cc5",
        importlib.machinery.SourceFileLoader("relayhall_cli_cc5", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def run_cli(monkeypatch, argv, responder):
    calls = []

    def fake_api(method, path, data=None, **kwargs):
        calls.append((method, path, data))
        return responder(method, path, data) if callable(responder) else responder

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)

    out = io.StringIO()
    err = io.StringIO()
    old_argv = sys.argv
    sys.argv = ["relayhall"] + argv
    code = 0
    try:
        with redirect_stdout(out), redirect_stderr(err):
            cli.main()
    except SystemExit as exc:
        code = int(exc.code) if exc.code is not None else 0
    finally:
        sys.argv = old_argv
    return code, calls, out.getvalue(), err.getvalue()


def test_get_prints_owner_content_hold_details(monkeypatch):
    task_payload = {
        "success": True,
        "task": {
            "id": TASK_ID,
            "title": "Demo Task",
            "status": "todo",
            "priority": "normal",
            "autoStart": True,
            "contentHold": {
                "held": True,
                "enforced": True,
                "roles": [
                    {
                        "role": "implementer",
                        "serviceId": "svc-1",
                        "serviceName": "Dev Runner",
                        "differingFields": ["title", "notes"],
                        "since": "2026-12-01T10:45:00.000Z",
                        "changes": [
                            {
                                "field": "title",
                                "since": "2026-12-01T10:45:00.000Z",
                                "changedByPrincipalId": "p-1",
                                "changedByHandle": "alice",
                            }
                        ],
                    }
                ],
            },
        },
    }
    code, calls, out, _ = run_cli(monkeypatch, ["get", TASK_ID], task_payload)
    assert code == 0
    assert calls == [("GET", f"/tasks/{TASK_ID}", None)]
    assert "Content Hold (waiting for owner confirmation)" in out
    assert "Dev Runner" in out
    assert "title, notes" in out
    assert "alice" in out


def test_get_prints_nonreader_generic_content_hold_without_details(monkeypatch):
    task_payload = {
        "success": True,
        "task": {
            "id": TASK_ID,
            "title": "Demo Task",
            "status": "todo",
            "priority": "normal",
            "autoStart": True,
            "contentHold": {
                "held": True,
                "message": "This Task is waiting for a confirmation.",
            },
        },
    }
    code, _, out, _ = run_cli(monkeypatch, ["get", TASK_ID], task_payload)
    assert code == 0
    assert "This Task is waiting for a confirmation." in out
    assert "Content Hold (waiting for owner confirmation)" not in out


def test_move_with_notes_sends_single_atomic_patch_with_feedback(monkeypatch):
    code, calls, out, err = run_cli(
        monkeypatch,
        ["move", TASK_ID, "todo", "--notes", "Please add regression test"],
        {
            "success": True,
            "task": {"id": TASK_ID, "title": "Demo", "status": "todo"},
            "warnings": [
                {"code": "TASK_CONTENT_MAY_HOLD", "message": "Your change may hold this Task until it is confirmed."}
            ],
        },
    )
    assert code == 0
    assert calls == [
        ("GET", f"/tasks/{TASK_ID}", None),
        ("PATCH", f"/tasks/{TASK_ID}", {"status": "todo", "feedback": "Please add regression test"}),
    ]
    assert "Moved:" in out
    assert "Your change may hold this Task until it is confirmed." in err


def test_edit_commands_emit_may_hold_warning_to_stderr(monkeypatch):
    warning_resp = {
        "success": True,
        "task": {"id": TASK_ID, "title": "New title", "status": "todo", "priority": "normal"},
        "subtaskId": SUBTASK_ID,
        "position": 0,
        "order": [SUBTASK_ID],
        "warnings": [
            {"code": "TASK_CONTENT_MAY_HOLD", "message": "Your change may hold this Task until it is confirmed."}
        ],
    }
    for argv in (
        ["update", TASK_ID, "--title", "New title"],
        ["add-subtask", TASK_ID, "New subtask"],
        ["reorder-subtasks", TASK_ID, SUBTASK_ID],
        ["rename-subtask", TASK_ID, SUBTASK_ID, "Renamed subtask"],
    ):
        code, _, _, err = run_cli(monkeypatch, argv, warning_resp)
        assert code == 0
        assert "Your change may hold this Task until it is confirmed." in err


def test_task_content_diff_human_and_subcommand_aliases(monkeypatch):
    consent_resp = {
        "success": True,
        "taskId": TASK_ID,
        "enforced": True,
        "records": [
            {
                "role": "implementer",
                "serviceId": "svc-1",
                "serviceName": "Dev Runner",
                "selectability": "on_approval",
                "differingFields": ["title", "notes"],
                "fields": {
                    "title": {
                        "consentedValue": "Old Title",
                        "currentValue": "New Title",
                        "keptTextCleared": False,
                        "since": "2026-12-01T10:45:00.000Z",
                        "changedByHandle": "alice",
                    },
                    "notes": {
                        "consentedValue": None,
                        "currentValue": "New Notes",
                        "keptTextCleared": True,
                        "keptTextClearedReason": "discard",
                        "since": "2026-12-01T10:50:00.000Z",
                        "changedByHandle": "bob",
                    },
                },
            }
        ],
    }
    code, calls, out, _ = run_cli(monkeypatch, ["task", "content-diff", TASK_ID], consent_resp)
    assert code == 0
    assert calls == [("GET", f"/tasks/{TASK_ID}/content-consent", None)]
    assert "Dev Runner" in out
    assert 'Consented: "Old Title"' in out
    assert 'Current:   "New Title"' in out
    assert "kept old text discarded/cleared (discard)" in out

    code2, calls2, out2, _ = run_cli(monkeypatch, ["task-content-diff", TASK_ID, "--json"], consent_resp)
    assert code2 == 0
    assert calls2 == [("GET", f"/tasks/{TASK_ID}/content-consent", None)]
    assert json.loads(out2)["taskId"] == TASK_ID
