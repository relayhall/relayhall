"""Unified Hermes harness support in `relayhall connector` (card cf90c166)."""

import hashlib
import json
import os
import sqlite3
import stat
import sys
from pathlib import Path

import pytest

import relayhall_connector as connector
import relayhall_connector_adapters as adapters
import relayhall_connector_collector as collector_mod
import relayhall_connector_hermes as hermes_mod
import relayhall_connector_ring as ring_mod
import relayhall_connector_setup as setup_mod
from connector_testkit import (
    HANDLE,
    PRINCIPAL_ID,
    StubBoard,
    all_files,
    make_runtime,
    output,
    run_verb,
)


PHASE_ID = "55555555-5555-4555-8555-555555555555"
PROJECT_ID = "11111111-1111-4111-8111-111111111111"
TASK_ID = "22222222-2222-4222-8222-222222222222"
POSIX = sys.platform != "win32"


def _install(rt, board, *extra):
    return run_verb(rt, ["install", "--harness", "hermes", "--board", board.origin, *extra])


def _write_fake_hermes_binary(path, mode="ok"):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    script = f"""#!{sys.executable}
import json, os, sys
if sys.argv[1:3] == ["chat", "--help"]:
    if {mode!r} == "no-flags":
        print("usage: hermes chat")
        sys.exit(0)
    print("usage: hermes chat [-q QUERY] [--source SOURCE] [--model MODEL]")
    sys.exit(0)
hh = os.environ.get("HERMES_HOME", "")
cfg = os.path.join(hh, "config.yaml") if hh else ""
cfg_text = open(cfg, encoding="utf-8").read() if cfg and os.path.isfile(cfg) else ""
record_file = os.environ.get("RH_TEST_HERMES_RECORD")
if record_file:
    with open(record_file, "w", encoding="utf-8") as handle:
        json.dump({{"argv": sys.argv[1:], "hermesHome": hh, "config": cfg_text}}, handle)
servers = ["relayhall"] if {mode!r} != "unisolated" else ["relayhall", "user-extra"]
if {mode!r} != "unverified":
    print(json.dumps({{"type": "init", "mcp_servers": servers, "model": "hermes/test-model"}}), flush=True)
print(json.dumps({{
    "type": "result",
    "model": "hermes/test-model",
    "is_error": False,
    "result": "ok",
    "usage": {{"input_tokens": 120, "output_tokens": 45, "cached_read_tokens": 10, "reasoning_tokens": 5}},
    "total_cost_usd": 0.0025,
}}), flush=True)
"""
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def _make_hermes_state_db(db_path, rows):
    db_path = Path(db_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                session_id TEXT PRIMARY KEY,
                source TEXT,
                model TEXT,
                status TEXT,
                started_at TEXT,
                ended_at TEXT,
                updated_at TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cached_read_tokens INTEGER,
                reasoning_tokens INTEGER,
                total_cost_usd REAL,
                task_id TEXT
            )
            """
        )
        for row in rows:
            conn.execute(
                """
                INSERT OR REPLACE INTO sessions (
                    session_id, source, model, status, started_at, ended_at, updated_at,
                    input_tokens, output_tokens, cached_read_tokens, reasoning_tokens, total_cost_usd, task_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                row,
            )
        conn.commit()
    finally:
        conn.close()


# ── install / YAML config / credential guard / uninstall ─────────────────────

def test_hermes_install_check_status_and_clean_uninstall(tmp_path):
    hh = tmp_path / "hermes-home"
    hh.mkdir()
    cfg = hh / "config.yaml"
    cfg.write_text("model: hermes-4\ntemperature: 0.2\n", encoding="utf-8")

    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["HERMES_HOME"] = str(hh)
        assert _install(rt, board) == 0, output(rt)

        written = cfg.read_text(encoding="utf-8")
        assert "model: hermes-4" in written
        assert "mcp_servers:" in written
        assert f"  # >>> relayhall connector {HANDLE}" in written
        assert f"  # <<< relayhall connector {HANDLE}" in written
        assert (hh / "skills" / "relayhall-connection" / "SKILL.md").is_file()

        manifest = connector.load_manifest(rt, HANDLE)
        assert manifest["harness"] == "hermes"
        assert manifest["config"]["kind"] == "yaml"
        assert manifest["config"]["createdContainer"] is True

        # Idempotent re-install makes no edits or duplicate blocks
        assert _install(rt, board) == 0, output(rt)
        assert cfg.read_text(encoding="utf-8") == written

        assert run_verb(rt, ["status"]) == 0, output(rt)
        assert "hermes" in rt.stdout.getvalue()
        assert f"present in {cfg}" in rt.stdout.getvalue()

        assert run_verb(rt, ["uninstall"]) == 0, output(rt)
        after_uninstall = cfg.read_text(encoding="utf-8")
        assert "model: hermes-4" in after_uninstall
        assert "mcp_servers:" not in after_uninstall
        assert f"relayhall connector {HANDLE}" not in after_uninstall


