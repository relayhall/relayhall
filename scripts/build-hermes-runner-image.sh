#!/usr/bin/env bash
# Reproducible builder for the Option A pre-baked Hermes Docker runner image.
# Stages an existing host Hermes install (/home/hermes/hermes-agent, tools,
# and PM venv) into an immutable /opt/hermes payload without running `uv sync`
# at container start and without copying any credentials or state files.
set -euo pipefail

IMAGE_TAG="${IMAGE_TAG:-relayhall-hermes-runner:local}"
BASE_IMAGE="${BASE_IMAGE:-debian:bookworm-slim}"
HERMES_AGENT_DIR="${HERMES_AGENT_DIR:-/home/hermes/hermes-agent}"
HERMES_TOOLS_DIR="${HERMES_TOOLS_DIR:-/home/hermes/.hermes/tools}"
HERMES_INSTALLS_DIR="${HERMES_INSTALLS_DIR:-/home/hermes/.hermes/installs}"
DOCKER_BIN="${DOCKER_BIN:-docker}"

usage() {
    cat <<'EOF'
Usage: scripts/build-hermes-runner-image.sh [options]

Options:
  --tag TAG               Docker image tag (default: relayhall-hermes-runner:local)
  --base-image IMAGE      Debian/Ubuntu base image (default: debian:bookworm-slim)
  --agent-dir PATH        Host hermes-agent checkout (default: /home/hermes/hermes-agent)
  --tools-dir PATH        Host Hermes tools dir (default: /home/hermes/.hermes/tools)
  --installs-dir PATH     Host Hermes installs dir (default: /home/hermes/.hermes/installs)
  -h, --help              Show this help text
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --tag) IMAGE_TAG="$2"; shift 2 ;;
        --base-image) BASE_IMAGE="$2"; shift 2 ;;
        --agent-dir) HERMES_AGENT_DIR="$2"; shift 2 ;;
        --tools-dir) HERMES_TOOLS_DIR="$2"; shift 2 ;;
        --installs-dir) HERMES_INSTALLS_DIR="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done

for required in "$HERMES_AGENT_DIR" "$HERMES_TOOLS_DIR" "$HERMES_INSTALLS_DIR"; do
    if [ ! -d "$required" ]; then
        echo "Missing required Hermes directory: $required" >&2
        exit 1
    fi
done

VENV_SRC="$(python3 - "$HERMES_AGENT_DIR" "$HERMES_INSTALLS_DIR" <<'PY'
import hashlib, json, pathlib, sys

agent_dir = pathlib.Path(sys.argv[1]).resolve()
installs_dir = pathlib.Path(sys.argv[2]).resolve()
key = hashlib.sha256(str(agent_dir).encode("utf-8")).hexdigest()[:16]
candidates = [installs_dir / key] + [p for p in sorted(installs_dir.iterdir()) if p.is_dir() and p.name != key]

for inst in candidates:
    facts = inst / "facts.json"
    if facts.is_file():
        try:
            data = json.loads(facts.read_text(encoding="utf-8"))
            venv = data.get("packages", {}).get("venv", {}).get("environment")
            if venv and pathlib.Path(venv).is_dir():
                print(pathlib.Path(venv).resolve())
                raise SystemExit(0)
        except Exception:
            pass
    envs = inst / "environments"
    if envs.is_dir():
        for env_dir in sorted(envs.iterdir()):
            if (env_dir / "venv" / "pyvenv.cfg").is_file():
                print((env_dir / "venv").resolve())
                raise SystemExit(0)
raise SystemExit(1)
PY
)"

if [ -z "$VENV_SRC" ] || [ ! -d "$VENV_SRC" ]; then
    echo "Could not locate built Hermes venv under $HERMES_INSTALLS_DIR" >&2
    exit 1
fi

PYTHON_TOOL_NAME="$(python3 - "$VENV_SRC" "$HERMES_TOOLS_DIR" <<'PY'
import pathlib, sys

venv = pathlib.Path(sys.argv[1])
tools = pathlib.Path(sys.argv[2])
py_link = venv / "bin" / "python"
if py_link.exists():
    resolved = py_link.resolve()
    for part in resolved.parents:
        if part.parent == tools.resolve():
            print(part.name)
            raise SystemExit(0)
py_dirs = sorted(p.name for p in tools.iterdir() if p.is_dir() and p.name.startswith("python-"))
if not py_dirs:
    raise SystemExit(1)
print(py_dirs[-1])
PY
)"

if [ -z "$PYTHON_TOOL_NAME" ] || [ ! -d "$HERMES_TOOLS_DIR/$PYTHON_TOOL_NAME" ]; then
    echo "Could not locate Python runtime tool in $HERMES_TOOLS_DIR" >&2
    exit 1
fi

COMMIT_SHA="0000000000000000000000000000000000000000"
if command -v git >/dev/null 2>&1 && [ -d "$HERMES_AGENT_DIR/.git" ]; then
    COMMIT_SHA="$(git -C "$HERMES_AGENT_DIR" rev-parse HEAD 2>/dev/null || printf '%s' "$COMMIT_SHA")"
fi

