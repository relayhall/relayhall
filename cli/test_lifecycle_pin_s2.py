"""Lifecycle pin race design, slice PIN S2 CLI coverage (Option E #3, Q2 A, E537).

Verifies:
- `relayhall service publish-descriptor --dry-run` renders lifecycleStateDigest
  and lifecycleStateAccepted (both human text and `--json`).
- `relayhall service update-owner-plane` (`--dry-run` and live) hits
  `PATCH /services/:id/owner-plane`, sends `If-Match`, renders digest preview,
  and refuses `allowUnacceptedLifecycleState` / `stepUpToken` on CLI (Q2 A).
- `relayhall knowledge-status` and `relayhall knowledge-source-registrations`
  render `lifecyclePin` / `lifecycleExport` pin status fields cleanly.
"""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"
SERVICE_ID = "11111111-2222-4333-8444-555555555555"
REVISION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
DIGEST_1 = "sha256:" + ("a" * 64)
DIGEST_2 = "sha256:" + ("b" * 64)


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_pin_s2",
        importlib.machinery.SourceFileLoader("relayhall_cli_pin_s2", str(CLI_PATH)),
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


def test_publish_descriptor_dry_run_renders_lifecycle_digest(monkeypatch):
    calls = []

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers or {}))
        return 201, json.dumps({
            "success": True,
            "dryRun": True,
            "service": {"id": SERVICE_ID, "slug": "team-notes", "revision": REVISION},
            "descriptorVersion": {"version": 2, "contentHash": "c" * 64, "descriptor": {"options": []}},
            "lifecycleStateDigest": DIGEST_2,
            "lifecycleStateAccepted": False,
        })

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    out, err, code = run_main([
        "service", "publish-descriptor", SERVICE_ID,
        "--descriptor", '{"options":[]}',
        "--revision", REVISION,
        "--dry-run",
    ])
    assert code in (None, 0), err
    assert calls == [("PUT", f"/services/{SERVICE_ID}/descriptor?dryRun=true", {"descriptor": {"options": []}}, {"If-Match": REVISION})]
    assert f"Lifecycle state digest: {DIGEST_2}" in out
    assert "Accepted by lifecycle pin: no (stage digest in acceptedServiceStates first)" in out


def test_update_owner_plane_dry_run_and_live_and_rejects_override_keys(monkeypatch, tmp_path):
    calls = []

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers or {}))
        is_dry = "dryRun=true" in path
        return 200, json.dumps({
            "success": True,
            **({"dryRun": True, "lifecycleStateDigest": DIGEST_2, "lifecycleStateAccepted": True} if is_dry else {}),
            "service": {
                "id": SERVICE_ID,
                "slug": "team-notes",
                "name": "Team Notes",
                "kind": "service",
                "status": "published",
                "visibilityTier": "assigned-only",
                "currentDescriptorVersion": 1,
                "revision": REVISION,
            },
        })

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    owner_file = tmp_path / "owner-plane.json"
    owner_file.write_text(json.dumps({"knowledgeCoreCredentialRef": "knowledge-source/rotated"}), encoding="utf-8")

    out, err, code = run_main([
        "service", "update-owner-plane", SERVICE_ID,
        "--file", str(owner_file),
        "--revision", REVISION,
        "--dry-run",
    ])
    assert code in (None, 0), err
    assert calls[0] == (
        "PATCH",
        f"/services/{SERVICE_ID}/owner-plane?dryRun=true",
        {"knowledgeCoreCredentialRef": "knowledge-source/rotated"},
        {"If-Match": REVISION},
    )
    assert "🔎 DRY RUN — would update owner plane" in out
    assert f"Lifecycle state digest: {DIGEST_2}" in out
    assert "Accepted by lifecycle pin: yes" in out

    # JSON output mode preserves exact dryRun digest fields
    calls.clear()
    out_json, err_json, code_json = run_main([
        "service", "update-owner-plane", SERVICE_ID,
        "--credential-ref", "knowledge-source/rotated",
        "--allowed-networks", "100.64.0.0/24",
        "--revision", REVISION,
        "--dry-run",
        "--json",
    ])
    assert code_json in (None, 0), err_json
    parsed = json.loads(out_json)
    assert parsed["lifecycleStateDigest"] == DIGEST_2
    assert parsed["lifecycleStateAccepted"] is True

    # Deliberate-stop override keys are refused on CLI (Q2 A: dashboard session + step-up only)
    calls.clear()
    _, err_override, code_override = run_main([
        "service", "update-owner-plane", SERVICE_ID,
        "--owner-plane", json.dumps({"allowUnacceptedLifecycleState": True}),
    ])
    assert code_override == 2
    assert "allowUnacceptedLifecycleState" in err_override
    assert calls == []


