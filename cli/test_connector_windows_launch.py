"""Isolated pilot verification for Task 2a1cdd41: Windows connector event
authentication, provider capability matrix, fresh bounded launch, lifecycle
telemetry separation, disable/recovery/rollback, and distribution trust review.
"""
import base64
import datetime
import hashlib
import json
import sys
import threading
import time
import urllib.request
import zipfile
from io import BytesIO
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import relayhall_connector as connector
import relayhall_connector_adapters as adapters
import relayhall_connector_custody as custody
import relayhall_connector_layout as layout
import relayhall_connector_ring as ring_mod
import relayhall_connector_signing as signing
import relayhall_connector_trust as trust
import relayhall_connector_update as update_mod
import relayhall_connector_webhook as webhook_mod
from connector_testkit import HANDLE, TOKEN, make_runtime, registration, run_verb


TASK_ID = "2a1cdd41-1111-4111-8111-111111111111"
SERVICE_ID = "2a1cdd41-2222-4222-8222-222222222222"
PRINCIPAL_ID = "2a1cdd41-3333-4333-8333-333333333333"
DEVICE_ID = "2a1cdd41-4444-4444-8444-444444444444"
OTHER_DEVICE_ID = "2a1cdd41-5555-4555-8555-555555555555"
PROJECT_ID = "2a1cdd41-6666-4666-8666-666666666666"
PHASE_ID = "2a1cdd41-7777-4777-8777-777777777777"
CREDENTIAL_ID = "2a1cdd41-8888-4888-8888-888888888888"
AGENT_PRINCIPAL_ID = "2a1cdd41-9999-4999-8999-999999999999"
AGENT_SECRET = "rh_agt_probe001.secretvalueforisolatedrun123456"
HMAC_KEY = "whsec_isolated_pilot_test_hmac_key_0123456789abcdef"


def _iso_offset(seconds=0, base=1765600000.0):
    dt = datetime.datetime.fromtimestamp(base + seconds, datetime.timezone.utc)
    return dt.isoformat(timespec="seconds").replace("+00:00", "Z")


def _build_signed_webhook(events, *, plane="work", channel_id=SERVICE_ID, delivered_at=None,
                          cursor="101", extra=None, hmac_key=HMAC_KEY, delivery_id=None):
    payload = {
        "plane": plane,
        "channelId": channel_id,
        "deliveredAt": delivered_at or _iso_offset(0),
        "cursor": cursor,
        "events": events,
    }
    if extra:
        payload.update(extra)
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "X-RelayHall-Plane": plane,
        "X-RelayHall-Channel-Id": channel_id,
        "X-RelayHall-Cursor": cursor,
        "X-RelayHall-Signature": webhook_mod.compute_webhook_signature(hmac_key, raw),
    }
    if delivery_id:
        headers["X-RelayHall-Delivery"] = delivery_id
    return raw, headers


def _make_manifest(harness="claude-code", board="https://board.example", service_id=SERVICE_ID):
    return {
        "schemaVersion": "rh.connector/1",
        "name": "pilot-conn",
        "board": board,
        "harness": harness,
        "alias": "relayhall",
        "principal": {"id": PRINCIPAL_ID, "handle": HANDLE},
        "serviceId": service_id,
        "deviceId": DEVICE_ID,
    }


def _make_policy(workdir, *, enabled=True, approved_roots=None, custom_adapters=None,
                 device_id=DEVICE_ID, device_key_sha256=None):
    raw = {
        "schemaVersion": ring_mod.RING_SCHEMA,
        "enabled": enabled,
        "serviceId": SERVICE_ID,
        "deviceId": device_id,
        "workdirs": [{"path": str(workdir), "projects": [PROJECT_ID]}],
        "kinds": {"implement": "run", "verify": "run", "stuck": "notify"},
    }
    if device_key_sha256:
        raw["deviceKeySha256"] = device_key_sha256
    if approved_roots is not None:
        raw["approvedWorkdirRoots"] = [str(r) for r in approved_roots]
    if custom_adapters is not None:
        raw["customAdapters"] = custom_adapters
    return ring_mod.validate_policy(raw)