def test_hermes_install_preserves_siblings_and_refuses_credential_backup(tmp_path):
    hh = tmp_path / "hermes-home"
    hh.mkdir()
    cfg = hh / "config.yaml"
    secret = "opaque" + "HermesSecretNeverCopied" + "9876"
    # Sibling MCP server carries a credential: install succeeds cleanly and never copies it.
    cfg.write_text(
        "mcp_servers:\n"
        "  context7:\n"
        "    command: npx\n"
        "    args: [\"-y\", \"@context7/mcp\"]\n"
        "    env:\n"
        f"      CONTEXT7_API_KEY: {secret}\n",
        encoding="utf-8",
    )
    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["HERMES_HOME"] = str(hh)
        assert _install(rt, board) == 0, output(rt)
        out = output(rt)
        assert secret not in out
        assert "context7:" in cfg.read_text(encoding="utf-8")
        copies = [p for p in all_files(hh) if p != cfg and secret.encode() in p.read_bytes()]
        assert copies == []

    # Replacing a hand-written entry under `alias` that holds a credential is refused cleanly.
    cfg.write_text(
        "mcp_servers:\n"
        "  relayhall:\n"
        "    command: python3\n"
        "    args: [\"old\"]\n"
        "    env:\n"
        f"      API_KEY: {secret}\n",
        encoding="utf-8",
    )
    with StubBoard() as board:
        (tmp_path / "r2").mkdir()
        rt = make_runtime(tmp_path / "r2")
        rt.environ["HERMES_HOME"] = str(hh)
        assert _install(rt, board) == connector.EXIT_FAILED
        assert secret not in rt.stderr.getvalue()
        assert "API_KEY" in cfg.read_text(encoding="utf-8")


# ── capability matrix, wake setup, and doctor ────────────────────────────────

def test_hermes_in_capability_matrix_wake_and_doctor(tmp_path):
    contract = adapters.BUILTIN_CONTRACTS["hermes"]
    assert contract["unattendedStart"] == "qualified"
    assert contract["supportedRoles"] == ["implement", "verify", "shepherd"]
    assert contract["telemetryMode"] == "sqlite-collector"

    hh = tmp_path / "hermes-home"
    hh.mkdir()
    _make_hermes_state_db(hh / "state.db", [])
    fake_bin = _write_fake_hermes_binary(tmp_path / "bin" / "hermes")

    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["HERMES_HOME"] = str(hh)
        rt.environ["PATH"] = f"{fake_bin.parent}{os.pathsep}{rt.environ.get('PATH', '')}"

        assert _install(rt, board, "--wake", "notify") == 0, output(rt)
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["matrix", "--name", HANDLE, "--json"]) == 0, output(rt)
        matrix = json.loads(rt.stdout.getvalue())
        by_id = {row["providerId"]: row for row in matrix["providers"]}
        assert "hermes" in by_id
        assert by_id["hermes"]["unattendedStart"] == "qualified"
        assert by_id["hermes"]["supportedRoles"] == ["implement", "verify", "shepherd"]

        # Wake setup enabled for hermes (implement, verify, stuck)
        folder = connector.state_dir(rt, HANDLE)
        policy = ring_mod.load_policy(folder)
        assert policy is not None and policy["enabled"] is True
        assert policy["kinds"]["stuck"] == "notify"

        # Doctor JSON reflects binary, config, state.db, custody, and matrix
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc = json.loads(rt.stdout.getvalue())
        assert doc["ok"] is True
        assert doc["connectors"][0]["harness"] == "hermes"
        assert doc["connectors"][0]["hermes"]["binaryTrusted"] is True
        assert doc["connectors"][0]["hermes"]["isolatesChatFlags"] is True
        assert doc["connectors"][0]["hermes"]["stateDbExists"] is True


# ── Ring bounded isolated execution for Hermes ───────────────────────────────

class _HermesRingOpener:
    def __init__(self, work_kind="implement"):
        self.work_kind = work_kind
        self.calls = []

    def open(self, req, timeout=None):
        return self(req, timeout=timeout)

    def __call__(self, req, timeout=None):
        from email.message import Message
        method = req.get_method()
        url = req.full_url
        body = json.loads(req.data.decode("utf-8")) if req.data else None
        self.calls.append((method, url, body))
        path = url.split("://", 1)[1].split("/", 1)[1] if "://" in url else url
        if path.startswith("api/"):
            path = path[4:]

        hdrs = Message()
        hdrs["Content-Type"] = "application/json"

        class _Resp:
            def __init__(self, payload, status=200):
                self.status = status
                self.headers = hdrs
                self._data = json.dumps(payload).encode("utf-8")

            def read(self, _limit=None):
                return self._data

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

        if path == "principals/me":
            return _Resp({
                "principal": {"id": PRINCIPAL_ID, "handle": HANDLE, "kind": "service"},
                "scopes": list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:verify", "tasks:shepherd"],
            })
        if path == "telemetry/discovery":
            return _Resp({"acceptedMinor": 2})
        if path.startswith("phases/"):
            return _Resp({"phase": {"id": PHASE_ID, "projectId": PROJECT_ID}})
        if path.startswith("tasks/"):
            return _Resp({
                "task": {
                    "id": TASK_ID,
                    "status": "todo",
                    "phaseId": PHASE_ID,
                    "owner_principal_id": None,
                    "effectiveRoles": {"implementer": {"model": "hermes/pinned-model"}},
                }
            })
        if path == "delegation/agent-mints":
            req_scopes = (body or {}).get("requestedScopes") if isinstance(body, dict) else None
            return _Resp({
                "pack": {
                    "secretOnce": "rh_dev_agent123.secretvalue00000000000000",
                    "credentialId": "33333333-3333-4333-8333-333333333333",
                    "principalId": "44444444-4444-4444-8444-444444444444",
                    "boundTaskId": TASK_ID,
                    "scopes": req_scopes or list(ring_mod.IMPLEMENT_SCOPES),
                }
            }, status=201)
        return _Resp({"success": True})


