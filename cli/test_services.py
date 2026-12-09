"""Service registry CLI coverage (RH-P2.1, task a4af8cf2).

Pins the `relayhall service <verb>` grammar, the /services REST wiring
(If-Match and ?dryRun plumbing included), and documentation/argparse parity:
every canonical command in docs/services.md must parse AND perform its
advertised operation through the real handlers (the skills-family standard
from review 70d9a309). Runs offline: resource_api() is replaced with a
recording fake, never a live API.
"""
import importlib.machinery
import importlib.util
import io
import json
import shlex
import sys
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).parent / "relayhall"
SERVICE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
REVISION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_services",
        importlib.machinery.SourceFileLoader("relayhall_cli_services", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def sample_service(**kw):
    service = {
        "id": SERVICE_ID,
        "slug": "my-runner",
        "name": "My Runner",
        "description": "",
        "kind": "connector",
        "runtimeMode": "direct",
        "status": "draft",
        "visibilityTier": "assigned-only",
        "deliveryMode": "none",
        "deliveryEndpoint": None,
        "deliveryPollIntervalSeconds": None,
        "telemetryTier": "none",
        "currentDescriptorVersion": 1,
        "revision": REVISION,
        "createdByPrincipalId": "owner",
        "updatedByPrincipalId": "owner",
        "createdAt": "2026-08-10T00:00:00Z",
        "updatedAt": "2026-08-10T00:00:00Z",
        "retiredAt": None,
    }
    service.update(kw)
    return service


def sample_version(**kw):
    version = {
        "version": 1,
        "contentHash": "hash-1",
        "createdByPrincipalId": "owner",
        "createdAt": "2026-08-10T00:00:00Z",
        "retiredAt": None,
        "descriptor": {"options": []},
    }
    version.update(kw)
    return version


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


def service_rest_fake(calls):
    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers or {}))
        if method == "GET" and "/descriptor/history" in path:
            return 200, json.dumps({"success": True, "serviceId": SERVICE_ID, "currentVersion": 2, "withdrawnCount": 1,
                                    "versions": [
                                        {"version": 2, "createdAt": "now", "createdByPrincipalId": "owner", "retiredAt": None,
                                         "current": True, "added": 0, "withdrawn": 1, "changed": 0},
                                        {"version": 1, "createdAt": "then", "createdByPrincipalId": "owner", "retiredAt": None,
                                         "current": False, "added": 3, "withdrawn": 0, "changed": 0},
                                    ],
                                    "choices": [
                                        {"address": "model=old-model", "kind": "value", "label": "Old model", "status": "withdrawn",
                                         "intervals": [{"fromVersion": 1, "toVersion": 1, "retiredInVersion": 2, "retiredAt": "now"}]},
                                        {"address": "model", "kind": "setting", "label": "Model", "status": "offered",
                                         "intervals": [{"fromVersion": 1, "toVersion": None}]},
                                    ]})
        if method == "GET" and "/descriptor/diff" in path:
            return 200, json.dumps({"success": True, "serviceId": SERVICE_ID, "from": 1, "to": 2, "diff": {
                "added": [], "changed": [],
                "withdrawn": [{"address": "model=old-model", "kind": "value", "label": "Old model", "type": None, "convention": "model"}]}})
        if method == "GET" and "/descriptor/versions/" in path:
            return 200, json.dumps({"success": True, "descriptorVersion": sample_version()})
        if method == "GET" and path.endswith("/descriptor/versions"):
            return 200, json.dumps({"success": True, "versions": [
                {"version": 2, "contentHash": "hash-2", "createdByPrincipalId": "owner", "createdAt": "now", "retiredAt": None},
                {"version": 1, "contentHash": "hash-1", "createdByPrincipalId": "owner", "createdAt": "then", "retiredAt": "now"},
            ]})
        if method == "GET" and path.endswith("/descriptor"):
            return 200, json.dumps({"success": True, "descriptorVersion": sample_version(version=2, contentHash="hash-2")})
        if method == "POST" and "/retire" in path and "/descriptor/versions/" in path:
            return 200, json.dumps({"success": True, "version": {"version": 1, "retiredAt": "now"},
                                    **({"dryRun": True} if "dryRun=true" in path else {})})
        if method == "POST" and path.split("?")[0].endswith("/retire"):
            return 200, json.dumps({"success": True, "service": sample_service(status="retired"),
                                    **({"dryRun": True} if "dryRun=true" in path else {})})
        if method == "PUT" and "/descriptor" in path:
            return 201, json.dumps({"success": True, "service": sample_service(currentDescriptorVersion=2),
                                    "descriptorVersion": sample_version(version=2, contentHash="hash-2"),
                                    **({"dryRun": True} if "dryRun=true" in path else {})})
        if method == "POST":
            return 201, json.dumps({"success": True, "service": sample_service(),
                                    **({"dryRun": True} if "dryRun=true" in path else {})})
        if method == "PATCH":
            return 200, json.dumps({"success": True, "service": sample_service(name="Renamed"),
                                    **({"dryRun": True} if "dryRun=true" in path else {})})
        if method == "DELETE":
            return 200, json.dumps({"success": True, "message": "Service deleted"})
        if method == "GET" and path.split("?")[0].endswith("/services"):
            return 200, json.dumps({"success": True, "services": [sample_service()]})
        if method == "GET":
            return 200, json.dumps({"success": True, "service": sample_service()})
        raise AssertionError(f"unexpected resource_api() call: {method} {path}")
    return fake_resource_api


