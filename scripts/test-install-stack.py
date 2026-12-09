#!/usr/bin/env python3
"""Integration tests for install-stack.sh and setup.sh E1124/E1126 contracts."""
import json
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent

# relaybrain-clockd.service runs with PrivateTmp=yes, so install-stack.sh refuses
# estates and venvs under /tmp or /var/tmp (E1126): the test tree lives elsewhere.
PRIVATE_TMP_ROOTS = ("/tmp/", "/var/tmp/")


def non_private_tmp_base() -> str:
    for cand in (os.environ.get("RH_INSTALL_STACK_TEST_DIR"), os.environ.get("XDG_CACHE_HOME"),
                 str(Path.home() / ".cache")):
        if not cand:
            continue
        resolved = os.path.realpath(cand) + "/"
        if resolved.startswith(PRIVATE_TMP_ROOTS):
            continue
        try:
            Path(cand).mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        if os.access(cand, os.W_OK):
            return cand
    raise SystemExit("test-install-stack: no writable directory outside /tmp and /var/tmp (set RH_INSTALL_STACK_TEST_DIR)")


def write_exec(path: Path, body: str) -> None:
    path.write_text(body, encoding="utf-8", newline="\n")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


DOCKER_MOCK = r"""#!/usr/bin/env bash
set -eu
echo "$*" >> "__DC_LOG__"
if [ "${1:-}" = "info" ]; then echo '["name=seccomp"]'; exit 0; fi
if [ "${1:-}" = "inspect" ]; then echo "sha256:mock-backend-image"; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "config" ]; then
  if [ "${3:-}" = "--format" ]; then
if [ -n "${MOCK_COMPOSE_JSON_FILE:-}" ]; then cat "$MOCK_COMPOSE_JSON_FILE"; exit 0; fi
if [ -f docker-compose.knowledge-exporter.yml ]; then
cat <<'CFGJSON_WITH'
{"services": {"relayhall-backend": {"environment": {"RELAYHALL_KNOWLEDGE_ASSERTION_KEYS": "{}", "RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS": "{\"knowledge-source/relaybrain\": {\"bearer\": \"ok\"}}", "RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG": "/etc/relayhall/knowledge-exporter/__SERVICE_ID__/config.json"}, "volumes": [{"Target": "/var/lib/relayhall/knowledge-lifecycle"}]}}}
CFGJSON_WITH
else
cat <<'CFGJSON_WITHOUT'
{"services": {"relayhall-backend": {"environment": {"RELAYHALL_KNOWLEDGE_ASSERTION_KEYS": "{}"}}}}
CFGJSON_WITHOUT
fi
  fi
  exit 0
fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "up" ]; then exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "ps" ]; then echo "fake-cid"; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "exec" ]; then
  case "$*" in
    *"cat /proc/1/status"*)
      # `docker compose exec -T` forwards stdin: drain it as the real CLI does (E1126 #479).
      cat >/dev/null || true
      printf 'Uid:\t1000\t1000\nGid:\t1000\t1000\n'; exit 0 ;;
    *"node -e"*) cat >/dev/null || true; echo "cred=1 lc=1"; exit 0 ;;
    *psql*)
      cat >/dev/null
      echo "${MOCK_DB_ROW:-}"
      exit 0 ;;
  esac
fi
exit 0
"""