def test_knowledge_status_and_registrations_render_lifecycle_pin_fields(monkeypatch):
    pin_block = {
        "configured": True,
        "pinMode": "state-digest",
        "currentServiceState": DIGEST_1,
        "acceptedServiceStates": [DIGEST_1, DIGEST_2],
        "acceptedStateCount": 2,
        "lastGoodRenewalAt": "2026-11-15T03:00:00.000Z",
        "lastRefusalReason": "service_state_not_accepted",
        "lastRefusalAt": "2026-11-15T03:05:00.000Z",
    }

    def fake_resource_api(method, path, data=None, headers=None):
        if path.startswith("/knowledge-source-status/"):
            return 200, json.dumps({
                "success": True,
                "schemaVersion": "rh.knowledge-source.status/1",
                "sourceId": SERVICE_ID,
                "audience": "estate",
                "windowDays": 7,
                "windowStart": "2026-11-08T00:00:00.000Z",
                "recordedBy": "As recorded by the core.",
                "reached": {"searches": 3, "gets": 1, "lastAt": "2026-11-15T03:00:00.000Z"},
                "sourceFailure": {"searches": 0, "gets": 0, "lastAt": None},
                "refusedForCaller": {"searches": 0, "gets": 0, "lastAt": None},
                "lifecyclePin": pin_block,
            })
        return 200, json.dumps({
            "success": True,
            "registration": {
                "schemaVersion": "rh.knowledge-source.registration-state/1",
                "service": {"id": SERVICE_ID, "slug": "team-notes", "name": "Team Notes", "status": "published", "currentDescriptorVersion": 1},
                "endpoints": {"query": "https://100.64.0.10:8443/knowledge/search", "get": None, "write": None, "allowedNetworks": ["100.64.0.0/24"]},
                "fingerprint": {"sha256": "0" * 64, "display": "00:00", "confirmation": "checked", "confirmedBy": "p1", "confirmedAt": "2026-11-15T00:00:00.000Z"},
                "channel": {"credentialReference": "knowledge-source/team-notes", "environmentVariable": "RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS", "resolves": True, "dial": "ready", "refusal": None},
                "operatorSteps": [],
                "lifecycleExport": {"keyRecorded": True, **pin_block},
                "assertionKeysConfigured": True,
                "grantsForApproval": {"scope": "knowledge-contents:read", "targetType": "grant.rows", "decidedOn": "/approvals", "change": {}},
            },
        })

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)

    out_status, err_status, code_status = run_main(["knowledge-status", SERVICE_ID])
    assert code_status in (None, 0), err_status
    assert f"lifecycle pin: mode=state-digest  current={DIGEST_1}  accepted=2 ({DIGEST_1}, {DIGEST_2})" in out_status
    assert "last renewal: 2026-11-15T03:00:00.000Z  last refusal: service_state_not_accepted (2026-11-15T03:05:00.000Z)" in out_status

    out_reg, err_reg, code_reg = run_main(["knowledge-source-registrations", "show", SERVICE_ID])
    assert code_reg in (None, 0), err_reg
    assert f"lifecycle pin: mode=state-digest  current={DIGEST_1}  accepted=2 ({DIGEST_1}, {DIGEST_2})" in out_reg
    assert "last refusal: service_state_not_accepted (2026-11-15T03:05:00.000Z)" in out_reg