@pytest.fixture
def rest(monkeypatch):
    calls = []
    monkeypatch.setattr(cli, "resource_api", service_rest_fake(calls))
    return calls


def test_service_list_hits_collection_route(rest):
    out, err, code = run_main(["service", "list"])
    assert code in (None, 0), err
    assert ("GET", "/services", None, {}) in rest
    assert "my-runner" in out


def test_service_list_filters_map_to_query(rest):
    out, err, code = run_main(["service", "list", "--kind", "connector", "--status", "published", "--include-retired"])
    assert code in (None, 0), err
    method, path, _, _ = rest[0]
    assert path == "/services?kind=connector&status=published&includeRetired=true"


def test_services_bare_plural_is_a_list_alias(rest):
    out, err, code = run_main(["services"])
    assert code in (None, 0), err
    assert ("GET", "/services", None, {}) in rest


def test_service_get_resolves_by_slug(rest):
    out, err, code = run_main(["service", "get", "my-runner"])
    assert code in (None, 0), err
    assert ("GET", "/services/my-runner", None, {}) in rest
    assert "assigned-only" in out


def test_service_register_posts_payload(rest):
    out, err, code = run_main(["service", "register", "my-runner", "--name", "My Runner", "--kind", "connector"])
    assert code in (None, 0), err
    method, path, data, headers = rest[0]
    assert (method, path) == ("POST", "/services")
    assert data == {"slug": "my-runner", "name": "My Runner", "kind": "connector"}


def test_service_register_dry_run_sends_query_and_labels_output(rest):
    out, err, code = run_main(["service", "register", "my-runner", "--name", "My Runner", "--dry-run"])
    assert code in (None, 0), err
    assert rest[0][1] == "/services?dryRun=true"
    assert "DRY RUN" in out


def test_service_update_sends_if_match(rest):
    out, err, code = run_main(["service", "update", "my-runner", "--name", "Renamed", "--revision", REVISION])
    assert code in (None, 0), err
    method, path, data, headers = rest[0]
    assert (method, path) == ("PATCH", "/services/my-runner")
    assert headers == {"If-Match": REVISION}
    assert data == {"name": "Renamed"}


def test_service_update_without_fields_fails_closed(rest):
    out, err, code = run_main(["service", "update", "my-runner", "--revision", REVISION])
    assert code == 2
    assert rest == []


def test_service_publish_descriptor_from_file(rest, tmp_path):
    f = tmp_path / "descriptor.json"
    f.write_text(json.dumps({"options": []}))
    out, err, code = run_main(["service", "publish-descriptor", "my-runner", "--file", str(f), "--revision", REVISION])
    assert code in (None, 0), err
    method, path, data, headers = rest[0]
    assert (method, path) == ("PUT", "/services/my-runner/descriptor")
    assert data == {"descriptor": {"options": []}}
    assert headers == {"If-Match": REVISION}


def test_service_publish_descriptor_rejects_invalid_json(rest):
    out, err, code = run_main(["service", "publish-descriptor", "my-runner", "--descriptor", "{not json"])
    assert code == 2
    assert rest == []


def test_service_descriptor_reads_current_and_pinned(rest):
    out, err, code = run_main(["service", "descriptor", "my-runner"])
    assert code in (None, 0), err
    assert ("GET", "/services/my-runner/descriptor", None, {}) in rest
    rest.clear()
    out, err, code = run_main(["service", "descriptor", "my-runner", "--version", "1"])
    assert code in (None, 0), err
    assert ("GET", "/services/my-runner/descriptor/versions/1", None, {}) in rest


