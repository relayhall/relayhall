"""F7-QUOTA S1 - `relayhall quotas report --file F | list` (design v1.1 section 6; owner rulings E659, E537).

These measure what the CLI SENDS (one POST of the snapshot exactly as the file holds it, one GET with no
query), what it REFUSES before sending (a file it cannot read, text that is not JSON, JSON that is not one
object: exit 6, nothing sent), what it PRINTS (the outcome in words; reported labels and ids inert; a stale
snapshot named), that --json is the board's body with non-ASCII escaped, refusals included, and that a
refusal keeps the board's code and the stable exit code. A conflict is an answer, printed, with exit 5. The
CLI decides no authority: the route attributes the snapshot to the credential's own Connector, and the MCP
tools compose the same two calls (pinned against the registry source below). Which quotas a real credential
reads on each plane, and the same answer on all four, is measured against PostgreSQL in
backend/src/__tests__/usageQuotaPlanesLive.test.ts.
"""
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import threading

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.join(HERE, "relayhall")
REGISTRY = os.path.join(HERE, "..", "backend", "src", "mcp", "registry.ts")
ROUTES = os.path.join(HERE, "..", "backend", "src", "routes", "telemetry.ts")

CONNECTOR = "5908f92c-0000-4000-8000-00000000000c"
HOSTILE = "Evil\x1b[31m‮Name\nforged line"
SNAPSHOT = {
    "schemaVersion": "rh.usage-quota/1", "sourceProduct": "claude-code", "provider": "anthropic",
    "providerAccountId": "acct-1", "label": "Team plan", "observedAt": "2026-12-05T10:00:00Z", "status": "reported",
    "windows": [{"id": "five-hour", "label": "5 hours", "unit": "percent", "used": 42, "limit": 100,
                 "resetsAt": "2026-12-05T15:00:00Z", "durationMinutes": 300}],
}
LISTED = {"schemaVersion": "rh.usage-quota/1", "truncated": False, "accounts": [
    {"connectorId": CONNECTOR, **SNAPSHOT, "label": HOSTILE, "checkedAt": "2026-12-05T10:00:00.000Z", "stale": True,
     "windows": [{**SNAPSHOT["windows"][0], "label": HOSTILE}]},
]}


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_usage_quotas", importlib.machinery.SourceFileLoader("relayhall_cli_usage_quotas", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Args:
    def __init__(self, **values):
        self.json = False
        for key, value in values.items():
            setattr(self, key, value)


def answering(calls, status, body):
    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, json.dumps(body)
    return resource_api


def run(command, args):
    with pytest.raises(SystemExit) as exit_info:
        command(args)
    return exit_info.value.code


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    monkeypatch.setattr(cli, "resource_api", lambda *a, **k: pytest.fail("the test forgot to install a recorder"))
    monkeypatch.setattr(cli, "api", lambda *a, **k: pytest.fail("the quota verbs use resource_api only"))


def snapshot_file(tmp_path, content):
    path = tmp_path / "snapshot.json"
    path.write_text(content if isinstance(content, str) else json.dumps(content), encoding="utf-8")
    return str(path)


def test_report_sends_the_file_as_given_in_one_post_and_prints_the_outcome(monkeypatch, capsys, tmp_path):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {"schemaVersion": "rh.usage-quota/1", "outcome": "accepted"}))
    assert run(cli.cmd_quotas_report, Args(file=snapshot_file(tmp_path, SNAPSHOT))) == 0
    # Nothing is added, dropped or normalised: the board validates and attributes the snapshot.
    assert calls == [("POST", "/telemetry/quotas", SNAPSHOT)]
    assert "Usage quota report: accepted: stored as the latest snapshot" in capsys.readouterr().out


def test_report_reads_stdin_with_a_dash(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {"schemaVersion": "rh.usage-quota/1", "outcome": "duplicate"}))
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO(json.dumps(SNAPSHOT)))
    assert run(cli.cmd_quotas_report, Args(file="-")) == 0
    assert calls == [("POST", "/telemetry/quotas", SNAPSHOT)]
    assert "duplicate: the same snapshot is already stored; nothing changed." in capsys.readouterr().out


@pytest.mark.parametrize("content", ["{not json", "[1, 2]", "\"text\"", "null"])
def test_report_refuses_what_is_not_one_json_object_and_sends_nothing(monkeypatch, capsys, tmp_path, content):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {}))
    assert run(cli.cmd_quotas_report, Args(file=snapshot_file(tmp_path, content))) == 6
    assert calls == []
    assert "nothing was sent" in capsys.readouterr().err


def test_report_refuses_a_missing_file_and_sends_nothing(monkeypatch, capsys, tmp_path):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {}))
    assert run(cli.cmd_quotas_report, Args(file=str(tmp_path / "absent.json"))) == 6
    assert calls == []


