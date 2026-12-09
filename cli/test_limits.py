"""F7-QUOTA S2 - `relayhall limits get [<principal>] | set | clear` (design v1.1 sections 4 and 6; owner ruling E537).

These measure what the CLI SENDS (one GET of /principals/me/quotas or /principals/{id}/quotas; one PUT or
DELETE of /principals/{id}/quotas/{quota}; on STEP_UP_REQUIRED one step-up bound to
(quota.override.set, <principal>:<quota>) and the PUT once more), what it REFUSES before sending (an rh_
credential setting or clearing a limit, an unknown quota, a negative limit, a principal that is not a UUID),
what it PRINTS (the source of each limit, headroom, an override's reason inert, a quota refusal's
limit/used/window/source) and that --json is the board's body. The CLI decides no authority: which
principal may read or write which limit is measured against PostgreSQL in
backend/src/__tests__/quotaOverridesLive.test.ts.
"""
import importlib.machinery
import importlib.util
import json
import os

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.join(HERE, "relayhall")

AGENT = "5908f92c-0000-4000-8000-0000000000a1"
HOSTILE = "Evil\x1b[31m‮Name\nforged line"
LIMITS = {
    "schemaVersion": "rh.principal-quotas/1", "principalId": AGENT, "kind": "service",
    "quotas": [
        {"quota": "request_pending", "limit": 9, "source": "override", "expiresAt": None, "window": "open", "enforced": True,
         "default": 5, "max": 50, "used": 2, "headroom": 7,
         "override": {"limit": 9, "source": "manual", "sourceRef": None, "reason": HOSTILE, "setBy": AGENT,
                      "setAt": "2026-12-05T10:00:00.000Z", "expiresAt": None, "revision": "r1", "live": True}},
        {"quota": "request_daily", "limit": 20, "source": "default", "expiresAt": None, "window": "rolling_24h", "enforced": True,
         "default": 20, "max": 500, "used": 3, "headroom": 17, "override": None},
        {"quota": "run_daily", "limit": None, "source": "default", "expiresAt": None, "window": "rolling_24h", "enforced": True,
         "default": None, "max": 500, "used": 4, "headroom": None, "override": None},
        {"quota": "knowledge_proposals_daily", "limit": None, "source": "default", "expiresAt": None, "window": "utc_day",
         "enforced": False, "default": None, "max": 500, "used": None, "headroom": None, "override": None},
    ],
}


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_limits", importlib.machinery.SourceFileLoader("relayhall_cli_limits", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Args:
    def __init__(self, **values):
        self.json = False
        for key, value in values.items():
            setattr(self, key, value)


def answering(calls, answers):
    """A recorder answering each call in turn from `answers` (a list of (status, body))."""
    queue = list(answers)

    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        status, body = queue.pop(0)
        return status, json.dumps(body)
    return resource_api


def run(command, args):
    with pytest.raises(SystemExit) as exit_info:
        command(args)
    return exit_info.value.code


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    monkeypatch.setattr(cli, "resource_api", lambda *a, **k: pytest.fail("the test forgot to install a recorder"))
    monkeypatch.setattr(cli, "api", lambda *a, **k: pytest.fail("the limit verbs use resource_api only"))
    monkeypatch.setattr(cli, "get_token", lambda: None)


def test_get_reads_own_limits_with_one_get(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, [(200, LIMITS)]))
    assert run(cli.cmd_limits_get, Args(principal=None)) == 0
    assert calls == [("GET", "/principals/me/quotas", None)]
    out = capsys.readouterr().out
    assert "request_pending: 9 per open  [override]" in out
    assert "used 2, headroom 7" in out
    assert "request_daily: 20 per rolling_24h  [default]" in out
    # F7-QUOTA S3: run_daily is counted; the knowledge ceilings are not yet (S4).
    assert "run_daily: none per rolling_24h  [default]" in out
    assert "run_daily: none per rolling_24h  [default]  (not counted by the core yet)" not in out
    assert "knowledge_proposals_daily: none per utc_day  [default]  (not counted by the core yet)" in out
    # The override reason is another party's text: no escape byte, no bidi override, no forged line.
    assert "\x1b" not in out and "‮" not in out and "\nforged line" not in out