STAGE_DIR="$(mktemp -d)"
cleanup() {
    rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

PAYLOAD_DIR="$STAGE_DIR/payload"
mkdir -p "$PAYLOAD_DIR/bin" "$PAYLOAD_DIR/tools"

# Stage hermes-agent source cleanly without .git, venvs, caches, or user state.
tar -C "$HERMES_AGENT_DIR" \
    --exclude='.git' \
    --exclude='.venv' \
    --exclude='venv' \
    --exclude='node_modules' \
    --exclude='__pycache__' \
    --exclude='.pytest_cache' \
    --exclude='.ruff_cache' \
    --exclude='.mypy_cache' \
    --exclude='ui-tui' \
    --exclude='web' \
    --exclude='apps' \
    --exclude='tests' \
    -cf - . | tar -C "$PAYLOAD_DIR" -xf -

# Stage the pre-built venv and re-anchor its Python symlinks to /opt/hermes/tools.
cp -a "$VENV_SRC" "$PAYLOAD_DIR/.venv"
rm -f "$PAYLOAD_DIR/.venv/bin/python" "$PAYLOAD_DIR/.venv/bin/python3" "$PAYLOAD_DIR/.venv/bin/python3."*
ln -s "/opt/hermes/tools/$PYTHON_TOOL_NAME/bin/python3" "$PAYLOAD_DIR/.venv/bin/python"
ln -s python "$PAYLOAD_DIR/.venv/bin/python3"
if [ -f "$PAYLOAD_DIR/.venv/pyvenv.cfg" ]; then
    python3 - "$PAYLOAD_DIR/.venv/pyvenv.cfg" "/opt/hermes/tools/$PYTHON_TOOL_NAME/bin" <<'PY'
import pathlib, sys
cfg = pathlib.Path(sys.argv[1])
py_bin = sys.argv[2]
lines = []
for line in cfg.read_text(encoding="utf-8").splitlines():
    if line.startswith("home ="):
        lines.append(f"home = {py_bin}")
    else:
        lines.append(line)
cfg.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY
fi

# Stage core tools needed by Hermes runtime (Python, uv, ripgrep, node) without browser payloads.
cp -a "$HERMES_TOOLS_DIR/$PYTHON_TOOL_NAME" "$PAYLOAD_DIR/tools/"
for prefix in uv- ripgrep- node-; do
    latest="$(find "$HERMES_TOOLS_DIR" -maxdepth 1 -mindepth 1 -type d -name "${prefix}*" | sort | tail -n 1 || true)"
    if [ -n "$latest" ]; then
        cp -a "$latest" "$PAYLOAD_DIR/tools/"
    fi
done

# Stage PM runtime metadata if present.
INST_PARENT="$(dirname "$(dirname "$VENV_SRC")")"
if [ -f "$INST_PARENT/pm-runtime/selected.json" ]; then
    GEN_DIR="$(python3 - "$INST_PARENT/pm-runtime/selected.json" <<'PY'
import json, pathlib, sys
data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
print(data.get("generation") or "")
PY
)"
    if [ -n "$GEN_DIR" ] && [ -d "$INST_PARENT/pm-runtime/generations/$GEN_DIR" ]; then
        cp -a "$INST_PARENT/pm-runtime/generations/$GEN_DIR" "$PAYLOAD_DIR/pm-runtime"
    fi
fi

cat > "$PAYLOAD_DIR/manifest.json" <<'JSON'
{
  "schema": 1,
  "repo": ".",
  "venv": ".venv",
  "store": "tools",
  "runtime": {
    "commands": {
      "hermes": "bin/hermes"
    }
  }
}
JSON

cat > "$PAYLOAD_DIR/install-stamp.json" <<JSON
{
  "schemaVersion": 2,
  "commit": "$COMMIT_SHA",
  "distribution": "docker",
  "source": "relayhall-hermes-runner",
  "updateMechanism": "external",
  "pmRuntime": "/opt/hermes/pm-runtime"
}
JSON

printf 'docker\n' > "$PAYLOAD_DIR/.install_method"

cat > "$PAYLOAD_DIR/bin/hermes" <<'SH'
#!/bin/sh
set -e
exec /opt/hermes/.venv/bin/python -I -c "import os, sys, runpy; os.environ.pop('PYTHONHOME', None); os.environ.pop('PYTHONPATH', None); os.environ.pop('VIRTUAL_ENV', None); sys.path.insert(0, '/opt/hermes'); import hermes_bootstrap; runpy.run_module('hermes_cli.main', run_name='__main__', alter_sys=True)" "$@"
SH
chmod 0755 "$PAYLOAD_DIR/bin/hermes"

# Pre-compile Hermes Python packages on host with matching store Python before COPY.
"$HERMES_TOOLS_DIR/$PYTHON_TOOL_NAME/bin/python3" -m compileall -j 1 -q \
    "$PAYLOAD_DIR/hermes_cli" "$PAYLOAD_DIR/agent" "$PAYLOAD_DIR/gateway" "$PAYLOAD_DIR/pm" || true

cat > "$STAGE_DIR/Dockerfile" <<DOCKERFILE
FROM ${BASE_IMAGE}

RUN apt-get update && \\
    apt-get install -y --no-install-recommends ca-certificates git procps && \\
    rm -rf /var/lib/apt/lists/*

COPY --chmod=a+rX,go-w payload /opt/hermes

ENV PATH="/opt/hermes/bin:/opt/hermes/.venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \\
    HERMES_DISABLE_LAZY_INSTALLS="1" \\
    HERMES_RUNTIME_DIR="/opt/hermes/tools" \\
    PYTHONUNBUFFERED="1"

WORKDIR /workspace
DOCKERFILE

"$DOCKER_BIN" build -t "$IMAGE_TAG" "$STAGE_DIR"

# Smoke check: verify `hermes chat --help` runs non-interactively with zero uv sync.
SMOKE_OUT="$("$DOCKER_BIN" run --rm --init "$IMAGE_TAG" hermes chat --help 2>&1)"
printf '%s\n' "$SMOKE_OUT" | grep -q -- "--source"
printf '%s\n' "$SMOKE_OUT" | grep -q -- "--format"
echo "Built and verified $IMAGE_TAG"
