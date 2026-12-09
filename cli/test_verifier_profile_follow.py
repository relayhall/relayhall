"""Card 3402be18 (owner rulings E1254, E1255 "B, profile follows"): the CLI
says in words what followed a person's Verifier change.

`relayhall task-roles` (PATCH /tasks/{id}/roles) and `set-default-verifier`
print one "Verifier profile followed:" line per warnings[]
VERIFIER_PROFILE_FOLLOWED element and keep the full answer in the JSON; an
Agent's refusal reaches the user with the server's text (a person can make the
change). The live round trip is in backend verifierProfileConnectorLive.
"""
import importlib.machinery
import importlib.util
import io
from contextlib import redirect_stdout

import pytest

from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
VERIFIER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
PROJECT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_verifier_profile_follow",
        importlib.machinery.SourceFileLoader("relayhall_cli_verifier_profile_follow", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()

FOLLOWED = {
    "code": "VERIFIER_PROFILE_FOLLOWED", "scope": "task", "action": "followed",
    "serviceId": "ffffffff-ffff-4fff-8fff-ffffffffffff", "descriptorVersion": 1,
    "previousServiceId": "99999999-9999-4999-8999-999999999999",
    "changed": ["serviceId", "descriptorVersion", "unitRef", "options", "parameters"],
    "kept": ["model", "effort", "personalityId"],
    "message": "The Verifier role profile followed the Verifier change: its Connector is now the new Verifier. Model and effort were kept unchanged.",
}


class Args:
    def __init__(self, **kw):
        self.id = TASK_ID
        self.shepherd = None
        self.verifier = None
        self.clear_verifier = False
        self.verification_none = None
        self.__dict__.update(kw)


def run_task_roles(monkeypatch, answer, **kw):
    calls = []

    def fake_api(method, path, body=None, *a, **k):
        calls.append((method, path, body))
        return answer

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda value: value)
    out = io.StringIO()
    with redirect_stdout(out):
        cli.cmd_task_roles(Args(**kw))
    return calls, out.getvalue()


def test_a_followed_profile_is_said_in_words_and_kept_in_the_json(monkeypatch):
    calls, out = run_task_roles(monkeypatch, {"success": True, "task": {"id": TASK_ID}, "warnings": [FOLLOWED]}, verifier=VERIFIER)
    assert calls == [("PATCH", f"/tasks/{TASK_ID}/roles", {"verifierPrincipalId": VERIFIER})]
    lines = out.splitlines()
    assert f"Verifier profile followed: {FOLLOWED['message']}" in lines
    assert '"VERIFIER_PROFILE_FOLLOWED"' in out


def test_a_cleared_profile_and_verification_none(monkeypatch):
    cleared = dict(FOLLOWED, action="cleared", serviceId=None, descriptorVersion=None,
                   message="The Verifier role profile followed the Verifier change: the profile's Connector, unit, options and parameters were cleared. Model and effort were kept unchanged.")
    calls, out = run_task_roles(monkeypatch, {"success": True, "warnings": [cleared]}, verification_none="true")
    assert calls == [("PATCH", f"/tasks/{TASK_ID}/roles", {"verificationNone": True})]
    assert any(line.startswith("Verifier profile followed:") and "were cleared" in line for line in out.splitlines())


@pytest.mark.parametrize("answer", [
    {"success": True, "task": {"id": TASK_ID}},
    {"success": True, "warnings": []},
    {"success": True, "warnings": [{"code": "VERIFIER_NOT_USABLE", "message": "x"}]},
    {"success": True, "warnings": "not-a-list"},
])
def test_nothing_followed_prints_no_line(monkeypatch, answer):
    _calls, out = run_task_roles(monkeypatch, answer, verifier=VERIFIER)
    assert "Verifier profile followed:" not in out


def test_the_default_verifier_door_prints_the_same_line(monkeypatch):
    project_answer = {"success": True, "project": {"id": PROJECT_ID, "defaultVerifierPrincipalId": VERIFIER, "revision": "r2"},
                      "warnings": [dict(FOLLOWED, scope="project")]}
    monkeypatch.setattr(cli, "resource_api", lambda *a, **k: (200, __import__("json").dumps(project_answer)))
    out = io.StringIO()
    with redirect_stdout(out):
        try:
            cli._set_default_verifier("projects", PROJECT_ID, "r1", VERIFIER, False)
        except SystemExit as stop:
            assert stop.code in (0, None)
    assert f"   Verifier profile followed: {FOLLOWED['message']}" in out.getvalue().splitlines()