def test_service_options_history_lists_withdrawn_choices_by_default(rest):
    # Card e8abb985 OL-1: the withdrawn catalog with its legacy labels.
    out, err, code = run_main(["service", "options-history", "my-runner"])
    assert code in (None, 0), err
    assert rest[0][:2] == ("GET", "/services/my-runner/descriptor/history")
    assert 'model=old-model  "Old model"  withdrawn in v2' in out
    assert '   model  "Model"' not in out  # offered choices are not listed by default
    rest.clear()
    out, err, code = run_main(["service", "options-history", "my-runner", "--status", "all"])
    assert code in (None, 0), err
    assert rest[0][:2] == ("GET", "/services/my-runner/descriptor/history?status=all")
    assert "offered since v1" in out


def test_service_descriptor_diff_sends_versions_and_prints_withdrawals(rest):
    out, err, code = run_main(["service", "descriptor-diff", "my-runner", "--from", "1", "--to", "2"])
    assert code in (None, 0), err
    assert rest[0][:2] == ("GET", "/services/my-runner/descriptor/diff?from=1&to=2")
    assert '- model=old-model  "Old model"' in out
    rest.clear()
    out, err, code = run_main(["service", "descriptor-diff", "my-runner", "--from", "x"])
    assert code == 2 and rest == []


def test_service_publish_dry_run_prints_diff_and_impact(monkeypatch):
    calls = []
    def fake(method, path, data=None, headers=None):
        calls.append((method, path))
        return 201, json.dumps({"success": True, "dryRun": True, "service": sample_service(),
                                "descriptorVersion": sample_version(version=2, contentHash="hash-2"),
                                "previousVersion": 1,
                                "diff": {"added": [], "changed": [], "withdrawn": [
                                    {"address": "model=old-model", "kind": "value", "label": "Old model"}]},
                                "impact": {"countedOver": "readable_holders", "holders": {"total": 5},
                                           "classes": {"CHOICE_WITHDRAWN": {"taskRoles": 4, "projectDefaults": 1,
                                                                            "phaseDefaults": 0, "total": 5},
                                                       "UNIT_WITHDRAWN": {"total": 0}}}})
    monkeypatch.setattr(cli, "resource_api", fake)
    out, err, code = run_main(["service", "publish-descriptor", "my-runner", "--descriptor", "{}", "--dry-run"])
    assert code in (None, 0), err
    assert calls == [("PUT", "/services/my-runner/descriptor?dryRun=true")]
    assert "Diff v1 -> v2: +0 added, -1 withdrawn" in out
    assert 'model=old-model  "Old model"' in out
    assert "Impact (holders you can read): 5 would need adjustment" in out
    assert "CHOICE_WITHDRAWN: 4 Task roles, 1 Project defaults" in out
    assert "UNIT_WITHDRAWN" not in out


def test_service_versions_lists_metadata_with_retired_marker(rest):
    out, err, code = run_main(["service", "versions", "my-runner"])
    assert code in (None, 0), err
    assert "v2" in out and "v1" in out and "RETIRED" in out


def test_service_retire_sends_if_match(rest):
    out, err, code = run_main(["service", "retire", "my-runner", "--revision", REVISION])
    assert code in (None, 0), err
    method, path, data, headers = rest[0]
    assert (method, path) == ("POST", "/services/my-runner/retire")
    assert headers == {"If-Match": REVISION}


def test_service_retire_descriptor_version_hits_version_route(rest):
    out, err, code = run_main(["service", "retire-descriptor-version", "my-runner", "1"])
    assert code in (None, 0), err
    assert rest[0][1] == "/services/my-runner/descriptor/versions/1/retire"


def test_service_delete_hits_delete_route(rest):
    out, err, code = run_main(["service", "delete", "my-runner"])
    assert code in (None, 0), err
    assert rest[0][0] == "DELETE"


def test_stale_revision_maps_to_conflict_exit_code(monkeypatch):
    def fake_resource_api(method, path, data=None, headers=None):
        return 412, json.dumps({"success": False, "error": "stale", "code": "REVISION_MISMATCH", "message": "stale"})
    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    out, err, code = run_main(["service", "update", "my-runner", "--name", "X", "--revision", "stale"])
    assert code == 5
    assert "REVISION_MISMATCH" in err


