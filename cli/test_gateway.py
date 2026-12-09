"""CLI tests for F8 Messaging Gateway Border (E743 / E944 / E537)."""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout
from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"
U1 = "11111111-1111-4111-8111-111111111111"
U2 = "22222222-2222-4222-8222-222222222222"


def load_cli():
    loader = importlib.machinery.SourceFileLoader("relayhall_cli_gw", str(CLI_PATH))
    spec = importlib.util.spec_from_loader("relayhall_cli_gw", loader)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = load_cli()


def run_cli(monkeypatch, argv, reply=None):
    calls = []

    def fake(method, path, data=None, headers=None):
        calls.append((method, path, data, headers))
        return 200, json.dumps(reply if reply is not None else {"success": True})

    monkeypatch.setattr(cli, "resource_api", fake)
    out = io.StringIO()
    old = sys.argv
    sys.argv = ["relayhall", *argv]
    code = 0
    try:
        with redirect_stdout(out):
            try:
                cli.main()
            except SystemExit as exc:
                code = exc.code or 0
    finally:
        sys.argv = old
    return calls, code, out.getvalue()


def test_service_register_admits_gateway_kind(monkeypatch):
    calls, code, _ = run_cli(
        monkeypatch,
        ["service", "register", "discord-gw", "--name", "Discord GW", "--kind", "gateway"],
        {"service": {"id": U1, "slug": "discord-gw", "kind": "gateway", "status": "draft", "revision": "1"}},
    )
    assert code == 0
    assert calls[0][0] == "POST" and calls[0][1] == "/services"
    assert calls[0][2]["kind"] == "gateway"


def test_audit_list_supports_gateway_filter_and_badge(monkeypatch):
    calls, code, output = run_cli(
        monkeypatch,
        ["audit", "list", "--gateway", "discord-gw"],
        {
            "success": True,
            "events": [{
                "id": U1,
                "occurredAt": "2026-11-19T12:00:00.000Z",
                "action": "task.stream.append",
                "actorHandle": "alice",
                "resourceType": "task",
                "resourceId": U2,
                "viaGatewayServiceId": U1,
                "viaGatewaySlug": "discord-gw",
            }],
        },
    )
    assert code == 0
    assert "viaGateway=discord-gw" in calls[0][1]
    assert "[via gateway discord-gw]" in output