@pytest.mark.parametrize("bin_mode,expected_code", [
    ("ok", None),
    ("unisolated", "RUN_UNISOLATED"),
    ("unverified", "RUN_MCP_UNVERIFIED"),
])
def test_hermes_ring_bounded_run_and_isolation_verdict(tmp_path, bin_mode, expected_code):
    user_hh = tmp_path / "user-hermes"
    user_hh.mkdir()
    (user_hh / "config.yaml").write_text(
        "mcp_servers:\n  secret-user-mcp:\n    command: should-never-leak\n",
        encoding="utf-8",
    )
    workdir = tmp_path / "repo"
    workdir.mkdir()
    rec_file = tmp_path / "hermes-invocation.json"
    fake_bin = _write_fake_hermes_binary(tmp_path / "bin" / "hermes", mode=bin_mode)

    folder = tmp_path / "conn"
    (folder / "runs").mkdir(parents=True)
    manifest = {
        "name": HANDLE,
        "harness": "hermes",
        "board": "https://board.example",
        "principal": {"id": PRINCIPAL_ID, "handle": HANDLE},
    }
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA,
        "enabled": True,
        "kinds": {"implement": "run", "verify": "run", "stuck": "notify", "armable": "run"},
        "workdirs": [{"path": str(workdir), "projects": [PROJECT_ID]}],
        "hermes": {"binary": str(fake_bin)},
    })
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HERMES_HOME": str(user_hh),
        "RH_TEST_HERMES_RECORD": str(rec_file),
        "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318",
        "RELAYHALL_TOKEN": "rh_dev_leak00.shouldneverenterchildenv123456",
    }
    opener = _HermesRingOpener()
    ring = ring_mod.Ring(
        HANDLE, manifest, folder, policy, lambda: "rh_dev_conn00.tokensecret1234567890",
        environ=env, python=sys.executable, script=Path(connector.__file__).resolve(),
        opener=opener, trust_gate=ring_mod.default_trust_gate(
            make_runtime(tmp_path), HANDLE, manifest, policy
        ),
        run_root=folder / "runs",
    )
    ring.connector_scopes = list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:verify", "tasks:shepherd"]
    ring.telemetry_minor = 2
    cand = ring_mod.Candidate("implement", TASK_ID, source="test")
    ring._run(cand, {
        "id": TASK_ID,
        "status": "todo",
        "phaseId": PHASE_ID,
        "owner_principal_id": None,
        "effectiveRoles": {"implementer": {"model": "hermes/pinned-model"}},
    })

    # Verify child received isolated HERMES_HOME config (never user_hh) and scrubbed env
    assert rec_file.is_file(), f"events={ring.events}, runs={ring.state.runs}"
    recorded = json.loads(rec_file.read_text(encoding="utf-8"))
    assert recorded["hermesHome"] != str(user_hh)
    assert Path(recorded["hermesHome"]).name == hermes_mod.RUN_HERMES_HOME_DIR
    assert "relayhall:" in recorded["config"]
    assert "secret-user-mcp" not in recorded["config"]
    assert recorded["argv"][:2] == ["chat", "-q"]
    assert TASK_ID in recorded["argv"][2]
    assert "--source" in recorded["argv"] and f"tool-task-{TASK_ID}" in recorded["argv"]
    assert "--model" in recorded["argv"] and "hermes/pinned-model" in recorded["argv"]

    # Check run state outcome and telemetry envelopes
    assert len(ring.state.runs) == 1
    assert ring.state.runs[0]["code"] == expected_code
    telemetry_posts = [c[2] for c in opener.calls if c[0] == "POST" and c[1].endswith("/telemetry/events")]
    assert len(telemetry_posts) == 2
    assert telemetry_posts[0]["source"]["product"] == "hermes"
    assert telemetry_posts[1]["kind"] == "usage"
    assert telemetry_posts[1]["usage"] == {
        "input_tokens": 120,
        "output_tokens": 45,
        "cached_read_tokens": 10,
        "cached_write_tokens": None,
        "reasoning_tokens": 5,
        "cost": None,
    }
    assert telemetry_posts[1]["correlation"]["task_ids"] == [TASK_ID]