def test_brokered_refusal_maps_to_validation_exit_code(monkeypatch):
    def fake_resource_api(method, path, data=None, headers=None):
        return 422, json.dumps({"success": False, "error": "brokered is post-v1",
                                "code": "BROKERED_MODE_NOT_AVAILABLE", "message": "brokered is post-v1"})
    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    out, err, code = run_main(["service", "register", "x", "--name", "X"])
    assert code == 6
    assert "BROKERED_MODE_NOT_AVAILABLE" in err


# ─── docs/services.md canonical commands run verbatim (parity, skills model) ───

DOCS_SERVICES_MD = Path(__file__).parent.parent / "docs" / "services.md"


def documented_service_commands():
    """Every `relayhall service…`/`relayhall services` line inside fenced blocks."""
    commands = []
    fenced = False
    for raw in DOCS_SERVICES_MD.read_text(encoding="utf-8").splitlines():
        stripped = raw.strip()
        if stripped.startswith("```"):
            fenced = not fenced
            continue
        if fenced and (stripped.startswith("relayhall service") or stripped == "relayhall services"):
            commands.append(stripped.split("#", 1)[0].strip())
    return commands


def materialise(tokens, tmp_path):
    descriptor_file = tmp_path / "descriptor-doc.json"
    descriptor_file.write_text(json.dumps({"options": []}))
    subs = {
        "<service>": "my-runner",
        "<slug>": "my-runner",
        "<name>": "My Runner",
        "<file>": str(descriptor_file),
        "<revision>": REVISION,
        "<version>": "1",
    }
    return [subs.get(token, token) for token in tokens]


def test_documented_service_commands_run_verbatim(monkeypatch, tmp_path):
    commands = documented_service_commands()
    assert commands, "docs/services.md lost its canonical service command block"
    documented_verbs = {shlex.split(c)[2] for c in commands if len(shlex.split(c)) > 2}
    for verb in ("list", "get", "register", "update", "publish-descriptor",
                 "descriptor", "versions", "retire", "retire-descriptor-version", "delete"):
        assert verb in documented_verbs, f"docs/services.md no longer documents `service {verb}`"

    for line in commands:
        calls = []
        monkeypatch.setattr(cli, "resource_api", service_rest_fake(calls))
        tokens = materialise(shlex.split(line), tmp_path)
        assert tokens[0] == "relayhall", f"unexpected doc line: {line!r}"
        out, err, code = run_main(tokens[1:])
        assert code in (None, 0), (
            f"documented command does not run verbatim: {line!r} -> exit {code}, stderr: {err.strip()}"
        )
        assert calls, f"documented command performed no REST call: {line!r}"


def test_flagged_connector_get_unflag_and_retire(monkeypatch):
    calls = []
    def fake_flagged_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers or {}))
        if method == "GET":
            return 200, json.dumps({"success": True, "service": sample_service(status="published", decisionWakeEnabled=True)})
        if method == "PATCH" and "/owner-plane" in path:
            return 200, json.dumps({"success": True, "service": sample_service(status="published", decisionWakeEnabled=bool(data.get("decisionWakeEnabled")))})
        if method == "POST" and path.endswith("/retire"):
            return 200, json.dumps({"success": True, "service": sample_service(status="retired", decisionWakeEnabled=False)})
        raise AssertionError(f"Unexpected {method} {path}")

    monkeypatch.setattr(cli, "resource_api", fake_flagged_api)
    out, err, code = run_main(["service", "get", "my-runner"])
    assert code in (None, 0), err
    assert "[decision-wake]" in out
    assert "Decision wake: enabled" in out

    out, err, code = run_main(["service", "update-owner-plane", "my-runner", "--decision-wake-enabled", "false", "--revision", REVISION])
    assert code in (None, 0), err
    assert calls[-1] == ("PATCH", "/services/my-runner/owner-plane", {"decisionWakeEnabled": False}, {"If-Match": REVISION})
    assert "[decision-wake]" not in out

    out, err, code = run_main(["service", "retire", "my-runner", "--revision", REVISION])
    assert code in (None, 0), err
    assert calls[-1] == ("POST", "/services/my-runner/retire", {}, {"If-Match": REVISION})
    assert "Retired: my-runner" in out


