"""LC-L5 (`94840bad`): One install sets up everything (E1324 §4, §7.1, E1203, E1311)."""
import hashlib
import io
import json
import types
from pathlib import Path

import pytest

import relayhall_connector as connector
import relayhall_connector_collector as collector_module
import relayhall_connector_ring as ring_module
from connector_testkit import HANDLE, PRINCIPAL_ID, TOKEN, StubBoard, make_runtime, output, run_verb


class L5Board(StubBoard):
    def __init__(self, *, reporting_allowed=True, reporting_default_on=True, wake_enabled=True):
        super().__init__()
        self.reporting_allowed = reporting_allowed
        self.reporting_default_on = reporting_default_on
        self.client_state_reports = []
        self.wake = types.SimpleNamespace(serve=self._serve_wake) if wake_enabled else None

        orig_routes = self.routes

        def l5_routes(method, path, headers, body):
            if orig_routes:
                ans = orig_routes(method, path, headers, body)
                if ans is not None:
                    return ans
            auth_ok = headers.get("Authorization") == f"Bearer {self.token}"
            if method == "GET" and path == "/api/connectors/setup":
                if not auth_ok:
                    return (401, {"error": "Unauthorized"})
                return (200, {
                    "success": True,
                    "schemaVersion": "rh.connector-setup/1",
                    "connectorPrincipalId": PRINCIPAL_ID,
                    "serviceId": "svc-1",
                    "status": "published",
                    "telemetryTier": ("full" if self.reporting_default_on else "presence") if self.reporting_allowed else "none",
                    "decisionWakeEnabled": True,
                    "reporting": {
                        "mode": ("on_by_default" if self.reporting_default_on else "off_by_default")
                        if self.reporting_allowed else "disabled_by_policy",
                        "allowed": self.reporting_allowed,
                        "defaultOn": self.reporting_default_on and self.reporting_allowed,
                        "products": ["claude-code"],
                    },
                    "wake": {"supported": True, "defaultAction": "notify", "unattendedRunsDefault": False},
                    "hooks": {"claudeSessionStart": True},
                })
            if method == "POST" and path == "/api/connectors/client-state":
                if not auth_ok:
                    return (401, {"error": "Unauthorized"})
                payload = json.loads(body or b"{}")
                self.client_state_reports.append(payload)
                return (200, {
                    "success": True,
                    "advisory": True,
                    "schemaVersion": "rh.connector-client-state/1",
                    "connectorPrincipalId": PRINCIPAL_ID,
                    "componentCount": len(payload.get("components") or {}),
                    "reportedAt": "2026-12-02T06:00:00.000Z",
                })
            return None

        self.routes = l5_routes

    @staticmethod
    def _serve_wake(handler):
        import base64
        key = handler.headers.get("Sec-WebSocket-Key") or ""
        accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
        ).decode()
        handler.send_response(101, "Switching Protocols")
        handler.send_header("Upgrade", "websocket")
        handler.send_header("Connection", "Upgrade")
        handler.send_header("Sec-WebSocket-Accept", accept)
        handler.end_headers()
        frame = json.dumps({"type": "wake.status", "enabled": True}).encode("utf-8")
        hdr = bytes([0x81, len(frame)])
        handler.wfile.write(hdr + frame)
        handler.wfile.flush()


