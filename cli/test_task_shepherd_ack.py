"""Unit tests for SD-A1 CLI --acknowledge-shepherd and T6 non-bypass behaviour."""
import importlib.machinery
import importlib.util
import io
import json
import sys
import urllib.error
from pathlib import Path

import pytest

CLI_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CLI_DIR))


def load_cli():
    loader = importlib.machinery.SourceFileLoader("relayhall_cli_sda1", str(CLI_DIR / "relayhall"))
    spec = importlib.util.spec_from_loader("relayhall_cli_sda1", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def make_409():
    body = json.dumps({
        "success": False,
        "code": "TASK_SHEPHERDED",
        "error": "Task is actively shepherded by another principal",
        "details": {
            "taskId": "11111111-1111-4111-8111-111111111111",
            "shepherdPrincipalId": "22222222-2222-4222-8222-222222222222",
            "handle": "shep-bot",
            "kind": "service",
            "act": "patch",
        },
    }).encode()
    return urllib.error.HTTPError("http://localhost/api/tasks/11111111-1111-4111-8111-111111111111", 409, "Conflict", {}, io.BytesIO(body))


class FakeResponse:
    def __init__(self, payload):
        self._raw = json.dumps(payload).encode()

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def setup_cli(monkeypatch, calls, handler):
    mod = load_cli()
    mod._CLI_TOKEN = "rh_test_token"
    mod._CLI_API = "http://localhost:3001/api"
    mod._GLOBAL_YES = False
    mod._GLOBAL_ACKNOWLEDGE_SHEPHERD = False

    def fake_urlopen(req, timeout=30):
        raw_body = json.loads(req.data.decode()) if req.data else None
        calls.append((req.get_method(), req.full_url, raw_body))
        return handler(req.get_method(), req.full_url, raw_body)

    monkeypatch.setattr(mod.urllib.request, "urlopen", fake_urlopen)
    return mod


def test_t6_yes_does_not_acknowledge_or_bypass(monkeypatch):
    calls = []
    mod = setup_cli(monkeypatch, calls, lambda *_: (_ for _ in ()).throw(make_409()))
    monkeypatch.delenv("RELAYHALL_AGENT", raising=False)
    monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(mod.sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(mod.sys, "argv", ["relayhall", "--yes", "update", "11111111-1111-4111-8111-111111111111", "--title", "x"])
    with pytest.raises(SystemExit) as exc:
        mod.main()
    assert exc.value.code == 1
    assert len(calls) == 1
    assert "acknowledgeShepherd" not in (calls[0][2] or {})


def test_t6_agent_flag_and_env_refuse_without_bypass(monkeypatch):
    for argv, env in [
        (["relayhall", "--agent", "update", "11111111-1111-4111-8111-111111111111", "--title", "x"], None),
        (["relayhall", "update", "11111111-1111-4111-8111-111111111111", "--title", "x"], "1"),
    ]:
        calls = []
        mod = setup_cli(monkeypatch, calls, lambda *_: (_ for _ in ()).throw(make_409()))
        if env is None:
            monkeypatch.delenv("RELAYHALL_AGENT", raising=False)
        else:
            monkeypatch.setenv("RELAYHALL_AGENT", env)
        monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
        monkeypatch.setattr(mod.sys.stdout, "isatty", lambda: True)
        monkeypatch.setattr(mod.sys, "argv", argv)
        with pytest.raises(SystemExit) as exc:
            mod.main()
        assert exc.value.code == 1
        assert len(calls) == 1
        assert "acknowledgeShepherd" not in (calls[0][2] or {})


def test_t6_non_tty_refuses_without_prompting(monkeypatch):
    calls = []
    mod = setup_cli(monkeypatch, calls, lambda *_: (_ for _ in ()).throw(make_409()))
    monkeypatch.delenv("RELAYHALL_AGENT", raising=False)
    monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: False)
    monkeypatch.setattr(mod.sys.stdout, "isatty", lambda: False)
    monkeypatch.setattr("builtins.input", lambda *_: (_ for _ in ()).throw(AssertionError("should not prompt non-TTY")))
    monkeypatch.setattr(mod.sys, "argv", ["relayhall", "task-arm", "11111111-1111-4111-8111-111111111111", "--idempotency-key", "k" * 20])
    with pytest.raises(SystemExit) as exc:
        mod.main()
    assert exc.value.code == 1
    assert len(calls) == 1


def test_t6_interactive_tty_prompts_and_retries_only_on_y(monkeypatch):
    # Answer 'n' -> no retry, exits 1
    calls = []
    mod = setup_cli(monkeypatch, calls, lambda *_: (_ for _ in ()).throw(make_409()))
    monkeypatch.delenv("RELAYHALL_AGENT", raising=False)
    monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(mod.sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda _msg: "n")
    monkeypatch.setattr(mod.sys, "argv", ["relayhall", "task-park", "11111111-1111-4111-8111-111111111111", "--idempotency-key", "k" * 20])
    with pytest.raises(SystemExit) as exc:
        mod.main()
    assert exc.value.code == 1
    assert len(calls) == 1

    # Answer 'y' -> retries once with acknowledgeShepherd: True
    calls2 = []
    def handler2(_m, _u, body):
        if not (body and body.get("acknowledgeShepherd") is True):
            raise make_409()
        return FakeResponse({"success": True, "task": {"id": "11111111-1111-4111-8111-111111111111"}})

    mod2 = setup_cli(monkeypatch, calls2, handler2)
    monkeypatch.delenv("RELAYHALL_AGENT", raising=False)
    monkeypatch.setattr(mod2.sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(mod2.sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda _msg: "y")
    monkeypatch.setattr(mod2.sys, "argv", ["relayhall", "task-park", "11111111-1111-4111-8111-111111111111", "--idempotency-key", "k" * 20])
    mod2.main()
    assert len(calls2) == 2
    assert calls2[1][2]["acknowledgeShepherd"] is True


def test_acknowledge_shepherd_flag_forwards_across_subcommands_and_blueprint_setup(monkeypatch, tmp_path):
    calls = []
    mod = setup_cli(monkeypatch, calls, lambda _m, _u, _b: FakeResponse({"success": True, "task": {"id": "11111111-1111-4111-8111-111111111111", "title": "T", "status": "todo", "subtasks": []}, "setup": True, "status": 200, "instantiationId": "33333333-3333-4333-8333-333333333333", "taskIds": ["11111111-1111-4111-8111-111111111111"], "warrantId": "44444444-4444-4444-8444-444444444444", "assigned": True, "armed": False}))
    monkeypatch.delenv("RELAYHALL_AGENT", raising=False)

    # Subcommand placement
    monkeypatch.setattr(mod.sys, "argv", ["relayhall", "update", "11111111-1111-4111-8111-111111111111", "--title", "New", "--acknowledge-shepherd"])
    mod.main()
    # Global placement before subcommand
    monkeypatch.setattr(mod.sys, "argv", ["relayhall", "--acknowledge-shepherd", "task-claim", "11111111-1111-4111-8111-111111111111"])
    mod.main()
    # DELETE endpoint (remove-dep)
    monkeypatch.setattr(mod.sys, "argv", ["relayhall", "remove-dep", "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "--acknowledge-shepherd"])
    mod.main()
    # Blueprint setup with --acknowledge-shepherd
    plan_file = tmp_path / "plan.json"
    plan_file.write_text(json.dumps({
        "success": True,
        "plan": {
            "instantiationId": "33333333-3333-4333-8333-333333333333",
            "projectId": "55555555-5555-4555-8555-555555555555",
            "warrantId": "44444444-4444-4444-8444-444444444444",
            "allParked": True,
            "assignmentOnly": True,
            "confirmationHash": "a" * 64,
            "tasks": [{"id": "11111111-1111-4111-8111-111111111111", "revision": "b" * 32, "title": "T", "phaseId": None, "executionProfile": {}}],
        },
    }))
    monkeypatch.setattr(mod.sys, "argv", [
        "relayhall", "blueprint", "setup", "33333333-3333-4333-8333-333333333333",
        "--file", str(plan_file), "--idempotency-key", "k" * 20, "--acknowledge-shepherd",
    ])
    mod.main()
    assert len(calls) == 4
    for method, url, body in calls:
        assert body is not None and body.get("acknowledgeShepherd") is True, (method, url, body)