class _PilotBoardOpener:
    """Thread-safe stub HTTP opener for isolated Ring end-to-end runs."""

    def __init__(self, *, task=None, actions=None, me_extra=None, auth_status=200):
        self.task = task or {
            "id": TASK_ID,
            "status": "todo",
            "autoStart": True,
            "blocked": False,
            "ownerPrincipalId": None,
            "executionServiceId": SERVICE_ID,
            "phaseId": PHASE_ID,
            "lifecycleAccess": {"claim": {"expectedAssignmentEpoch": "1"}},
            "deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "confirmed", "availability": "online"},
        }
        self.actions = actions if actions is not None else []
        self.me_extra = me_extra or {}
        self.auth_status = auth_status
        self.calls = []
        self.lock = threading.Lock()

    def open(self, request, timeout=30.0):
        url = request.full_url
        path = url.split("/api", 1)[1] if "/api" in url else url
        raw_body = request.data.decode("utf-8") if request.data else None
        parsed_body = json.loads(raw_body) if raw_body else None
        with self.lock:
            self.calls.append((request.get_method(), path, parsed_body))

        if path == "/principals/me":
            if self.auth_status != 200:
                return _FakeHttpResp(self.auth_status, {"code": "TOKEN_EXPIRED"})
            me = {"principal": {"id": PRINCIPAL_ID, "handle": HANDLE}, "scopes": list(connector.HARNESS_SCOPES)}
            me.update(self.me_extra)
            return _FakeHttpResp(200, me)
        if path == "/telemetry/discovery":
            return _FakeHttpResp(200, {"acceptedMinor": 2})
        if path == f"/tasks/{TASK_ID}":
            if self.task is None:
                return _FakeHttpResp(404, {"code": "TASK_NOT_FOUND"})
            return _FakeHttpResp(200, {"task": dict(self.task)})
        if path == f"/phases/{PHASE_ID}":
            return _FakeHttpResp(200, {"phase": {"id": PHASE_ID, "projectId": PROJECT_ID}})
        if path == "/notifications/actions":
            return _FakeHttpResp(200, {"items": list(self.actions)})
        if path == "/delegation/agent-mints":
            return _FakeHttpResp(201, {
                "pack": {
                    "principalId": AGENT_PRINCIPAL_ID,
                    "credentialId": CREDENTIAL_ID,
                    "secretOnce": AGENT_SECRET,
                    "boundTaskId": TASK_ID,
                    "scopes": list(ring_mod.IMPLEMENT_SCOPES),
                }
            })
        if path == f"/tasks/{TASK_ID}/claim":
            return _FakeHttpResp(200, {"task": {**self.task, "status": "todo", "ownerPrincipalId": AGENT_PRINCIPAL_ID}})
        if path == f"/tasks/{TASK_ID}/reports":
            return _FakeHttpResp(201, {"report": {"id": "rep-1"}})
        if path == f"/tasks/{TASK_ID}/stream":
            return _FakeHttpResp(201, {"entry": {"id": "ent-1"}})
        if path == "/telemetry/events":
            return _FakeHttpResp(202, {"accepted": True})
        if path == f"/credentials/{CREDENTIAL_ID}/revoke":
            return _FakeHttpResp(200, {"revoked": True})
        if path.startswith("/events"):
            return _FakeHttpResp(200, {"events": [], "nextCursor": "101"})
        if path.startswith("/tasks?"):
            return _FakeHttpResp(200, {"tasks": []})
        return _FakeHttpResp(404, {"code": "UNKNOWN_ROUTE"})


class _FakeHttpResp:
    def __init__(self, status, body):
        self.status = status
        self._raw = json.dumps(body).encode("utf-8")

    def read(self, _n=-1):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def _make_trust_gate(binary_path):
    class Gate:
        def __call__(self, _product):
            return {"runBinary": str(binary_path)}

        def recheck(self, _product, _verified):
            return True

    return Gate()


class _FakeIsolatedChild:
    """Simulates a clean isolated headless harness process returning MCP server proof & usage."""

    def __init__(self, argv, env, cwd=None, **_kwargs):
        self.argv = argv
        self.env = env
        self.cwd = cwd
        self.process = type("P", (), {"stdin": type("S", (), {"close": lambda _s: None})()})()
        init_line = json.dumps({
            "type": "system",
            "subtype": "init",
            "mcp_servers": [{"name": "relayhall", "status": "connected"}],
        }).encode("utf-8")
        result_line = json.dumps({
            "type": "result",
            "is_error": False,
            "result": "Task finished cleanly.",
            "model": "claude-sonnet-4-5",
            "usage": {"input_tokens": 120, "output_tokens": 45},
            "total_cost_usd": 0.012,
        }).encode("utf-8")
        self._lines = [init_line, result_line]

    def next_line(self, _deadline, _clock):
        if self._lines:
            return self._lines.pop(0)
        raise ring_mod.ChildError("RUN_EXITED", exit_code=0)

    def close(self):
        return None


