"""Card 2686b928 (E1190 S2, TRM v1.4 section 6): per-Task role profiles on the CLI.

`create` and `update` take a repeatable `--role-profile ROLE:KEY=VALUE[,...]`
and send it as `roleProfiles`, the same object REST and MCP accept; `get`
prints the stored profiles. Unknown keys are sent as written so the server
refuses them exactly as it refuses them over REST and MCP. Runs offline against
recording fakes; the live REST/MCP/CLI parity proof is
backend/src/__tests__/taskRoleProfilesPlanesLive.test.ts.
"""
import importlib.machinery
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).parent / "relayhall"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_role_profiles",
        importlib.machinery.SourceFileLoader("relayhall_cli_role_profiles", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()

TASK_ID = "26860000-0000-4000-8000-000000000001"
SERVICE_ID = "26860000-0000-4000-8000-0000000000aa"
PERSONALITY_ID = "26860000-0000-4000-8000-0000000000bb"
PROJECT_ID = "26860000-0000-4000-8000-0000000000cc"
REVISION = "26860000-0000-4000-8000-0000000000dd"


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


STORED = {
    "implementer": {"role": "implementer", "serviceId": SERVICE_ID, "descriptorVersion": 2, "unitRef": "build",
                    "options": {"mode": "fast"}, "parameters": {"mode": {"depth": 3}}, "model": "model-a",
                    "effort": "high", "personalityId": None},
    "verifier": {"role": "verifier", "serviceId": None, "descriptorVersion": None, "unitRef": None,
                 "options": {}, "parameters": None, "model": "model-c", "effort": "max",
                 "personalityId": PERSONALITY_ID},
}


@pytest.fixture
def api_calls(monkeypatch):
    calls = []

    def fake_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        calls.append((method, path, data))
        if method == "GET" and path == f"/tasks/{TASK_ID}":
            return {"success": True, "task": {"id": TASK_ID, "title": "t", "status": "todo", "roleProfiles": STORED}}
        return {"success": True, "task": {"id": TASK_ID, "title": "t", "status": "ideas", "subtasks": []}}

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "resolve_task_id", lambda _id: TASK_ID)
    monkeypatch.setattr(cli, "_fetch_personalities", lambda: [])
    return calls


def sent(calls, method):
    bodies = [data for m, p, data in calls if m == method and p.startswith("/tasks")]
    assert len(bodies) == 1, calls
    return bodies[0]


def test_create_sends_role_profiles_for_each_named_role(api_calls):
    out, err, code = run_main([
        "create", "Role task", "--no-subtasks",
        "--role-profile", f"implementer:service={SERVICE_ID},descriptor-version=2,unit=build,model=model-a,effort=high",
        "--role-profile", "implementer:option.mode=fast,parameter.mode.depth:=3",
        "--role-profile", f"verifier:model=model-c,effort=max,personality={PERSONALITY_ID}",
        "--role-profile", "shepherd:",
    ])
    assert code in (None, 0), err
    body = sent(api_calls, "POST")
    assert body["roleProfiles"] == {
        "implementer": {"serviceId": SERVICE_ID, "descriptorVersion": 2, "unitRef": "build", "model": "model-a",
                        "effort": "high", "options": {"mode": "fast"}, "parameters": {"mode": {"depth": 3}}},
        "verifier": {"model": "model-c", "effort": "max", "personalityId": PERSONALITY_ID},
        "shepherd": {},
    }


def test_option_values_keep_the_exact_string_unless_typed(api_calls):
    run_main(["create", "Typed", "--no-subtasks",
              "--role-profile", "verifier:option.flag=true,option.count:=7,option.code=001"])
    assert sent(api_calls, "POST")["roleProfiles"]["verifier"]["options"] == {"flag": "true", "count": 7, "code": "001"}


def test_update_sends_only_role_profiles(api_calls):
    out, err, code = run_main(["update", TASK_ID, "--role-profile", "verifier:model=model-z,effort=low"])
    assert code in (None, 0), err
    assert sent(api_calls, "PATCH") == {"roleProfiles": {"verifier": {"model": "model-z", "effort": "low"}}}


def test_create_without_the_flag_sends_no_role_profiles(api_calls):
    run_main(["create", "Plain", "--no-subtasks"])
    assert "roleProfiles" not in sent(api_calls, "POST")


def test_unknown_keys_and_values_go_to_the_server_unchanged(api_calls):
    # The server is the one validator: it answers UNKNOWN_FIELD / INVALID_EFFORT_VALUE
    # for these exactly as it does over REST and MCP.
    run_main(["update", TASK_ID, "--role-profile", "shepherd:colour=red,effort=extreme"])
    assert sent(api_calls, "PATCH") == {"roleProfiles": {"shepherd": {"colour": "red", "effort": "extreme"}}}