RELAYBRAIN_MOCK = r"""#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "install" ] && [ "${2:-}" = "--help" ]; then
  echo "subcommands: check init soak-clock register apply-return soak-lifecycle verify embedder digester"
  exit 0
fi
echo "$*" >> "__RB_LOG__"
sub=${2:-}
shift 2
est=""
accept_bounds=0
weight_free=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --estate) est=$2; shift 2 ;;
    --accept-measured-bounds) accept_bounds=1; shift ;;
    --weight-free) weight_free=1; shift ;;
    *) shift ;;
  esac
done
mkdir -p "$est/config"
# Each step rewrites install-state.json; a chosen digester survives (as installer.save_state keeps it).
ws() {
  python3 - "$est/install-state.json" "$1" <<'PYSTATE'
import json, sys
path, new = sys.argv[1], json.loads(sys.argv[2])
try:
    with open(path, "r", encoding="utf-8") as fh:
        old = json.load(fh)
except (OSError, ValueError):
    old = {}
if isinstance(old, dict) and old.get("digester") and "digester" not in new:
    new["digester"] = old["digester"]
with open(path, "w", encoding="utf-8") as fh:
    json.dump(new, fh)
PYSTATE
}
digester_on() {
  python3 - "$est/install-state.json" <<'PYD'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        raise SystemExit(0 if json.load(fh).get("digester") else 1)
except (OSError, ValueError):
    raise SystemExit(1)
PYD
}
case "$sub" in
  init)
    ws '{"schema_version":1,"step":"initialized"}' ;;
  soak-clock)
    [ "$accept_bounds" = 1 ] || exit 91
    ws '{"schema_version":1,"step":"clock-accepted"}' ;;
  digester)
    [ "$weight_free" = 1 ] || exit 93
    python3 - "$est/install-state.json" <<'PYDIG'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    state = json.load(fh)
state["digester"] = {"mode": "weight-free", "ocr": True}
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(state, fh)
PYDIG
    printf '%s\n' '{"documents":{"enabled":true}}' > "$est/config/api.json" ;;
  register)
    ws '{"schema_version":1,"step":"registered","certificate_sha256":"__FP__","allowed_networks":["100.64.10.0/24"]}'
    if digester_on; then
      write_block=',"write":{"protocol_version":1,"kinds":["note","document"],"door_revision":2}'
    else
      write_block=',"write":{"protocol_version":1,"kinds":["note"],"door_revision":2}'
    fi
    printf '%s\n' "{\"schema\":\"rh.knowledge-source.registration/2\",\"name\":\"RelayBrain\",\"slug\":\"relaybrain\",\"description\":\"RelayBrain Solo-Compose store\",\"endpoint\":\"https://relaybrain-gateway:8443/knowledge/search\",\"getEndpoint\":\"https://relaybrain-gateway:8443/knowledge/get\",\"writeEndpoint\":\"https://relaybrain-gateway:8443/knowledge/write\",\"descriptor\":{\"options\":[],\"knowledgeSource\":{\"protocol_version\":2${write_block}}},\"certificateSha256\":\"__FP__\",\"certificatePem\":\"-----BEGIN CERTIFICATE-----\\nTEST\\n-----END CERTIFICATE-----\\n\"}"
    ;;
  apply-return)
    ws '{"schema_version":1,"step":"returned","certificate_sha256":"__FP__"}' ;;
  soak-lifecycle)
    [ "$accept_bounds" = 1 ] || exit 92
    ws '{"schema_version":1,"step":"lifecycle-accepted","certificate_sha256":"__FP__"}' ;;
  verify)
    ws '{"schema_version":1,"step":"ready","certificate_sha256":"__FP__"}' ;;
  embedder)
    : ;;
esac
exit 0
"""


def run(cmd, cwd, env, stdin=None):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, input=stdin)


def check_docs() -> None:
    """E1126 doc friction: backend health is /health, frontend /api/health; --with-digester and /tmp notes."""
    agents = (REPO / "INSTALL-FOR-AGENTS.md").read_text(encoding="utf-8")
    llms = (REPO / "llms.txt").read_text(encoding="utf-8")
    stack = (REPO / "install-stack.sh").read_text(encoding="utf-8")
    for name, text in (("INSTALL-FOR-AGENTS.md", agents), ("llms.txt", llms), ("install-stack.sh", stack)):
        assert "127.0.0.1:3001/api/health" not in text, name
        assert "${backend_port}/api/health" not in text, name
        assert "scripts/install-stack.sh" not in text, name
        assert "--with-digester" in text, name
        assert "PrivateTmp=yes" in text, name
    for name, text in (("INSTALL-FOR-AGENTS.md", agents), ("llms.txt", llms)):
        assert "curl -fsS http://127.0.0.1:3001/health" in text, name
        assert "./install-stack.sh" in text, name
    assert "http://localhost:8082/api/health" in agents
    assert "Enabling document upload after registration" in agents
    assert "write.document" in agents and "write.document" in llms