def test_hermes_ring_refuses_missing_help_flags_and_tampered_binary(tmp_path):
    workdir = tmp_path / "repo"
    workdir.mkdir()
    bad_bin = _write_fake_hermes_binary(tmp_path / "bin" / "hermes-bad", mode="no-flags")
    manifest = {"name": HANDLE, "harness": "hermes", "board": "https://board.example",
                "principal": {"id": PRINCIPAL_ID, "handle": HANDLE}}
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True,
        "workdirs": [{"path": str(workdir)}],
        "hermes": {"binary": str(bad_bin)},
    })
    assert hermes_mod.hermes_isolates(bad_bin, {"PATH": os.environ.get("PATH", "")}, ring_mod.run_bounded) is False

    if POSIX:
        writable_bin = _write_fake_hermes_binary(tmp_path / "bin" / "hermes-ww")
        writable_bin.chmod(0o777)
        with pytest.raises(hermes_mod.HermesTrustError):
            hermes_mod.verify_hermes_binary(writable_bin)

    verified = hermes_mod.verify_hermes_binary(bad_bin)
    bad_bin.write_text("#!/bin/sh\necho tampered\n", encoding="utf-8")
    with pytest.raises(hermes_mod.HermesTrustError):
        hermes_mod.recheck_hermes_binary(verified)


# ── HermesCollector SQLite read-only session telemetry + unsupported quota ───

def test_hermes_collector_reads_sqlite_with_watermarks_and_unsupported_quota(tmp_path):
    hh = tmp_path / "hermes-home"
    db_path = hh / "state.db"
    _make_hermes_state_db(db_path, [
        ("sess-1", f"tool-task-{TASK_ID}", "hermes/llama-4", "completed",
         "2026-12-10T10:00:00Z", "2026-12-10T10:05:00Z", "2026-12-10T10:05:00Z",
         1000, 250, 50, 20, 0.015, None),
    ])

    posts = []
    batches = []

    class _CollectorOpener:
        def open(self, req, timeout=None):
            return self(req, timeout=timeout)

        def __call__(self, req, timeout=None):
            from email.message import Message
            url = req.full_url
            raw = req.data.decode("utf-8") if req.data else ""
            if url.endswith("/principals/me"):
                body = {
                    "principal": {"id": PRINCIPAL_ID, "handle": HANDLE, "kind": "service", "status": "active"},
                    "scopes": ["telemetry:write", "services:read"],
                }
            elif url.endswith("/services"):
                body = {"services": []}
            elif url.endswith("/telemetry/discovery"):
                body = {"acceptedMinor": 2}
            elif url.endswith("/telemetry/quotas") and req.get_method() == "POST":
                posts.append(json.loads(raw))
                body = {"schemaVersion": "rh.usage-quota/1", "outcome": "accepted"}
            elif url.endswith("/telemetry/quotas") and req.get_method() == "GET":
                latest = posts[-1] if posts else {}
                body = {
                    "truncated": False,
                    "accounts": [dict(latest, connectorId=PRINCIPAL_ID)] if latest else [],
                }
            elif url.endswith("/telemetry/events/batch"):
                recs = [json.loads(line) for line in raw.splitlines() if line.strip()]
                batches.extend(recs)
                body = {"success": True, "results": [{"accepted": True} for _ in recs]}
            else:
                body = {"success": True}

            hdrs = Message()
            hdrs["Content-Type"] = "application/json"

            class _Resp:
                status = 200
                headers = hdrs
                _bytes = json.dumps(body).encode("utf-8")

                def read(self, _limit=None):
                    return self._bytes

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    pass

            return _Resp()

    folder = tmp_path / "state"
    folder.mkdir()
    cfg = hermes_mod.discover_collector_config({"HERMES_HOME": str(hh)}, tmp_path, "2026-12-10T10:00:00.000Z")
    assert cfg is not None
    collector_mod._write_json(folder / collector_mod.COLLECTOR_FILE, cfg)

    coll = hermes_mod.HermesCollector(
        HANDLE,
        {"name": HANDLE, "harness": "hermes", "board": "https://board.example", "principal": {"id": PRINCIPAL_ID}},
        folder,
        lambda: "rh_dev_coll00.secret1234567890123456",
        {"HERMES_HOME": str(hh)},
        opener=_CollectorOpener(),
        sleep=lambda _s: None,
    )
    res1 = coll.run("once")
    assert res1["status"] == "ok", res1
    assert len(posts) == 1
    assert posts[0]["status"] == "unsupported"
    assert posts[0]["sourceProduct"] == "hermes"

    # Initial cycle sends session start + usage delta
    assert len(batches) == 2
    assert batches[0]["kind"] == "session" and batches[0]["source"]["adapter"] == "hermes-sqlite"
    assert batches[1]["kind"] == "usage" and batches[1]["usage"]["input_tokens"] == 1000
    assert batches[1]["correlation"]["session_id"] == "sess-1"
    assert batches[1]["correlation"]["task_ids"] == [TASK_ID]

    # Second cycle with no DB changes emits zero new events
    batches.clear()
    res2 = coll.run("once")
    assert res2["status"] == "ok"
    assert batches == []

    # Incremental update to sess-1 emits only the token delta
    _make_hermes_state_db(db_path, [
        ("sess-1", f"tool-task-{TASK_ID}", "hermes/llama-4", "completed",
         "2026-12-10T10:00:00Z", "2026-12-10T10:06:00Z", "2026-12-10T10:06:00Z",
         1350, 310, 80, 20, 0.020, None),
    ])
    res3 = coll.run("once")
    assert res3["status"] == "ok"
    assert len(batches) == 1
    assert batches[0]["usage"]["input_tokens"] == 350
    assert batches[0]["usage"]["output_tokens"] == 60
    assert batches[0]["usage"]["cached_read_tokens"] == 30


