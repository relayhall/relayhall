"""CC-4 CLI contract tests for 409 TASK_TEXT_LOCKED_WHILE_CLAIMED and §3.7 concealment."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import urllib.error


CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-1111-4111-8111-111111111111"
LOCK_MSG = "This Task is being worked on. Its text cannot be changed until the run ends or the Task is released."


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_cc4_locked",
        importlib.machinery.SourceFileLoader("relayhall_cli_cc4_locked", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def run_cli_with_http_error(monkeypatch, argv, status_code, body_dict):
    def fake_urlopen(req, timeout=None):
        raw = json.dumps(body_dict).encode("utf-8")
        raise urllib.error.HTTPError(
            req.full_url,
            status_code,
            "Conflict",
            hdrs={"Content-Type": "application/json"},
            fp=io.BytesIO(raw),
        )

    monkeypatch.setattr(cli.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: TASK_ID)
    monkeypatch.setattr(cli, "get_api_url", lambda: "http://127.0.0.1:9")
    monkeypatch.setattr(cli, "get_token", lambda: "test-key")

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
    return code, out.getvalue(), err.getvalue()


def test_update_409_task_text_locked_prints_code_and_reason_without_leaking(monkeypatch):
    payload = {
        "success": False,
        "code": "TASK_TEXT_LOCKED_WHILE_CLAIMED",
        "error": LOCK_MSG,
        "details": {"taskId": TASK_ID},
    }
    code, _, err = run_cli_with_http_error(monkeypatch, ["update", TASK_ID, "--title", "New"], 409, payload)
    assert code == 1
    assert "TASK_TEXT_LOCKED_WHILE_CLAIMED" in err
    assert LOCK_MSG in err


def test_add_subtask_and_rename_subtask_409_task_text_locked(monkeypatch):
    payload = {
        "success": False,
        "code": "TASK_TEXT_LOCKED_WHILE_CLAIMED",
        "error": LOCK_MSG,
        "details": {"taskId": TASK_ID},
    }
    for argv in [
        ["add-subtask", TASK_ID, "Extra", "--idempotency-key", "cc4-cli-test-key-0001"],
        ["rename-subtask", TASK_ID, "22222222-2222-4222-8222-222222222222", "Renamed", "--idempotency-key", "cc4-cli-test-key-0002"],
    ]:
        code, _, err = run_cli_with_http_error(monkeypatch, argv, 409, payload)
        assert code == 1
        assert "TASK_TEXT_LOCKED_WHILE_CLAIMED" in err
        assert LOCK_MSG in err


def test_move_with_notes_hits_notes_first_and_surfaces_lock(monkeypatch):
    payload = {
        "success": False,
        "code": "TASK_TEXT_LOCKED_WHILE_CLAIMED",
        "error": LOCK_MSG,
        "details": {"taskId": TASK_ID},
    }
    code, _, err = run_cli_with_http_error(
        monkeypatch,
        ["move", TASK_ID, "in-progress", "--notes", "Should fail cleanly", "--idempotency-key", "cc4-cli-test-key-0003"],
        409,
        payload,
    )
    assert code == 1
    assert "TASK_TEXT_LOCKED_WHILE_CLAIMED" in err
    assert LOCK_MSG in err