def main() -> None:
    check_docs()
    with tempfile.TemporaryDirectory(prefix="rh-install-stack-test-", dir=non_private_tmp_base()) as td:
        root = Path(td) / "stack"
        root.mkdir()
        for fname in (
            "install-stack.sh",
            "setup.sh",
            ".env.example",
            "docker-compose.yml",
            "relayhall.config.example.json",
            "relayhall.plugins.json",
        ):
            shutil.copy2(REPO / fname, root / fname)
        (root / "scripts").mkdir()
        shutil.copy2(REPO / "scripts" / "lifecycle-state-digest.py", root / "scripts" / "lifecycle-state-digest.py")
        shutil.copy2(root / "relayhall.config.example.json", root / "relayhall.config.json")

        mock_bin = Path(td) / "bin"
        mock_bin.mkdir()
        estate = Path(td) / "estate"
        rb_log = Path(td) / "rb.log"
        dc_log = Path(td) / "dc.log"
        curl_log = Path(td) / "curl.log"
        for log in (rb_log, dc_log, curl_log):
            log.write_text("", encoding="utf-8")

        service_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        fp = "0123456789abcdef" * 4

        write_exec(mock_bin / "id", "#!/usr/bin/env sh\nif [ \"$1\" = \"-u\" ]; then echo 0; else exec /usr/bin/id \"$@\"; fi\n")
        write_exec(mock_bin / "chown", "#!/usr/bin/env sh\nexit 0\n")
        write_exec(mock_bin / "timedatectl", "#!/usr/bin/env sh\necho yes\n")
        write_exec(mock_bin / "curl", f"#!/usr/bin/env sh\necho \"$*\" >> \"{curl_log}\"\nexit 0\n")
        write_exec(mock_bin / "docker", DOCKER_MOCK.replace("__DC_LOG__", str(dc_log)).replace("__SERVICE_ID__", service_id))
        write_exec(mock_bin / "relaybrain", RELAYBRAIN_MOCK.replace("__RB_LOG__", str(rb_log)).replace("__FP__", fp))

        env = dict(os.environ, PATH=f"{mock_bin}:{os.environ['PATH']}")

        # 0. E1126: estate / venv under /tmp or /var/tmp refused before anything runs (PrivateTmp=yes).
        for bad in (
            ["--estate", "/tmp/rb-estate"],
            ["--estate=/var/tmp/rb-estate"],
            ["--estate", str(estate), "--init-arg", "--venv=/tmp/rb-venv"],
            ["--estate", str(estate), "--init-arg", "--venv", "--init-arg", "/var/tmp/rb-venv"],
        ):
            res_tmp = run(["./install-stack.sh", *bad, "--non-interactive"], root, env)
            assert res_tmp.returncode == 1, (bad, res_tmp.stdout, res_tmp.stderr)
            assert "PrivateTmp=yes" in res_tmp.stderr and "status=203/EXEC" in res_tmp.stderr, res_tmp.stderr
            assert "Refusing --estate" in res_tmp.stderr or "Refusing --venv" in res_tmp.stderr, res_tmp.stderr
        assert rb_log.read_text(encoding="utf-8") == "" and dc_log.read_text(encoding="utf-8") == ""
        res_ro = run(["./install-stack.sh", "--estate", str(estate), "--with-digester", "--read-only"], root, env)
        assert res_ro.returncode == 1 and "--with-digester" in res_ro.stderr, res_ro.stderr
        res_help = run(["./install-stack.sh", "--help"], root, env)
        assert res_help.returncode == 0 and "--with-digester" in res_help.stdout

        # 1. Refuses .env.example placeholder secrets
        shutil.copy2(root / ".env.example", root / ".env")
        (root / "relayhall.keys.env").write_text(
            'RELAYHALL_KNOWLEDGE_ASSERTION_KEYS={"k":"v"}\nRELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY=k\n',
            encoding="utf-8",
        )
        res_ph = run(["./install-stack.sh", "--estate", str(estate), "--non-interactive"], root, env)
        assert res_ph.returncode == 1
        assert "Refusing placeholder POSTGRES_PASSWORD" in res_ph.stderr
        assert "Refusing placeholder JWT_SECRET" in res_ph.stderr
        assert "Refusing placeholder DASHBOARD_PASSWORD_HASH" in res_ph.stderr

        # Replace placeholders with non-placeholder values
        (root / ".env").write_text(
            "POSTGRES_DB=relayhall\n"
            "POSTGRES_USER=relayhall\n"
            "POSTGRES_PASSWORD=real-random-db-pass-123\n"
            "JWT_SECRET=real-random-jwt-secret-hex\n"
            "DASHBOARD_PASSWORD_HASH=$2b$10$RealHashValueHere0123456789012345678901234567890123\n"
            "CORS_ORIGIN=https://board.example.test\n",
            encoding="utf-8",
        )

        # 1b. --read-only still reaches `relaybrain install init --read-only` (dry run on a fresh estate).
        estate_ro = Path(td) / "estate-ro"
        res_dry = run(["./install-stack.sh", "--estate", str(estate_ro), "--non-interactive", "--read-only", "--dry-run"], root, env)
        assert res_dry.returncode == 0, f"stdout={res_dry.stdout}\nstderr={res_dry.stderr}"
        assert "[DRY-RUN] Next driven step: relaybrain install init" in res_dry.stdout and "--read-only" in res_dry.stdout, res_dry.stdout
        assert rb_log.read_text(encoding="utf-8") == "", "dry run must not call relaybrain"

        # 2. First pass with --accept-measured-bounds --with-digester runs init + soak-clock + digester --weight-free
        #    BEFORE register (E1126: write.document pinned at registration), then stops cleanly exit 2 with BOTH links.
        res_gate = run(
            [
                "./install-stack.sh",
                "--estate", str(estate),
                "--non-interactive",
                "--accept-measured-bounds",
                "--with-digester",
            ],
            root, env,
        )
        assert res_gate.returncode == 2, f"stdout={res_gate.stdout}\nstderr={res_gate.stderr}"
        rb_calls = rb_log.read_text(encoding="utf-8").splitlines()
        assert any("install init" in c for c in rb_calls), rb_calls
        assert any("install soak-clock" in c and "--accept-measured-bounds" in c for c in rb_calls), rb_calls
        digester_idx = [i for i, c in enumerate(rb_calls) if "install digester" in c and "--weight-free" in c]
        register_idx = [i for i, c in enumerate(rb_calls) if "install register" in c]
        clock_idx = [i for i, c in enumerate(rb_calls) if "install soak-clock" in c]
        assert len(digester_idx) == 1 and len(register_idx) == 1, rb_calls
        assert clock_idx[0] < digester_idx[0] < register_idx[0], rb_calls
        assert "[STEP 1c/6]" in res_gate.stdout, res_gate.stdout
        bundle = json.loads((estate / "relaybrain-registration.json").read_text(encoding="utf-8"))
        assert bundle["descriptor"]["knowledgeSource"]["write"]["kinds"] == ["note", "document"], bundle
        assert json.loads((estate / "config" / "api.json").read_text(encoding="utf-8"))["documents"]["enabled"] is True
        assert "https://board.example.test/dashboard/" in res_gate.stdout
        assert "https://board.example.test/dashboard/admin/services?connector=relaybrain" in res_gate.stdout
        assert "Warning: Account sign-in and first-administrator setup require HTTPS or localhost" not in res_gate.stdout
        assert "compose up -d --build --wait" in dc_log.read_text(encoding="utf-8")

        # 2b. c052915b parity: plain HTTP on non-localhost --public-origin warns visibly, localhost stays quiet.
        res_http_lan = run(
            [
                "./install-stack.sh",
                "--estate", str(estate),
                "--non-interactive",
                "--accept-measured-bounds",
                "--skip-build",
                "--public-origin", "http://192.0.2.10:8082",
            ],
            root, env,
        )
        assert res_http_lan.returncode == 2, f"stdout={res_http_lan.stdout}\nstderr={res_http_lan.stderr}"
        assert "Warning: Account sign-in and first-administrator setup require HTTPS or localhost" in res_http_lan.stdout
        res_http_local = run(
            [
                "./install-stack.sh",
                "--estate", str(estate),
                "--non-interactive",
                "--accept-measured-bounds",
                "--skip-build",
                "--public-origin", "http://localhost:8082",
            ],
            root, env,
        )
        assert res_http_local.returncode == 2, f"stdout={res_http_local.stdout}\nstderr={res_http_local.stderr}"
        assert "Warning: Account sign-in and first-administrator setup require HTTPS or localhost" not in res_http_local.stdout

        # 3. Simulate Core registration & exporter & return-bundle complete, resume with --keyword-only -> runs soak-lifecycle --accept-measured-bounds + verify + embedder --keyword-only -> exit 0!
        exp_tmp = Path(td) / "exporter" / service_id
        exp_tmp.mkdir(parents=True)
        (exp_tmp / "config.json").write_text("{}", encoding="utf-8")
        (exp_tmp / "lifecycle-key.pem").write_text("key", encoding="utf-8")
        (root / "docker-compose.knowledge-exporter.yml").write_text("services: {}\n", encoding="utf-8")
        with (root / ".env").open("a", encoding="utf-8") as fh:
            fh.write("COMPOSE_FILE=docker-compose.yml:docker-compose.knowledge-exporter.yml\nBACKEND_PORT=3901\n")
        (root / "relayhall.keys.env").write_text(
            'RELAYHALL_KNOWLEDGE_ASSERTION_KEYS={"k":"v"}\n'
            'RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY=k\n'
            'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"ok"}}\n',
            encoding="utf-8",
        )
        (estate / "relaybrain-return.json").write_text(
            f'{{"schema":"rh.knowledge-source.return/1","serviceId":"{service_id}","audience":"{service_id}",'
            f'"issuer":"https://board.example.test/api","certificateSha256":"{fp}",'
            f'"credentialReference":"knowledge-source/relaybrain",'
            f'"assertionKeys":{{"keys":[{{"kty":"OKP","crv":"Ed25519","x":"{"A"*43}","kid":"ak-1","alg":"EdDSA","use":"sig"}}]}},'
            f'"lifecycleKey":{{"kid":"lc-1","jwk":{{"kty":"OKP","crv":"Ed25519","x":"{"B"*43}","kid":"lc-1","alg":"EdDSA","use":"sig"}}}}}}\n',
            encoding="utf-8",
        )

        env_done = dict(
            env,
            RELAYHALL_KNOWLEDGE_EXPORTER_ROOT=str(Path(td) / "exporter"),
            MOCK_DB_ROW=f"{service_id}|https://relaybrain-gateway:8443/knowledge/search|{fp}|t|published|t|knowledge-source/relaybrain|RelayBrain",
        )
        res_done = run(
            [
                "./install-stack.sh",
                "--estate", str(estate),
                "--non-interactive",
                "--accept-measured-bounds",
                "--keyword-only",
                "--with-digester",
            ],
            root, env_done,
        )
        assert res_done.returncode == 0, f"stdout={res_done.stdout}\nstderr={res_done.stderr}"
        rb_calls_final = rb_log.read_text(encoding="utf-8").splitlines()
        assert any("install apply-return" in c for c in rb_calls_final), rb_calls_final
        assert any("install soak-lifecycle" in c and "--accept-measured-bounds" in c for c in rb_calls_final), rb_calls_final
        assert any("install verify" in c for c in rb_calls_final), rb_calls_final
        assert any("install embedder" in c and "--keyword-only" in c for c in rb_calls_final), rb_calls_final
        assert sum(1 for c in rb_calls_final if "install digester" in c) == 1, "digester must not re-run on resume"
        assert sum(1 for c in rb_calls_final if "install register" in c) == 1, "register must never re-run (N5)"
        assert "Step 1c: Document digester already configured" in res_done.stdout, res_done.stdout
        assert "https://board.example.test/dashboard/" in res_done.stdout
        assert "https://board.example.test/dashboard/admin/services?connector=relaybrain" in res_done.stdout
        # E1126: backend health is /health on BACKEND_PORT (backend /api/health is 404).
        assert "curl -fsS http://127.0.0.1:3901/health" in res_done.stdout, res_done.stdout
        assert "3901/api/health" not in res_done.stdout
        curl_calls = curl_log.read_text(encoding="utf-8").splitlines()
        assert curl_calls and all("http://127.0.0.1:3901/health" in c for c in curl_calls), curl_calls

        # 4. E1126: setup.sh --with-knowledge-exporter answers its prompts from a pipe: the
        #    `docker compose exec -T` probes read /dev/null instead of draining stdin first.
        root2 = Path(td) / "stack-exporter"
        shutil.copytree(root, root2)
        (root2 / "docker-compose.knowledge-exporter.yml").unlink()
        env_lines = [ln for ln in (root2 / ".env").read_text(encoding="utf-8").splitlines() if not ln.startswith("COMPOSE_FILE=")]
        (root2 / ".env").write_text("\n".join(env_lines) + "\n", encoding="utf-8")
        exporter_root2 = Path(td) / "exporter2"
        digest_fixture = json.loads(
            (REPO / "docs" / "contracts" / "knowledge-v2" / "lifecycle-state-digest-v1.json").read_text(encoding="utf-8"))
        valid_case = digest_fixture["valid"][0]
        state_row = json.dumps({"descriptor": valid_case["descriptor"], "ownerPlane": valid_case.get("ownerPlane") or {}})
        compose_json = Path(td) / "compose-exporter.json"
        compose_json.write_text(json.dumps({"services": {"relayhall-backend": {
            "environment": {"RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG": "/etc/relayhall-knowledge-exporter/config.json"},
            "volumes": [{"Target": "/var/lib/relayhall-lifecycle"}],
        }}}, indent=2) + "\n", encoding="utf-8")
        env_exp = dict(env, RELAYHALL_KNOWLEDGE_EXPORTER_ROOT=str(exporter_root2), MOCK_DB_ROW=state_row,
                       MOCK_COMPOSE_JSON_FILE=str(compose_json))
        answers = "https://board.example.test/api\nrb-config-1\n\nall-human\nall-projects\n"
        res_exp = run(["./setup.sh", "--with-knowledge-exporter", "--service", service_id], root2, env_exp, stdin=answers)
        assert res_exp.returncode == 0, f"stdout={res_exp.stdout}\nstderr={res_exp.stderr}"
        cfg = json.loads((exporter_root2 / service_id / "config.json").read_text(encoding="utf-8"))
        assert cfg["issuer"] == "https://board.example.test/api", cfg
        assert cfg["sourceConfigVersion"] == "rb-config-1", cfg
        assert cfg["accountSelection"] == "all-human" and cfg["projectSelection"] == "all-projects", cfg

        # 5. Missing relayhall.keys.env refuses unless Compose already supplies credential keys.
        keys_path = root / "relayhall.keys.env"
        saved_keys = keys_path.read_text(encoding="utf-8")
        keys_path.unlink()
        res_no_keys = run(["./install-stack.sh", "--estate", str(estate_ro), "--non-interactive", "--dry-run"], root, env)
        assert res_no_keys.returncode == 1 and "relayhall.keys.env missing" in res_no_keys.stderr, res_no_keys.stderr
        cred_compose = Path(td) / "compose-cred-keys.json"
        cred_compose.write_text(json.dumps({"services": {"relayhall-backend": {"environment": {
            "RELAYHALL_CREDENTIAL_KEYS": "{\"k1\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\"}",
            "RELAYHALL_CREDENTIAL_ACTIVE_KEY": "k1",
            "RELAYHALL_KNOWLEDGE_ASSERTION_KEYS": "{}",
        }}}}), encoding="utf-8")
        res_env_keys = run(
            ["./install-stack.sh", "--estate", str(estate_ro), "--non-interactive", "--dry-run"],
            root,
            dict(env, MOCK_COMPOSE_JSON_FILE=str(cred_compose)),
        )
        assert res_env_keys.returncode == 0, f"stdout={res_env_keys.stdout}\nstderr={res_env_keys.stderr}"
        keys_path.write_text(saved_keys, encoding="utf-8")
        print("test-install-stack: ALL PASSED")


if __name__ == "__main__":
    main()