@pytest.mark.parametrize("kind", ["verify", "armable"])
def test_hermes_ring_supports_verify_and_shepherd_roles(tmp_path, kind):
    workdir = tmp_path / "repo"
    workdir.mkdir()
    rec_file = tmp_path / f"hermes-{kind}.json"
    fake_bin = _write_fake_hermes_binary(tmp_path / "bin" / "hermes")
    folder = tmp_path / "conn"
    (folder / "runs").mkdir(parents=True)
    manifest = {
        "name": HANDLE,
        "harness": "hermes",
        "board": "https://board.example",
        "principal": {"id": PRINCIPAL_ID, "handle": HANDLE},
    }
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA,
        "enabled": True,
        "kinds": {"implement": "run", "verify": "run", "stuck": "notify", "armable": "run"},
        "workdirs": [{"path": str(workdir), "projects": [PROJECT_ID]}],
        "hermes": {"binary": str(fake_bin)},
    })
    opener = _HermesRingOpener()
    ring = ring_mod.Ring(
        HANDLE, manifest, folder, policy, lambda: "rh_dev_conn00.tokensecret1234567890",
        environ={"PATH": os.environ.get("PATH", ""), "RH_TEST_HERMES_RECORD": str(rec_file)},
        python=sys.executable, script=Path(connector.__file__).resolve(),
        opener=opener,
        trust_gate=ring_mod.default_trust_gate(make_runtime(tmp_path), HANDLE, manifest, policy),
        run_root=folder / "runs",
    )
    ring.connector_scopes = list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:verify", "tasks:shepherd"]
    cand = ring_mod.Candidate(kind, TASK_ID, source="test")
    ring._run(cand, {
        "id": TASK_ID,
        "status": "review" if kind == "verify" else "todo",
        "phaseId": PHASE_ID,
        "owner_principal_id": None,
        "lastImplementerPrincipalId": "99999999-9999-4999-8999-999999999999",
    })
    assert rec_file.is_file(), f"events={ring.events}, runs={ring.state.runs}"
    recorded = json.loads(rec_file.read_text(encoding="utf-8"))
    assert f"tool-task-{TASK_ID}" in recorded["argv"]
    assert len(ring.state.runs) == 1
    assert ring.state.runs[0]["code"] is None


@pytest.mark.parametrize(
    "servers_attr,expected_servers,expected_verdict",
    [
        ("relayhall", ["relayhall"], None),
        ("relayhall, user-extra", ["relayhall", "user-extra"], "RUN_UNISOLATED"),
    ],
)
def test_supervise_hermes_routes_stderr_sink_and_populates_mcp_servers(
    tmp_path, servers_attr, expected_servers, expected_verdict
):
    script = (
        "import json, sys\n"
        f"sys.stderr.write('INFO mcp_servers=\"{servers_attr}\" model=\"hermes/test-model\"\\n')\n"
        "sys.stderr.flush()\n"
        "print(json.dumps({'type': 'result', 'model': 'hermes/test-model', 'result': 'ok'}), flush=True)\n"
    )
    env = {k: v for k, v in os.environ.items() if k != "RELAYHALL_TOKEN"}
    result = ring_mod.supervise([sys.executable, "-c", script], env, tmp_path, 30, "hermes")
    assert result.code is None
    assert result.summary.get("mcpServers") == expected_servers
    assert result.summary.get("model") == "hermes/test-model"
    assert ring_mod.isolation_verdict(result.summary) == expected_verdict