def _wait_idle(ring, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if ring.idle():
            return
        time.sleep(0.02)
    raise AssertionError("Ring did not settle to idle")


# ── Criterion 1: Webhook vs Outbound Wake & Catch-up, Hint-only Auth & Dedup ──

def test_webhook_mutual_auth_replay_stale_target_guards_and_channel_comparison(tmp_path):
    now_epoch = 1765600000.0
    comp = webhook_mod.compare_event_channels(webhook_configured=True, wake_connected=True, device_bound=True)
    assert comp["hintOnlyDoctrine"] is True
    assert set(comp["channels"]) == {"webhook", "wakeWs", "catchUp"}
    assert "device" in comp["reReadsLiveBeforeWork"]

    manifest = _make_manifest("claude-code")
    workdir = tmp_path / "repo"
    workdir.mkdir()
    policy = _make_policy(workdir, approved_roots=[tmp_path])
    opener = _PilotBoardOpener()
    ring = ring_mod.Ring(
        "pilot-conn", manifest, tmp_path / "state", policy, lambda: TOKEN,
        environ={}, python=sys.executable, script=Path(__file__),
        opener=opener, wall=lambda: now_epoch, trust_gate=_make_trust_gate(tmp_path / "claude.exe"),
        spawn=_FakeIsolatedChild, run_root=tmp_path / "runs",
    )
    (tmp_path / "runs").mkdir()
    local_fp = ring._ensure_local_device_key()

    # 1. Forged signature rejected (401)
    bad_raw, bad_hdrs = _build_signed_webhook(
        [{"cursor": "101", "name": "task.ready", "objectType": "task", "objectId": TASK_ID, "occurredAt": _iso_offset(0)}],
        hmac_key="wrong_key",
    )
    with pytest.raises(webhook_mod.WebhookRefusal) as exc_sig:
        ring.submit_webhook(bad_raw, bad_hdrs, hmac_key=HMAC_KEY)
    assert exc_sig.value.code == "WEBHOOK_SIGNATURE_INVALID"

    # 2. Observation plane refused as work signal (403)
    obs_raw, obs_hdrs = _build_signed_webhook(
        [{"cursor": "101", "name": "task.updated", "objectType": "task", "objectId": TASK_ID, "occurredAt": _iso_offset(0)}],
        plane="observation",
    )
    with pytest.raises(webhook_mod.WebhookRefusal) as exc_obs:
        ring.submit_webhook(obs_raw, obs_hdrs, hmac_key=HMAC_KEY)
    assert exc_obs.value.code == "WEBHOOK_OBSERVATION_PLANE_REJECTED"

    # 3. Stale delivery > 300s rejected (409)
    stale_raw, stale_hdrs = _build_signed_webhook(
        [{"cursor": "101", "name": "task.ready", "objectType": "task", "objectId": TASK_ID, "occurredAt": _iso_offset(-400)}],
        delivered_at=_iso_offset(-400),
    )
    with pytest.raises(webhook_mod.WebhookRefusal) as exc_stale:
        ring.submit_webhook(stale_raw, stale_hdrs, hmac_key=HMAC_KEY)
    assert exc_stale.value.code == "STALE_DELIVERY"

    # 4. Target device mismatch rejected (403)
    dev_raw, dev_hdrs = _build_signed_webhook(
        [{"cursor": "101", "name": "task.ready", "objectType": "task", "objectId": TASK_ID, "occurredAt": _iso_offset(0)}],
        extra={"targetDeviceId": OTHER_DEVICE_ID},
    )
    with pytest.raises(webhook_mod.WebhookRefusal) as exc_dev:
        ring.submit_webhook(dev_raw, dev_hdrs, hmac_key=HMAC_KEY)
    assert exc_dev.value.code == "WEBHOOK_DEVICE_MISMATCH"

    # 5. Live loopback HTTP WebhookListener authenticates mutual delivery, strips OTEL_* env, launches once, deduplicates repeat
    seen_envs = []

    class CapturingChild(_FakeIsolatedChild):
        def __init__(self, argv, env, cwd=None, **kw):
            seen_envs.append(dict(env))
            super().__init__(argv, env, cwd=cwd, **kw)

    ring.spawn = CapturingChild
    ring.start()
    listener = webhook_mod.WebhookListener(
        key_loader=lambda: HMAC_KEY,
        on_delivery=lambda _res: None,  # tested via direct HTTP below + Ring.submit_webhook
        expected_service_id=SERVICE_ID,
        expected_principal_id=PRINCIPAL_ID,
        expected_device_id=DEVICE_ID,
        expected_device_key_sha256=local_fp,
        now_wall=lambda: now_epoch,
    )
    delivered_via_http = []
    listener._on_delivery = lambda verified: delivered_via_http.append(verified)
    port = listener.start()
    try:
        good_raw, good_hdrs = _build_signed_webhook(
            [{"cursor": "101", "name": "task.ready", "objectType": "task", "objectId": TASK_ID, "occurredAt": _iso_offset(0)}],
            extra={"targetDeviceKeySha256": local_fp},
            delivery_id="deliv-101",
        )
        req = urllib.request.Request(f"http://127.0.0.1:{port}/webhook", data=good_raw, headers=good_hdrs, method="POST")
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status == 200
            body = json.loads(resp.read().decode("utf-8"))
            assert body["accepted"] is True and body["hintCount"] == 1
        assert len(delivered_via_http) == 1

        # Enqueue through Ring and wait for bounded run completion
        res1 = ring.submit_webhook(good_raw, good_hdrs, hmac_key=HMAC_KEY)
        assert res1["duplicate"] is False
        _wait_idle(ring)

        # Duplicate webhook delivery does NOT re-run
        res2 = ring.submit_webhook(good_raw, good_hdrs, hmac_key=HMAC_KEY)
        assert res2["duplicate"] is True
        assert res2["hints"] == []
    finally:
        listener.close()
        ring.stop()

    mint_calls = [c for c in opener.calls if c[0] == "POST" and c[1] == "/delegation/agent-mints"]
    assert len(mint_calls) == 1
    # Verify lifecycle receipts carry channel, deviceKeySha256, provider, taskId, runId, sessionId
    phases = [r["phase"] for r in ring.state.lifecycle_receipts]
    assert "acknowledged" in phases and "started" in phases and "progress" in phases and "outcome" in phases
    assert all(r["channel"] == "webhook" and r["deviceKeySha256"] == local_fp for r in ring.state.lifecycle_receipts)
    # Verify routine OTLP collector keys were NOT passed into child env
    assert not any(k.startswith("OTEL_") or k == "CLAUDE_CODE_ENABLE_TELEMETRY" for k in seen_envs[0])


def test_interrupted_ws_reconnect_catchup_never_double_runs(tmp_path):
    now_epoch = 1765600000.0
    workdir = tmp_path / "repo"
    workdir.mkdir()
    manifest = _make_manifest("claude-code")
    policy = _make_policy(workdir)
    opener = _PilotBoardOpener()
    (tmp_path / "runs").mkdir()

    ring1 = ring_mod.Ring(
        "pilot-conn", manifest, tmp_path / "state", policy, lambda: TOKEN,
        environ={}, python=sys.executable, script=Path(__file__),
        opener=opener, wall=lambda: now_epoch, trust_gate=_make_trust_gate(tmp_path / "claude.exe"),
        spawn=_FakeIsolatedChild, run_root=tmp_path / "runs",
    )
    ring1.start()
    ring1.wake_enabled = True
    fake_sock = type("Sock", (), {"closed": False, "send_text": lambda _s, _t: None})()
    wake_frame = json.dumps({
        "type": "wake",
        "wakeId": "11111111-1111-4111-8111-111111111111",
        "taskId": TASK_ID,
        "kind": "implement",
        "cursor": "55",
        "attempt": 1,
    })
    ring1.on_message(fake_sock, wake_frame)
    _wait_idle(ring1)
    # Duplicate wakeId ignored immediately
    ring1.on_message(fake_sock, wake_frame)
    ring1.stop()

    # Simulate connector process restart + reconnect catch-up delivering same occurrence
    opener.calls.clear()
    ring2 = ring_mod.Ring(
        "pilot-conn", manifest, tmp_path / "state", policy, lambda: TOKEN,
        environ={}, python=sys.executable, script=Path(__file__),
        opener=opener, wall=lambda: now_epoch, trust_gate=_make_trust_gate(tmp_path / "claude.exe"),
        spawn=_FakeIsolatedChild, run_root=tmp_path / "runs",
    )
    ring2.start()
    ring2.submit(ring_mod.Candidate("implement", TASK_ID, source="replay", cursor="55", channel="catch_up"))
    _wait_idle(ring2)
    ring2.stop()

    assert not any(c[1] == "/delegation/agent-mints" for c in opener.calls)
    assert any(r["reason"] == "OCCURRENCE_ALREADY_HANDLED" for r in ring2.state.lifecycle_receipts)


# ── Criterion 2: Provider Capability Contract & Interactive Session Isolation ──

def test_provider_capability_matrix_and_no_interactive_injection(tmp_path):
    custom = {
        "custom-unqualified": {"displayName": "Custom Unverified"},
        "custom-qualified": {
            "schemaVersion": adapters.ADAPTER_CONTRACT_SCHEMA,
            "providerId": "custom-qualified",
            "displayName": "Custom Qualified CLI",
            "publisherTrustVerified": True,
            "isolationVerified": True,
            "processCleanupVerified": True,
            "supportsInteractiveInjection": False,
            "executablePath": str(tmp_path / "custom-cli.exe"),
            "isolationArgs": ["--isolated-mcp"],
            "usageSchema": "rh.ai.telemetry/1.2",
            "qualifiedAt": "2026-12-13T00:00:00Z",
            "supportedRoles": ["implement"],
        },
    }
    matrix = adapters.provider_capability_matrix(custom_adapters=custom)
    by_id = {row["providerId"]: row for row in matrix["providers"]}

    assert by_id["claude-code"]["unattendedStart"] == "qualified"
    assert by_id["claude-code"]["telemetryMode"] == "supported"
    assert by_id["codex"]["unattendedStart"] == "qualified"
    assert by_id["codex"]["telemetryMode"] == "unsupported"
    assert by_id["antigravity"]["unattendedStart"] == "qualified"
    assert by_id["antigravity"]["effectiveState"] == "supported"
    assert by_id["antigravity"]["supportedRoles"] == ["implement", "verify", "shepherd"]
    assert by_id["antigravity"]["isolationMode"] == "isolated-agy-home"
    assert by_id["antigravity"]["manualOpen"] is True
    assert by_id["antigravity"]["notificationOnly"] is True
    assert by_id["deepseek"]["unattendedStart"] == "unsupported"
    assert by_id["deepseek"]["effectiveState"] == "notification_only"
    assert by_id["custom-unqualified"]["unattendedStart"] == "unsupported"
    assert by_id["custom-qualified"]["unattendedStart"] == "qualified"
    assert all(row["interactiveInjectionPrevented"] is True for row in matrix["providers"])

    # Antigravity is qualified for fresh bounded runs across all roles; interactive session injection stays forbidden
    ag_contract = adapters.assert_fresh_bounded_run("antigravity", role="implement")
    assert ag_contract["isolationMode"] == "isolated-agy-home"
    with pytest.raises(adapters.AdapterRefusal) as exc_ag_inj:
        adapters.assert_fresh_bounded_run(
            "antigravity", role="implement", spawn_context={"injectIntoOpenConversation": True}
        )
    assert exc_ag_inj.value.code == "INTERACTIVE_SESSION_INJECTION_FORBIDDEN"

    with pytest.raises(adapters.AdapterRefusal) as exc_ds:
        adapters.assert_fresh_bounded_run("deepseek", role="implement")
    assert exc_ds.value.code == "ADAPTER_UNSUPPORTED"

    with pytest.raises(adapters.AdapterRefusal) as exc_inj:
        adapters.assert_fresh_bounded_run(
            "claude-code", role="implement", spawn_context={"injectIntoOpenConversation": True}
        )
    assert exc_inj.value.code == "INTERACTIVE_SESSION_INJECTION_FORBIDDEN"

    # CLI matrix verb outputs JSON matrix cleanly
    rt = make_runtime(tmp_path, platform="win32")
    code = run_verb(rt, ["matrix", "--json"])
    assert code == 0, rt.stderr.getvalue()
    parsed = json.loads(rt.stdout.getvalue())
    assert {p["providerId"] for p in parsed["providers"]} >= {
        "claude-code", "codex", "antigravity", "deepseek", "newly-registered",
    }


# ── Criterion 3 & 4: Refusals (Device Offline/Mismatch, Stale Profile, Expired Auth, Parked) ──

@pytest.mark.parametrize("bad_task,expected_reason", [
    ({"autoStart": False}, "TASK_NOT_READY"),  # deliberate park respected
    ({"archived": True}, "TASK_ARCHIVED"),
    ({"deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "confirmed", "availability": "offline"}}, "DEVICE_OFFLINE"),
    ({"deviceBinding": {"deviceId": OTHER_DEVICE_ID, "bindingState": "confirmed", "availability": "online"}}, "DEVICE_MISMATCH"),
    ({"deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "pending_confirmation", "availability": "online"}}, "DEVICE_UNCONFIRMED"),
    ({"deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "stale", "availability": "online"}}, "DEVICE_STALE"),
    ({"deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "conflicting", "availability": "online"}}, "DEVICE_CONFLICTING"),
    ({"deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "lost", "availability": "offline"}}, "DEVICE_LOST"),
    ({"deviceBinding": {"deviceId": DEVICE_ID, "bindingState": "revoked", "availability": "offline"}}, "DEVICE_REVOKED"),
    ({"roleProfiles": {"implementer": {"driftStatus": "drifted"}}}, "PROFILE_STALE"),
    ({"warrantExpiresAt": "2020-01-01T00:00:00Z"}, "AUTH_EXPIRED"),
])
def test_hint_reread_refuses_parked_offline_mismatched_stale_and_expired_without_launch(tmp_path, bad_task, expected_reason):
    now_epoch = 1765600000.0
    workdir = tmp_path / "repo"
    workdir.mkdir()
    manifest = _make_manifest("claude-code")
    policy = _make_policy(workdir)
    opener = _PilotBoardOpener()
    opener.task.update(bad_task)
    (tmp_path / "runs").mkdir()

    ring = ring_mod.Ring(
        "pilot-conn", manifest, tmp_path / "state", policy, lambda: TOKEN,
        environ={}, python=sys.executable, script=Path(__file__),
        opener=opener, wall=lambda: now_epoch, trust_gate=_make_trust_gate(tmp_path / "claude.exe"),
        spawn=_FakeIsolatedChild, run_root=tmp_path / "runs",
    )
    ring.start()
    ring.submit(ring_mod.Candidate("implement", TASK_ID, source="webhook", channel="webhook"))
    _wait_idle(ring)
    ring.stop()

    assert not any(c[1] == "/delegation/agent-mints" for c in opener.calls)
    assert any(r["reason"] == expected_reason for r in ring.state.lifecycle_receipts)


def test_unsupported_antigravity_and_deepseek_refuse_unattended_launch_in_ring(tmp_path):
    now_epoch = 1765600000.0
    workdir = tmp_path / "repo"
    workdir.mkdir()
    (tmp_path / "runs").mkdir()

    # DeepSeek refuses unattended launch at the adapter contract; Antigravity fails closed without verified agy binary.
    ag_rt_dir = tmp_path / "ag-rt"
    ag_rt_dir.mkdir()
    for harness, expected, tg in (
        ("deepseek", "ADAPTER_UNSUPPORTED", _make_trust_gate(tmp_path / "bin.exe")),
        ("antigravity", "UNTRUSTED_BINARY", ring_mod.default_trust_gate(
            make_runtime(ag_rt_dir), "pilot-antigravity", _make_manifest("antigravity"), _make_policy(workdir)
        )),
    ):
        opener = _PilotBoardOpener()
        ring = ring_mod.Ring(
            f"pilot-{harness}", _make_manifest(harness), tmp_path / f"state-{harness}", _make_policy(workdir),
            lambda: TOKEN, environ={}, python=sys.executable, script=Path(__file__),
            opener=opener, wall=lambda: now_epoch, trust_gate=tg,
            spawn=_FakeIsolatedChild, run_root=tmp_path / "runs",
        )
        ring.start()
        ring.submit(ring_mod.Candidate("implement", TASK_ID, source="wake", channel="wake_ws"))
        _wait_idle(ring)
        ring.stop()
        assert not any(c[1] == "/delegation/agent-mints" for c in opener.calls)
        assert any(r["reason"] == expected for r in ring.state.lifecycle_receipts)


# ── Criterion 4: Pilot Startup, Interrupt Recovery, Disable/Enable, Rollback & Distribution Trust ──

def test_pilot_startup_disable_enable_and_interrupt_recovery(tmp_path):
    rt = make_runtime(tmp_path, platform="win32")
    folder = connector.state_dir(rt, "pilot-conn")
    folder.mkdir(parents=True, exist_ok=True)
    manifest = _make_manifest("claude-code")
    connector.save_manifest(rt, manifest)
    rt.custody().store("pilot-conn", TOKEN)

    # Plant an orphaned run left by an interrupted process
    run_folder = tmp_path / "rh-run-orphan1"
    run_folder.mkdir()
    ring_mod.store_run_credential(run_folder, "11111111-1111-4111-8111-111111111111", AGENT_SECRET, platform="linux")
    st = ring_mod.RingState(folder)
    st.update(lambda s: s.active.__setitem__("orph-1", {
        "folder": str(run_folder), "credentialId": CREDENTIAL_ID, "taskId": TASK_ID, "kind": "implement",
    }))

    workdir = tmp_path / "repo"
    workdir.mkdir()
    ring_mod.write_state(folder / ring_mod.RING_FILE, {
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True, "serviceId": SERVICE_ID,
        "workdirs": [{"path": str(workdir), "projects": [PROJECT_ID]}],
    })
    opener = _PilotBoardOpener()
    ring = ring_mod.Ring(
        "pilot-conn", connector.load_manifest(rt, "pilot-conn"), folder,
        ring_mod.load_policy(folder), lambda: TOKEN,
        environ={}, python=sys.executable, script=Path(__file__), opener=opener,
    )
    ring.start()
    assert not run_folder.exists()
    assert CREDENTIAL_ID in ring.state.revocations  # queued cleanly for revocation on reconcile
    ring.stop()

    # Disable preserves custody & marks ring disabled cleanly
    assert run_verb(rt, ["disable", "--name", "pilot-conn", "--reason", "maintenance"]) == 0
    disabled_policy = ring_mod.load_policy(folder)
    assert disabled_policy["enabled"] is False
    assert disabled_policy["disabledReason"] == "maintenance"
    assert rt.custody().load("pilot-conn") == TOKEN

    # Re-enable validates contract and succeeds
    assert run_verb(rt, ["enable", "--name", "pilot-conn"]) == 0
    assert ring_mod.load_policy(folder)["enabled"] is True

    # Qualified Antigravity enables unattended runs; unsupported provider cannot without --allow-notify-only
    connector.save_manifest(rt, _make_manifest("antigravity"))
    ring_mod.write_state(folder / ring_mod.RING_FILE, {
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": False,
        "kinds": {"implement": "run", "verify": "notify", "stuck": "notify"},
    })
    assert run_verb(rt, ["enable", "--name", "pilot-conn"]) == 0
    assert ring_mod.load_policy(folder)["enabled"] is True

    connector.save_manifest(rt, _make_manifest("deepseek"))
    ring_mod.write_state(folder / ring_mod.RING_FILE, {
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": False,
        "kinds": {"implement": "run", "verify": "notify", "stuck": "notify"},
    })
    assert run_verb(rt, ["enable", "--name", "pilot-conn"]) == connector.EXIT_FAILED
    assert run_verb(rt, ["enable", "--name", "pilot-conn", "--allow-notify-only"]) == 0
    assert ring_mod.load_policy(folder)["kinds"]["implement"] == "notify"


def _make_bundle_dir(base_dir, version, payload_text, *, platform="windows-x64"):
    bundle = Path(base_dir) / f"bundle-{version}"
    (bundle / "runtime").mkdir(parents=True, exist_ok=True)
    (bundle / "runtime" / "python.exe").write_text(f"py-{version}", encoding="utf-8")
    (bundle / "runtime" / "pythonw.exe").write_text(f"pyw-{version}", encoding="utf-8")
    (bundle / "relayhall-connector.pyz").write_text(payload_text, encoding="utf-8")
    files = []
    for rel in ("runtime/python.exe", "runtime/pythonw.exe", "relayhall-connector.pyz"):
        data = (bundle / rel).read_bytes()
        files.append({"path": rel, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
    src_digest = hashlib.sha256(f"{version}:{payload_text}".encode("utf-8")).hexdigest()
    manifest = {
        "schemaVersion": "rh.client-manifest/1",
        "version": version,
        "platform": platform,
        "sourceDigest": src_digest,
        "runtime": {
            "name": "cpython-embed-windows-x64",
            "version": "3.13.12",
            "archiveSha256": hashlib.sha256(f"rt:{version}".encode("utf-8")).hexdigest(),
        },
        "files": files,
    }
    (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return bundle, manifest


def test_client_bundle_rollback_and_distribution_trust_review(tmp_path):
    rt = make_runtime(tmp_path, platform="win32")
    client_root = rt.client_root()
    b1, m1 = _make_bundle_dir(tmp_path, "1.0.0", "app-v1")
    b2, m2 = _make_bundle_dir(tmp_path, "1.1.0", "app-v2")

    layout.stage_and_install_bundle(
        client_root, "https://board.example", b1, instance_key="abcd" * 16,
        trust_root="instance", platform_name="win32", link_fn=rt.link_dir, path_fn=rt.update_user_path, now_iso="2026-12-13T01:00:00Z",
    )
    info2 = layout.stage_and_install_bundle(
        client_root, "https://board.example", b2, instance_key="abcd" * 16,
        trust_root="instance", platform_name="win32", link_fn=rt.link_dir, path_fn=rt.update_user_path, now_iso="2026-12-13T02:00:00Z",
    )
    assert info2["installedVersion"] == "1.1.0"

    # CLI rollback restores 1.0.0 cleanly and refuses if tampered
    assert run_verb(rt, ["rollback", "--board", "https://board.example", "--yes"]) == 0
    board_meta = layout._read_json(Path(info2["boardDir"]) / layout.BOARD_METADATA)
    assert board_meta["installedVersion"] == "1.0.0"
    assert board_meta["sourceDigest"] == m1["sourceDigest"]

    # Tamper v2 payload then try rolling forward/back onto tampered v2 -> fails integrity
    (Path(info2["boardDir"]) / "apps" / m2["sourceDigest"] / "relayhall-connector.pyz").write_text("tampered", encoding="utf-8")
    assert run_verb(rt, ["rollback", "--board", "https://board.example", "--yes"]) == connector.EXIT_FAILED

    # Distribution trust review catches unconfigured bundled publisher key cleanly BEFORE download
    pub_raw = json.loads((Path(__file__).resolve().parent / signing.PUBLISHER_KEY_FILE).read_text(encoding="utf-8"))
    assert isinstance(pub_raw["publicKeyBase64"], str) and len(pub_raw["publicKeyBase64"]) > 0
    report = update_mod.review_distribution_trust(
        board_url="https://board.example",
        platform_key="windows-x64",
        trust_root="publisher",
        publisher_public_key=None,
        publisher_key_error="PUBLISHER_KEY_UNCONFIGURED",
        opener=type("DeadOpener", (), {
            "open": lambda _s, _req, timeout=30: _FakeHttpResp(200, {
                "schemaVersion": signing.SERVED_SET_SCHEMA,
                "board": "https://board.example",
                "instanceKeyFingerprint": "0" * 64,
                "sequence": 1,
                "issuedAt": "2026-12-13T00:00:00Z",
                "expiresAt": "2026-12-13T01:00:00Z",
                "platforms": {},
            })
        })(),
        now_utc=datetime.datetime(2026, 12, 13, 0, 30, tzinfo=datetime.timezone.utc),
    )
    assert report["trusted"] is False
    assert "PUBLISHER_KEY_UNCONFIGURED" in report["issues"]

    # CLI trust-check reports the same publisher-key block via JSON before any install
    unconf_key = tmp_path / "unconfigured-publisher-key.json"
    unconf_key.write_text(json.dumps({"schemaVersion": "rh.connector-publisher-key/1", "publicKeyBase64": None}), encoding="utf-8")
    rt.publisher_key_path = str(unconf_key)
    rt.opener_for = lambda _url: type("DeadOpener", (), {
        "open": lambda _s, _req, timeout=30: _FakeHttpResp(200, {
            "schemaVersion": signing.SERVED_SET_SCHEMA,
            "board": "https://board.example",
            "instanceKeyFingerprint": "0" * 64,
            "sequence": 1,
            "issuedAt": "2026-12-13T00:00:00Z",
            "expiresAt": "2026-12-13T01:00:00Z",
            "platforms": {},
        })
    })()
    rt.stdout.truncate(0)
    rt.stdout.seek(0)
    assert run_verb(rt, ["trust-check", "--board", "https://board.example", "--json"]) == connector.EXIT_FAILED
    cli_report = json.loads(rt.stdout.getvalue())
    assert cli_report["trusted"] is False
    assert "PUBLISHER_KEY_UNCONFIGURED" in cli_report["issues"]


def test_pilot_startup_after_signin_registers_logon_task(tmp_path):
    from connector_testkit import StubBoard, output

    with StubBoard() as board:
        rt = make_runtime(tmp_path, board=board, platform="win32")
        rc = run_verb(rt, [
            "install", "--name", "pilot-signin", "--harness", "claude-code",
            "--board", board.origin, "--reporting", "off", "--wake", "notify", "--yes",
        ])
        assert rc == 0, output(rt)
        task_name = "RelayHall Connector pilot-signin"
        assert task_name in rt.scheduler.tasks
        xml = rt.scheduler.tasks[task_name]
        assert "<LogonTrigger>" in xml
        assert "connector run --name pilot-signin" in xml
        assert "RELAYHALL_TOKEN" not in xml
        assert rt.custody().load("pilot-signin") == TOKEN
        assert (Path(rt.environ["HOME"]) / ".claude").exists()


def test_derive_adapter_qualification_and_enabled_capabilities_from_ring_policy(tmp_path):
    workdir = tmp_path / "repo"
    workdir.mkdir()
    runnable = _make_policy(workdir)
    assert ring_mod.derive_adapter_qualification("claude-code", runnable) == "qualified"
    assert ring_mod.derive_adapter_qualification("codex", runnable) == "qualified"
    assert ring_mod.derive_adapter_qualification("hermes", runnable) == "qualified"
    assert ring_mod.derive_enabled_capabilities("claude-code", runnable) == ["implement", "verify", "notify", "metrics"]
    assert ring_mod.derive_enabled_capabilities("codex", runnable) == ["implement", "verify", "notify"]
    assert ring_mod.derive_enabled_capabilities("codex", runnable, ["telemetry:write"]) == [
        "implement", "verify", "notify", "metrics",
    ]

    shepherd_on = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True,
        "workdirs": [{"path": str(workdir)}],
        "kinds": {"implement": "run", "verify": "run", "armable": "run", "orchestrate": "run"},
    })
    assert ring_mod.derive_enabled_capabilities("claude-code", shepherd_on) == [
        "implement", "verify", "shepherd", "notify", "metrics",
    ]

    notify_only = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True,
        "workdirs": [{"path": str(workdir)}],
        "kinds": {"implement": "notify", "verify": "notify", "stuck": "notify"},
    })
    assert ring_mod.derive_adapter_qualification("claude-code", notify_only) == "notification_only"
    assert ring_mod.derive_enabled_capabilities("claude-code", notify_only) == ["notify", "metrics"]

    on_hold = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True, "hold": True,
        "workdirs": [{"path": str(workdir)}],
    })
    assert ring_mod.derive_adapter_qualification("codex", on_hold) == "notification_only"

    no_workdir = ring_mod.validate_policy({"schemaVersion": ring_mod.RING_SCHEMA, "enabled": True})
    assert ring_mod.derive_adapter_qualification("claude-code", no_workdir) == "notification_only"

    assert ring_mod.derive_adapter_qualification("antigravity", runnable) == "qualified"
    assert ring_mod.derive_enabled_capabilities("antigravity", runnable) == [
        "implement", "verify", "notify", "metrics",
    ]
    assert ring_mod.derive_adapter_qualification("antigravity", notify_only) == "notification_only"
    assert ring_mod.derive_enabled_capabilities("antigravity", notify_only) == ["notify", "metrics"]

    assert ring_mod.derive_adapter_qualification("deepseek", runnable) == "notification_only"
    assert ring_mod.derive_enabled_capabilities("deepseek", runnable) == ["notify"]


def test_ring_device_contact_heartbeat_startup_periodic_and_failsafe(tmp_path):
    from connector_testkit import FakeSocket

    workdir = tmp_path / "repo"
    workdir.mkdir()
    bundle_dir = tmp_path / "bundle"
    bundle_dir.mkdir()
    (bundle_dir / "manifest.json").write_text(json.dumps({
        "version": "1.0.0-beta.274",
        "platform": "windows",
        "architecture": "x64",
    }), encoding="utf-8")
    bundle_script = bundle_dir / "relayhall-connector.pyz"
    bundle_script.write_bytes(b"PK")

    state_dir = tmp_path / "state"
    ring_state_dir = state_dir / ring_mod.STATE_DIR
    ring_state_dir.mkdir(parents=True)
    pub_sha = "11" * 32
    fp_sha = "22" * 32
    (ring_state_dir / ring_mod.DEVICE_IDENTITY_FILE).write_text(json.dumps({
        "schemaVersion": 1,
        "deviceKeySha256": pub_sha,
        "devicePublicKeySha256": pub_sha,
        "deviceFingerprintSha256": fp_sha,
        "installEpoch": 2,
    }), encoding="utf-8")

    manifest = _make_manifest("claude-code")
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True,
        "workdirs": [{"path": str(workdir), "projects": [PROJECT_ID]}],
        "kinds": {"implement": "run", "verify": "run", "stuck": "notify"},
    })

    class _ContactOpener(_PilotBoardOpener):
        def __init__(self, fail_contact=False):
            super().__init__()
            self.fail_contact = fail_contact

        def open(self, request, timeout=30.0):
            url = request.full_url
            path = url.split("/api", 1)[1] if "/api" in url else url
            if path == "/connectors/device-bindings/contact":
                raw_body = request.data.decode("utf-8") if request.data else None
                parsed_body = json.loads(raw_body) if raw_body else None
                with self.lock:
                    self.calls.append((request.get_method(), path, parsed_body))
                if self.fail_contact:
                    return _FakeHttpResp(503, {"code": "TEMPORARY_UNAVAILABLE"})
                return _FakeHttpResp(200, {"success": True, "accepted": True, "bindingState": "confirmed"})
            return super().open(request, timeout=timeout)

    # 1. Startup contact heartbeat sends verified device identity, host platform, clientVersion, and qualification
    opener = _ContactOpener()
    ring = ring_mod.Ring(
        "pilot-conn", manifest, state_dir, policy, lambda: TOKEN,
        environ={}, python=sys.executable, script=bundle_script,
        opener=opener, trust_gate=_make_trust_gate(tmp_path / "claude.exe"),
        run_root=tmp_path / "runs", contact_seconds=10.0,
    )
    ring.start()
    ring.stop()

    contacts = [c[2] for c in opener.calls if c[0] == "POST" and c[1] == "/connectors/device-bindings/contact"]
    assert len(contacts) == 1
    body = contacts[0]
    assert body["connectorPrincipalId"] == PRINCIPAL_ID
    assert body["devicePublicKeySha256"] == pub_sha
    assert body["deviceFingerprintSha256"] == fp_sha
    assert body["installEpoch"] == 2
    assert body["platform"] == "windows-x64"
    assert body["clientVersion"] == "1.0.0-beta.274"
    assert body["availability"] == "online"
    assert body["signalKind"] == "heartbeat"
    assert body["adapterQualification"] == "qualified"
    assert body["enabledCapabilities"] == ["implement", "verify", "notify", "metrics"]

    # 2. Periodic serve() heartbeat + fail-safe resilience on 503 contact hiccup
    clock_val = [100.0]
    sock = FakeSocket([{"type": "wake.status", "enabled": True}])
    orig_recv = sock.recv

    def fake_recv(timeout):
        item = orig_recv(0.01)
        if item is None:
            clock_val[0] += 0.6
        return item

    sock.recv = fake_recv

    def fake_clock():
        return clock_val[0]

    def fake_sleep(seconds):
        clock_val[0] += max(seconds, 0.5)

    opener_fail = _ContactOpener(fail_contact=True)
    ring_periodic = ring_mod.Ring(
        "pilot-conn", manifest, state_dir, policy, lambda: TOKEN,
        environ={}, python=sys.executable, script=bundle_script,
        opener=opener_fail, ws_connect=lambda _u, _h, _t: sock,
        clock=fake_clock, sleep=fake_sleep,
        trust_gate=_make_trust_gate(tmp_path / "claude.exe"),
        run_root=tmp_path / "runs", reconcile_seconds=9999.0, contact_seconds=1.0,
    )
    ring_periodic.state.start_at("1")
    rc = ring_periodic.serve(stop_at=103.5)
    assert rc == 0
    periodic_contacts = [c for c in opener_fail.calls if c[1] == "/connectors/device-bindings/contact"]
    assert len(periodic_contacts) >= 2
    assert any(ev.get("what") == "device.contact.refused" and ev.get("status") == 503 for ev in ring_periodic.events)