def test_get_names_a_principal_and_json_is_the_body(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, [(200, LIMITS)]))
    assert run(cli.cmd_limits_get, Args(principal=AGENT, json=True)) == 0
    assert calls == [("GET", f"/principals/{AGENT}/quotas", None)]
    assert json.loads(capsys.readouterr().out) == LIMITS


def test_get_refuses_a_non_uuid_before_sending(monkeypatch):
    monkeypatch.setattr(cli, "resource_api", answering([], []))
    with pytest.raises(SystemExit) as exit_info:
        cli.cmd_limits_get(Args(principal="../tasks"))
    assert exit_info.value.code != 0


def test_get_concealed_is_the_not_found_answer(monkeypatch, capsys):
    body = {"success": False, "error": "Not Found", "code": "PRINCIPAL_NOT_FOUND", "message": "Principal not found"}
    monkeypatch.setattr(cli, "resource_api", answering([], [(404, body)]))
    assert run(cli.cmd_limits_get, Args(principal=AGENT)) == 4
    err = capsys.readouterr().err
    assert "[PRINCIPAL_NOT_FOUND]" in err
    assert "No principal with that id is available to you." in err


def test_set_lower_sends_one_put_and_no_step_up(monkeypatch, capsys):
    calls = []
    answer = {"success": True, "principalId": AGENT, "quota": "request_pending", "revision": "r2",
              "limit": {"limit": 1, "source": "override", "expiresAt": None}, "before": {"limit": 5, "source": "default", "expiresAt": None}}
    monkeypatch.setattr(cli, "resource_api", answering(calls, [(200, answer)]))
    assert run(cli.cmd_limits_set, Args(principal=AGENT, quota="request_pending", limit=1, reason="brake", expires_at="2027-01-01T00:00:00Z")) == 0
    assert calls == [("PUT", f"/principals/{AGENT}/quotas/request_pending",
                      {"limit": 1, "reason": "brake", "expiresAt": "2027-01-01T00:00:00Z"})]
    assert "request_pending of" in capsys.readouterr().out


def test_set_raise_steps_up_once_bound_to_the_principal_and_quota(monkeypatch, capsys):
    calls = []
    challenge = {"success": False, "error": "Refused", "code": "STEP_UP_REQUIRED", "message": "step up",
                 "stepUp": {"action": "quota.override.set", "targetId": f"{AGENT}:request_daily"}}
    done = {"success": True, "principalId": AGENT, "quota": "request_daily", "revision": "r3",
            "limit": {"limit": 40, "source": "override", "expiresAt": None}, "before": {"limit": 20, "source": "default", "expiresAt": None}}
    monkeypatch.setattr(cli, "resource_api", answering(calls, [(403, challenge), (200, {"stepUpToken": "su-token"}), (200, done)]))
    monkeypatch.setattr(cli, "require_password_terminal", lambda what: None)
    import getpass
    monkeypatch.setattr(getpass, "getpass", lambda prompt="": "pw")
    assert run(cli.cmd_limits_set, Args(principal=AGENT, quota="request_daily", limit=40, reason="burst")) == 0
    assert [c[0:2] for c in calls] == [
        ("PUT", f"/principals/{AGENT}/quotas/request_daily"), ("POST", "/auth/step-up"), ("PUT", f"/principals/{AGENT}/quotas/request_daily")]
    assert calls[1][2] == {"password": "pw", "action": "quota.override.set", "targetId": f"{AGENT}:request_daily"}
    assert calls[2][2] == {"limit": 40, "reason": "burst", "stepUpToken": "su-token"}
    assert "is now 40" in capsys.readouterr().out


def test_set_raise_by_a_non_administrator_is_the_boards_refusal(monkeypatch, capsys):
    body = {"success": False, "error": "Refused", "code": "QUOTA_RAISE_NEEDS_ADMINISTRATOR", "message": "administrator only",
            "quota": "request_daily", "default": 20}
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, [(403, body)]))
    assert run(cli.cmd_limits_set, Args(principal=AGENT, quota="request_daily", limit=40, reason="burst")) == 3
    assert len(calls) == 1
    err = capsys.readouterr().err
    assert "[QUOTA_RAISE_NEEDS_ADMINISTRATOR]" in err
    assert "administrator's act" in err