def test_hermes_docker_policy_validation_and_config_rendering(tmp_path):
    auth = tmp_path / "auth.json"
    auth.write_text('{"token":"x"}\n', encoding="utf-8")
    env_f = tmp_path / ".env"
    env_f.write_text("HERMES_TEST_MODE=fixture\n", encoding="utf-8")
    fake_docker = tmp_path / "docker"
    fake_docker.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")

    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA,
        "enabled": True,
        "hermes": {
            "dockerImage": "relayhall-hermes-runner:local",
            "model": "gpt-6.1-sol",
            "provider": "openai-codex",
            "authFile": str(auth),
            "envFile": str(env_f),
            "dockerBinary": str(fake_docker),
        },
    })
    assert policy["hermes"] == {
        "binary": None,
        "dockerImage": "relayhall-hermes-runner:local",
        "model": "gpt-6.1-sol",
        "provider": "openai-codex",
        "authFile": str(auth),
        "envFile": str(env_f),
        "dockerBinary": str(fake_docker),
    }

    for bad_hermes, field in (
        ({"dockerImage": "--privileged"}, "hermes.dockerImage"),
        ({"dockerImage": "bad image"}, "hermes.dockerImage"),
        ({"model": "bad model with spaces"}, "hermes.model"),
        ({"provider": "bad provider"}, "hermes.provider"),
        ({"authFile": "relative/auth.json"}, "hermes.authFile"),
        ({"envFile": "relative/.env"}, "hermes.envFile"),
        ({"dockerBinary": "docker"}, "hermes.dockerBinary"),
        ({"unknown": "x"}, "hermes"),
    ):
        with pytest.raises(ring_mod.RingError) as err:
            ring_mod.validate_policy({
                "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True, "hermes": bad_hermes,
            })
        assert err.value.board_code == field

    plain = hermes_mod.render_run_hermes_config(["/opt/relayhall/runtime/bin/python3", "-I", "-B", "/opt/relayhall/relayhall-connector.pyz", "connector", "mcp", "--run", "/rh-run-state"])
    assert plain.startswith("mcp_servers:\n  relayhall:\n")

    with_model = hermes_mod.render_run_hermes_config(
        ["/opt/relayhall/runtime/bin/python3", "-I", "-B", "/opt/relayhall/relayhall-connector.pyz", "connector", "mcp", "--run", "/rh-run-state"],
        model="gpt-6.1-sol",
        provider="openai-codex",
    )
    assert 'default: "gpt-6.1-sol"' in with_model
    assert 'provider: "openai-codex"' in with_model
    assert "mcp_servers:\n  relayhall:\n" in with_model


