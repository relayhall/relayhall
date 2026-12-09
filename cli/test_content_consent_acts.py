"""CC-2 CLI contract tests for task-content-confirm, task-content-diff, and task-roles --consent-digests."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-1111-4111-8111-111111111111"
SHEPHERD_ID = "22222222-2222-4222-8222-222222222222"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_cc2_acts",
        importlib.machinery.SourceFileLoader("relayhall_cli_cc2_acts", str(CLI_PATH)),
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


def test_task_content_diff_alias_reads_consent_endpoint(monkeypatch):
    code, calls, out, _ = run_cli(
        monkeypatch,
        ["task-content-diff", TASK_ID, "--json"],
        {"success": True, "taskId": TASK_ID, "records": []},
    )
    assert code == 0
    assert calls == [("GET", f"/tasks/{TASK_ID}/content-consent", None)]
    assert json.loads(out)["taskId"] == TASK_ID


def test_task_content_confirm_sends_digests_role_and_fields(monkeypatch, tmp_path):
    digests = {"title": "a" * 64, "description": "b" * 64}
    digest_file = tmp_path / "digests.json"
    digest_file.write_text(json.dumps(digests), encoding="utf-8")

    code, calls, _, _ = run_cli(
        monkeypatch,
        [
            "task-content-confirm",
            TASK_ID,
            "--consent-digests-file",
            str(digest_file),
            "--role",
            "shepherd",
            "--field",
            "title",
            "--field",
            "description",
        ],
        {"success": True, "taskId": TASK_ID, "confirmedFields": ["title", "description"]},
    )
    assert code == 0
    assert calls == [
        (
            "POST",
            f"/tasks/{TASK_ID}/content-confirm",
            {"consentDigests": digests, "role": "shepherd", "fields": ["title", "description"]},
        )
    ]


def test_task_content_confirm_rejects_missing_or_conflicting_digest_flags(monkeypatch, tmp_path):
    digest_file = tmp_path / "digests.json"
    digest_file.write_text(json.dumps({"title": "a" * 64}), encoding="utf-8")

    code1, calls1, _, _ = run_cli(monkeypatch, ["task-content-confirm", TASK_ID])
    assert code1 == 2 and calls1 == []

    code2, calls2, _, _ = run_cli(
        monkeypatch,
        [
            "task-content-confirm",
            TASK_ID,
            "--consent-digests",
            json.dumps({"title": "a" * 64}),
            "--consent-digests-file",
            str(digest_file),
        ],
    )
    assert code2 == 2 and calls2 == []


def test_task_roles_carries_optional_consent_digests(monkeypatch, tmp_path):
    digests = {"title": "c" * 64}
    digest_file = tmp_path / "role_digests.json"
    digest_file.write_text(json.dumps(digests), encoding="utf-8")

    code, calls, _, _ = run_cli(
        monkeypatch,
        ["task-roles", TASK_ID, "--shepherd", SHEPHERD_ID, "--consent-digests-file", str(digest_file)],
        {"success": True, "task": {"id": TASK_ID}},
    )
    assert code == 0
    assert calls == [
        (
            "PATCH",
            f"/tasks/{TASK_ID}/roles",
            {"shepherdPrincipalId": SHEPHERD_ID, "consentDigests": digests},
        )
    ]
