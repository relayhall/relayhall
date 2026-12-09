"""F14-3b - `relayhall knowledge-access <source-id>` (the Access read, choice C4).

These measure what the CLI SENDS (one GET of /knowledge-source-access/{id}, the id
percent-encoded and never resolved or validated locally, so the board's
concealment is the only answer), what it PRINTS for each viewer the board
decides, and that a refusal reaches the person exactly as the board gave it,
with the stable exit codes: an rh_ bearer is refused by the board (3), and an
unknown and a malformed id meet the IDENTICAL concealed not-found (4) - the
same allow and the same concealment the dashboard and REST apply. The last test
runs the CLI as a separate process against a recording HTTP stub, so the path
and the refusal are proved across the wire.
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

SOURCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
NOT_FOUND = {"success": False, "error": "Not Found", "code": "KNOWLEDGE_SOURCE_NOT_FOUND", "message": "No such knowledge source"}
REFUSED = {"success": False, "error": "Refused", "code": "KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION",
           "message": "Reading who may use a knowledge source is a login-session act"}
ADMIN = {
    "success": True, "schemaVersion": "rh.knowledge-source.access/1", "sourceId": SOURCE, "viewer": "administrator",
    "export": {"live": True, "recordedAt": "2026-10-26T10:00:00.000Z", "stale": True, "staleAfterSeconds": 60,
               "projectSelection": "explicit", "accountSelection": {"mode": "explicit", "count": 2}},
    "projects": [{"id": "p-1", "name": "Launch plan", "active": True, "exported": True, "grants": [
        {"subject": {"type": "account", "id": "a-1", "label": "Example Reader"}, "operation": "read",
         "addedBy": {"kind": "person", "id": "a-2", "label": "Example Admin"}, "addedAt": "2026-10-20T10:00:00.000Z",
         "expiresAt": None, "approval": None, "delivered": False, "notDeliveredReason": "subject-not-exported"}]}],
    "truncated": False, "personalConsents": {"count": 3},
    "sharedWriters": {"scope": "organisation", "writers": [{"accountId": "w-1", "label": "Example Writer"}]},
}
OWNER = {
    "success": True, "schemaVersion": "rh.knowledge-source.access/1", "sourceId": SOURCE, "viewer": "owner",
    "export": {"live": False, "recordedAt": None, "stale": False, "staleAfterSeconds": 60, "projectSelection": None},
    "projects": [{"id": "p-1", "name": "Launch plan", "active": True, "exported": False, "grants": [
        {"subject": {"type": "group", "label": "Design group"}, "operation": "read", "addedBy": "person",
         "expiresAt": None, "approvalId": None}]}],
    "truncated": False, "sharedWriters": {"scope": "organisation", "writers": []},
}


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_knowledge_access", importlib.machinery.SourceFileLoader("relayhall_cli_knowledge_access", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Args:
    def __init__(self, source_id, json_out=False):
        self.source_id = source_id
        self.json = json_out


def answering(calls, status, body):
    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, json.dumps(body)
    return resource_api


def run(args):
    with pytest.raises(SystemExit) as exit_info:
        cli.cmd_knowledge_access(args)
    return exit_info.value.code


def test_reads_the_one_route_and_prints_the_administrator_view(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, ADMIN))
    assert run(Args(SOURCE)) == 0
    assert calls == [("GET", f"/knowledge-source-access/{SOURCE}", None)]
    out = capsys.readouterr().out
    assert "you read it as: administrator" in out
    assert "(stale)" in out and "Accounts exported: 2" in out and "Personal consents: 3" in out
    assert "Example Reader (account) read  added by Example Admin" in out
    assert "NOT delivered: the Account is not exported" in out
    assert "Shared-area writers: Example Writer" in out


def test_prints_the_owner_view_without_what_an_owner_never_receives(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, OWNER))
    assert run(Args(SOURCE)) == 0
    out = capsys.readouterr().out
    assert "you read it as: owner" in out
    assert "No live export" in out and "[not exported]" in out
    assert "added by person" in out
    assert "Personal consents" not in out and "Accounts exported" not in out and "delivered" not in out


def test_a_viewer_with_no_standing_is_told_there_is_nothing_to_show(monkeypatch, capsys):
    body = {**OWNER, "viewer": "none", "export": None, "projects": []}
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(Args(SOURCE)) == 0
    assert "nothing to show" in capsys.readouterr().out


def test_an_unknown_and_a_malformed_id_meet_the_identical_concealed_not_found(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 404, NOT_FOUND))
    assert run(Args("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")) == 4
    unknown = capsys.readouterr().err
    assert run(Args("not a/uuid")) == 4
    malformed = capsys.readouterr().err
    assert unknown == malformed
    assert "[KNOWLEDGE_SOURCE_NOT_FOUND]" in unknown
    # Sent as typed, percent-encoded: never validated or resolved locally.
    assert calls[1][1] == "/knowledge-source-access/not%20a%2Fuuid"


def test_a_bearer_refusal_is_the_boards_with_its_code_and_the_login_hint(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 403, REFUSED))
    assert run(Args(SOURCE)) == 3
    err = capsys.readouterr().err
    assert "[KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION]" in err and "relayhall login" in err and "rh_ credential" in err


def test_json_passes_the_envelope_through(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, OWNER))
    assert run(Args(SOURCE, json_out=True)) == 0
    assert json.loads(capsys.readouterr().out) == OWNER


def test_across_the_wire_the_cli_sends_the_session_and_relays_the_board(tmp_path):
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append((self.path, self.headers.get("Authorization")))
            status, body = (200, ADMIN) if self.path.endswith(SOURCE) else (404, NOT_FOUND)
            payload = json.dumps(body).encode()
            self.send_response(status)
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
        ok = subprocess.run([sys.executable, CLI_PATH, "knowledge-access", SOURCE], env=env, capture_output=True, text=True, timeout=60)
        hidden = subprocess.run([sys.executable, CLI_PATH, "knowledge-access", "not-a-uuid"], env=env, capture_output=True, text=True, timeout=60)
    finally:
        server.shutdown()
    assert ok.returncode == 0, ok.stderr
    assert "you read it as: administrator" in ok.stdout
    assert hidden.returncode == 4 and "[KNOWLEDGE_SOURCE_NOT_FOUND]" in hidden.stderr
    assert [path for path, _ in seen] == [f"/knowledge-source-access/{SOURCE}", "/knowledge-source-access/not-a-uuid"]
    assert all(auth == "Bearer eyJ.session.jwt" for _, auth in seen)


# ── Owner ruling E622 (K-C8 option A): without an id, the sources you can use ──

SECOND = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
USABLE = {"success": True, "sources": [
    {"id": SOURCE, "name": "Team notes", "slug": "team-notes", "usableBecause": [
        {"basis": "grant"},
        {"basis": "compartment", "projectId": "p-1", "projectName": "Launch plan", "operation": "read",
         "expiresAt": "2026-11-30T00:00:00.000Z", "via": "group"}]},
    {"id": SECOND, "name": "Handbook", "slug": "handbook", "usableBecause": [{"basis": "selector"}, {"basis": "project", "projectId": "p-1", "projectName": "Launch plan"}]},
]}
OWN_STATUS = {"success": True, "sourceId": SOURCE, "audience": "own", "windowDays": 7,
              "reached": {"searches": 2, "gets": 1, "lastAt": None}, "sourceFailure": {"searches": 1, "gets": 0, "lastAt": None},
              "refusedForCaller": {"searches": 0, "gets": 0, "lastAt": None}, "recordedBy": "As recorded by the core."}


def usable_answers(calls, listed=(200, USABLE)):
    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        if path == "/knowledge-sources":
            return listed[0], json.dumps(listed[1])
        if path == f"/knowledge-source-status/{SOURCE}":
            return 200, json.dumps(OWN_STATUS)
        return 404, json.dumps(NOT_FOUND)
    return resource_api


def test_without_an_id_it_reads_the_own_set_and_each_status_and_nothing_else(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", usable_answers(calls))
    assert run(Args(None)) == 0
    assert calls == [("GET", "/knowledge-sources", None), ("GET", f"/knowledge-source-status/{SOURCE}", None),
                     ("GET", f"/knowledge-source-status/{SECOND}", None)]
    out = capsys.readouterr().out
    assert "Sources you can use: 2" in out
    assert "Why: an access grant on this source; compartment read on Project Launch plan (p-1) through a Group" in out
    assert "Why: an access profile whose selector covers this source; Project Launch plan (p-1) read access" in out
    assert "Your searches, last 7 days: reached 3, failed 1, refused for you 0" in out
    assert "Your searches: not available for this source" in out
    assert "access-request file --kind change" in out


def test_without_an_id_json_is_the_mcp_tools_detailed_body(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", usable_answers([]))
    assert run(Args(None, json_out=True)) == 0
    assert json.loads(capsys.readouterr().out) == {
        "sources": USABLE["sources"], "ownSearches": {SOURCE: OWN_STATUS, SECOND: None}}


def test_without_an_id_an_empty_set_names_nothing(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", usable_answers(calls, listed=(200, {"success": True, "sources": []})))
    assert run(Args(None)) == 0
    assert calls == [("GET", "/knowledge-sources", None)]
    assert "Sources you can use: none." in capsys.readouterr().out


def test_without_an_id_a_refused_list_is_the_boards_refusal(monkeypatch, capsys):
    refusal = {"success": False, "error": "Forbidden", "code": "INSUFFICIENT_SCOPE", "message": "knowledge-contents:read required"}
    calls = []
    monkeypatch.setattr(cli, "resource_api", usable_answers(calls, listed=(403, refusal)))
    assert run(Args(None)) == 3
    assert calls == [("GET", "/knowledge-sources", None)]
    assert "[INSUFFICIENT_SCOPE]" in capsys.readouterr().err


def test_the_parser_takes_knowledge_access_without_an_id(tmp_path):
    env = dict(os.environ, RELAYHALL_API_URL="http://127.0.0.1:9", RELAYHALL_TOKEN="eyJ.session.jwt", HOME=str(tmp_path))
    result = subprocess.run([sys.executable, CLI_PATH, "knowledge-access", "--json"], env=env, capture_output=True, text=True, timeout=60)
    # The parser accepts it and the one read is attempted (here: nothing listens, a transport failure).
    assert "error: the following arguments are required" not in result.stderr
    assert result.returncode == 7