def test_hermes_docker_ring_run_mounts_and_isolation(tmp_path):
    workdir = tmp_path / "repo"
    workdir.mkdir()
    auth = tmp_path / "host-auth.json"
    auth.write_text('{"access_token":"secret-never-copied"}\n', encoding="utf-8")
    env_f = tmp_path / "host.env"
    env_f.write_text("API_KEY=secret-never-logged\n", encoding="utf-8")

    # Fake bundled Python runtime layout: runtime/bin/python3 + runtime/lib/...
    bundled_root = tmp_path / "client" / "current"
    bundled_py = bundled_root / "runtime" / "bin" / "python3"
    bundled_py.parent.mkdir(parents=True)
    (bundled_root / "runtime" / "lib" / "python3.13").mkdir(parents=True)
    bundled_py.write_text("#!/bin/sh\n", encoding="utf-8")
    bundled_py.chmod(0o755)
    pyz_path = bundled_root / "relayhall-connector.pyz"
    pyz_path.write_bytes(b"PK")

    rec_file = tmp_path / "docker-invocation.json"
    fake_docker = tmp_path / "bin" / "docker"
    fake_docker.parent.mkdir(parents=True)
    fake_docker.write_text(
        f"""#!{sys.executable}
import json, os, stat, sys
args = sys.argv[1:]
if args[:3] == ["run", "--rm", "--init"] and args[-2:] == ["chat", "--help"]:
    print("usage: hermes chat [-q QUERY] [--format {{text,stream-json}}] [--source SOURCE] [--model MODEL]")
    sys.exit(0)
run_mount = next((a for a in args if a.endswith(":/rh-run-state:rw")), "")
run_dir = run_mount[:-len(":/rh-run-state:rw")] if run_mount else ""
hh_dir = os.path.join(run_dir, "hermes-home") if run_dir else ""
staged_auth = os.path.join(hh_dir, "auth.json") if hh_dir else ""
auth_staged = bool(staged_auth and os.path.isfile(staged_auth))
rec = os.environ.get("RH_TEST_DOCKER_RECORD")
if rec:
    with open(rec, "w", encoding="utf-8") as handle:
        json.dump({{
            "argv": args,
            "hermesHomeEnv": os.environ.get("HERMES_HOME"),
            "authStaged": auth_staged,
            "authMode": stat.S_IMODE(os.stat(staged_auth).st_mode) if auth_staged else None,
            "hhDirMode": stat.S_IMODE(os.stat(hh_dir).st_mode) if hh_dir and os.path.isdir(hh_dir) else None,
        }}, handle)
print(json.dumps({{"type": "system", "subtype": "init", "model": "gpt-6.1-sol", "session_id": "s1"}}), flush=True)
sys.stderr.write("INFO:tools.mcp.client:MCP server 'relayhall' (stdio): registered 7 tool(s): a, b\\n")
sys.stderr.flush()
print(json.dumps({{
    "type": "result",
    "session_id": "s1",
    "exit_code": 0,
    "text": "done",
    "tokens": {{"input": 210, "output": 55, "cache_read": 40, "cache_write": 12}},
    "duration_ms": 1200,
}}), flush=True)
""",
        encoding="utf-8",
    )
    fake_docker.chmod(0o755)

    folder = tmp_path / "conn"
    (folder / "runs").mkdir(parents=True)
    manifest = {
        "name": HANDLE,
        "harness": "hermes",
        "board": "https://board.example",
        "principal": {"id": PRINCIPAL_ID, "handle": HANDLE},
    }
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA,
        "enabled": True,
        "kinds": {"implement": "run", "verify": "run", "stuck": "notify", "armable": "run"},
        "workdirs": [{"path": str(workdir), "projects": [PROJECT_ID]}],
        "hermes": {
            "dockerImage": "relayhall-hermes-runner:local",
            "model": "gpt-6.1-sol",
            "provider": "openai-codex",
            "authFile": str(auth),
            "envFile": str(env_f),
            "dockerBinary": str(fake_docker),
        },
    })
    opener = _HermesRingOpener()
    ring = ring_mod.Ring(
        HANDLE, manifest, folder, policy, lambda: "rh_dev_conn00.tokensecret1234567890",
        environ={"PATH": os.environ.get("PATH", ""), "RH_TEST_DOCKER_RECORD": str(rec_file),
                 "RELAYHALL_TOKEN": "rh_dev_leak00.shouldneverenterchildenv123456"},
        python=str(bundled_py), script=pyz_path,
        opener=opener, trust_gate=ring_mod.default_trust_gate(
            make_runtime(tmp_path), HANDLE, manifest, policy
        ),
        run_root=folder / "runs",
    )
    ring.connector_scopes = list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:verify", "tasks:shepherd"]
    ring.telemetry_minor = 2

    # 1. Verify mounts :ro workspace, /rh-run-state:rw, bundled python + pyz, ephemeral 0600 auth.json copy, .env:ro
    cand = ring_mod.Candidate("verify", TASK_ID, source="test")
    ring._run(cand, {
        "id": TASK_ID,
        "status": "review",
        "phaseId": PHASE_ID,
        "owner_principal_id": None,
        "lastImplementerPrincipalId": "99999999-9999-4999-8999-999999999999",
    })
    assert rec_file.is_file(), f"events={ring.events}, runs={ring.state.runs}"
    recorded = json.loads(rec_file.read_text(encoding="utf-8"))
    argv = recorded["argv"]
    assert recorded["hermesHomeEnv"] is None
    assert recorded["authStaged"] is True
    assert not POSIX or (recorded["authMode"] == 0o600 and recorded["hhDirMode"] == 0o700)
    assert list((folder / "runs").iterdir()) == []
    assert auth.is_file()
    assert "--network" in argv and argv[argv.index("--network") + 1] == "host"
    assert f"{workdir}:/workspace:ro" in argv
    assert any(a.endswith(":/rh-run-state:rw") for a in argv)
    assert f"{bundled_root / 'runtime'}:/opt/relayhall/runtime:ro" in argv
    assert f"{pyz_path}:/opt/relayhall/relayhall-connector.pyz:ro" in argv
    assert not any("auth.json" in a for a in argv)
    assert f"{env_f.resolve()}:/rh-run-state/hermes-home/.env:ro" in argv
    assert "HERMES_HOME=/rh-run-state/hermes-home" in argv
    assert "HOME=/rh-run-state/hermes-home" in argv
    assert "NO_COLOR=1" in argv
    assert "--format" in argv and "stream-json" in argv
    assert "--quiet" in argv
    assert "--model" in argv and "gpt-6.1-sol" in argv
    assert "--provider" in argv and "openai-codex" in argv
    s_idx = argv.index("--source")
    assert argv[s_idx + 1] == "tool"
    assert ring.state.runs[0]["code"] is None
    assert ring.state.runs[0]["mcpServers"] == ["relayhall"]

    telemetry_posts = [c[2] for c in opener.calls if c[0] == "POST" and c[1].endswith("/telemetry/events")]
    assert telemetry_posts[-1]["usage"] == {
        "input_tokens": 210,
        "output_tokens": 55,
        "cached_read_tokens": 40,
        "cached_write_tokens": 12,
        "reasoning_tokens": None,
        "cost": None,
    }

    # 2. Implement mounts :rw workspace, config.yaml points proxy at /rh-run-state, and ephemeral auth copy never enters files/argv
    run2_dir = folder / "runs" / "rh-run-r2"
    argv_impl, files_impl = hermes_mod.build_docker_run_invocation(
        fake_docker, "relayhall-hermes-runner:local", run2_dir, workdir,
        TASK_ID, "implement", "prompt", bundled_py, pyz_path,
        model="gpt-6.1-sol", provider="openai-codex", auth_file=auth, env_file=env_f,
    )
    assert f"{workdir}:/workspace:rw" in argv_impl
    assert f"{run2_dir}:/rh-run-state:rw" in argv_impl
    assert not any("auth.json" in a for a in argv_impl)
    assert list(files_impl.keys()) == [run2_dir / hermes_mod.RUN_HERMES_HOME_DIR / hermes_mod.CONFIG_FILENAME]
    cfg_text = next(iter(files_impl.values()))
    assert "/opt/relayhall/runtime/bin/python3" in cfg_text
    assert "/opt/relayhall/relayhall-connector.pyz" in cfg_text
    assert '"/rh-run-state"' in cfg_text
    assert "secret-never-copied" not in cfg_text and "secret-never-logged" not in cfg_text
    assert Path("/rh-run-state").name.startswith(ring_mod.RUN_PREFIX)

    # 2b. stage_hermes_auth_copy stages 0700/0600 ephemeral auth.json and remove_run_folder wipes both creds
    staged = hermes_mod.stage_hermes_auth_copy(run2_dir, auth)
    assert staged == run2_dir / "hermes-home" / "auth.json"
    assert staged.read_text(encoding="utf-8") == '{"access_token":"secret-never-copied"}\n'
    if POSIX:
        assert stat.S_IMODE(staged.stat().st_mode) == 0o600
        assert stat.S_IMODE(staged.parent.stat().st_mode) == 0o700
    (run2_dir / ring_mod.RUN_CREDENTIAL).write_text("cred-placeholder", encoding="utf-8")
    assert ring_mod.remove_run_folder(run2_dir) is True
    assert not run2_dir.exists()
    assert auth.is_file()

    # 3. Missing authFile/envFile fails closed before docker creates directory placeholders
    with pytest.raises(hermes_mod.HermesTrustError):
        hermes_mod.build_docker_run_invocation(
            fake_docker, "relayhall-hermes-runner:local", folder / "runs" / "r3", workdir,
            TASK_ID, "verify", "prompt", bundled_py, pyz_path,
            auth_file=tmp_path / "does-not-exist.json",
        )

    # 4. probe_hermes_health supports docker_image
    health = hermes_mod.probe_hermes_health(
        {"PATH": os.environ.get("PATH", "")}, tmp_path,
        docker_image="relayhall-hermes-runner:local", docker_binary=str(fake_docker),
        runner=ring_mod.run_bounded,
    )
    assert health["dockerImage"] == "relayhall-hermes-runner:local"
    assert health["binaryTrusted"] is True
    assert health["isolatesChatFlags"] is True


