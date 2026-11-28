"""Lifecycle pin race design, slice PIN S3 CLI coverage (Option E #3, Q4 A, E537).

Verifies:
- `relayhall knowledge-status` renders `stale since: none` when fresh and the
  frozen ISO `staleSinceAt` timestamp when stale, and preserves `staleSinceAt`
  under `--json`.
- `relayhall knowledge-source-registrations show` and `list` render `stale since:`
  from `lifecycleExport.staleSinceAt` identically.
"""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"
SERVICE_ID = "22222222-3333-4444-8555-666666666666"
DIGEST_1 = "sha256:" + ("a" * 64)
DIGEST_2 = "sha256:" + ("b" * 64)
RENEWED_AT = "2026-11-15T04:20:00.000Z"
STALE_AT = "2026-11-15T04:20:50.000Z"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_pin_s3",
        importlib.machinery.SourceFileLoader("relayhall_cli_pin_s3", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    code = None
    old_argv = sys.argv
    sys.argv = ["relayhall"] + argv
    try:
        with redirect_stdout(out), redirect_stderr(err):
            try:
                cli.main()
            except SystemExit as exc:
                code = exc.code
    finally:
        sys.argv = old_argv
    return out.getvalue(), err.getvalue(), code


def _pin_block(stale_since_at):
    return {
        "configured": True,
        "pinMode": "state-digest",
        "currentServiceState": DIGEST_1,
        "acceptedServiceStates": [DIGEST_1, DIGEST_2],
        "acceptedStateCount": 2,
        "lastGoodRenewalAt": RENEWED_AT,
        "lastRefusalReason": "service_state_not_accepted" if stale_since_at else None,
        "lastRefusalAt": stale_since_at,
        "staleSinceAt": stale_since_at,
    }


def test_knowledge_status_renders_stale_since_fresh_and_lapsed_and_json(monkeypatch):
    current_stale = {"value": None}

    def fake_resource_api(method, path, data=None, headers=None):
        assert method == "GET"
        assert path == f"/knowledge-source-status/{SERVICE_ID}"
        return 200, json.dumps({
            "success": True,
            "schemaVersion": "rh.knowledge-source.status/1",
            "sourceId": SERVICE_ID,
            "audience": "estate",
            "windowDays": 7,
            "windowStart": "2026-11-08T00:00:00.000Z",
            "recordedBy": "As recorded by the core.",
            "reached": {"searches": 5, "gets": 2, "lastAt": RENEWED_AT},
            "sourceFailure": {"searches": 0, "gets": 0, "lastAt": None},
            "refusedForCaller": {"searches": 0, "gets": 0, "lastAt": None},
            "lifecyclePin": _pin_block(current_stale["value"]),
        })

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)

    # Fresh -> `stale since: none`
    out_fresh, err_fresh, code_fresh = run_main(["knowledge-status", SERVICE_ID])
    assert code_fresh in (None, 0), err_fresh
    assert "stale since: none" in out_fresh

    # Stale (> 45 s lapse) -> frozen ISO timestamp in both human text and `--json`
    current_stale["value"] = STALE_AT
    out_stale, err_stale, code_stale = run_main(["knowledge-status", SERVICE_ID])
    assert code_stale in (None, 0), err_stale
    assert f"stale since: {STALE_AT}" in out_stale

    out_json, err_json, code_json = run_main(["knowledge-status", SERVICE_ID, "--json"])
    assert code_json in (None, 0), err_json
    parsed = json.loads(out_json)
    assert parsed["lifecyclePin"]["staleSinceAt"] == STALE_AT


def test_knowledge_source_registrations_renders_stale_since(monkeypatch):
    reg_payload = {
        "schemaVersion": "rh.knowledge-source.registration-state/1",
        "service": {
            "id": SERVICE_ID,
            "slug": "team-vault",
            "name": "Team Vault",
            "status": "published",
            "currentDescriptorVersion": 1,
        },
        "endpoints": {
            "query": "https://100.64.0.10:8443/knowledge/search",
            "get": None,
            "write": None,
            "allowedNetworks": ["100.64.0.0/24"],
        },
        "fingerprint": {
            "sha256": "0" * 64,
            "display": "00:00",
            "confirmation": "checked",
            "confirmedBy": "p1",
            "confirmedAt": RENEWED_AT,
        },
        "channel": {
            "credentialReference": "knowledge-source/team-vault",
            "environmentVariable": "RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS",
            "resolves": True,
            "dial": "ready",
            "refusal": None,
        },
        "operatorSteps": [],
        "lifecycleExport": {"keyRecorded": True, **_pin_block(STALE_AT)},
        "assertionKeysConfigured": True,
        "grantsForApproval": {
            "scope": "knowledge-contents:read",
            "targetType": "grant.rows",
            "decidedOn": "/approvals",
            "change": {},
        },
    }

    def fake_resource_api(method, path, data=None, headers=None):
        if path == "/knowledge-source-registrations":
            return 200, json.dumps({"success": True, "registrations": [reg_payload]})
        return 200, json.dumps({"success": True, "registration": reg_payload})

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)

    out_show, err_show, code_show = run_main(["knowledge-source-registrations", "show", SERVICE_ID])
    assert code_show in (None, 0), err_show
    assert f"stale since: {STALE_AT}" in out_show

    out_list, err_list, code_list = run_main(["knowledge-source-registrations", "list"])
    assert code_list in (None, 0), err_list
    assert f"stale since: {STALE_AT}" in out_list