def _seed_claude_profile(rt, uuid="11111111-2222-4333-8444-555555555555"):
    home = Path(rt.environ["USERPROFILE"])
    (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": uuid}}), encoding="utf-8")


def test_one_install_sets_up_everything_with_notify_only_wake_and_q11_readiness(tmp_path):
    with L5Board() as board:
        rt = make_runtime(tmp_path)
        rt.collector = lambda _n, _m: types.SimpleNamespace(
            run=lambda mode: {
                "status": "checked",
                "trust": {"status": "accepted", "product": "claude-code", "version": "2.1.0", "publisher": "Anthropic"},
                "registrations": [{"registrationId": "claude-default", "result": "ok"}],
            },
            exit_code=lambda _r: 0,
        )
        _seed_claude_profile(rt)
        home = Path(rt.environ["USERPROFILE"])
        settings_path = home / ".claude" / "settings.json"
        settings_path.parent.mkdir(parents=True, exist_ok=True)
        settings_path.write_text(json.dumps({"theme": "dark", "hooks": {"Stop": [{"matcher": "", "hooks": []}]}}), encoding="utf-8")

        assert run_verb(rt, ["install", "--harness", "claude-code", "--board", board.origin]) == 0, output(rt)

        # 1. User-level Claude SessionStart hook written cleanly alongside user hooks
        settings_after = json.loads(settings_path.read_text(encoding="utf-8"))
        assert settings_after["theme"] == "dark"
        assert "Stop" in settings_after["hooks"]
        ss_hooks = settings_after["hooks"]["SessionStart"]
        assert any(
            "connector session-hook" in h.get("command", "")
            for entry in ss_hooks for h in entry.get("hooks", [])
        )
        # session-hook verb outputs valid JSON with zero secrets
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["session-hook"]) == 0
        hook_json = json.loads(rt.stdout.getvalue())
        assert hook_json["hookSpecificOutput"]["hookEventName"] == "SessionStart"
        assert f"{board.origin}/api" in hook_json["hookSpecificOutput"]["additionalContext"]
        assert TOKEN not in rt.stdout.getvalue()

        # 2. Reporting auto-configured (OTLP relay + collector.json from local profile)
        folder = Path(rt.state_root) / HANDLE
        c_cfg = collector_module.load_config(folder, "claude-code")
        assert c_cfg["registrations"][0]["registrationId"] == "claude-default"
        assert settings_after["env"]["CLAUDE_CODE_ENABLE_TELEMETRY"] == "1"

        # 3. Wake receiver ring.json configured receive-and-notify ONLY (unattended runs stay off)
        ring_cfg = ring_module.load_policy(folder)
        assert ring_cfg["enabled"] is True
        assert ring_cfg["kinds"]["implement"] == "notify"
        assert ring_cfg["kinds"]["verify"] == "notify"
        assert ring_cfg["kinds"]["stuck"] == "notify"

        # 4. Client-state report sent at install with all 7 components
        assert len(board.client_state_reports) == 1
        cs = board.client_state_reports[0]
        assert cs["schemaVersion"] == "rh.connector-client-state/1"
        assert set(cs["components"]) == {
            "mcpProxy", "harnessMcpEntry", "connectionSkill",
            "sessionHook", "collector", "otlpRelay", "wakeRing",
        }
        for comp in ("mcpProxy", "harnessMcpEntry", "connectionSkill", "sessionHook", "collector", "otlpRelay", "wakeRing"):
            assert cs["components"][comp]["status"] == "on"

        # 5. Readiness table + Q11 reporting guidance printed by check
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["check"]) == 0, output(rt)
        chk = rt.stdout.getvalue()
        assert "Readiness table:" in chk
        assert "Reporting is ON" in chk
        assert "telemetry off" in chk and "configure" in chk and "--reporting off" in chk
        assert "receive and notify only" in chk

        # 6. Uninstall removes everything install wrote while preserving user hooks & theme
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["uninstall"]) == 0, output(rt)
        settings_final = json.loads(settings_path.read_text(encoding="utf-8"))
        assert settings_final["theme"] == "dark"
        assert "SessionStart" not in settings_final.get("hooks", {})
        assert "Stop" in settings_final.get("hooks", {})
        assert "env" not in settings_final
        assert not (folder / "collector.json").exists()
        assert not (folder / "ring.json").exists()
        assert not folder.exists()


def test_policy_disabled_reporting_keeps_collector_and_relay_off(tmp_path):
    with L5Board(reporting_allowed=False) as board:
        rt = make_runtime(tmp_path)
        _seed_claude_profile(rt)
        # Even when --reporting on is passed, policy_allowed=False keeps collector & relay off
        assert run_verb(rt, ["install", "--harness", "claude-code", "--board", board.origin, "--reporting", "on"]) == 0, output(rt)

        folder = Path(rt.state_root) / HANDLE
        assert not (folder / "collector.json").exists()
        manifest = connector.load_manifest(rt, HANDLE)
        assert not manifest.get("telemetry")
        cs = board.client_state_reports[-1]
        assert cs["components"]["collector"]["status"] == "off"
        assert cs["components"]["collector"]["reason"] == "off by policy"
        assert cs["components"]["otlpRelay"]["status"] == "off"
        assert cs["components"]["otlpRelay"]["reason"] == "off by policy"
        assert cs["components"]["wakeRing"]["status"] == "on"