@pytest.mark.parametrize("verb,args", [
    ("set", dict(principal=AGENT, quota="request_pending", limit=1, reason="r")),
    ("clear", dict(principal=AGENT, quota="request_pending")),
])
def test_an_rh_credential_never_writes_a_limit(monkeypatch, capsys, verb, args):
    monkeypatch.setattr(cli, "get_token", lambda: "rh_live_abc.def")
    monkeypatch.setattr(cli, "resource_api", answering([], []))
    command = cli.cmd_limits_set if verb == "set" else cli.cmd_limits_clear
    assert run(command, Args(**args)) == 3
    assert "login-session act" in capsys.readouterr().err


@pytest.mark.parametrize("quota,limit", [("tokens", 1), ("request_pending", -1)])
def test_set_refuses_an_unknown_quota_or_negative_limit_before_sending(monkeypatch, quota, limit):
    monkeypatch.setattr(cli, "resource_api", answering([], []))
    assert run(cli.cmd_limits_set, Args(principal=AGENT, quota=quota, limit=limit, reason="r")) == 6


def test_clear_sends_one_delete(monkeypatch, capsys):
    calls = []
    body = {"success": True, "principalId": AGENT, "quota": "request_pending", "cleared": True,
            "limit": {"limit": 5, "source": "default", "expiresAt": None}}
    monkeypatch.setattr(cli, "resource_api", answering(calls, [(200, body)]))
    assert run(cli.cmd_limits_clear, Args(principal=AGENT, quota="request_pending")) == 0
    assert calls == [("DELETE", f"/principals/{AGENT}/quotas/request_pending", None)]
    assert "Cleared request_pending" in capsys.readouterr().out


def test_a_quota_refusal_body_is_rendered(monkeypatch, capsys):
    """The refusal body of any door names the quota, limit, used, window and source (design section 1.3)."""
    body = {"error": "Refused", "code": "REQUEST_QUOTA_EXCEEDED", "message": "request quota exceeded",
            "quota": "request_pending", "limit": 1, "used": 1, "window": "open", "source": "override"}
    monkeypatch.setattr(cli, "resource_api", answering([], [(429, body)]))
    assert run(cli.cmd_limits_get, Args(principal=None)) != 0
    err = capsys.readouterr().err
    assert "request_pending: 1 used of 1 (open, source override)" in err
    assert "a person raises its limit" in err


def test_the_parser_carries_the_three_verbs():
    source = open(CLI_PATH, encoding="utf-8").read()
    for verb in ('limits_sub.add_parser("get"', 'limits_sub.add_parser("set"', 'limits_sub.add_parser("clear"'):
        assert verb in source
    assert '{"get": cmd_limits_get, "set": cmd_limits_set, "clear": cmd_limits_clear}' in source


def test_the_not_enforced_hint_names_the_counted_quotas():
    assert "the request quotas and run_daily take an override today" in cli.LIMIT_HINTS["QUOTA_NOT_ENFORCED"]


def test_warrants_list_prints_the_caps_and_the_agent_quota(monkeypatch, capsys):
    """F7-QUOTA S3: the holder's warrant list shows the caps and the limits its Agents take (design 4 and 6)."""
    body = {"success": True, "warrants": [
        {"id": "w-1", "status": "active", "name": "Release", "maxConcurrent": 2, "maxTotal": 10,
         "agentQuota": {"run_daily": 3, "request_pending": 1}},
        {"id": "w-2", "status": "active", "name": "Plain", "maxConcurrent": None, "maxTotal": None, "agentQuota": {}},
    ]}
    calls = []
    monkeypatch.setattr(cli, "api", lambda method, path, data=None: calls.append((method, path)) or body)
    cli.cmd_warrants(Args())
    assert calls == [("GET", "/delegation/warrants")]
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("w-1") and "Release" in lines[0]
    assert lines[1] == "    max-concurrent=2  max-total=10  agent request_pending=1  agent run_daily=3"
    assert lines[2].startswith("w-2") and len(lines) == 3
