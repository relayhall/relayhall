#!/usr/bin/env python3
"""End-to-end mock-HTTP unit tests for the RelayHall reference workflow runner."""

from __future__ import annotations

import hashlib
import hmac
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

RUNNER_DIR = Path(__file__).resolve().parent
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import relayhall_semaphore_runner as runner  # noqa: E402
import rehearse_invoker_groups as rehearse  # noqa: E402


TASK_ID = "11111111-1111-4111-8111-111111111111"
SERVICE_ID = "22222222-2222-4222-8222-222222222222"
PROJECT_ID = "33333333-3333-4333-8333-333333333333"
REPORT_ID = "44444444-4444-4444-8444-444444444444"
APPROVAL_ID = "55555555-5555-4555-8555-555555555555"


def sign_body(secret: str, raw_body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()


class MockWorldState:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.calls: List[Tuple[str, str, Dict[str, Any], Optional[str]]] = []
        self.task: Dict[str, Any] = {
            "id": TASK_ID,
            "title": "Deploy service to staging",
            "status": "todo",
            "autoStart": True,
            "blocked": False,
            "projectId": PROJECT_ID,
            "executionServiceId": SERVICE_ID,
            "executionDescriptorVersion": 1,
            "executionNeedsAdjustment": False,
            "executionProfile": {
                "serviceId": SERVICE_ID,
                "descriptorVersion": 1,
                "unitRef": "deploy-service",
                "unitInputs": {
                    "templateId": 42,
                    "environment": "staging",
                    "gitRef": "v1.0.0-beta.268",
                    "deploySecret": "semaphore-api-token",
                },
                "options": {"dryRun": False},
            },
            "lifecycleAccess": {
                "claim": {"allowed": True, "expectedAssignmentEpoch": "7"}
            },
        }
        self.feed_events: List[Dict[str, Any]] = []
        self.mint_mode: str = "warrant"  # "warrant" | "approval"
        self.approval_ready: bool = False
        self.claim_conflict: bool = False
        self.semaphore_outcomes: List[str] = ["running", "success"]
        self.semaphore_poll_idx: int = 0
        self.semaphore_stopped: bool = False
        self.cancel_on_poll_idx: Optional[int] = None
        self.reports_created: List[Dict[str, Any]] = []
        self.stream_notes: List[Dict[str, Any]] = []
        self.finish_calls: List[Dict[str, Any]] = []


class MockApiServer:
    def __init__(self, state: MockWorldState) -> None:
        self.state = state

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self_h) -> None:  # noqa: N802
                self_h._dispatch("GET")

            def do_POST(self_h) -> None:  # noqa: N802
                self_h._dispatch("POST")

            def do_PATCH(self_h) -> None:  # noqa: N802
                self_h._dispatch("PATCH")

            def _dispatch(self_h, method: str) -> None:
                length = int(self_h.headers.get("Content-Length") or "0")
                raw = self_h.rfile.read(length)
                body = json.loads(raw.decode("utf-8")) if raw.strip() else {}
                auth = self_h.headers.get("Authorization")
                path = self_h.path.split("?", 1)[0]
                state.calls.append((method, self_h.path, body, auth))

                # RelayHall service registration
                if method == "POST" and path == "/api/services":
                    self_h._reply(201, {"success": True, "service": {"id": SERVICE_ID, "slug": body["slug"]}})
                    return

                # RelayHall feed polling
                if method == "GET" and path == "/api/events":
                    cursor = "0"
                    if "cursor=" in self_h.path:
                        cursor = self_h.path.split("cursor=", 1)[1].split("&", 1)[0]
                    cur_i = int(cursor or "0")
                    due = [ev for ev in state.feed_events if int(ev["cursor"]) > cur_i]
                    nxt = str(max([cur_i] + [int(ev["cursor"]) for ev in state.feed_events]))
                    self_h._reply(200, {"success": True, "events": due, "nextCursor": nxt})
                    return

                # RelayHall task read
                if method == "GET" and path == f"/api/tasks/{TASK_ID}":
                    self_h._reply(200, {"success": True, "task": state.task})
                    return

                # RelayHall task claim
                if method == "POST" and path == f"/api/tasks/{TASK_ID}/claim":
                    if state.claim_conflict:
                        self_h._reply(409, {"success": False, "code": "TASK_ALREADY_ASSIGNED", "error": "Claimed"})
                        return
                    state.task["claimantAuth"] = auth
                    state.task["status"] = "in-progress"
                    self_h._reply(200, {"success": True, "task": state.task, "claim": {"outcome": "claimed"}})
                    return

                # RelayHall task release / patch
                if method == "POST" and path == f"/api/tasks/{TASK_ID}/release":
                    if state.task.get("claimantAuth") and auth != state.task["claimantAuth"]:
                        self_h._reply(403, {"success": False, "code": "TASK_ROLE_REQUIRED", "error": "Claimant mismatch"})
                        return
                    self_h._reply(200, {"success": True, "task": state.task})
                    return
                if method == "PATCH" and path == f"/api/tasks/{TASK_ID}":
                    if body.get("status") == "stuck" and state.task.get("claimantAuth") and auth != state.task["claimantAuth"]:
                        self_h._reply(403, {"success": False, "code": "TASK_ROLE_REQUIRED", "error": "Claimant mismatch"})
                        return
                    if "status" in body:
                        state.task["status"] = body["status"]
                    self_h._reply(200, {"success": True, "task": state.task})
                    return

                # RelayHall agent mint + collect
                if method == "POST" and path == "/api/delegation/agent-mints":
                    if state.mint_mode == "warrant":
                        self_h._reply(
                            201,
                            {
                                "success": True,
                                "path": "warrant",
                                "pack": {
                                    "secretOnce": "rh_agent_warrant_tok",
                                    "onboarding": {
                                        "credential": {"secretOnce": "rh_agent_warrant_tok"},
                                        "brief": "# Brief",
                                    },
                                },
                            },
                        )
                    else:
                        self_h._reply(202, {"success": True, "path": "approval", "approval": {"id": APPROVAL_ID}})
                    return
                if method == "POST" and path == f"/api/delegation/agent-mints/{APPROVAL_ID}/collect":
                    if not state.approval_ready:
                        state.approval_ready = True
                        self_h._reply(409, {"error": "Refused", "code": "APPROVAL_PENDING"})
                        return
                    self_h._reply(
                        201,
                        {
                            "success": True,
                            "pack": {
                                "secretOnce": "rh_agent_approved_tok",
                                "onboarding": {
                                    "credential": {"secretOnce": "rh_agent_approved_tok"},
                                    "brief": "# Brief",
                                },
                            },
                        },
                    )
                    return

                # RelayHall task stream + reports + finish
                if method == "POST" and path == f"/api/tasks/{TASK_ID}/stream":
                    state.stream_notes.append(body)
                    self_h._reply(201, {"success": True, "entry": {"id": "entry-1", **body}})
                    return
                if method == "POST" and path == "/api/reports":
                    state.reports_created.append(body)
                    self_h._reply(201, {"success": True, "report": {"id": REPORT_ID, "title": body["title"]}})
                    return
                if method == "POST" and path == f"/api/tasks/{TASK_ID}/finish":
                    if state.task.get("claimantAuth") and auth != state.task["claimantAuth"]:
                        self_h._reply(403, {"success": False, "code": "TASK_ROLE_REQUIRED", "error": "Only the Task claimant may finish this Task"})
                        return
                    state.finish_calls.append(body)
                    state.task["status"] = "review"
                    self_h._reply(200, {"success": True, "taskId": TASK_ID, "status": "review", "reportId": body.get("reportId")})
                    return

                # Semaphore mock API
                if method == "POST" and path == "/api/project/1/tasks":
                    self_h._reply(201, {"id": 9182, "template_id": body["template_id"], "status": "waiting"})
                    return
                if method == "GET" and path == "/api/project/1/tasks/9182":
                    idx = state.semaphore_poll_idx
                    state.semaphore_poll_idx += 1
                    if state.cancel_on_poll_idx is not None and idx >= state.cancel_on_poll_idx:
                        state.task["status"] = "stuck"
                    status = state.semaphore_outcomes[min(idx, len(state.semaphore_outcomes) - 1)]
                    self_h._reply(200, {"id": 9182, "status": status, "output": f"Ansible task output ({status})"})
                    return
                if method == "POST" and path == "/api/project/1/tasks/9182/stop":
                    state.semaphore_stopped = True
                    self_h._reply(204, {})
                    return

                self_h._reply(404, {"error": "NOT_FOUND", "path": path})

            def _reply(self_h, status: int, body: Dict[str, Any]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self_h.send_response(status)
                self_h.send_header("Content-Type", "application/json")
                self_h.send_header("Content-Length", str(len(raw)))
                self_h.end_headers()
                self_h.wfile.write(raw)

            def log_message(self_h, fmt: str, *args: Any) -> None:  # noqa: ARG002
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class TestWorkflowRunnerContract(unittest.TestCase):
    def setUp(self) -> None:
        self.state = MockWorldState()
        self.mock_api = MockApiServer(self.state)
        self.rh_client = runner.RelayHallClient(self.mock_api.base_url, "rh_connector_secret")
        self.sem_engine = runner.SemaphoreEngineAdapter(
            base_url=self.mock_api.base_url,
            project_id="1",
            poll_interval_sec=0.01,
            max_wait_sec=2.0,
        )
        self.config = runner.RunnerConfig(
            service_id=SERVICE_ID,
            webhook_secret="whsec_unit_test_secret",
            mint_agent=True,
            secret_overrides={"semaphore-api-token": "sem_super_secret_token_999"},
        )
        self.orchestrator = runner.RunnerOrchestrator(self.rh_client, self.sem_engine, self.config)

    def tearDown(self) -> None:
        self.mock_api.close()

    def test_register_connector_sends_descriptor_units(self) -> None:
        res = self.rh_client.register_connector(slug="semaphore-runner", name="Semaphore Workflow Runner")
        self.assertEqual(res["service"]["id"], SERVICE_ID)
        _, _, body, auth = self.state.calls[-1]
        self.assertEqual(auth, "Bearer rh_connector_secret")
        self.assertEqual(body["kind"], "connector")
        unit_refs = [u["unitRef"] for u in body["descriptor"]["units"]]
        self.assertEqual(unit_refs, ["deploy-service", "run-playbook"])

    def test_webhook_hmac_verification_and_plane_filtering(self) -> None:
        raw_obs = json.dumps({
            "plane": "observation",
            "channelId": SERVICE_ID,
            "cursor": "10",
            "events": [{"cursor": "10", "name": "task.updated", "objectType": "task", "objectId": TASK_ID}],
        }).encode("utf-8")

        # Invalid HMAC rejected with 401
        status, _ = self.orchestrator.handle_webhook_bytes(raw_obs, {"X-RelayHall-Signature": "sha256=deadbeef"})
        self.assertEqual(status, 401)

        # Valid observation webhook ignored without executing engine
        status, body = self.orchestrator.handle_webhook_bytes(
            raw_obs,
            {"X-RelayHall-Signature": sign_body("whsec_unit_test_secret", raw_obs)},
        )
        self.assertEqual(status, 202)
        self.assertTrue(body["ignored"])
        self.assertEqual(len(self.state.finish_calls), 0)

    def test_full_warrant_lifecycle_webhook_to_review(self) -> None:
        raw_work = json.dumps({
            "plane": "work",
            "channelId": SERVICE_ID,
            "deliveredAt": "2026-12-13T18:00:00.000Z",
            "cursor": "1042",
            "events": [
                {
                    "cursor": "1042",
                    "name": "task.ready",
                    "objectType": "task",
                    "objectId": TASK_ID,
                    "occurredAt": "2026-12-13T17:59:59.000Z",
                }
            ],
        }).encode("utf-8")
        headers = {"X-RelayHall-Signature": sign_body("whsec_unit_test_secret", raw_work)}

        status, resp = self.orchestrator.handle_webhook_bytes(raw_work, headers)
        self.assertEqual(status, 200)
        self.assertEqual(resp["processed"][0]["outcome"], "finished_review")
        self.assertEqual(self.state.task["status"], "review")
        self.assertEqual(len(self.state.reports_created), 1)
        self.assertEqual(self.state.finish_calls[0]["reportId"], REPORT_ID)
        # Ensure Task-bound Agent bearer (from pack.secretOnce) streamed & filed report,
        # while Connector claimant finished the Task (matching claimant_principal_id).
        stream_auths = [c[3] for c in self.state.calls if c[1].endswith("/stream")]
        self.assertTrue(all(a == "Bearer rh_agent_warrant_tok" for a in stream_auths))
        finish_auths = [c[3] for c in self.state.calls if c[1].endswith("/finish")]
        self.assertEqual(finish_auths, ["Bearer rh_connector_secret"])
        # Ensure claim sent expectedAssignmentEpoch
        claim_calls = [c for c in self.state.calls if c[1].endswith("/claim")]
        self.assertEqual(claim_calls[0][2]["expectedAssignmentEpoch"], "7")

        # Replaying identical webhook cursor must be deduplicated cleanly
        status2, resp2 = self.orchestrator.handle_webhook_bytes(raw_work, headers)
        self.assertEqual(status2, 200)
        self.assertEqual(resp2["processed"], [])
        self.assertEqual(len(self.state.finish_calls), 1)

    def test_poll_reconciliation_with_approval_mint_and_collect(self) -> None:
        self.state.mint_mode = "approval"
        self.state.feed_events = [
            {
                "cursor": "2001",
                "name": "task.ready",
                "objectType": "task",
                "objectId": TASK_ID,
                "occurredAt": "2026-12-13T18:01:00.000Z",
            }
        ]
        self.config.approval_poll_timeout_sec = 2.0
        self.config.approval_poll_interval_sec = 0.01

        outcomes = self.orchestrator.reconcile_once()
        self.assertEqual(outcomes[0]["outcome"], "finished_review")
        self.assertEqual(self.orchestrator.cursors.current, "2001")
        report_auths = [c[3] for c in self.state.calls if c[1] == "/api/reports"]
        self.assertEqual(report_auths, ["Bearer rh_agent_approved_tok"])
        finish_auths = [c[3] for c in self.state.calls if c[1].endswith("/finish")]
        self.assertEqual(finish_auths, ["Bearer rh_connector_secret"])

    def test_claim_as_agent_under_warrant_lifecycle(self) -> None:
        self.config.claim_as_agent = True
        outcome = self.orchestrator.process_task(TASK_ID, cursor_hint="2501")
        self.assertEqual(outcome, "finished_review")
        claim_calls = [c for c in self.state.calls if c[1].endswith("/claim")]
        self.assertEqual(claim_calls[0][3], "Bearer rh_agent_warrant_tok")
        self.assertNotIn("expectedAssignmentEpoch", claim_calls[0][2])
        finish_auths = [c[3] for c in self.state.calls if c[1].endswith("/finish")]
        self.assertEqual(finish_auths, ["Bearer rh_agent_warrant_tok"])

    def test_engine_failure_marks_task_stuck_and_redacts_secrets(self) -> None:
        self.state.semaphore_outcomes = ["running", "error"]
        # Inject a simulated leak into diagnostic path via exception path or output
        self.orchestrator.engine = _FailingEngine("Auth failed with sem_super_secret_token_999")
        outcome = self.orchestrator.process_task(TASK_ID, cursor_hint="3001")
        self.assertEqual(outcome, "failed_exception")
        self.assertEqual(self.state.task["status"], "stuck")
        self.assertEqual(len(self.state.finish_calls), 0)
        note_content = self.state.stream_notes[-1]["content"]
        self.assertIn("[REDACTED]", note_content)
        self.assertNotIn("sem_super_secret_token_999", note_content)

    def test_external_cancellation_stops_semaphore_without_finishing(self) -> None:
        self.state.semaphore_outcomes = ["running", "running", "running"]
        self.state.cancel_on_poll_idx = 1
        outcome = self.orchestrator.process_task(TASK_ID, cursor_hint="4001")
        self.assertEqual(outcome, "cancelled")
        self.assertTrue(self.state.semaphore_stopped)
        self.assertEqual(len(self.state.finish_calls), 0)

    def test_claim_conflict_skips_engine_execution(self) -> None:
        self.state.claim_conflict = True
        outcome = self.orchestrator.process_task(TASK_ID, cursor_hint="5001")
        self.assertEqual(outcome, "claim_conflict_TASK_ALREADY_ASSIGNED")
        sem_starts = [c for c in self.state.calls if c[1] == "/api/project/1/tasks"]
        self.assertEqual(sem_starts, [])

    def test_semaphore_error_status_marks_stuck(self) -> None:
        self.state.semaphore_outcomes = ["running", "error"]
        outcome = self.orchestrator.process_task(TASK_ID, cursor_hint="3501")
        self.assertEqual(outcome, "failed_engine")
        self.assertEqual(self.state.task["status"], "stuck")
        self.assertEqual(len(self.state.finish_calls), 0)

    def test_live_webhook_http_server(self) -> None:
        srv = runner.make_webhook_server("127.0.0.1", 0, self.orchestrator)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{srv.server_port}/relayhall/webhook"
            client = runner.HttpJsonClient(url, timeout_sec=5.0)
            payload = {
                "plane": "work",
                "channelId": SERVICE_ID,
                "cursor": "6001",
                "events": [{"cursor": "6001", "name": "task.ready", "objectType": "task", "objectId": TASK_ID}],
            }
            raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            with self.assertRaises(runner.RelayHallApiError) as bad_sig:
                client.request("POST", url, payload=payload, extra_headers={"X-RelayHall-Signature": "sha256=bad"})
            self.assertEqual(bad_sig.exception.status, 401)

            status, resp = client.request(
                "POST",
                url,
                payload=payload,
                extra_headers={"X-RelayHall-Signature": sign_body("whsec_unit_test_secret", raw)},
            )
            self.assertEqual(status, 200)
            self.assertEqual(resp["processed"][0]["outcome"], "finished_review")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_blueprint_sample_contract(self) -> None:
        bp = json.loads((RUNNER_DIR / "blueprint-sample.json").read_text(encoding="utf-8"))
        self.assertEqual(bp["schemaVersion"], "rh.blueprint/1.2")
        self.assertEqual(bp["references"][0], {
            "kind": "service",
            "name": "semaphore-runner",
            "requirement": "required",
            "minVersion": 1,
        })
        ep = bp["tasks"][0]["defaults"]["executionProfile"]
        self.assertEqual(ep["service"], "semaphore-runner")
        self.assertEqual(ep["unitRef"], "deploy-service")
        self.assertEqual(ep["unitInputs"]["environment"], "staging")
        self.assertEqual(ep["unitInputs"]["gitRef"], "{{git_ref}}")
        self.assertEqual(ep["unitInputs"]["deploySecret"], "semaphore-api-token")
        # Blueprint {{param}} bindings must only target string-typed inputs in DEFAULT_DESCRIPTOR
        unit_spec = next(u for u in runner.DEFAULT_DESCRIPTOR["units"] if u["unitRef"] == ep["unitRef"])
        input_types = {inp["key"]: inp["type"] for inp in unit_spec["inputs"]}
        for k, v in ep["unitInputs"].items():
            if isinstance(v, str) and "{{" in v:
                self.assertEqual(input_types[k], "string", f"parameter substitution on {k} requires type 'string'")


class _FailingEngine:
    def __init__(self, msg: str) -> None:
        self.msg = msg

    def run_unit(self, req: Any, *, should_cancel: Any, on_progress: Any) -> Any:  # noqa: ARG002
        raise RuntimeError(self.msg)


class TestInvokerIdentityAndGroupGate(unittest.TestCase):
    def setUp(self) -> None:
        self.signer = rehearse.NodeEd25519Signer(kid="k-main")

    def _base_claims(self, *, groups: Optional[List[str]] = None) -> Dict[str, Any]:
        import time

        now = int(time.time())
        unit_inputs = {
            "templateId": 42,
            "environment": "staging",
            "gitRef": "v1.0.0-beta.268",
            "deploySecret": "semaphore-api-token",
        }
        return {
            "iss": "http://127.0.0.1",
            "act": "relayhall-core",
            "aud": SERVICE_ID,
            "sub": "gw_sub_00112233445566778899aabbccddeeff",
            "grp": groups if groups is not None else [rehearse.ALLOWED_GROUP_ID],
            "gsrc": {g: "local" for g in (groups or [rehearse.ALLOWED_GROUP_ID])},
            "dstale": False,
            "bas": "armed",
            "ivt": now - 5,
            "rty": 0,
            "tsk": TASK_ID,
            "unit": {"ref": "deploy-service", "dv": 1},
            "inh": runner.canonical_unit_inputs_hash(unit_inputs),
            "nce": "nonce-123",
            "iat": now,
            "nbf": now - 10,
            "exp": now + 60,
            "jti": "jti-unit-test-1",
        }

    def test_ed25519_verification_rejects_tamper_and_wrong_bindings(self) -> None:
        claims = self._base_claims()
        jws = self.signer.sign(claims)
        jwks = self.signer.jwks()

        verified = runner.verify_invoker_assertion(
            jws,
            jwks=jwks,
            expected_service_id=SERVICE_ID,
            expected_task_id=TASK_ID,
            expected_unit_ref="deploy-service",
            expected_descriptor_version=1,
            expected_inputs_hash=claims["inh"],
            expected_nonce="nonce-123",
        )
        self.assertEqual(verified["jti"], "jti-unit-test-1")

        # Tamper payload -> Ed25519 signature must fail
        h, p, s = jws.split(".")
        tampered_claims = {**claims, "grp": [rehearse.ALLOWED_GROUP_ID, rehearse.OTHER_GROUP_ID]}
        tampered_p = rehearse._b64u_encode(json.dumps(tampered_claims, separators=(",", ":")).encode("utf-8"))
        with self.assertRaises(runner.InvokerVerificationError) as ctx:
            runner.verify_invoker_assertion(
                f"{h}.{tampered_p}.{s}",
                jwks=jwks,
                expected_service_id=SERVICE_ID,
                expected_task_id=TASK_ID,
            )
        self.assertEqual(ctx.exception.code, "INVOKER_ASSERTION_BAD_SIGNATURE")

        # Wrong audience fails closed
        wrong_aud = self.signer.sign({**claims, "aud": "99999999-9999-4999-8999-999999999999"})
        with self.assertRaises(runner.InvokerVerificationError) as ctx_aud:
            runner.verify_invoker_assertion(wrong_aud, jwks=jwks, expected_service_id=SERVICE_ID, expected_task_id=TASK_ID)
        self.assertEqual(ctx_aud.exception.code, "INVOKER_AUDIENCE_MISMATCH")

        # Wrong taskId fails closed
        wrong_tsk = self.signer.sign({**claims, "tsk": "99999999-9999-4999-8999-999999999999"})
        with self.assertRaises(runner.InvokerVerificationError) as ctx_tsk:
            runner.verify_invoker_assertion(wrong_tsk, jwks=jwks, expected_service_id=SERVICE_ID, expected_task_id=TASK_ID)
        self.assertEqual(ctx_tsk.exception.code, "INVOKER_TASK_MISMATCH")

        # Wrong nonce fails closed
        with self.assertRaises(runner.InvokerVerificationError) as ctx_nce:
            runner.verify_invoker_assertion(
                jws, jwks=jwks, expected_service_id=SERVICE_ID, expected_task_id=TASK_ID, expected_nonce="other-nonce"
            )
        self.assertEqual(ctx_nce.exception.code, "INVOKER_NONCE_MISMATCH")

        # Future nbf beyond clock skew fails closed
        future_jws = self.signer.sign({**claims, "nbf": claims["iat"] + 300, "exp": claims["iat"] + 600})
        with self.assertRaises(runner.InvokerVerificationError) as ctx_nbf:
            runner.verify_invoker_assertion(future_jws, jwks=jwks, expected_service_id=SERVICE_ID, expected_task_id=TASK_ID)
        self.assertEqual(ctx_nbf.exception.code, "NOT_YET_VALID")

        # Stale directory fails closed when configured
        stale_jws = self.signer.sign({**claims, "dstale": True})
        with self.assertRaises(runner.InvokerVerificationError) as ctx_dstale:
            runner.verify_invoker_assertion(
                stale_jws,
                jwks=jwks,
                expected_service_id=SERVICE_ID,
                expected_task_id=TASK_ID,
                reject_stale_directory=True,
            )
        self.assertEqual(ctx_dstale.exception.code, "DIRECTORY_STALE")

    def test_canonical_unit_inputs_hash_matches_key_order_invariance(self) -> None:
        a = runner.canonical_unit_inputs_hash({"z": 1, "a": {"k2": False, "k1": "v"}, "arr": [{"b": 2, "a": 1}]})
        b = runner.canonical_unit_inputs_hash({"arr": [{"a": 1, "b": 2}], "a": {"k1": "v", "k2": False}, "z": 1})
        self.assertEqual(a, b)
        self.assertEqual(len(a), 64)

    def test_jwks_rotation_refreshes_cache_and_enforces_skip_refusal_mode(self) -> None:
        signer_v1 = rehearse.NodeEd25519Signer(kid="k-v1")
        signer_v2 = rehearse.NodeEd25519Signer(kid="k-v2")
        state = rehearse.RehearsalHarnessState(signer_v1)
        server, base_url = rehearse._start_harness_server(state)
        try:
            t_in = "11111111-1111-4111-8111-000000000010"
            t_out = "11111111-1111-4111-8111-000000000011"
            state.add_task(t_in, title="Rotated key insider", description="", disclosed_groups=[rehearse.ALLOWED_GROUP_ID])
            state.add_task(t_out, title="Skip mode outsider", description="", disclosed_groups=[rehearse.OTHER_GROUP_ID])

            client = runner.RelayHallClient(base_url, "rh_conn_tok")
            engine = runner.SemaphoreEngineAdapter(
                base_url=base_url,
                project_id=rehearse.PROJECT_ID,
                default_api_token="sem_tok",
                poll_interval_sec=0.01,
            )
            orch = runner.RunnerOrchestrator(
                client,
                engine,
                runner.RunnerConfig(
                    service_id=rehearse.SERVICE_ID,
                    mint_agent=False,
                    allowed_group_ids=(rehearse.ALLOWED_GROUP_ID,),
                    require_invoker_assertion=True,
                    invoker_refusal_mode="skip",
                    secret_overrides={"semaphore-api-token": "sem_tok"},
                ),
            )
            # Warm cache with k-v1, then rotate server signer to k-v2 before insider runs.
            _ = orch._get_jwks(refresh=False)
            state.signer = signer_v2

            res_in = orch.process_task(t_in, cursor_hint="rot-1")
            self.assertEqual(res_in, "finished_review")

            res_out = orch.process_task(t_out, cursor_hint="skip-1")
            self.assertEqual(res_out, "refused_invoker_INVOKER_GROUP_NOT_ALLOWED")
            # In skip mode, outsider Task stays untouched (todo) and Semaphore still ran only once.
            self.assertEqual(state.tasks[t_out]["status"], "todo")
            self.assertEqual(len(state.sem_launches), 1)
        finally:
            server.shutdown()
            server.server_close()

    def test_rehearsal_script_end_to_end_local(self) -> None:
        summary = rehearse.run_local_rehearsal()
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["semaphoreLaunches"], 1)
        self.assertEqual(summary["scenarios"]["outsideGroup"]["zeroLeak"], True)
        self.assertEqual(summary["scenarios"]["insideGroup"]["taskStatus"], "review")


if __name__ == "__main__":
    unittest.main()