def test_configure_narrows_silently_and_widens_only_after_yes(tmp_path):
    with L5Board() as board:
        rt = make_runtime(tmp_path)
        _seed_claude_profile(rt)
        assert run_verb(rt, ["install", "--harness", "claude-code", "--board", board.origin]) == 0, output(rt)

        # Narrowing (--reporting off) proceeds with zero prompt
        assert run_verb(rt, ["configure", "--reporting", "off"]) == 0, output(rt)
        assert board.client_state_reports[-1]["components"]["collector"]["reason"] == "off by your choice"
        assert board.client_state_reports[-1]["components"]["otlpRelay"]["status"] == "off"

        # Widening declined -> stays off
        rt.stdin = io.StringIO("n\n")
        assert run_verb(rt, ["configure", "--reporting", "on"]) == 0, output(rt)
        assert board.client_state_reports[-1]["components"]["otlpRelay"]["status"] == "off"

        # Widening confirmed -> turns back on
        rt.stdin = io.StringIO("y\n")
        assert run_verb(rt, ["configure", "--reporting", "on"]) == 0, output(rt)
        assert board.client_state_reports[-1]["components"]["otlpRelay"]["status"] == "on"
        assert board.client_state_reports[-1]["components"]["collector"]["status"] == "on"


def test_uninstall_preserves_user_customized_ring_json_with_run(tmp_path):
    with L5Board() as board:
        rt = make_runtime(tmp_path)
        assert run_verb(rt, ["install", "--harness", "claude-code", "--board", board.origin]) == 0, output(rt)
        ring_path = Path(rt.state_root) / HANDLE / "ring.json"
        ring_cfg = json.loads(ring_path.read_text(encoding="utf-8"))
        ring_cfg["kinds"]["implement"] = "run"
        ring_path.write_text(json.dumps(ring_cfg), encoding="utf-8")

        assert run_verb(rt, ["uninstall"]) == 0, output(rt)
        assert ring_path.is_file()