def test_selectability_settings_read_via_resource_api(monkeypatch):
    calls = []
    def fake_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return 200, json.dumps({
            "success": True,
            "connectorSelectabilityEnforced": False,
            "updatedAt": None,
            "updatedByPrincipalId": None,
        })
    monkeypatch.setattr(cli, "resource_api", fake_api)
    out, err, code = run_main(["service", "selectability-settings"])
    assert code in (None, 0), err
    assert calls == [("GET", "/services/selectability/settings", None)]
    assert "OFF (not enforced)" in out


def test_selectability_preflight_and_enforce_use_admin_session_and_step_up(monkeypatch):
    import relayhall_session
    calls = []

    class FakeTransport:
        def call(self, method, path, body=None, extra_headers=None):
            calls.append((method, path, body))
            if method == "GET" and path == "/services/selectability/settings/preflight":
                return 200, json.dumps({"success": True, "connectorSelectabilityEnforced": False, "counts": {"failingTaskNamingCount": 1}})
            if method == "POST" and path == "/auth/step-up":
                return 200, json.dumps({"success": True, "stepUpToken": "rhsu_switch_tok"})
            if method == "PUT" and path == "/services/selectability/settings":
                return 200, json.dumps({"success": True, "connectorSelectabilityEnforced": True})
            raise AssertionError(f"Unexpected call {method} {path}")

    monkeypatch.setattr(cli, "session_transport", lambda **kw: FakeTransport())
    monkeypatch.setattr(relayhall_session, "require_terminal", lambda *_a, **_kw: None)
    monkeypatch.setattr(relayhall_session.getpass, "getpass", lambda _prompt: "admin-pass")

    out, err, code = run_main(["service", "selectability-preflight", "--json"])
    assert code in (None, 0), err
    assert json.loads(out)["counts"]["failingTaskNamingCount"] == 1

    out, err, code = run_main(["service", "enforce-selectability", "--json"])
    assert code in (None, 0), err
    assert json.loads(out)["connectorSelectabilityEnforced"] is True
    assert ("POST", "/auth/step-up", {
        "password": "admin-pass",
        "action": "service.selectability.enforce",
        "targetId": "connector-selectability-settings",
    }) in calls
    assert ("PUT", "/services/selectability/settings", {
        "connectorSelectabilityEnforced": True,
        "stepUpToken": "rhsu_switch_tok",
    }) in calls


def test_selectability_settings_preflight_flag_and_execution_choices_preflight(monkeypatch):
    import relayhall_session
    calls = []
    api_calls = []

    class FakeTransport:
        def call(self, method, path, body=None, extra_headers=None):
            calls.append((method, path, body))
            if method == "GET" and path == "/services/selectability/settings/preflight":
                return 200, json.dumps({
                    "success": True,
                    "connectorSelectabilityEnforced": False,
                    "counts": {"failingTaskNamingCount": 2, "failingDefaultCount": 1},
                })
            if method == "GET" and path == "/services/execution-choices/settings/preflight":
                return 200, json.dumps({
                    "success": True,
                    "executionChoicesEnforced": False,
                    "windowDays": 30,
                    "counts": {
                        "wouldRefuseAuditCount": 3,
                        "wouldRefuseByReason": {"MODEL_UNOFFERED": 3},
                        "affectedOpenTaskCount": 1,
                        "affectedDefaultCount": 1,
                        "affectedBlueprintCount": 1,
                        "totalAffectedHolders": 3,
                    },
                    "recentWouldRefuseSamples": [],
                    "affectedOpenTasks": [],
                    "affectedDefaults": [],
                    "affectedBlueprints": [],
                })
            raise AssertionError(f"Unexpected call {method} {path}")

    def fake_api(method, path, data=None, headers=None):
        api_calls.append((method, path, data))
        return 200, json.dumps({
            "success": True,
            "executionChoicesEnforced": False,
            "updatedAt": None,
            "updatedByPrincipalId": None,
        })

    monkeypatch.setattr(cli, "resource_api", fake_api)
    monkeypatch.setattr(cli, "session_transport", lambda **kw: FakeTransport())
    monkeypatch.setattr(relayhall_session, "require_terminal", lambda *_a, **_kw: None)

    out, err, code = run_main(["service", "selectability-settings", "--preflight", "--json"])
    assert code in (None, 0), err
    assert json.loads(out)["counts"]["failingTaskNamingCount"] == 2
    assert ("GET", "/services/selectability/settings/preflight", None) in calls

    out, err, code = run_main(["service", "execution-choices-settings"])
    assert code in (None, 0), err
    assert api_calls == [("GET", "/services/execution-choices/settings", None)]
    assert "OFF (not enforced)" in out

    out, err, code = run_main(["service", "execution-choices-settings", "--preflight", "--json"])
    assert code in (None, 0), err
    parsed = json.loads(out)
    assert parsed["windowDays"] == 30
    assert parsed["counts"]["wouldRefuseAuditCount"] == 3
    assert ("GET", "/services/execution-choices/settings/preflight", None) in calls


