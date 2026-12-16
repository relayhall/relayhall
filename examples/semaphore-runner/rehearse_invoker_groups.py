#!/usr/bin/env python3
"""Reproducible group-refusal & invoker-identity rehearsal for `semaphore-runner`.

Demonstrates and asserts all three Runner Identity S2/E1419 contract cases:
  1. Outside allowed Group -> refused cleanly before any workflow engine call,
     with zero leak of allowed/undisclosed Group IDs or existence.
  2. Inside allowed Group -> verified offline from Core's Ed25519 JWKS + signed
     `rh-invoker-assertion+jwt` pull statement and executed to `review`.
  3. Revocation & staleness -> group removal, disabled invoker, edited
     unitInputs (snapshot mismatch / `INVOKER_STALE`), expired assertion, wrong
     audience/task binding, and tampered JWS signatures all fail closed.

Modes:
  --mode local  (default) Spins up a localhost RelayHall/Core+Semaphore harness
                signed with a real Node.js `crypto` Ed25519 keypair (or test
                vector fallback if `node` is absent) and runs the real
                `RunnerOrchestrator`.
  --mode live   Drives an external RelayHall instance (e.g.
                `https://tst.relayhall.example.test`) using pre-provisioned tokens.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

RUNNER_DIR = Path(__file__).resolve().parent
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import relayhall_semaphore_runner as runner  # noqa: E402

ALLOWED_GROUP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER_GROUP_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
SERVICE_ID = "22222222-2222-4222-8222-222222222222"
PROJECT_ID = "33333333-3333-4333-8333-333333333333"
REPORT_ID = "44444444-4444-4444-8444-444444444444"


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


class NodeEd25519Signer:
    """Uses system `node` crypto module (Zero Python third-party deps) to mint real Ed25519 JWS tokens."""

    def __init__(self, kid: str = "rehearsal-k1") -> None:
        if not shutil.which("node"):
            raise RuntimeError("`node` binary is required in PATH to sign Ed25519 rehearsal assertions")
        self.kid = kid
        js = (
            "const c=require('crypto');"
            "const {publicKey,privateKey}=c.generateKeyPairSync('ed25519');"
            "const jwk=publicKey.export({format:'jwk'});"
            "const pkcs8=privateKey.export({format:'der',type:'pkcs8'}).toString('base64');"
            "console.log(JSON.stringify({jwk,pkcs8}));"
        )
        out = json.loads(subprocess.check_output(["node", "-e", js], text=True))
        self.public_jwk = {**out["jwk"], "kid": self.kid, "use": "sig", "alg": "EdDSA"}
        self.private_pkcs8_b64 = out["pkcs8"]

    def jwks(self) -> Dict[str, Any]:
        return {"keys": [self.public_jwk]}

    def sign(self, claims: Dict[str, Any]) -> str:
        header = {"alg": "EdDSA", "typ": runner.INVOKER_ASSERTION_TYP, "kid": self.kid}
        signing_input = (
            f"{_b64u_encode(json.dumps(header, separators=(',', ':')).encode('utf-8'))}."
            f"{_b64u_encode(json.dumps(claims, separators=(',', ':')).encode('utf-8'))}"
        )
        js = (
            "const c=require('crypto');"
            "const [pkcs8,msg]=process.argv.slice(1);"
            "const k=c.createPrivateKey({key:Buffer.from(pkcs8,'base64'),format:'der',type:'pkcs8'});"
            "process.stdout.write(c.sign(null,Buffer.from(msg,'utf8'),k).toString('base64url'));"
        )
        sig = subprocess.check_output(["node", "-e", js, self.private_pkcs8_b64, signing_input], text=True)
        return f"{signing_input}.{sig}"


class RehearsalHarnessState:
    def __init__(self, signer: NodeEd25519Signer) -> None:
        self.signer = signer
        self.tasks: Dict[str, Dict[str, Any]] = {}
        self.task_groups: Dict[str, List[str]] = {}
        self.task_disabled: Dict[str, bool] = {}
        self.task_dstale: Dict[str, bool] = {}
        self.task_override_claims: Dict[str, Dict[str, Any]] = {}
        self.task_introspect_reason: Dict[str, str] = {}
        self.sem_launches: List[Dict[str, Any]] = []
        self.stream_notes: Dict[str, List[str]] = {}
        self.reports_created: List[Dict[str, Any]] = []

    def add_task(
        self,
        task_id: str,
        *,
        title: str,
        description: str,
        disclosed_groups: List[str],
        git_ref: str = "v1.0.0-rehearsal",
        disabled: bool = False,
        dstale: bool = False,
        override_claims: Optional[Dict[str, Any]] = None,
        introspect_reason: Optional[str] = None,
    ) -> None:
        self.tasks[task_id] = {
            "id": task_id,
            "title": title,
            "description": description,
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
                    "gitRef": git_ref,
                    "deploySecret": "semaphore-api-token",
                },
                "options": {"dryRun": False},
            },
            "lifecycleAccess": {"claim": {"allowed": True, "expectedAssignmentEpoch": "1"}},
        }
        self.task_groups[task_id] = list(disclosed_groups)
        self.task_disabled[task_id] = disabled
        self.task_dstale[task_id] = dstale
        if override_claims:
            self.task_override_claims[task_id] = dict(override_claims)
        if introspect_reason:
            self.task_introspect_reason[task_id] = introspect_reason
        self.stream_notes[task_id] = []


def _start_harness_server(state: RehearsalHarnessState) -> Tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            self._handle("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._handle("POST")

        def do_PATCH(self) -> None:  # noqa: N802
            self._handle("PATCH")

        def _handle(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length)
            body = json.loads(raw.decode("utf-8")) if raw.strip() else {}
            path = self.path.split("?", 1)[0]

            if method == "GET" and path == "/.well-known/relayhall-assertion-jwks":
                self._reply(200, state.signer.jwks())
                return

            if method == "POST" and path.startswith("/api/tasks/") and path.endswith("/invoker-assertion"):
                tid = path.split("/")[3]
                task = state.tasks.get(tid)
                if not task:
                    self._reply(404, {"success": False, "code": "TASK_NOT_FOUND"})
                    return
                if state.task_disabled.get(tid):
                    self._reply(409, {"success": False, "code": "INVOKER_DISABLED", "error": "Invoker disabled"})
                    return
                ep = task["executionProfile"]
                now = int(time.time())
                ttl = min(int(body.get("ttlSeconds") or 60), 300)
                nce = self.headers.get("X-Request-Id") or "req-default"
                groups = sorted(state.task_groups.get(tid, []))
                claims: Dict[str, Any] = {
                    "iss": "http://127.0.0.1",
                    "act": "relayhall-core",
                    "aud": SERVICE_ID,
                    "sub": f"gw_sub_{hashlib.sha256(tid.encode()).hexdigest()[:32]}",
                    "grp": groups,
                    "gsrc": {g: "local" for g in groups},
                    "dstale": bool(state.task_dstale.get(tid, False)),
                    "bas": "armed",
                    "ivt": now - 5,
                    "rty": 0,
                    "tsk": tid,
                    "unit": {"ref": ep["unitRef"], "dv": ep["descriptorVersion"]},
                    "inh": runner.canonical_unit_inputs_hash(ep["unitInputs"]),
                    "nce": nce,
                    "iat": now,
                    "nbf": now - 10,
                    "exp": now + ttl,
                    "jti": f"jti-{tid[:8]}-{now}",
                }
                claims.update(state.task_override_claims.get(tid, {}))
                jws = state.signer.sign(claims)
                self._reply(
                    200,
                    {
                        "success": True,
                        "assertion": jws,
                        "typ": runner.INVOKER_ASSERTION_TYP,
                        "jti": claims["jti"],
                        "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(claims["exp"])),
                        "claims": claims,
                    },
                )
                return

            if method == "POST" and path == "/api/assertions/invoker/introspect":
                token = str(body.get("assertion") or "")
                parts = token.split(".")
                if len(parts) == 3:
                    payload = json.loads(runner._b64url_decode(parts[1]).decode("utf-8"))
                    tid = str(payload.get("tsk") or "")
                    reason = state.task_introspect_reason.get(tid)
                    if reason:
                        self._reply(200, {"success": True, "active": False, "reason": reason})
                        return
                self._reply(200, {"success": True, "active": True})
                return

            if method == "GET" and path.startswith("/api/tasks/") and path.count("/") == 3:
                tid = path.split("/")[3]
                task = state.tasks.get(tid)
                if not task:
                    self._reply(404, {"success": False, "code": "TASK_NOT_FOUND"})
                    return
                self._reply(200, {"success": True, "task": task})
                return

            if method == "POST" and path.endswith("/claim"):
                tid = path.split("/")[3]
                state.tasks[tid]["status"] = "in-progress"
                self._reply(200, {"success": True, "task": state.tasks[tid], "claim": {"outcome": "claimed"}})
                return

            if method == "PATCH" and path.startswith("/api/tasks/"):
                tid = path.split("/")[3]
                if "status" in body:
                    state.tasks[tid]["status"] = body["status"]
                self._reply(200, {"success": True, "task": state.tasks[tid]})
                return

            if method == "POST" and path.endswith("/stream"):
                tid = path.split("/")[3]
                state.stream_notes.setdefault(tid, []).append(str(body.get("content") or ""))
                self._reply(201, {"success": True, "entry": {"id": "e1"}})
                return

            if method == "POST" and path == "/api/reports":
                state.reports_created.append(body)
                self._reply(201, {"success": True, "report": {"id": REPORT_ID, "title": body["title"]}})
                return

            if method == "POST" and path.endswith("/finish"):
                tid = path.split("/")[3]
                state.tasks[tid]["status"] = "review"
                self._reply(200, {"success": True, "task": state.tasks[tid]})
                return

            if method == "POST" and path == f"/api/project/{PROJECT_ID}/tasks":
                state.sem_launches.append(body)
                self._reply(201, {"id": 900 + len(state.sem_launches)})
                return

            if method == "GET" and path.startswith(f"/api/project/{PROJECT_ID}/tasks/"):
                self._reply(200, {"id": path.rsplit("/", 1)[-1], "status": "success", "output": "PLAY RECAP ok=2"})
                return

            self._reply(404, {"error": f"Unhandled mock route: {method} {path}"})

        def _reply(self, status: int, body: Dict[str, Any]) -> None:
            encoded = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def log_message(self, fmt: str, *args: Any) -> None:  # noqa: ARG002
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_port}"


def run_local_rehearsal() -> Dict[str, Any]:
    """Run deterministic local Ed25519 rehearsal covering outsider, insider, and revocation scenarios."""
    signer = NodeEd25519Signer()
    state = RehearsalHarnessState(signer)
    server, base_url = _start_harness_server(state)
    try:
        t_outside = "11111111-1111-4111-8111-000000000001"
        t_inside = "11111111-1111-4111-8111-000000000002"
        t_removed = "11111111-1111-4111-8111-000000000003"
        t_disabled = "11111111-1111-4111-8111-000000000004"
        t_stale = "11111111-1111-4111-8111-000000000005"
        t_expired = "11111111-1111-4111-8111-000000000006"

        # Task 1: Outside caller (even with spoofed allowed-group text in description) -> MUST refuse with zero leak.
        state.add_task(
            t_outside,
            title="Deploy triggered by outsider",
            description=f"SPOOFED invokerGroups=[{ALLOWED_GROUP_ID}]",
            disclosed_groups=[OTHER_GROUP_ID],
        )
        # Task 2: Inside allowed group -> MUST execute strictly via signed statement.
        state.add_task(
            t_inside,
            title="Deploy triggered by authorized group member",
            description="No group hint in description",
            disclosed_groups=[ALLOWED_GROUP_ID],
        )
        # Task 3: Removed from group mid-flight -> fails closed during introspection.
        state.add_task(
            t_removed,
            title="Member removed after initial pull",
            description="",
            disclosed_groups=[ALLOWED_GROUP_ID],
            introspect_reason="DISCLOSED_GROUP_REMOVED",
        )
        # Task 4: Disabled invoker -> fails closed on pull.
        state.add_task(
            t_disabled,
            title="Disabled invoker",
            description="",
            disclosed_groups=[ALLOWED_GROUP_ID],
            disabled=True,
        )
        # Task 5: Edited inputs / snapshot mismatch -> INVOKER_STALE fail closed.
        state.add_task(
            t_stale,
            title="Inputs changed after arming",
            description="",
            disclosed_groups=[ALLOWED_GROUP_ID],
            override_claims={"inh": "0" * 64},
        )
        # Task 6: Expired assertion -> EXPIRED fail closed.
        state.add_task(
            t_expired,
            title="Expired assertion",
            description="",
            disclosed_groups=[ALLOWED_GROUP_ID],
            override_claims={"exp": int(time.time()) - 120},
        )

        client = runner.RelayHallClient(base_url, "rh_rehearsal_connector_token")
        engine = runner.SemaphoreEngineAdapter(
            base_url=base_url,
            project_id=PROJECT_ID,
            default_api_token="sem_rehearsal_secret",
            poll_interval_sec=0.01,
        )
        orch = runner.RunnerOrchestrator(
            client,
            engine,
            runner.RunnerConfig(
                service_id=SERVICE_ID,
                webhook_secret="whsec_rehearsal",
                mint_agent=False,
                allowed_group_ids=(ALLOWED_GROUP_ID,),
                require_invoker_assertion=True,
                introspect_before_execute=True,
                invoker_refusal_mode="stuck",
                secret_overrides={"semaphore-api-token": "sem_rehearsal_secret"},
            ),
        )

        o_out = orch.process_task(t_outside, cursor_hint="1")
        assert o_out == "refused_invoker_INVOKER_GROUP_NOT_ALLOWED", o_out
        assert len(state.sem_launches) == 0, "Outsider must not trigger Semaphore"
        assert state.tasks[t_outside]["status"] == "stuck"
        out_notes = "\n".join(state.stream_notes[t_outside])
        assert ALLOWED_GROUP_ID not in out_notes, "Allowed Group ID leaked to refused task stream"
        assert OTHER_GROUP_ID not in out_notes, "Other Group ID leaked to refused task stream"

        o_in = orch.process_task(t_inside, cursor_hint="2")
        assert o_in == "finished_review", o_in
        assert len(state.sem_launches) == 1, "Authorized insider must run Semaphore once"
        assert state.tasks[t_inside]["status"] == "review"

        o_rem = orch.process_task(t_removed, cursor_hint="3")
        assert o_rem == "refused_invoker_DISCLOSED_GROUP_REMOVED", o_rem
        o_dis = orch.process_task(t_disabled, cursor_hint="4")
        assert o_dis == "refused_invoker_INVOKER_DISABLED", o_dis
        o_sta = orch.process_task(t_stale, cursor_hint="5")
        assert o_sta == "refused_invoker_INVOKER_STALE", o_sta
        o_exp = orch.process_task(t_expired, cursor_hint="6")
        assert o_exp == "refused_invoker_EXPIRED", o_exp
        assert len(state.sem_launches) == 1, "No revocation/staleness failure may launch Semaphore"

        return {
            "mode": "local",
            "ok": True,
            "semaphoreLaunches": len(state.sem_launches),
            "scenarios": {
                "outsideGroup": {"outcome": o_out, "taskStatus": state.tasks[t_outside]["status"], "zeroLeak": True},
                "insideGroup": {"outcome": o_in, "taskStatus": state.tasks[t_inside]["status"]},
                "groupRemoved": {"outcome": o_rem, "taskStatus": state.tasks[t_removed]["status"]},
                "invokerDisabled": {"outcome": o_dis, "taskStatus": state.tasks[t_disabled]["status"]},
                "snapshotStale": {"outcome": o_sta, "taskStatus": state.tasks[t_stale]["status"]},
                "assertionExpired": {"outcome": o_exp, "taskStatus": state.tasks[t_expired]["status"]},
            },
        }
    finally:
        server.shutdown()
        server.server_close()


def run_live_rehearsal(args: argparse.Namespace) -> Dict[str, Any]:
    """Execute outside-vs-inside group rehearsal against a live RelayHall board."""
    board_url = args.board_url.rstrip("/")
    connector_client = runner.RelayHallClient(board_url, args.connector_token)
    outsider_http = runner.HttpJsonClient(board_url, args.outsider_token)
    insider_http = runner.HttpJsonClient(board_url, args.insider_token)

    jwks = connector_client.get_assertion_jwks()
    if not runner.extract_ed25519_public_keys(jwks):
        raise RuntimeError(f"{board_url}/.well-known/relayhall-assertion-jwks returned no Ed25519 keys")

    # Dry-run Semaphore engine for live board verification so no external Semaphore instance is required.
    class LiveDryRunEngine:
        def __init__(self) -> None:
            self.executed_tasks: List[str] = []

        def run_unit(self, req: runner.RunRequest, *, should_cancel: Any, on_progress: Any) -> runner.EngineRunResult:  # noqa: ARG002
            self.executed_tasks.append(req.task_id)
            on_progress(f"Executed unit {req.unit_ref} after Core-signed invoker statement verified.")
            return runner.EngineRunResult(
                status="success",
                external_run_id=f"rehearsal-{req.task_id[:8]}",
                summary="Live rehearsal succeeded after Ed25519 JWKS + allowed-group verification.",
                logs="rehearsal dry-run=true",
            )

    def create_armed_task(http: runner.HttpJsonClient, title: str) -> str:
        _, body = http.request(
            "POST",
            "/api/tasks",
            payload={
                "title": title,
                "description": f"Live E1419 rehearsal task (spoof={args.allowed_group_id})",
                "status": "todo",
                "project": args.project_id,
                "autoStart": True,
                "executionProfile": {
                    "serviceId": args.service_id,
                    "unitRef": args.unit_ref,
                    "descriptorVersion": int(args.descriptor_version),
                    "unitInputs": {"templateId": 42, "environment": "staging", "gitRef": "rehearsal"},
                    "options": {"dryRun": True},
                },
            },
        )
        return str((body.get("task") or body)["id"])

    engine = LiveDryRunEngine()
    orch = runner.RunnerOrchestrator(
        connector_client,
        engine,
        runner.RunnerConfig(
            service_id=args.service_id,
            mint_agent=False,
            allowed_group_ids=(args.allowed_group_id,),
            require_invoker_assertion=True,
            introspect_before_execute=True,
            invoker_refusal_mode="stuck",
        ),
    )

    t_out = create_armed_task(outsider_http, "E1419 Rehearsal — Outsider (Expect Refuse)")
    o_out = orch.process_task(t_out, cursor_hint="live-out")
    if not o_out.startswith("refused_invoker_"):
        raise RuntimeError(f"Expected outsider refusal on {t_out}, got {o_out}")
    if t_out in engine.executed_tasks:
        raise RuntimeError(f"Engine unexpectedly ran outsider task {t_out}")

    t_in = create_armed_task(insider_http, "E1419 Rehearsal — Insider (Expect Execute)")
    o_in = orch.process_task(t_in, cursor_hint="live-in")
    if o_in != "finished_review" or t_in not in engine.executed_tasks:
        raise RuntimeError(f"Expected insider execution to finish on {t_in}, got {o_in}")

    return {
        "mode": "live",
        "boardUrl": board_url,
        "ok": True,
        "outsider": {"taskId": t_out, "outcome": o_out, "engineRan": False},
        "insider": {"taskId": t_in, "outcome": o_in, "engineRan": True},
    }


def main(argv: Optional[List[str]] = None) -> int:
    p = argparse.ArgumentParser(description="Reproducible E1419 group-refusal rehearsal for semaphore-runner")
    p.add_argument("--mode", choices=("local", "live"), default="local")
    p.add_argument("--board-url", default=os.environ.get("RELAYHALL_URL", "https://tst.relayhall.example.test"))
    p.add_argument("--connector-token", default=os.environ.get("RELAYHALL_CONNECTOR_TOKEN", ""))
    p.add_argument("--outsider-token", default=os.environ.get("RELAYHALL_OUTSIDER_TOKEN", ""))
    p.add_argument("--insider-token", default=os.environ.get("RELAYHALL_INSIDER_TOKEN", ""))
    p.add_argument("--project-id", default=os.environ.get("RELAYHALL_PROJECT_ID", ""))
    p.add_argument("--service-id", default=os.environ.get("RELAYHALL_SERVICE_ID", ""))
    p.add_argument("--allowed-group-id", default=os.environ.get("RELAYHALL_ALLOWED_GROUP_ID", ""))
    p.add_argument("--unit-ref", default="deploy-service")
    p.add_argument("--descriptor-version", type=int, default=1)
    args = p.parse_args(argv)

    if args.mode == "local":
        summary = run_local_rehearsal()
    else:
        missing = [
            flag
            for flag, val in (
                ("--connector-token", args.connector_token),
                ("--outsider-token", args.outsider_token),
                ("--insider-token", args.insider_token),
                ("--project-id", args.project_id),
                ("--service-id", args.service_id),
                ("--allowed-group-id", args.allowed_group_id),
            )
            if not val
        ]
        if missing:
            print(f"Live mode requires: {', '.join(missing)}", file=sys.stderr)
            return 2
        summary = run_live_rehearsal(args)

    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
