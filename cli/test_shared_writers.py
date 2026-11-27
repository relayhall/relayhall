"""Card 549cc51f - `relayhall shared-writers list|add|remove`.

These measure what the CLI SENDS (method, path, body, the retry key), what it
REFUSES before sending (anything but an exact UUID, a reason outside 20-2000
characters, and any change asked for without an `rh_` requester credential),
that a change goes through a CLI hand-off (the person approves the exact act,
with the step-up, in her signed-in browser; CLI step-up design ruling R8) and
is sent once, and what it PRINTS: the list, and a server refusal verbatim with
its code, a hint and the stable exit code.
"""
import importlib.machinery
import importlib.util
import json
import os

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.join(HERE, "relayhall")

SOURCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
ACCOUNT = "7c0e4a3e-1f2b-4c3d-8e9f-0a1b2c3d4e5f"
REASON = "Writes the organisation runbooks for everyone."


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_shared_writers", importlib.machinery.SourceFileLoader("relayhall_cli_shared_writers", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Board:
    """What the CLI asked the board to do; answers by path."""

    def __init__(self, answers):
        self.calls = []
        self.answers = answers

    def __call__(self, method, path, data=None, headers=None):
        self.calls.append((method, path, data, headers or {}))
        for prefix, (status, body) in self.answers.items():
            if path.startswith(prefix):
                return status, json.dumps(body)
        raise AssertionError(f"unexpected path {path}")


class Args:
    def __init__(self, **values):
        self.json = False
        self.source = None
        self.expires_at = None
        for key, value in values.items():
            setattr(self, key, value)


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    monkeypatch.setattr(cli, "resource_api", lambda *a, **k: pytest.fail("the test forgot to install a recorder"))
    monkeypatch.setattr(cli, "api", lambda *a, **k: pytest.fail("the shared-writer verbs use resource_api only"))
    monkeypatch.setattr(cli, "get_token", lambda: "eyJ.session.jwt")


def run(fn, args):
    with pytest.raises(SystemExit) as exit_info:
        fn(args)
    return exit_info.value.code


LIST = {"success": True, "source": {"id": SOURCE, "slug": "brain", "name": "Brain"}, "scope": "organisation",
        "writers": [{"accountId": ACCOUNT, "label": "Grace Hopper"}], "youCanWrite": True}


def test_list_reads_the_list_and_prints_it(monkeypatch, capsys):
    board = Board({"/knowledge-shared-writers": (200, LIST)})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_shared_writers_list, Args()) == 0
    assert board.calls[0][:2] == ("GET", "/knowledge-shared-writers")
    out = capsys.readouterr().out
    assert "Shared area of Brain (brain), scope organisation" in out
    assert "You can write it: yes" in out
    assert ACCOUNT in out and "Grace Hopper" in out


def test_list_names_the_source_exactly(monkeypatch):
    board = Board({"/knowledge-shared-writers": (200, LIST)})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_shared_writers_list, Args(source=SOURCE.upper())) == 0
    assert board.calls[0][1] == f"/knowledge-shared-writers?source={SOURCE}"
    with pytest.raises(SystemExit) as refused:
        cli.cmd_shared_writers_list(Args(source="brain"))
    assert refused.value.code == 2
    assert len(board.calls) == 1


class FakeSession:
    handoff_id = "0b7a5ff6-3c1d-4c21-9a4f-1f1f1f1f1f1f"
    verifier = "v" * 64

    def __init__(self, answer):
        self.answer = answer
        self.performed = []

    def perform(self, headers=None):
        self.performed.append(headers)
        return self.answer[0], json.dumps(self.answer[1])


class FakeClient:
    """The hand-off as the CLI uses it: ask for the act, then perform it once (relayhall_handoff.py)."""

    def __init__(self, answer=None, failure=None):
        self.asked = []
        self.failure = failure
        self.session = FakeSession(answer or (200, {"success": True}))

    def obtain(self, act, method=None, route=None, body=None, no_browser=False):
        self.asked.append((act, method, route, body))
        if self.failure:
            raise self.failure
        return self.session