def test_invoker_disclosure_read_via_resource_api(monkeypatch):
    calls = []
    def fake_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return 200, json.dumps({"success": True, "invokerDisclosure": {
            "serviceId": SERVICE_ID, "standing": "owner", "groupIds": [], "subjectMode": "pairwise",
            "handleDisclosed": False, "pushEnabled": True}})
    monkeypatch.setattr(cli, "resource_api", fake_api)
    out, err, code = run_main(["service", "invoker-disclosure", "my-runner"])
    assert code in (None, 0), err
    assert calls == [("GET", "/services/my-runner/invoker-disclosure", None)]
    assert "Subject mode: pairwise" in out and "Push: on" in out and "Disclosed Groups (0): none" in out


def _disclosure_transport(calls, widen_needs_step_up):
    class FakeTransport:
        def call(self, method, path, body=None, extra_headers=None):
            calls.append((method, path, dict(body) if isinstance(body, dict) else body))
            if method == "POST" and path == "/auth/step-up":
                return 200, json.dumps({"success": True, "stepUpToken": "rhsu_widen_tok"})
            if method == "PUT" and path == "/services/my-runner/invoker-disclosure":
                if widen_needs_step_up and "stepUpToken" not in body:
                    return 403, json.dumps({"success": False, "code": "STEP_UP_REQUIRED",
                                            "stepUp": {"action": "service.invoker_disclosure.widen", "targetId": SERVICE_ID}})
                return 200, json.dumps({"success": True, "invokerDisclosure": {"serviceId": SERVICE_ID}})
            raise AssertionError(f"Unexpected call {method} {path}")
    return FakeTransport()


def test_invoker_disclosure_narrow_needs_no_step_up(monkeypatch):
    import relayhall_session
    calls = []
    monkeypatch.setattr(cli, "session_transport", lambda **kw: _disclosure_transport(calls, False))
    monkeypatch.setattr(relayhall_session, "require_terminal", lambda *_a, **_kw: None)
    monkeypatch.setattr(relayhall_session.getpass, "getpass", lambda _prompt: pytest.fail("no step-up for a narrowing"))
    out, err, code = run_main(["service", "set-invoker-disclosure", "my-runner", "--handle", "off", "--push", "off", "--groups", "", "--json"])
    assert code in (None, 0), err
    assert calls == [("PUT", "/services/my-runner/invoker-disclosure", {"groupIds": [], "handleDisclosed": False, "pushEnabled": False})]


def test_invoker_disclosure_widen_asks_step_up_when_the_board_does(monkeypatch):
    import relayhall_session
    calls = []
    monkeypatch.setattr(cli, "session_transport", lambda **kw: _disclosure_transport(calls, True))
    monkeypatch.setattr(relayhall_session, "require_terminal", lambda *_a, **_kw: None)
    monkeypatch.setattr(relayhall_session.getpass, "getpass", lambda _prompt: "admin-pass")
    out, err, code = run_main(["service", "set-invoker-disclosure", "my-runner", "--subject-mode", "direct", "--json"])
    assert code in (None, 0), err
    assert calls == [
        ("PUT", "/services/my-runner/invoker-disclosure", {"subjectMode": "direct"}),
        ("POST", "/auth/step-up", {"password": "admin-pass", "action": "service.invoker_disclosure.widen", "targetId": SERVICE_ID}),
        ("PUT", "/services/my-runner/invoker-disclosure", {"subjectMode": "direct", "stepUpToken": "rhsu_widen_tok"}),
    ]


def test_invoker_disclosure_set_names_at_least_one_setting(monkeypatch):
    import relayhall_session
    monkeypatch.setattr(cli, "session_transport", lambda **kw: _disclosure_transport([], False))
    monkeypatch.setattr(relayhall_session, "require_terminal", lambda *_a, **_kw: None)
    out, err, code = run_main(["service", "set-invoker-disclosure", "my-runner"])
    assert code == 2