def test_doctor_fix_harness_cli_isolated_auth_mcp_ring_and_live_descriptor_publish(tmp_path):
    import relayhall_connector_setup as setup_mod

    agy_bin = tmp_path / "bin" / "agy"
    agy_bin.parent.mkdir(parents=True)
    agy_bin.write_text(
        "#!/usr/bin/env python3\n"
        "import json, sys\n"
        "if '--help' in sys.argv:\n"
        "    print('-p --output-format --settings')\n"
        "elif len(sys.argv) >= 2 and sys.argv[1] == 'models':\n"
        "    print(json.dumps(['gemini-4-neon-high', 'gemini-pro-orchestrator-neon']))\n",
        encoding="utf-8",
    )
    agy_bin.chmod(0o755)
    workdir = tmp_path / "repo"
    workdir.mkdir()

    class DescriptorBoard(L5Board):
        def __init__(self):
            super().__init__()
            self.revision = "rev-1"
            self.descriptor_version = 1
            self.descriptor = {"telemetry": {"tier": "full", "products": ["antigravity"]}, "options": []}
            self.published_bodies = []
            prev = self.routes

            def desc_routes(method, path, headers, body):
                if path == "/api/services/svc-1" and method == "GET":
                    return (200, {"service": {"id": "svc-1", "revision": self.revision,
                                               "currentDescriptorVersion": self.descriptor_version}})
                if path == "/api/services/svc-1/descriptor" and method == "GET":
                    return (200, {"descriptorVersion": {"version": self.descriptor_version, "descriptor": self.descriptor}})
                if path == "/api/services/svc-1/descriptor" and method == "PUT":
                    payload = json.loads(body or b"{}")
                    self.published_bodies.append((headers.get("If-Match"), payload))
                    self.descriptor = payload["descriptor"]
                    self.descriptor_version += 1
                    self.revision = f"rev-{self.descriptor_version}"
                    return (201, {"descriptorVersion": {"version": self.descriptor_version, "descriptor": self.descriptor}})
                return prev(method, path, headers, body)

            self.routes = desc_routes

    with DescriptorBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["PATH"] = f"{agy_bin.parent}:{rt.environ.get('PATH', '')}"
        home = Path(rt.environ["USERPROFILE"])
        (home / ".gemini").mkdir(parents=True, exist_ok=True)
        (home / ".gemini" / "auth.json").write_text('{"oauth":"present"}\n', encoding="utf-8")

        assert run_verb(rt, ["install", "--harness", "antigravity", "--board", board.origin]) == 0, output(rt)
        # Live models published automatically during install connect
        assert len(board.published_bodies) == 1
        if_match, pub_payload = board.published_bodies[0]
        assert if_match == "rev-1"
        desc = pub_payload["descriptor"]
        assert desc["telemetry"] == {"tier": "full", "products": ["antigravity"]}
        model_opt = next(o for o in desc["options"] if o["key"] == "model")
        assert [v["value"] for v in model_opt["values"]] == ["gemini-4-neon-high", "gemini-pro-orchestrator-neon"]

        # Corrupt MCP config & remove ring.json -> doctor --fix repairs both cleanly with valid ring.json
        folder = Path(rt.state_root) / HANDLE
        (folder / "ring.json").unlink()
        (home / ".gemini" / "config" / "mcp_config.json").unlink()

        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, [
            "doctor", "--name", HANDLE, "--fix", "--workdir", str(workdir), "--enable-runs", "--json",
        ]) == 0, output(rt)
        doc = json.loads(rt.stdout.getvalue())
        assert doc["ok"] is True
        rep = doc["connectors"][0]
        assert rep["antigravity"]["isolatesCliFlags"] is True
        assert rep["antigravity"]["authExists"] is True
        assert rep["antigravity"]["mcpConfigValid"] is True
        assert rep["isolatedAuth"]["ok"] is True
        assert rep["harnessCli"]["installed"] is True
        assert rep["harnessCli"]["isolated"] is True
        assert rep["ring"]["configured"] is True and rep["ring"]["workdirOk"] is True
        policy = ring_module.load_policy(folder)
        assert policy["kinds"]["implement"] == "run" and policy["workdirs"][0]["path"] == str(workdir.resolve())

        # sync-descriptor is idempotent when models haven't changed
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["sync-descriptor", "--name", HANDLE, "--json"]) == 0, output(rt)
        sync_res = json.loads(rt.stdout.getvalue())
        assert sync_res["ok"] is True and sync_res["unchanged"] is True

        # automated harness CLI install helper invokes package manager when binary missing
        ran = []
        res_missing = setup_mod.install_harness_cli(
            "codex",
            {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path / "nohome")},
            runner=lambda argv, *_a: (ran.append(argv), (1, b""))[1],
        )
        assert res_missing["installed"] is False
        assert "installHints" in res_missing


def test_alternate_origin_zero_hardcoded_hosts_in_skill_and_session_hook(tmp_path):
    import relayhall_connection_skill as skill_mod

    alt_origin = "https://relaypoint.example.org"
    with L5Board() as board:
        rt = make_runtime(tmp_path)
        rt.environ["RELAYHALL_API_URL"] = f"{alt_origin}/api"
        home = Path(rt.environ["USERPROFILE"])
        (home / ".claude.json").write_text('{"oauthAccount":{"accountUuid":"11111111-2222-4333-8444-555555555555"}}', encoding="utf-8")
        # Install connector against explicit alternate origin (reusing board transport only for HTTP, checking stored origin via session hook + skill)
        res = skill_mod.manual_instructions("vscode", "relayhall", f"{alt_origin}/api/mcp")
        assert f"{alt_origin}/api" in res
        assert "default-board.example.test" not in res
        assert "localhost:3001" not in res

        hook_ctx = json.loads(
            __import__("relayhall_connector_setup").session_hook_output(alt_origin)
        )["hookSpecificOutput"]["additionalContext"]
        assert f"{alt_origin}/api" in hook_ctx
        assert "default-board.example.test" not in hook_ctx

        # connection-skill install targeting --board https://relaypoint.example.org writes dynamic MCP origin
        out_buf = io.StringIO()
        ns = __import__("types").SimpleNamespace(
            harness="claude-code",
            alias="relayhall",
            origin=None,
            board=alt_origin,
            credential_ref="RelayHall keyring",
            skill_id="11111111-1111-4111-8111-111111111111",
            skill_version=1,
            skill_sha256="a" * 64,
            dry_run=False,
            yes=True,
        )
        rc = skill_mod.install(ns, api=None, api_url="http://localhost:3001", environ=rt.environ, out=out_buf)
        assert rc == 0
        skill_path = skill_mod.skills_root("claude-code", rt.environ) / skill_mod.LOCAL_SKILL / "SKILL.md"
        skill_text = skill_path.read_text(encoding="utf-8")
        assert f"MCP origin: {alt_origin}/api/mcp" in skill_text
        assert "default-board.example.test" not in skill_text
        assert "localhost:3001" not in skill_text