def test_add_asks_for_the_add_act_and_sends_it_once_with_a_retry_key(monkeypatch, capsys):
    client = FakeClient((200, {"success": True, "action": "add", "before": [], "after": [ACCOUNT]}))
    monkeypatch.setattr(cli, "_handoff_client", lambda: client)
    assert run(cli.cmd_shared_writers_add, Args(account_id=ACCOUNT, reason=REASON, source=SOURCE,
                                                expires_at="2027-01-01T00:00:00Z")) == 0
    assert client.asked == [("knowledge.shared-writer.add", "POST", "/knowledge-shared-writers",
                             {"accountId": ACCOUNT, "reason": REASON, "source": SOURCE, "expiresAt": "2027-01-01T00:00:00Z"})]
    assert len(client.session.performed) == 1
    assert len(client.session.performed[0]["Idempotency-Key"]) >= 16
    assert "Added" in capsys.readouterr().out


def test_remove_asks_for_the_remove_act(monkeypatch):
    client = FakeClient((200, {"success": True, "action": "remove", "before": [ACCOUNT], "after": []}))
    monkeypatch.setattr(cli, "_handoff_client", lambda: client)
    assert run(cli.cmd_shared_writers_remove, Args(account_id=ACCOUNT, reason=REASON)) == 0
    act, method, route, body = client.asked[0]
    assert (act, method, route) == ("knowledge.shared-writer.remove", "POST", "/knowledge-shared-writers/remove")
    assert "expiresAt" not in body


def test_only_a_requester_credential_asks_and_no_password_is_taken(monkeypatch, capsys):
    board = Board({})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_shared_writers_add, Args(account_id=ACCOUNT, reason=REASON)) == 3
    assert board.calls == []
    assert "HANDOFF_REQUESTER_REQUIRED" in capsys.readouterr().err
    change = open(CLI_PATH, encoding="utf-8").read().split("def _shared_writer_change")[1].split("def cmd_shared_writers_list")[0]
    assert "/auth/step-up" not in change and "password" not in change


def test_a_short_reason_and_a_non_uuid_account_are_refused_locally(monkeypatch):
    client = FakeClient()
    monkeypatch.setattr(cli, "_handoff_client", lambda: client)
    assert run(cli.cmd_shared_writers_add, Args(account_id=ACCOUNT, reason="too short")) == 2
    assert run(cli.cmd_shared_writers_add, Args(account_id="grace", reason=REASON)) == 2
    assert client.asked == []


def test_a_hand_off_that_is_not_approved_sends_no_change(monkeypatch, capsys):
    handoff = cli._handoff_verbs()
    client = FakeClient(failure=handoff.HandoffFailure("The hand-off is closed", 3, "HANDOFF_CLOSED"))
    monkeypatch.setattr(cli, "_handoff_client", lambda: client)
    assert run(cli.cmd_shared_writers_add, Args(account_id=ACCOUNT, reason=REASON)) == 3
    assert client.session.performed == []
    assert "HANDOFF_CLOSED" in capsys.readouterr().err


def test_a_server_refusal_prints_its_code_and_a_hint(monkeypatch, capsys):
    client = FakeClient((422, {"success": False, "code": "SHARED_WRITER_NOT_AN_ACCOUNT",
                              "message": "A shared-area writer is an Account"}))
    monkeypatch.setattr(cli, "_handoff_client", lambda: client)
    assert run(cli.cmd_shared_writers_add, Args(account_id=ACCOUNT, reason=REASON)) == 6
    err = capsys.readouterr().err
    assert "[SHARED_WRITER_NOT_AN_ACCOUNT]" in err
    assert "never a connection, an agent, a Group or a service identity" in err


def test_the_parser_wires_the_three_verbs():
    source = open(CLI_PATH, encoding="utf-8").read()
    assert 'sub.add_parser(\n        "shared-writers"' in source
    for verb in ("list", "add", "remove"):
        assert f"cmd_shared_writers_{verb}(args)" in source

def test_group_add_and_remove_send_group_id(monkeypatch, capsys):
    group_id = "88888888-8888-4888-8888-888888888888"
    client = FakeClient((200, {"success": True, "action": "add", "before": [], "after": [group_id]}))
    monkeypatch.setattr(cli, "_handoff_client", lambda: client)
    assert run(cli.cmd_shared_writers_add, Args(account_id=None, group_id=group_id, reason=REASON, source=SOURCE)) == 0
    assert client.asked == [("knowledge.shared-writer.add", "POST", "/knowledge-shared-writers",
                             {"groupId": group_id, "reason": REASON, "source": SOURCE})]
    assert "Added" in capsys.readouterr().out