def test_a_conflict_is_an_answer_printed_with_the_conflict_exit(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(cli, "resource_api", answering([], 409, {"schemaVersion": "rh.usage-quota/1", "outcome": "conflict"}))
    assert run(cli.cmd_quotas_report, Args(file=snapshot_file(tmp_path, SNAPSHOT))) == 5
    assert "conflict: a different snapshot is already stored for the same observedAt" in capsys.readouterr().out
    assert run(cli.cmd_quotas_report, Args(file=snapshot_file(tmp_path, SNAPSHOT), json=True)) == 5
    assert json.loads(capsys.readouterr().out) == {"schemaVersion": "rh.usage-quota/1", "outcome": "conflict"}


@pytest.mark.parametrize("status, code, exit_code", [
    (400, "INVALID_QUOTA_SNAPSHOT", 6),
    (403, "TELEMETRY_PRODUCT_NOT_DECLARED", 3),
    (403, "TELEMETRY_PRINCIPAL_NO_CONNECTOR", 3),
    (429, "RATE_LIMITED", None),
])
def test_a_report_refusal_keeps_the_boards_code_and_the_stable_exit_code(monkeypatch, capsys, tmp_path, status, code, exit_code):
    monkeypatch.setattr(cli, "resource_api", answering([], status, {"code": code}))
    got = run(cli.cmd_quotas_report, Args(file=snapshot_file(tmp_path, SNAPSHOT)))
    assert got == (exit_code if exit_code is not None else cli.resource_exit_code(status))
    assert f"[{code}]" in capsys.readouterr().err
    assert run(cli.cmd_quotas_report, Args(file=snapshot_file(tmp_path, SNAPSHOT), json=True)) == got
    assert json.loads(capsys.readouterr().out) == {"code": code}


def test_list_is_one_get_and_prints_reported_text_inert(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, LISTED))
    assert run(cli.cmd_quotas_list, Args()) == 0
    assert calls == [("GET", "/telemetry/quotas", None)]
    out = capsys.readouterr().out
    assert "\x1b" not in out and "‮" not in out and "forged line" in out
    assert "anthropic account acct-1" in out and CONNECTOR in out and "STALE" in out
    assert "five-hour" in out and "42/100 percent" in out and "resets 2026-12-05T15:00:00Z" in out
    # A forged newline in a label never starts a line of its own.
    assert not any(line.startswith("forged line") for line in out.splitlines())


def test_list_says_when_nothing_is_visible_and_when_truncated(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, {"schemaVersion": "rh.usage-quota/1", "truncated": False, "accounts": []}))
    assert run(cli.cmd_quotas_list, Args()) == 0
    assert "No reported usage quotas are visible to you." in capsys.readouterr().out
    monkeypatch.setattr(cli, "resource_api", answering([], 200, {**LISTED, "truncated": True}))
    assert run(cli.cmd_quotas_list, Args()) == 0
    assert "(truncated: more exist)" in capsys.readouterr().out


def test_list_json_is_the_boards_body_with_non_ascii_escaped_and_refusals_keep_codes(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, LISTED))
    assert run(cli.cmd_quotas_list, Args(json=True)) == 0
    out = capsys.readouterr().out
    assert "‮" not in out and "\x1b" not in out and "\\u202e" in out
    assert json.loads(out) == LISTED
    monkeypatch.setattr(cli, "resource_api", answering([], 403, {"code": "ACCOUNT_REQUIRED"}))
    assert run(cli.cmd_quotas_list, Args()) == 3
    assert "[ACCOUNT_REQUIRED]" in capsys.readouterr().err


def test_the_parser_routes_both_verbs_and_offers_no_limit_verb(monkeypatch, capsys, tmp_path):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {"schemaVersion": "rh.usage-quota/1", "outcome": "older", "accounts": []}))
    for argv in (["quotas", "report", "--file", snapshot_file(tmp_path, SNAPSHOT)], ["quotas", "list", "--json"]):
        monkeypatch.setattr(cli.sys, "argv", ["relayhall", *argv])
        with pytest.raises(SystemExit) as exit_info:
            cli.main()
        assert exit_info.value.code == 0
    assert [call[:2] for call in calls] == [("POST", "/telemetry/quotas"), ("GET", "/telemetry/quotas")]
    monkeypatch.setattr(cli.sys, "argv", ["relayhall", "quotas", "set", "--limit", "1"])
    with pytest.raises(SystemExit) as refused:
        cli.main()
    assert refused.value.code == 2


def test_four_planes_one_route_each():
    """E537: the CLI verbs, the REST routes and the MCP tools are the same two calls; MCP sets no limit."""
    cli_source = open(CLI_PATH, encoding="utf-8").read()
    block = cli_source[cli_source.index("# ── F7-QUOTA S1 · reported usage quotas"):cli_source.index("# ── E548 / E549 / E612")]
    assert sorted(set(re.findall(r'resource_api\("(GET|POST)", "(/telemetry/quotas)"', block))) == [("POST", "/telemetry/quotas")]
    assert re.findall(r'_telemetry_read\("(/telemetry/quotas)"', block) == ["/telemetry/quotas"]
    routes = open(ROUTES, encoding="utf-8").read()
    assert "router.get('/quotas'" in routes and "router.post('/quotas'" in routes
    registry = open(REGISTRY, encoding="utf-8").read()
    assert re.findall(r"method: '(GET|POST)', path: '/telemetry/quotas'", registry) == ["POST", "GET"]
    for tool in ("relayhall_usage_quota_report", "relayhall_usage_quota_list"):
        assert f"name: '{tool}'" in registry


def test_across_the_wire_the_cli_sends_the_credential_and_the_snapshot(tmp_path):
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            seen.append((self.command, self.path, self.headers.get("Authorization"), json.loads(body)))
            payload = json.dumps({"schemaVersion": "rh.usage-quota/1", "outcome": "accepted"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        env = dict(os.environ, RELAYHALL_API_URL=f"http://127.0.0.1:{server.server_port}",
                   RELAYHALL_TOKEN="rh_dev_keyid01.secretsecretsecretsecret", HOME=str(tmp_path))
        ok = subprocess.run([sys.executable, CLI_PATH, "quotas", "report", "--file", snapshot_file(tmp_path, SNAPSHOT)],
                            env=env, capture_output=True, text=True, timeout=60)
    finally:
        server.shutdown()
    assert ok.returncode == 0, ok.stderr
    assert "Usage quota report: accepted" in ok.stdout
    assert seen == [("POST", "/telemetry/quotas", "Bearer rh_dev_keyid01.secretsecretsecretsecret", SNAPSHOT)]