@pytest.mark.parametrize("harness,cli_name,models,env_extra", [
    ("antigravity", "agy", ["gemini-4-neon-high", "gemini-pro-orchestrator"], {}),
    ("claude-code", "claude", ["claude-opus-4-6", "claude-sonnet-4-6"], {}),
    ("codex", "codex", ["gpt-5.4", "gpt-5.3-codex"], {}),
    ("hermes", "hermes", ["hermes-3-70b", "claude-sonnet-4-6"], {}),
])
def test_four_fresh_isolated_harness_bootstraps_pair_stdin_doctor_and_descriptor_sync(
    tmp_path, harness, cli_name, models, env_extra
):
    """All 4 harnesses bootstrap cleanly from --pair-stdin, generate valid ring.json,
    sync live models via /connectors/client-state even without services:write (403 on PUT /services),
    and pass `connector doctor --json` with isolated=True."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    cli_bin = bin_dir / cli_name
    if harness == "antigravity":
        script_body = (
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "if '--help' in sys.argv:\n"
            "    print('-p --output-format --settings')\n"
            f"elif 'models' in sys.argv:\n"
            f"    print(json.dumps({models!r}))\n"
        )
    elif harness == "claude-code":
        script_body = (
            "#!/usr/bin/env python3\n"
            "import sys\n"
            "print('Usage: claude -p --strict-mcp-config')\n"
        )
    elif harness == "codex":
        script_body = (
            "#!/usr/bin/env python3\n"
            "import sys\n"
            "print('Usage: codex exec -c --config')\n"
        )
    else:
        script_body = (
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "if 'chat' in sys.argv and '--help' in sys.argv:\n"
            "    print('Usage: hermes chat -q --source')\n"
            f"elif 'models' in sys.argv:\n"
            f"    print(json.dumps({models!r}))\n"
        )
    cli_bin.write_text(script_body, encoding="utf-8")
    cli_bin.chmod(0o755)

    workdir = tmp_path / "repo"
    workdir.mkdir()

    class ScopedPairingBoard(L5Board):
        def __init__(self):
            super().__init__()
            self.descriptor_version = 1
            self.descriptor = {"telemetry": {"tier": "full", "products": [harness]}, "options": []}
            self.put_attempts = 0
            self.pairing_exchanged = False
            prev = self.routes

            def scoped_routes(method, path, headers, body):
                if method == "POST" and path == "/api/connectors/pairing/exchange":
                    self.pairing_exchanged = True
                    return (200, {
                        "success": True,
                        "status": "issued",
                        "connectorPrincipalId": PRINCIPAL_ID,
                        "token": self.token,
                        "scopes": ["tasks:read", "tasks:write", "services:read", "telemetry:write"],
                        "transport": "any",
                    })
                if method == "POST" and path == "/api/connectors/client-state":
                    payload = json.loads(body or b"{}")
                    self.client_state_reports.append(payload)
                    caps = payload.get("discoveredCapabilities")
                    extra = {}
                    if isinstance(caps, dict) and caps.get("models"):
                        self.descriptor_version += 1
                        self.descriptor["options"] = [
                            {"key": "model", "type": "enum", "values": [{"value": m, "label": m} for m in caps["models"]]},
                            {"key": "effort", "type": "enum", "values": [{"value": e, "label": e} for e in caps.get("efforts", [])]},
                        ]
                        extra = {"descriptorSynced": True, "descriptorVersion": self.descriptor_version}
                    return (200, {
                        "success": True,
                        "advisory": True,
                        "schemaVersion": "rh.connector-client-state/1",
                        "connectorPrincipalId": PRINCIPAL_ID,
                        "componentCount": len(payload.get("components") or {}),
                        "reportedAt": "2026-12-16T22:00:00.000Z",
                        **extra,
                    })
                if path == "/api/services/svc-1" and method == "GET":
                    return (200, {"service": {"id": "svc-1", "revision": "rev-1", "currentDescriptorVersion": self.descriptor_version}})
                if path == "/api/services/svc-1/descriptor" and method == "GET":
                    return (200, {"descriptorVersion": {"version": self.descriptor_version, "descriptor": self.descriptor}})
                if path == "/api/services/svc-1/descriptor" and method == "PUT":
                    self.put_attempts += 1
                    return (403, {"code": "INSUFFICIENT_SCOPE", "message": "requires services:write"})
                return prev(method, path, headers, body)

            self.routes = scoped_routes

    with ScopedPairingBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["PATH"] = f"{bin_dir}:{rt.environ.get('PATH', '')}"
        rt.environ.update(env_extra)
        rt.stdin = io.StringIO("RH-AAAA-BBBB-CCCC\n")
        home = Path(rt.environ["USERPROFILE"])

        # Seed clean isolated auth & model discovery config for each harness
        if harness == "antigravity":
            (home / ".gemini").mkdir(parents=True, exist_ok=True)
            (home / ".gemini" / "auth.json").write_text('{"oauth":"isolated"}\n', encoding="utf-8")
        elif harness == "claude-code":
            (home / ".claude").mkdir(parents=True, exist_ok=True)
            (home / ".claude" / ".credentials.json").write_text('{"claudeAiOauth":"isolated"}\n', encoding="utf-8")
            (home / ".claude" / "settings.json").write_text(json.dumps({"model": models[0], "modelSettings": {m: {} for m in models}}), encoding="utf-8")
        elif harness == "codex":
            (home / ".codex").mkdir(parents=True, exist_ok=True)
            (home / ".codex" / "auth.json").write_text('{"tokens":"isolated"}\n', encoding="utf-8")
            (home / ".codex" / "models_cache.json").write_text(json.dumps({
                "models": [{"slug": m, "visibility": "list", "priority": i} for i, m in enumerate(models)]
            }), encoding="utf-8")
        else:
            (home / ".hermes").mkdir(parents=True, exist_ok=True)
            (home / ".hermes" / "auth.json").write_text('{"token":"isolated"}\n', encoding="utf-8")

        assert run_verb(rt, [
            "install", "--harness", harness, "--board", board.origin,
            "--pair-stdin", "--workdir", str(workdir), "--yes",
        ]) == 0, output(rt)
        out_install = output(rt)
        assert board.pairing_exchanged is True
        assert board.put_attempts == 0
        assert "descriptor: published v2" in out_install
        model_vals = [v["value"] for v in next(o for o in board.descriptor["options"] if o["key"] == "model")["values"]]
        for m in models:
            assert m in model_vals

        folder = Path(rt.state_root) / HANDLE
        policy = ring_module.load_policy(folder)
        assert policy["enabled"] is True and policy["workdirs"][0]["path"] == str(workdir.resolve())

        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc = json.loads(rt.stdout.getvalue())
        assert doc["ok"] is True
        rep = doc["connectors"][0]
        assert rep["mcpEntry"]["ok"] is True
        assert rep["isolatedAuth"]["ok"] is True
        assert rep["harnessCli"]["installed"] is True
        assert rep["harnessCli"]["isolated"] is True
        assert rep["ring"]["configured"] is True and rep["ring"]["workdirOk"] is True
        if harness == "antigravity":
            assert doc["harnessEnvironments"]["antigravity"]["isolated"] is True
            assert rep["antigravity"]["isolatesCliFlags"] is True
