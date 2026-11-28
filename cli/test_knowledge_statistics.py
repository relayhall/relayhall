"""F14-3c - `relayhall knowledge-statistics` (the status panel's recorded figures).

These measure what the CLI SENDS (one GET of /knowledge-source-statistics, with
no parameter that could choose an audience), what it PRINTS for each audience
the board decides (every caller's searches for an administrator session, the
caller's own otherwise), that a source nobody asked has no share rather than
0%, that a refusal is counted apart and never as a failure, and that a refusal
of the read reaches the person exactly as the board gave it, with the stable
exit code. The last test runs the CLI as a separate process against a recording
HTTP stub, so the path and the credential are proved across the wire.
"""
import http.server
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import threading

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.join(HERE, "relayhall")

NOTES = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
FILES = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
DAYS = ["2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26", "2026-10-27"]
ZERO = {"searches": 0, "gets": 0}
# The own view, as the board decides it (owner ruling E563): a signed-in Account with its own Connectors' and Agents'.
OWN_TEXT = "your own searches (signed in: with your own Connectors' and Agents'; an rh_ credential: its own only)"


def answer(audience):
    return {
        "success": True, "schemaVersion": "rh.knowledge.statistics/1", "audience": audience, "windowDays": 7, "timeZone": "UTC",
        "windowStart": "2026-10-21T00:00:00.000Z",
        "recordedBy": "As recorded by the core; a search whose audit write failed is not counted.",
        "days": [{"date": d, "queries": 4 if d == "2026-10-27" else 1} for d in DAYS],
        "sources": [
            {"sourceId": NOTES, "name": "Team notes", "inProcess": False, "reached": {"searches": 3, "gets": 1},
             "sourceFailure": {"searches": 1, "gets": 0}, "refusedForCaller": {"searches": 2, "gets": 0}, "shareReached": 0.8},
            {"sourceId": FILES, "name": "Design files", "inProcess": False, "reached": ZERO, "sourceFailure": ZERO,
             "refusedForCaller": ZERO, "shareReached": None},
        ],
    }


REFUSED = {"success": False, "error": "Refused", "code": "KNOWLEDGE_STATISTICS_REQUIRES_SESSION",
           "message": "Reading the estate-wide knowledge statistics is a login-session act"}


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_knowledge_statistics", importlib.machinery.SourceFileLoader("relayhall_cli_knowledge_statistics", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Args:
    def __init__(self, json_out=False):
        self.json = json_out


def answering(calls, status, body):
    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, json.dumps(body)
    return resource_api


def run(args):
    with pytest.raises(SystemExit) as exit_info:
        cli.cmd_knowledge_statistics(args)
    return exit_info.value.code


def test_reads_the_one_route_with_no_parameter_and_prints_the_own_figures(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, answer("own")))
    assert run(Args()) == 0
    assert calls == [("GET", "/knowledge-source-statistics", None)]
    out = capsys.readouterr().out
    assert OWN_TEXT in out and "every caller" not in out
    assert "Queries per day (10 in total):" in out
    assert "  2026-10-27  4" in out
    assert "Team notes  " + NOTES + ": reached 80% (4 of 5 answered, 1 failed); 2 refused by the source (not a failure)" in out


def test_says_every_callers_searches_only_when_the_board_answered_the_estate(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, answer("estate")))
    assert run(Args()) == 0
    assert "every caller's searches (administrator)" in capsys.readouterr().out


def test_a_source_nobody_asked_has_no_share_never_zero_percent(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, answer("own")))
    assert run(Args()) == 0
    line = [l for l in capsys.readouterr().out.splitlines() if FILES in l][0]
    assert line.endswith("not asked in 7 days")
    assert "0%" not in line and "refused" not in line


def test_the_share_is_floored_and_a_refusal_only_source_is_named_as_such():
    floored = cli._knowledge_statistics_share({"reached": {"searches": 999, "gets": 0}, "sourceFailure": {"searches": 1, "gets": 0},
                                               "refusedForCaller": ZERO, "shareReached": 0.999})
    assert floored.startswith("reached 99% (999 of 1000 answered, 1 failed)")
    refused_only = cli._knowledge_statistics_share({"reached": ZERO, "sourceFailure": ZERO,
                                                    "refusedForCaller": {"searches": 2, "gets": 0}, "shareReached": None})
    assert refused_only == "no answered or failed requests in 7 days; 2 refused by the source (not a failure)"


def test_a_refusal_is_the_boards_with_its_code_and_the_login_hint(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 403, REFUSED))
    assert run(Args()) == 3
    err = capsys.readouterr().err
    assert "[KNOWLEDGE_STATISTICS_REQUIRES_SESSION]" in err and "relayhall login" in err and "rh_ credential" in err


def test_json_passes_the_envelope_through(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, answer("own")))
    assert run(Args(json_out=True)) == 0
    assert json.loads(capsys.readouterr().out) == answer("own")


def test_across_the_wire_the_cli_sends_the_credential_and_relays_the_board(tmp_path):
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append((self.path, self.headers.get("Authorization")))
            payload = json.dumps(answer("own")).encode()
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
                   RELAYHALL_TOKEN="eyJ.session.jwt", HOME=str(tmp_path))
        ok = subprocess.run([sys.executable, CLI_PATH, "knowledge-statistics"], env=env, capture_output=True, text=True, timeout=60)
    finally:
        server.shutdown()
    assert ok.returncode == 0, ok.stderr
    assert OWN_TEXT in ok.stdout
    assert seen == [("/knowledge-source-statistics", "Bearer eyJ.session.jwt")]