@pytest.mark.parametrize("value", ["owner:model=x", "verifier", ":model=x"])
def test_a_role_outside_the_three_is_a_usage_error(api_calls, value):
    out, err, code = run_main(["update", TASK_ID, "--role-profile", value])
    assert code == 2
    assert "implementer, shepherd, verifier" in err
    assert not [c for c in api_calls if c[0] == "PATCH"]


def test_descriptor_version_must_be_an_integer(api_calls):
    out, err, code = run_main(["update", TASK_ID, "--role-profile", "verifier:descriptor-version=two"])
    assert code == 2
    assert "descriptor-version" in err


def test_get_prints_the_stored_role_profiles(api_calls):
    out, err, code = run_main(["get", TASK_ID])
    assert code in (None, 0), err
    assert "Role profiles:" in out
    assert f"implementer: service {SERVICE_ID} v2, unit build, model model-a, effort high" in out
    assert "option mode: fast" in out
    assert "parameter mode.depth: 3" in out
    assert f"verifier: model model-c, effort max, personality {PERSONALITY_ID}" in out
    assert "shepherd:" not in out


def test_set_default_role_profile_clear_sends_the_empty_body_the_route_clears_on(monkeypatch):
    calls = []

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers))
        return 200, json.dumps({"success": True, "profile": None, "revision": "rev-2"})

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    monkeypatch.setattr(cli, "resolve_resource_project", lambda value: PROJECT_ID)
    out, err, code = run_main(["project", "set-default-role-profile", PROJECT_ID, "verifier", "--clear", "--revision", REVISION])
    assert code in (None, 0), err
    assert calls == [("PUT", f"/projects/{PROJECT_ID}/default-role-profiles/verifier", {}, {"If-Match": REVISION})]


def test_set_default_role_profile_sends_the_unit_the_route_checks(monkeypatch):
    # Card db740cd6: the CLI reaches the default-role-profile unit check
    # (runnability + declared unit) by sending --unit as unitRef.
    calls = []

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers))
        return 200, json.dumps({"success": True, "profile": {}, "revision": "rev-2"})

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    monkeypatch.setattr(cli, "resolve_resource_project", lambda value: PROJECT_ID)
    out, err, code = run_main(["project", "set-default-role-profile", PROJECT_ID, "shepherd", "--service", SERVICE_ID,
                               "--descriptor-version", "2", "--unit", "build", "--revision", REVISION])
    assert code in (None, 0), err
    out, err, code = run_main(["phase", "set-default-role-profile", PROJECT_ID, "verifier", "--service", SERVICE_ID,
                               "--unit", "review", "--revision", REVISION])
    assert code in (None, 0), err
    assert calls == [
        ("PUT", f"/projects/{PROJECT_ID}/default-role-profiles/shepherd",
         {"serviceId": SERVICE_ID, "descriptorVersion": 2, "unitRef": "build"}, {"If-Match": REVISION}),
        ("PUT", f"/phases/{PROJECT_ID}/default-role-profiles/verifier",
         {"serviceId": SERVICE_ID, "unitRef": "review"}, {"If-Match": REVISION}),
    ]


def test_role_profile_warrant_and_task_roles_warrants(monkeypatch, capsys):
    war_id = "66666666-6666-4666-8666-666666666666"
    calls = []

    def fake_api(method, path, data=None):
        calls.append((method, path, data))
        return {"success": True, "task": {"id": "55555555-5555-4555-8555-555555555555", "title": "Warrant test", "status": "todo"}}

    monkeypatch.setattr(cli, "api", fake_api)
    out, err, code = run_main([
        "create", "Warrant test", "--no-subtasks",
        "--role-profile", f"implementer:service={SERVICE_ID},warrant={war_id}",
        "--role-profile", "shepherd:warrant-id:=null",
    ])
    assert code in (None, 0), err
    out, err, code = run_main([
        "task-roles", "55555555-5555-4555-8555-555555555555",
        "--shepherd-warrant", war_id,
        "--clear-verifier-warrant",
    ])
    assert code in (None, 0), err
    assert calls[0][0] == "POST"
    assert calls[0][2]["roleProfiles"] == {
        "implementer": {"serviceId": SERVICE_ID, "warrantId": war_id},
        "shepherd": {"warrantId": None},
    }
    assert calls[1] == (
        "PATCH",
        "/tasks/55555555-5555-4555-8555-555555555555/roles",
        {"shepherdWarrantId": war_id, "verifierWarrantId": None},
    )
    capsys.readouterr()
    cli.print_role_profiles({
        "roleProfiles": {
            "implementer": {"serviceId": SERVICE_ID, "descriptorVersion": 1, "warrantId": war_id},
        }
    })
    assert f"warrant {war_id}" in capsys.readouterr().out
