"""Slice PAK-R1 - `relayhall report|reports access-dry-run` (Card f2437acd, owner rule E537).

Measures:
1. Command dispatch (`report access-dry-run`, `reports access-dry-run`, `report access-preview`,
   `reports-access-dry-run`) sends one GET to `/reports/access-dry-run`.
2. Human output renders flag state, summary counts, `reports_reader` Q21 ★A impact, N5 wildcard `report`
   grants & access profiles, per-Project impact, Account/Connector diffs, and attached Project Reports
   with hostile strings sanitized inert.
3. `--json` re-encodes the envelope with `ensure_ascii=True` and preserves refusal exit codes.
4. `report update <id> --project <p>` and `--clear-project` send `project_id` on `PATCH /reports/<id>`.
5. Subprocess wire test against a local HTTP stub verifies path, authorization header, and exit code.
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

HOSTILE = "Evil\x1b[31m\u202eName\nforged line"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_reports_dry_run",
        importlib.machinery.SourceFileLoader("relayhall_cli_reports_dry_run", CLI_PATH),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def sample_envelope(**overrides):
    base = {
        "success": True,
        "flagEnabled": False,
        "generatedAt": "2026-11-15T12:00:00.000Z",
        "summary": {
            "totalActiveReports": 10,
            "attachedProjectReportsCount": 2,
            "unattachedReportsCount": 8,
            "projectsWithReportsCount": 1,
            "reportsReaderRetainedCount": 8,
            "reportsReaderGatedByProjectCount": 2,
            "wildcardReportGrantsCount": 1,
            "reportAccessProfilesCount": 1,
        },
        "reportsReaderImpact": {
            "retainedUnprojectedCount": 8,
            "excludedProjectedCount": 2,
            "excludedReportIds": ["11111111-1111-4111-8111-111111111111"],
            "rule": "Q21 ★A: reports_reader reads unprojected Reports (project_id IS NULL) only.",
        },
        "perProjectImpact": [
            {
                "projectId": "22222222-2222-4222-8222-222222222222",
                "projectName": f"Harbor {HOSTILE}",
                "projectVisibility": "private",
                "projectStatus": "active",
                "stewardId": "group:00000000-0000-4000-8000-000000000091-3b2c-4636-8002-7cd3987d73ef",
                "stewardHandle": "group:ops-readers",
                "attachedReportCount": 2,
                "attachedReportIds": ["11111111-1111-4111-8111-111111111111"],
                "projectReaders": ["alice", "bob"],
                "projectWriters": ["alice"],
            }
        ],
        "perReportImpact": [],
        "accountImpact": [
            {
                "principalId": "33333333-3333-4333-8333-333333333333",
                "handle": f"charlie-{HOSTILE}",
                "displayName": "Charlie",
                "isAdmin": False,
                "attachedReportsReadableOff": 2,
                "attachedReportsReadableOn": 0,
                "gainedReportIds": [],
                "lostReportIds": ["11111111-1111-4111-8111-111111111111"],
            }
        ],
        "connectorImpact": [
            {
                "principalId": "44444444-4444-4444-8444-444444444444",
                "handle": "archive-sync-connector",
                "displayName": "Archive Sync Connector",
                "ownerId": "33333333-3333-4333-8333-333333333333",
                "ownerHandle": "charlie",
                "attachedReportsReadableOff": 2,
                "attachedReportsReadableOn": 0,
                "gainedReportIds": [],
                "lostReportIds": ["11111111-1111-4111-8111-111111111111"],
            }
        ],
        "wildcardAndProfileHolders": {
            "wildcardReportGrants": [
                {
                    "grantId": "55555555-5555-4555-8555-555555555555",
                    "granteeType": "principal",
                    "granteeId": "44444444-4444-4444-8444-444444444444",
                    "granteeHandle": "archive-sync-connector",
                    "granteeDisplayName": "Archive Sync Connector",
                    "granteeKind": "connector",
                    "granteeGroupName": None,
                    "verb": "read",
                    "expiresAt": None,
                    "effect": "Rule 4: grants read on every Report regardless of Project",
                }
            ],
            "reportAccessProfiles": [
                {
                    "profileId": "66666666-6666-4666-8666-666666666666",
                    "profileName": f"auditor-{HOSTILE}",
                    "assignedPrincipalCount": 1,
                    "assignedPrincipals": [
                        {
                            "id": "77777777-7777-4777-8777-777777777777",
                            "handle": "auditor",
                            "kind": "account",
                        }
                    ],
                    "effect": "Rule 4: profile rule on report bypasses Project read check",
                }
            ],
        },
        "attachedProjectReports": [
            {
                "reportId": "11111111-1111-4111-8111-111111111111",
                "title": f"Renovation {HOSTILE}",
                "projectId": "22222222-2222-4222-8222-222222222222",
                "projectName": "Harbor Renovation",
                "visibility": "shared",
                "origin": "standalone",
                "authorHandle": "alice",
                "accountsWithAccessOff": ["alice", "charlie"],
                "accountsWithAccessOn": ["alice"],
                "accountsGainingAccess": [],
                "accountsLosingAccess": ["charlie"],
            }
        ],
    }
    base.update(overrides)
    return base


def run_cli(monkeypatch, capsys, argv, status=200, payload=None):
    calls = []
    body = payload if isinstance(payload, str) else json.dumps(payload if payload is not None else sample_envelope())

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, body

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    monkeypatch.setattr(sys, "argv", ["relayhall"] + list(argv))
    with pytest.raises(SystemExit) as exc:
        cli.main()
    out, err = capsys.readouterr()
    return exc.value.code, out, err, calls


@pytest.mark.parametrize(
    "argv",
    [
        ["report", "access-dry-run"],
        ["reports", "access-dry-run"],
        ["report", "access-preview"],
        ["reports", "access-preview"],
        ["reports-access-dry-run"],
        ["reports-access-preview"],
    ],
)
def test_dry_run_aliases_call_route_and_sanitize_output(monkeypatch, capsys, argv):
    code, out, err, calls = run_cli(monkeypatch, capsys, argv)
    assert code == 0
    assert err == ""
    assert calls == [("GET", "/reports/access-dry-run", None)]
    assert "RELAYHALL_REPORTS_PROJECT_ACCESS=OFF" in out
    assert "Active Reports: 10 (attached to Project: 2, unattached: 8, Projects with Reports: 1)" in out
    assert "reports_reader key: retains 8 unprojected, gated by Project on 2 Project-attached" in out
    assert "N5 Rule-4 bypasses: 1 wildcard report grant(s), 1 report access profile(s)" in out
    assert "Wildcard grant archive-sync-connector [read]:" in out
    assert "Connector archive-sync-connector: 2 -> 0 attached Reports (+0 / -1)" in out
    # Hostile escape sequences and bidi overrides are stripped
    assert "\x1b" not in out
    assert "\u202e" not in out
    assert "\nforged line" not in out


def test_dry_run_json_escapes_non_ascii_and_preserves_exit_code(monkeypatch, capsys):
    code, out, err, calls = run_cli(monkeypatch, capsys, ["reports", "access-dry-run", "--json"])
    assert code == 0
    assert err == ""
    assert calls == [("GET", "/reports/access-dry-run", None)]
    assert all(ord(ch) < 128 for ch in out)
    parsed = json.loads(out)
    assert parsed["summary"]["attachedProjectReportsCount"] == 2
    assert parsed["wildcardAndProfileHolders"]["wildcardReportGrants"][0]["granteeHandle"] == "archive-sync-connector"


def test_dry_run_refusal_returns_stable_exit_code(monkeypatch, capsys):
    refusal = {
        "success": False,
        "code": "REPORTS_DRY_RUN_REQUIRES_ADMIN",
        "error": f"Administrator required {HOSTILE}",
    }
    code, out, err, _ = run_cli(monkeypatch, capsys, ["report", "access-dry-run"], status=403, payload=refusal)
    assert code == 3
    assert out == ""
    assert "REPORTS_DRY_RUN_REQUIRES_ADMIN" in err
    assert "\x1b" not in err
    assert "\u202e" not in err


def test_report_update_project_and_clear_project(monkeypatch, capsys):
    calls = []

    def fake_api(method, path, data=None, **kwargs):
        calls.append((method, path, data))
        return {"success": True, "report": {"id": "11111111-1111-4111-8111-111111111111", "title": "Rep"}}

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_report_id", lambda v: "11111111-1111-4111-8111-111111111111")
    monkeypatch.setattr(cli, "resolve_project_id", lambda v: "22222222-2222-4222-8222-222222222222")

    monkeypatch.setattr(sys, "argv", ["relayhall", "report", "update", "11111111", "--project", "harbor"])
    cli.main()
    assert calls[-1] == (
        "PATCH",
        "/reports/11111111-1111-4111-8111-111111111111",
        {"project_id": "22222222-2222-4222-8222-222222222222"},
    )

    monkeypatch.setattr(sys, "argv", ["relayhall", "report", "update", "11111111", "--clear-project"])
    cli.main()
    assert calls[-1] == (
        "PATCH",
        "/reports/11111111-1111-4111-8111-111111111111",
        {"project_id": None},
    )


def test_wire_subprocess_against_http_stub(tmp_path):
    recorded = []
    envelope = sample_envelope(flagEnabled=True)

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            recorded.append((self.path, self.headers.get("Authorization")))
            body = json.dumps(envelope).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        env = dict(
            os.environ,
            RELAYHALL_API_URL=f"http://127.0.0.1:{port}",
            RELAYHALL_TOKEN="rh_dev_testkey1.secretsecretsecretsecret",
            HOME=str(tmp_path),
        )
        proc = subprocess.run(
            [sys.executable, CLI_PATH, "reports", "access-dry-run"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert proc.returncode == 0, proc.stderr
        assert "RELAYHALL_REPORTS_PROJECT_ACCESS=ON" in proc.stdout
        assert recorded == [("/reports/access-dry-run", "Bearer rh_dev_testkey1.secretsecretsecretsecret")]
    finally:
        server.shutdown()
        server.server_close()