def test_gateway_installations_venues_links_and_access_check(monkeypatch):
    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "installations", "bind", "--service", U1, "--provider", "discord",
        "--workspace", "guild-1", "--step-up-token", "su_1",
    ], {"installation": {"id": U2}})
    assert code == 0
    assert calls[0] == (
        "POST", "/gateway/installations",
        {"gatewayServiceId": U1, "platformProvider": "discord", "workspaceId": "guild-1", "verificationMode": "gateway_attested"},
        {"X-RelayHall-Step-Up": "su_1"},
    )

    calls, code, _ = run_cli(monkeypatch, ["gateway", "installations", "list"], {"installations": []})
    assert code == 0 and calls[0][1] == "/gateway/installations"

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "installations", "revoke", U2, "--reason", "done", "--step-up-token", "su_2",
    ])
    assert code == 0 and calls[0] == ("DELETE", f"/gateway/installations/{U2}", {"reason": "done"}, {"X-RelayHall-Step-Up": "su_2"})

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "venues", "bind", "--installation", U1, "--kind", "channel", "--external-id", "C1",
        "--scopes", "tasks:read,reports:read", "--projects", U2, "--step-up-token", "su_3",
    ], {"venue": {"id": U2}})
    assert code == 0
    assert calls[0][2]["projectFilterIds"] == [U2]

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "venues", "raise", U2, "--scopes", "tasks:read,tasks:write", "--projects", "all", "--step-up-token", "su_4",
    ])
    assert code == 0 and calls[0][1] == f"/gateway/venues/{U2}/clearance" and calls[0][2]["projectFilterIds"] is None

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "venues", "narrow", U2, "--scopes", "tasks:read", "--no-inherit-threads", "--step-up-token", "su_5",
    ])
    assert code == 0 and calls[0][1] == f"/gateway/venues/{U2}/narrow" and calls[0][2]["inheritToThreads"] is False

    calls, code, _ = run_cli(monkeypatch, ["gateway", "venues", "revoke", U2, "--step-up-token", "su_6"])
    assert code == 0 and calls[0][0] == "DELETE" and calls[0][1] == f"/gateway/venues/{U2}"

    calls, code, _ = run_cli(monkeypatch, ["gateway", "links", "list", "--account", U1], {"links": []})
    assert code == 0 and f"accountPrincipalId={U1}" in calls[0][1]

    calls, code, _ = run_cli(monkeypatch, ["gateway", "links", "revoke-admin", U2, "--step-up-token", "su_7"])
    assert code == 0 and calls[0][1] == f"/identity-links/platform/{U2}"

    calls, code, _ = run_cli(monkeypatch, ["gateway", "me", "links"], {"links": []})
    assert code == 0 and calls[0][1] == "/identity-links/platform/me"

    calls, code, _ = run_cli(monkeypatch, ["gateway", "me", "unlink", U2, "--step-up-token", "su_8"])
    assert code == 0 and calls[0][1] == f"/identity-links/platform/me/{U2}"

    calls, code, _ = run_cli(monkeypatch, ["gateway", "access-check", "--obo-token", "rhob_" + "a" * 43])
    assert code == 0 and calls[0][1] == "/gateway/access-check"

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "verify-confirm", "--challenge", U1, "--code", "ABCD2345",
        "--provider", "discord", "--workspace", "g1", "--external-user", "u1",
    ], {"link": {"id": U2}})
    assert code == 0 and calls[0][1] == "/gateway/verifications/confirm"
    assert calls[0][2]["platformProvider"] == "discord"
    assert "provider" not in calls[0][2]

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "venues", "raise", U2, "--scopes", "tasks:read", "--step-up-token", "su_4b",
    ])
    assert code == 0 and calls[0][1] == f"/gateway/venues/{U2}/clearance"
    assert "projectFilterIds" not in calls[0][2] and "inheritToThreads" not in calls[0][2]


def test_gateway_audiences_watchdog_and_dead_letters(monkeypatch):
    calls, code, _ = run_cli(monkeypatch, ["gateway", "audiences", "list"], {"audiences": []})
    assert code == 0 and calls[0][1] == "/gateway/audiences"

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "audiences", "bind", "--broker", U1, "--introspector", U2,
        "--gateway", U1, "--installation", U2, "--groups", U1, "--step-up-token", "su_aud1",
    ], {"audience": {"id": U1}})
    assert code == 0 and calls[0][0] == "POST" and calls[0][1] == "/gateway/audiences"
    assert calls[0][2]["relevantGroupIds"] == [U1]

    calls, code, _ = run_cli(monkeypatch, ["gateway", "audiences", "revoke", U1, "--reason", "done", "--step-up-token", "su_aud2"])
    assert code == 0 and calls[0] == ("DELETE", f"/gateway/audiences/{U1}", {"reason": "done"}, {"X-RelayHall-Step-Up": "su_aud2"})

    calls, code, _ = run_cli(monkeypatch, ["gateway", "watchdog", "status"], {"venues": []})
    assert code == 0 and calls[0][1] == "/gateway/venues/watchdog"

    calls, code, _ = run_cli(monkeypatch, [
        "gateway", "watchdog", "override", U2, "--until", "2026-12-01T00:00:00Z", "--reason", "manual review", "--step-up-token", "su_wd1",
    ])
    assert code == 0 and calls[0][1] == f"/gateway/venues/{U2}/watchdog-override"

    calls, code, _ = run_cli(monkeypatch, ["gateway", "dead-letters", "list"], {"deadLetters": []})
    assert code == 0 and calls[0][1] == "/gateway/dead-letters"

    calls, code, _ = run_cli(monkeypatch, ["gateway", "dead-letters", "replay", U2, "--step-up-token", "su_dlq1"])
    assert code == 0 and calls[0] == ("POST", f"/gateway/dead-letters/{U2}/replay", {}, {"X-RelayHall-Step-Up": "su_dlq1"})
