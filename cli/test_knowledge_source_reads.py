"""E548 / E549 / E612 - the Sources tab reads and the knowledge source registration reads.

`relayhall knowledge-sources admin`, `relayhall knowledge-status <id>` and
`relayhall knowledge-source-registrations list|show|return-bundle` (the names
the amendment ratified as K-C9) each send ONE GET of
the route the dashboard reads, with no parameter that could choose an audience,
pass the board's envelope through unchanged with --json, and relay a refusal
exactly as the board gave it, with the stable exit code. There is no
registration WRITE here (E549: it waits for the CLI's signed-in step-up path).
The last test runs the CLI as a separate process against a recording HTTP
stub, so the paths and the credential are proved across the wire.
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
ZERO = {"searches": 0, "gets": 0, "lastAt": None}

ADMINISTRATION = {"success": True, "schemaVersion": "rh.knowledge-source.administration/1", "sources": [
    {"id": SOURCE, "slug": "team-notes", "name": "Team notes", "registrationOrigin": "services",
     "ownerPlane": {"credentialReference": "knowledge-source/team-notes", "credentialResolves": True}},
]}
STATUS = {"success": True, "schemaVersion": "rh.knowledge-source.status/1", "sourceId": SOURCE, "audience": "own",
          "windowDays": 7, "windowStart": "2026-10-21T00:00:00.000Z", "recordedBy": "As recorded by the core.",
          "reached": {"searches": 3, "gets": 1, "lastAt": "2026-10-27T10:00:00.000Z"}, "sourceFailure": ZERO,
          "refusedForCaller": {"searches": 2, "gets": 0, "lastAt": "2026-10-26T09:00:00.000Z"}}
REGISTRATION = {"schemaVersion": "rh.knowledge-source.registration-state/1",
                "service": {"id": SOURCE, "slug": "team-notes", "name": "Team notes", "status": "published"},
                "fingerprint": {"sha256": "ab" * 32, "display": "AB:AB", "confirmation": "typed",
                                "confirmedAt": "2026-10-20T08:00:00.000Z"},
                "channel": {"credentialReference": "knowledge-source/team-notes", "dial": "ready"}}
REGISTRATIONS = {"success": True, "schemaVersion": "rh.knowledge-source.registration-state/1", "registrations": [REGISTRATION]}
ONE = {"success": True, "registration": REGISTRATION}
BUNDLE = {"schemaVersion": "rh.knowledge-source.return-bundle/1", "serviceId": SOURCE, "issuer": "the-board"}


def refused(code):
    return {"success": False, "error": "Refused", "code": code, "message": "Refused by the board"}


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_knowledge_source_reads", importlib.machinery.SourceFileLoader("relayhall_cli_knowledge_source_reads", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Args:
    def __init__(self, json_out=False, **fields):
        self.json = json_out
        for key, value in fields.items():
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


READS = [
    (lambda: cli.cmd_knowledge_sources, {}, "/knowledge-source-administration", ADMINISTRATION),
    (lambda: cli.cmd_knowledge_status, {"source_id": SOURCE}, f"/knowledge-source-status/{SOURCE}", STATUS),
    (lambda: cli.cmd_knowledge_source_registrations, {"knowledge_registration_command": "list"}, "/knowledge-source-registrations", REGISTRATIONS),
    (lambda: cli.cmd_knowledge_source_registrations, {"knowledge_registration_command": "show", "service_id": SOURCE},
     f"/knowledge-source-registrations/{SOURCE}", ONE),
    (lambda: cli.cmd_knowledge_source_registrations, {"knowledge_registration_command": "return-bundle", "service_id": SOURCE},
     f"/knowledge-source-registrations/{SOURCE}/return-bundle", BUNDLE),
]


@pytest.mark.parametrize("command,fields,path,body", READS)
def test_each_read_is_one_get_of_its_route_and_json_is_the_envelope_unchanged(monkeypatch, capsys, command, fields, path, body):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, body))
    assert run(command(), Args(json_out=True, **fields)) == 0
    assert calls == [("GET", path, None)]
    assert json.loads(capsys.readouterr().out) == body


@pytest.mark.parametrize("command,fields,path,code", [
    (lambda: cli.cmd_knowledge_sources, {}, "/knowledge-source-administration", "KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION"),
    (lambda: cli.cmd_knowledge_status, {"source_id": SOURCE}, f"/knowledge-source-status/{SOURCE}", "KNOWLEDGE_SOURCE_STATUS_REQUIRES_SESSION"),
    (lambda: cli.cmd_knowledge_source_registrations, {"knowledge_registration_command": "list"}, "/knowledge-source-registrations",
     "KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION"),
])
def test_a_refusal_is_the_boards_with_its_code_and_exit_3(monkeypatch, capsys, command, fields, path, code):
    monkeypatch.setattr(cli, "resource_api", answering([], 403, refused(code)))
    assert run(command(), Args(**fields)) == 3
    err = capsys.readouterr().err
    assert f"[{code}]" in err and "relayhall login" in err


def test_a_concealed_source_is_the_boards_404_with_exit_4(monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 404, refused("KNOWLEDGE_SOURCE_NOT_FOUND")))
    assert run(cli.cmd_knowledge_status, Args(source_id="not a uuid/../x")) == 4
    # Sent as typed, percent-encoded: a malformed id meets the board's own 404, never a client-side guess.
    assert calls == [("GET", "/knowledge-source-status/not%20a%20uuid%2F..%2Fx", None)]
    assert "[KNOWLEDGE_SOURCE_NOT_FOUND]" in capsys.readouterr().err


def test_the_status_line_prints_whose_searches_the_board_counted(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, STATUS))
    assert run(cli.cmd_knowledge_status, Args(source_id=SOURCE)) == 0
    out = capsys.readouterr().out
    assert "your own searches" in out and "every caller" not in out
    assert "reached: 3 searches, 1 gets; newest 2026-10-27T10:00:00.000Z" in out
    assert "refused for you: 2 searches, 0 gets" in out
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(STATUS, audience="estate")))
    assert run(cli.cmd_knowledge_status, Args(source_id=SOURCE)) == 0
    assert "every caller's searches (administrator)" in capsys.readouterr().out


def test_the_lists_print_names_ids_and_states(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, ADMINISTRATION))
    assert run(cli.cmd_knowledge_sources, Args()) == 0
    out = capsys.readouterr().out
    assert f"Team notes  {SOURCE}  [services]  credential knowledge-source/team-notes (resolves)" in out
    monkeypatch.setattr(cli, "resource_api", answering([], 200, REGISTRATIONS))
    assert run(cli.cmd_knowledge_source_registrations, Args(knowledge_registration_command="list")) == 0
    out = capsys.readouterr().out
    assert "Registered knowledge sources: 1" in out and "fingerprint AB:AB (typed" in out


def test_there_is_no_registration_write_verb():
    parser_source = open(CLI_PATH, encoding="utf-8").read()
    start = parser_source.index('"knowledge-source-registrations", help=')
    block = parser_source[start:parser_source.index("# grant (RH-P2.3)", start)]
    verbs = sorted(set(part.split('"')[1] for part in block.split("knowledge_registration_sub.add_parser(")[1:]))
    assert verbs == ["list", "return-bundle", "show"]


def test_the_commands_carry_exactly_the_ratified_names():
    # K-C9: `knowledge-sources admin`, `knowledge-source-registrations list|show|return-bundle`,
    # `knowledge-status <id>`; the provisional names are gone.
    parser_source = open(CLI_PATH, encoding="utf-8").read()
    for name in ('"knowledge-sources", help=', '"admin", help=', '"knowledge-source-registrations", help=',
                 '"knowledge-status", help='):
        assert name in parser_source
    for retired in ('"knowledge-administration"', '"knowledge-registration"'):
        assert retired not in parser_source


def test_the_refusal_hints_name_the_administrator_credentials(monkeypatch, capsys):
    # E612: an administrator credential reads these too, so the hint no longer says no rh_ credential ever does.
    for code in ("KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION", "KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION"):
        monkeypatch.setattr(cli, "resource_api", answering([], 403, refused(code)))
        assert run(cli.cmd_knowledge_sources, Args()) == 3
        err = capsys.readouterr().err
        assert "Main Connector" in err and "services:admin" in err and "never reads" in err


def test_across_the_wire_the_cli_sends_the_credential_and_relays_the_board(tmp_path):
    seen = []
    bodies = {"/knowledge-source-administration": ADMINISTRATION, f"/knowledge-source-status/{SOURCE}": STATUS,
              "/knowledge-source-registrations": REGISTRATIONS, f"/knowledge-source-registrations/{SOURCE}": ONE,
              f"/knowledge-source-registrations/{SOURCE}/return-bundle": BUNDLE}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append((self.path, self.headers.get("Authorization")))
            payload = json.dumps(bodies[self.path]).encode()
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
    commands = [["knowledge-sources", "admin"], ["knowledge-status", SOURCE], ["knowledge-source-registrations", "list"],
                ["knowledge-source-registrations", "show", SOURCE],
                ["knowledge-source-registrations", "return-bundle", SOURCE, "--json"]]
    try:
        env = dict(os.environ, RELAYHALL_API_URL=f"http://127.0.0.1:{server.server_port}",
                   RELAYHALL_TOKEN="eyJ.session.jwt", HOME=str(tmp_path))
        results = [subprocess.run([sys.executable, CLI_PATH, *argv], env=env, capture_output=True, text=True, timeout=60)
                   for argv in commands]
    finally:
        server.shutdown()
    for result in results:
        assert result.returncode == 0, result.stderr
    assert json.loads(results[-1].stdout) == BUNDLE
    assert seen == [(path, "Bearer eyJ.session.jwt") for path in bodies]


def test_a_pinned_registration_prints_its_trust_and_offers_no_replace_verb(monkeypatch, capsys):
    # D1-d (E500): the read shows the pin; replacing it stays a dashboard act (E549).
    pinned = dict(REGISTRATION, trust={"mode": "pinned", "certificate": {"sha256": "cd" * 32, "display": "CD:CD",
                                                                          "notAfter": "2028-10-30T10:00:00.000Z"}})
    monkeypatch.setattr(cli, "resource_api", answering([], 200, {"success": True, "registration": pinned}))
    assert run(cli.cmd_knowledge_source_registrations, Args(knowledge_registration_command="show", service_id=SOURCE)) == 0
    assert "trust pinned CD:CD (valid until 2028-10-30T10:00:00.000Z)" in capsys.readouterr().out
    defaulted = dict(REGISTRATION, trust={"mode": "default", "certificate": None, "replace": None})
    monkeypatch.setattr(cli, "resource_api", answering([], 200, {"success": True, "registration": defaulted}))
    assert run(cli.cmd_knowledge_source_registrations, Args(knowledge_registration_command="show", service_id=SOURCE)) == 0
    assert "trust default" in capsys.readouterr().out
    assert "endpoint-certificate" not in open(CLI_PATH, encoding="utf-8").read()


# ── Owner ruling E543: the built-in default knowledge connector on the CLI ──

def _connector(status, steps, conflict=False):
    return {"slug": "relaybrain", "name": "RelayBrain", "status": status, "credentialReference": "knowledge-source/relaybrain",
            "credentialEntryConflict": conflict, "setupSteps": steps}


STEPS_FRESH = [
    {"id": "install-init-and-clock-soak", "title": "Install RelayBrain", "command": "relaybrain install init --estate <estate>",
     "done": False, "hostOnly": False},
    {"id": "register-bundle", "title": "Register it", "command": "relayhall knowledge source register", "done": False, "hostOnly": False},
    {"id": "apply-return-bundle-and-lifecycle-soak", "title": "Lifecycle soak", "command": "relaybrain install soak-lifecycle",
     "done": False, "hostOnly": True},
]


def test_the_administrator_list_prints_the_default_connector_its_next_step_and_tags_its_row(monkeypatch, capsys):
    body = dict(ADMINISTRATION, defaultConnector=_connector("available", STEPS_FRESH, conflict=True), sources=[
        dict(ADMINISTRATION["sources"][0]),
        {"id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "slug": "relaybrain", "name": "RelayBrain", "registrationOrigin": "by-hand",
         "builtInDefault": True, "ownerPlane": {"credentialReference": "knowledge-source/relaybrain", "credentialResolves": False}},
    ])
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(cli.cmd_knowledge_sources, Args()) == 0
    out = capsys.readouterr().out
    assert out.splitlines()[0] == "Default connector: RelayBrain (slug: relaybrain) [available]"
    assert "   next: relaybrain install init --estate <estate>" in out
    assert "Warning: an entry named knowledge-source/relaybrain is already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS" in out
    assert "RelayBrain  bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb  [by-hand] [default]  credential" in out
    assert f"Team notes  {SOURCE}  [services]  credential" in out


def test_the_administrator_list_names_a_host_only_next_step_and_no_next_step_when_core_side_ready(monkeypatch, capsys):
    steps = [dict(STEPS_FRESH[0], done=True), dict(STEPS_FRESH[1], done=True), STEPS_FRESH[2]]
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(ADMINISTRATION, defaultConnector=_connector("registered-pending-operator", steps))))
    assert run(cli.cmd_knowledge_sources, Args()) == 0
    out = capsys.readouterr().out
    assert "   next: confirm on the RelayBrain host" in out and "soak-lifecycle" not in out
    assert "Warning" not in out
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(ADMINISTRATION, defaultConnector=_connector("core-side-ready", steps))))
    assert run(cli.cmd_knowledge_sources, Args()) == 0
    out = capsys.readouterr().out
    assert "Default connector: RelayBrain (slug: relaybrain) [core-side-ready]" in out and "next:" not in out


def test_the_registration_list_on_a_fresh_install_prints_every_set_up_step(monkeypatch, capsys):
    body = {"success": True, "schemaVersion": "rh.knowledge-source.registration-state/1",
            "defaultConnector": _connector("available", STEPS_FRESH), "registrations": []}
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(cli.cmd_knowledge_source_registrations, Args(knowledge_registration_command="list")) == 0
    out = capsys.readouterr().out
    assert out.splitlines()[0] == "Default connector: RelayBrain (slug: relaybrain) [available]"
    assert "  1. Install RelayBrain [to do]" in out and "     relaybrain install init --estate <estate>" in out
    assert "  2. Register it [to do]" in out
    assert "  3. Lifecycle soak [confirm on the RelayBrain host]" in out
    assert "Registered knowledge sources: 0" in out


def test_the_registration_list_with_rows_prints_the_default_connector_line_but_not_the_steps(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(REGISTRATIONS, defaultConnector=_connector("core-side-ready", STEPS_FRESH))))
    assert run(cli.cmd_knowledge_source_registrations, Args(knowledge_registration_command="list")) == 0
    out = capsys.readouterr().out
    assert "Default connector: RelayBrain (slug: relaybrain) [core-side-ready]" in out
    assert "relaybrain install init" not in out
    assert "Registered knowledge sources: 1" in out


def test_without_a_description_the_lists_print_as_before(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, ADMINISTRATION))
    assert run(cli.cmd_knowledge_sources, Args()) == 0
    assert "Default connector" not in capsys.readouterr().out


def _legacy_envelope():
    return {
        "success": True, "registrations": [], "sources": [],
        "defaultConnector": {
            "slug": "relaybrain", "name": "RelayBrain", "status": "by-hand",
            "setupSteps": [
                {"id": "register-bundle", "title": "Register", "command": "relayhall knowledge source register", "done": True,
                 "hostOnly": False, "note": "Registered by hand before registration bundles existed. Do not register it again."},
                {"id": "grant-read-access", "title": "Grant", "command": "grant it", "done": False, "hostOnly": False, "note": None},
            ],
            "legacySource": {"registeredBeforeBundles": True, "serviceSlug": "relaybrain-example", "serviceName": "RelayBrain Example",
                             "working": True, "lastGoodRenewalAt": "2026-11-30T09:00:00.000Z", "lastReachedAt": None,
                             "summary": "RelayBrain Example (relaybrain-example) was registered by hand before registration bundles existed and is working."},
        },
    }


def test_e1186_a_legacy_registered_source_prints_its_real_state(capsys):

    cli._render_knowledge_registrations(_legacy_envelope())
    out = capsys.readouterr().out
    assert "Default connector: RelayBrain (slug: relaybrain) [by-hand]" in out
    assert "RelayBrain Example (relaybrain-example) was registered by hand before registration bundles existed and is working." in out
    assert "last lifecycle renewal: 2026-11-30T09:00:00.000Z  last reached: none in 7 days" in out
    assert "note: Registered by hand before registration bundles existed. Do not register it again." in out
    cli._render_knowledge_administration(_legacy_envelope())
    out = capsys.readouterr().out
    assert "was registered by hand before registration bundles existed" in out
    assert "next: grant it" in out


def test_e1186_without_a_legacy_source_no_legacy_lines(capsys):

    envelope = _legacy_envelope()
    envelope["defaultConnector"].pop("legacySource")
    cli._render_knowledge_registrations(envelope)
    assert "registered by hand before" not in capsys.readouterr().out
