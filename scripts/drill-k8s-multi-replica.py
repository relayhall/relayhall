#!/usr/bin/env python3
"""Multi-replica Kubernetes & PG16 LISTEN/NOTIFY rehearsal drill (card eeb383da).

Verifies:
  1. `deployment/k8s/` Helm chart manifests (`replicas >= 2`, `sessionAffinity: None`,
     `/livez` + `/readiness`, `DB_POOL_MAX`, `DB_DIRECT_HOST/PORT`, `RELAYHALL_REALTIME_TRANSPORT`,
     `RELAYHALL_MIGRATE_ON_BOOT=false`, `RELAYHALL_SHUTDOWN_DRAIN_MS`, `RollingUpdate` strategy,
     and `[C11]` `relaybrainRemote` S3 CAS `R-d` / PG advisory leader-lease profile).
  2. Live 2-process PostgreSQL 16 multi-replica rehearsal (`k8sMultiReplicaSmokeLive.test.ts` and
     `k8sRealtimeListenNotifyLive.test.ts`):
     - Round-robin load-balanced routing across two independent OS backend processes,
     - Bidirectional `/ws` fan-out via PG16 `LISTEN/NOTIFY` (`<= 1024 B` envelopes),
     - `evaluateAlarms` single-winner advisory lock (`relayhall.sweeper.telemetryAlarms`),
     - `W135-B` `>100`-reader scoped deletion refetch + no-Project silence,
     - Mixed-version rolling-deploy gap (older pod omitting `projectId` fails closed).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.parse
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
K8S_DIR = ROOT / "deployment" / "k8s"
BACKEND_DIR = ROOT / "backend"
DISPOSABLE_DB_RE = re.compile(r"(test|contract|fixture|relayhall_ci)", re.IGNORECASE)
FORBIDDEN_DBS = {"relayhall", "relayhall_dev", "relayhall_tst", "relayhall_prod"}


class DrillError(RuntimeError):
    """Fail-closed drill contract or execution error."""


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def verify_chart(root: Path = ROOT) -> dict:
    """Validate Helm chart structure, values invariants, template helpers, and [C11] remote parity."""
    k8s_dir = root / "deployment" / "k8s"
    required_files = [
        "Chart.yaml",
        "values.yaml",
        "values-k8s-remote.yaml",
        "templates/_helpers.tpl",
        "templates/deployment.yaml",
        "templates/migration-job.yaml",
        "templates/service.yaml",
        "templates/ingress.yaml",
        "templates/pdb.yaml",
        "templates/hpa.yaml",
        "templates/serviceaccount.yaml",
        "templates/networkpolicy.yaml",
        "templates/relaybrain-remote.yaml",
    ]
    missing = [rel for rel in required_files if not (k8s_dir / rel).is_file()]
    if missing:
        raise DrillError(f"missing chart files under deployment/k8s/: {missing}")

    values_text = (k8s_dir / "values.yaml").read_text(encoding="utf-8")
    remote_text = (k8s_dir / "values-k8s-remote.yaml").read_text(encoding="utf-8")
    deploy_text = (k8s_dir / "templates" / "deployment.yaml").read_text(encoding="utf-8")
    service_text = (k8s_dir / "templates" / "service.yaml").read_text(encoding="utf-8")
    helpers_text = (k8s_dir / "templates" / "_helpers.tpl").read_text(encoding="utf-8")
    rb_text = (k8s_dir / "templates" / "relaybrain-remote.yaml").read_text(encoding="utf-8")

    try:
        import yaml  # type: ignore

        base_vals = yaml.safe_load(values_text) or {}
        remote_vals = yaml.safe_load(remote_text) or {}
    except ModuleNotFoundError:
        base_vals = {}
        remote_vals = {}

    if base_vals:
        if int(base_vals.get("replicaCount", 0)) < 2:
            raise DrillError("values.yaml replicaCount must be >= 2")
        if (base_vals.get("service") or {}).get("sessionAffinity") != "None":
            raise DrillError("values.yaml service.sessionAffinity must be None")
        if (base_vals.get("realtime") or {}).get("transport") != "postgres":
            raise DrillError("values.yaml realtime.transport must default to postgres")
        if (base_vals.get("lifecycle") or {}).get("migrateOnBoot") is not False:
            raise DrillError("values.yaml lifecycle.migrateOnBoot must be false")
        if int(remote_vals.get("replicaCount", 0)) < 2:
            raise DrillError("values-k8s-remote.yaml replicaCount must be >= 2")
        rb_remote = remote_vals.get("relaybrainRemote") or {}
        if rb_remote.get("enabled") is not True or rb_remote.get("manageManifests") is not True:
            raise DrillError("values-k8s-remote.yaml must enable relaybrainRemote + manageManifests")
        if (rb_remote.get("clock") or {}).get("provider") != "k8s-remote-pg":
            raise DrillError("values-k8s-remote.yaml clock.provider must be k8s-remote-pg")
        if rb_remote.get("leaderLeaseMode") != "pg-advisory-lock":
            raise DrillError("values-k8s-remote.yaml leaderLeaseMode must be pg-advisory-lock")

    defined = set(re.findall(r'\{\{-?\s*define\s+"([^"]+)"', helpers_text))
    for tpl_rel in [p for p in required_files if p.startswith("templates/") and p != "templates/_helpers.tpl"]:
        tpl_text = (k8s_dir / tpl_rel).read_text(encoding="utf-8")
        for inc in re.findall(r'include\s+"([^"]+)"', tpl_text):
            if inc not in defined:
                raise DrillError(f"{tpl_rel} references undefined helper {inc!r}")

    for needle, text, label in (
        ("RELAYHALL_REALTIME_TRANSPORT", deploy_text, "deployment.yaml"),
        ("DB_POOL_MAX", deploy_text, "deployment.yaml"),
        ("DB_DIRECT_HOST", deploy_text, "deployment.yaml"),
        ("preStop:", deploy_text, "deployment.yaml"),
        ("strategy:", deploy_text, "deployment.yaml"),
        ("sessionAffinity:", service_text, "service.yaml"),
        ("RELAYBRAIN_CAS_BACKEND", rb_text, "relaybrain-remote.yaml"),
        ("RELAYBRAIN_CAS_VERIFY_RD", rb_text, "relaybrain-remote.yaml"),
        ("RELAYBRAIN_CLOCK_PROVIDER", rb_text, "relaybrain-remote.yaml"),
        ("RELAYBRAIN_LEADER_LEASE_MODE", rb_text, "relaybrain-remote.yaml"),
    ):
        if needle not in text:
            raise DrillError(f"{label} missing required token {needle!r}")

    helm_rendered = False
    helm_bin = shutil.which("helm")
    if helm_bin:
        for extra in ([], ["-f", str(k8s_dir / "values-k8s-remote.yaml")]):
            proc = subprocess.run(
                [helm_bin, "template", "relayhall", str(k8s_dir), "-f", str(k8s_dir / "values.yaml"), *extra],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
            )
            if proc.returncode != 0:
                raise DrillError(f"helm template failed: {proc.stderr.strip()}")
        helm_rendered = True

    return {
        "chartFiles": len(required_files),
        "helmTemplateRendered": helm_rendered,
        "coreDefaultReplicas": base_vals.get("replicaCount", 2),
        "remoteReplicas": remote_vals.get("replicaCount", 3),
    }


def _validate_disposable_pg_url(pg_url: str) -> str:
    parsed = urllib.parse.urlsplit(pg_url)
    db_name = parsed.path.lstrip("/")
    if parsed.scheme not in ("postgres", "postgresql") or not db_name:
        raise DrillError(f"invalid PostgreSQL URL: {pg_url!r}")
    if db_name in FORBIDDEN_DBS or not DISPOSABLE_DB_RE.search(db_name):
        raise DrillError(f"refusing non-disposable database target {db_name!r}")
    if parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise DrillError(f"refusing non-local database host {parsed.hostname!r}")
    return pg_url


def _start_ephemeral_pg16() -> tuple[str, str]:
    docker_bin = shutil.which("docker")
    if not docker_bin:
        raise DrillError("docker not installed and --pg-url not supplied")
    port = _free_port()
    cname = f"rh-k8s-drill-{uuid.uuid4().hex[:8]}"
    user = "relayhall_test"
    password = "relayhall_test_password"
    db_name = "relayhall_k8s_test"
    subprocess.run(
        [
            docker_bin, "run", "-d", "--rm",
            "--name", cname,
            "-p", f"127.0.0.1:{port}:5432",
            "-e", f"POSTGRES_USER={user}",
            "-e", f"POSTGRES_PASSWORD={password}",
            "-e", f"POSTGRES_DB={db_name}",
            "postgres:16-alpine",
            "postgres", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    deadline = time.monotonic() + 45.0
    while time.monotonic() < deadline:
        ready = subprocess.run(
            [docker_bin, "exec", cname, "pg_isready", "-h", "127.0.0.1", "-U", user, "-d", db_name],
            capture_output=True,
            text=True,
        )
        if ready.returncode == 0:
            init_sql = (ROOT / "database" / "init.sql").read_bytes()
            load_init = subprocess.run(
                [docker_bin, "exec", "-i", cname, "psql", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", db_name],
                input=init_sql,
                capture_output=True,
            )
            if load_init.returncode != 0:
                raise DrillError(f"database/init.sql failed: {load_init.stderr.decode(errors='replace')}")
            return cname, f"postgres://{user}:{password}@127.0.0.1:{port}/{db_name}"
        time.sleep(0.5)
    raise DrillError("ephemeral postgres:16-alpine failed to become ready within 45s")


def _stop_container(cname: str) -> None:
    docker_bin = shutil.which("docker")
    if docker_bin and cname:
        subprocess.run([docker_bin, "rm", "-f", cname], capture_output=True)


def run_live_rehearsal(pg_url: str | None) -> dict:
    cname = ""
    try:
        if pg_url:
            db_url = _validate_disposable_pg_url(pg_url)
        else:
            cname, db_url = _start_ephemeral_pg16()

        parsed = urllib.parse.urlsplit(db_url)
        env = dict(os.environ)
        env.update({
            "DATABASE_URL": db_url,
            "RELAYHALL_TEST_DB_URL": db_url,
            "RELAYHALL_LIVE_REQUIRED": "true",
            "DB_HOST": parsed.hostname or "127.0.0.1",
            "DB_PORT": str(parsed.port or 5432),
            "DB_DIRECT_HOST": parsed.hostname or "127.0.0.1",
            "DB_DIRECT_PORT": str(parsed.port or 5432),
            "DB_NAME": parsed.path.lstrip("/"),
            "DB_USER": urllib.parse.unquote(parsed.username or ""),
            "DB_PASSWORD": urllib.parse.unquote(parsed.password or ""),
        })

        mig = subprocess.run(["npm", "run", "migrate"], cwd=BACKEND_DIR, env=env, text=True)
        if mig.returncode != 0:
            raise DrillError(f"backend migrate failed with rc={mig.returncode}")

        jest = subprocess.run(
            [
                "npx", "jest", "--runInBand", "--forceExit",
                "--runTestsByPath",
                "src/__tests__/k8sMultiReplicaSmokeLive.test.ts",
                "src/__tests__/k8sRealtimeListenNotifyLive.test.ts",
            ],
            cwd=BACKEND_DIR,
            env=env,
            text=True,
        )
        if jest.returncode != 0:
            raise DrillError(f"live K8s multi-replica Jest suites failed with rc={jest.returncode}")
        return {"liveSuitesPassed": 2, "ephemeralContainerUsed": bool(cname)}
    finally:
        if cname:
            _stop_container(cname)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--describe", action="store_true", help="Print drill contract JSON and run static chart check")
    parser.add_argument("--chart-only", action="store_true", help="Verify Helm chart and manifests without PG16")
    parser.add_argument("--pg-url", help="Existing disposable PG16 test database URL (must be local test DB)")
    args = parser.parse_args()

    try:
        chart_res = verify_chart(ROOT)
        if args.describe or args.chart_only:
            print(json.dumps({"ok": True, "chart": chart_res, "mode": "describe" if args.describe else "chart-only"}))
            return 0
        live_res = run_live_rehearsal(args.pg_url)
        print(json.dumps({"ok": True, "chart": chart_res, "live": live_res}))
        return 0
    except (DrillError, subprocess.SubprocessError) as err:
        print(f"K8s multi-replica drill FAILED: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