def test_hermes_stream_and_stderr_real_formats(tmp_path):
    summary = {}
    hermes_mod.summarise_hermes_stderr(
        b"INFO:tools.mcp.client:MCP server 'relayhall' (stdio): registered 3 tool(s): a, b, c\n",
        summary,
    )
    hermes_mod.summarise_hermes_stream(
        json.dumps({"type": "system", "subtype": "init", "model": "gpt-6.1-sol", "session_id": "s1"}),
        summary,
    )
    hermes_mod.summarise_hermes_stream(
        json.dumps({
            "type": "result",
            "session_id": "s1",
            "exit_code": 1,
            "text": "failed cleanly",
            "tokens": {"input": 10, "output": 4, "total": 14, "cache_read": 2, "cache_write": 1},
        }),
        summary,
    )
    assert summary["mcpServers"] == ["relayhall"]
    assert ring_mod.isolation_verdict(summary) is None
    assert summary["model"] == "gpt-6.1-sol"
    assert summary["isError"] is True
    assert summary["resultText"] == "failed cleanly"
    assert summary["usage"] == {
        "input": 10,
        "output": 4,
        "cachedRead": 2,
        "reasoning": None,
        "cachedWrite": 1,
    }

    hermes_mod.summarise_hermes_stderr(
        b"INFO:tools.mcp.client:MCP server 'user-extra' (HTTP): registered 1 tool(s): z\n",
        summary,
    )
    assert ring_mod.isolation_verdict(summary) == "RUN_UNISOLATED"

    # Real container log collection under <run_folder>/hermes-home/logs/
    run_folder = tmp_path / "run-logs"
    logs_dir = run_folder / hermes_mod.RUN_HERMES_HOME_DIR / "logs"
    logs_dir.mkdir(parents=True)
    (logs_dir / "agent.log").write_text(
        "2026-12-14 11:50:28 INFO tools.mcp.client: MCP server 'relayhall' (stdio): registered 5 tool(s): t1\n",
        encoding="utf-8",
    )
    (logs_dir / "mcp-stderr.log").write_text(
        "2026-12-14 11:50:26 ===== starting MCP server 'relayhall' =====\n",
        encoding="utf-8",
    )
    log_summary = {}
    hermes_mod.collect_hermes_run_logs(run_folder, log_summary)
    assert log_summary["mcpServers"] == ["relayhall"]
    assert ring_mod.isolation_verdict(log_summary) is None

    (logs_dir / "mcp-stderr.log").write_text(
        "2026-12-14 11:50:26 ===== starting MCP server 'relayhall' =====\n"
        "2026-12-14 11:50:27 ===== starting MCP server 'rogue-mcp' =====\n",
        encoding="utf-8",
    )
    hermes_mod.collect_hermes_run_logs(run_folder, log_summary)
    assert log_summary["mcpServers"] == ["relayhall", "rogue-mcp"]
    assert ring_mod.isolation_verdict(log_summary) == "RUN_UNISOLATED"

    # Gateway log scanning catches MCP registration and rogue servers when agent.log is absent
    gw_folder = tmp_path / "run-gw-logs"
    gw_logs = gw_folder / hermes_mod.RUN_HERMES_HOME_DIR / "logs"
    gw_logs.mkdir(parents=True)
    (gw_logs / "gateway.log").write_text(
        "2026-12-14 12:00:01 INFO tools.mcp.client: MCP server 'relayhall' (stdio): registered 4 tool(s): a, b, c, d\n",
        encoding="utf-8",
    )
    gw_summary = {}
    hermes_mod.collect_hermes_run_logs(gw_folder, gw_summary)
    assert gw_summary["mcpServers"] == ["relayhall"]
    assert ring_mod.isolation_verdict(gw_summary) is None
