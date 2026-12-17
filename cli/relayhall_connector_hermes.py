"""Unified Hermes harness support for `relayhall connector` (card cf90c166).

Provides four cleanly separated capabilities inside the RelayHall CLI:

1. Interactive MCP entry management in `$HERMES_HOME/config.yaml` (or
   `~/.hermes/config.yaml`): stdlib-safe YAML block insertion/update/removal
   under `mcp_servers:` (using `PyYAML` readback verification when available),
   credential scanning before backing up any replaced hand-written entry, and
   clean uninstall restoration.
2. Bounded unattended run isolation for the Ring: resolves and SHA-256 checks the
   `hermes` binary before and after execution without altering the Windows
   publisher-trust ceiling (`connector_trust_policy.json`), probes `hermes chat
   --help` for `-q`/`--query` and `--source`, provisions an isolated per-run
   `HERMES_HOME` holding ONLY the run's stdio MCP proxy `config.yaml`, and parses
   Hermes JSONL/stderr session metadata (`mcpServers`, `model`, `usage`).
3. Read-only telemetry & session collection (`HermesCollector`): declares an
   honest `unsupported` plan-quota row and tails `$HERMES_HOME/state.db`
   (`?mode=ro`) and session JSONL files with `hermes-watermarks.json`, emitting
   `rh.ai.telemetry/1.x` envelopes with `source: {product: "hermes", adapter:
   "hermes-sqlite"}`.
4. Doctor readiness probe (`probe_hermes_health`) for `relayhall connector doctor`.

Error discipline: never interpolate raw exception text, board strings, or
secret-shaped values into user output or collector records; only closed uppercase
codes and fixed descriptions cross module boundaries.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import stat
import time
from pathlib import Path

import relayhall_connector_antigravity as A
import relayhall_connector_collector as C


HERMES_HOME_ENV = "HERMES_HOME"
CONFIG_FILENAME = "config.yaml"
STATE_DB_FILENAME = "state.db"
WATERMARK_FILE = "hermes-watermarks.json"
RUN_HERMES_HOME_DIR = "hermes-home"
AUTH_FILENAME = "auth.json"
CONTAINER_RUN_STATE = "/rh-run-state"
TOOL_TASK_PREFIX = "tool-task-"

ADAPTER_NAME = "hermes-sqlite"
PRODUCT_NAME = "hermes"

MAX_SCALAR = 256
MAX_TOKENS = 10 ** 12
MAX_SESSIONS_PER_CYCLE = 1000
MAX_RESULT_TEXT = 2000

YAML_BEGIN_RE = re.compile(r"^\s*# >>> relayhall connector ([a-z0-9][a-z0-9-]{0,62}) ")
YAML_ALIAS_RE = re.compile(r'^\s{2}["\']?([A-Za-z0-9_-]+)["\']?\s*:\s*(?:#.*)?$')
YAML_TOP_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$")
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
MODEL_SHAPE = re.compile(r"[A-Za-z0-9._:+\-/]{1,80}")
DOCKER_IMAGE_SHAPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}")
PROVIDER_SHAPE = re.compile(r"[A-Za-z0-9._-]{1,64}")
CREDENTIAL_YAML_KEY_RE = re.compile(
    r"(?i)(token|secret|password|passphrase|api[_-]?key|authorization|auth[_-]?header|bearer|cookie|private[_-]?key)"
)
OPAQUE_YAML_VALUE_RE = re.compile(
    r"(?=[A-Za-z0-9_+=.-]*[0-9])(?=[A-Za-z0-9_+=.-]*[A-Za-z])[A-Za-z0-9_+=.-]{32,}"
)
TOKEN_VALUE_RE = re.compile(
    r"(rh_[a-z]+_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,})"
)

HERMES_STDERR_SERVERS_RE = re.compile(rb'\bmcp_servers="([^"]*)"')
HERMES_STDERR_MODEL_RE = re.compile(rb'\bmodel="([^"]*)"')
HERMES_STDERR_REGISTERED_RE = re.compile(rb"MCP server '([^']+)' \((?:stdio|HTTP)\): registered \d+ tool\(s\)")
HERMES_MCP_START_RE = re.compile(rb"starting MCP server '([^']+)'")

CODES = A.CODES | frozenset({"HERMES_BINARY_UNTRUSTED", "HERMES_CONFIG_UNREADABLE"})
NOTE_CODES = frozenset({"HERMES_DB_UNREADABLE", "HERMES_DB_SCHEMA", "HERMES_SESSIONS_UNREADABLE"})


class HermesConfigError(Exception):
    """Refusal while inspecting or updating Hermes config.yaml; filesystem untouched."""


class HermesTrustError(Exception):
    """Fail-closed binary integrity check refusal (`UNTRUSTED_BINARY`)."""

    def __init__(self, code="UNTRUSTED_BINARY"):
        super().__init__(code)
        self.code = code


# ── paths & YAML helpers ──────────────────────────────────────────────────────

def hermes_home(environ=None, home=None):
    """Return the configured Hermes home directory (`$HERMES_HOME` or `~/.hermes`)."""
    env = os.environ if environ is None else environ
    raw = str(env.get(HERMES_HOME_ENV) or "").strip()
    if raw:
        return Path(raw)
    base = Path(home) if home is not None else Path(
        env.get("USERPROFILE") or env.get("HOME") or os.path.expanduser("~")
    )
    return base / ".hermes"


def hermes_config_path(environ=None, home=None):
    """Return `$HERMES_HOME/config.yaml`."""
    return hermes_home(environ, home) / CONFIG_FILENAME


def _yaml_load(text):
    """Parse YAML via PyYAML when installed; returns `(available, parsed)`."""
    try:
        import yaml  # type: ignore
    except ModuleNotFoundError:
        return False, None
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as err:
        raise ValueError(type(err).__name__) from None
    if data is None:
        return True, {}
    if not isinstance(data, dict):
        raise ValueError("top-level YAML mapping expected")
    return True, data


def yaml_begin(name):
    return f"  # >>> relayhall connector {name} (managed by `relayhall connector install`; edit outside this block)"


def yaml_end(name):
    return f"  # <<< relayhall connector {name}"


def yaml_block(alias, python_cmd, proxy_args):
    """Render the two-space indented entry under `mcp_servers:`."""
    name = proxy_args[-1]
    args_json = json.dumps(list(proxy_args), ensure_ascii=True)
    return [
        yaml_begin(name),
        f"  {alias}:",
        f"    command: {json.dumps(str(python_cmd), ensure_ascii=True)}",
        f"    args: {args_json}",
        yaml_end(name),
    ]


def yaml_managed_blocks(lines):
    """Return `{connector_name: (begin_idx, end_idx)}` across managed YAML blocks."""
    blocks = {}
    index = 0
    while index < len(lines):
        match = YAML_BEGIN_RE.match(lines[index])
        if match:
            name = match.group(1)
            expected_end = f"# <<< relayhall connector {name}"
            end = next(
                (j for j in range(index + 1, len(lines)) if lines[j].strip() == expected_end),
                None,
            )
            if end is None:
                raise HermesConfigError(
                    f"the managed block for connector {name!r} has lost its end marker; repair it by hand."
                )
            blocks[name] = (index, end)
            index = end + 1
        else:
            index += 1
    return blocks


def _yaml_block_alias(lines, begin, end):
    for line in lines[begin:end + 1]:
        match = YAML_ALIAS_RE.match(line)
        if match:
            return match.group(1)
    return None


def _indent_width(line):
    return len(line) - len(line.lstrip(" "))


def _find_mcp_servers_span(lines):
    """Locate top-level `mcp_servers:` section.

    Returns `(header_idx, inline_value, end_exclusive)` or `None` if absent.
    """
    for idx, line in enumerate(lines):
        if line.startswith("#") or not line.strip() or _indent_width(line) != 0:
            continue
        match = YAML_TOP_KEY_RE.match(line)
        if match and match.group(1) == "mcp_servers":
            rest = match.group(2).split("#", 1)[0].strip()
            end = idx + 1
            while end < len(lines):
                cur = lines[end]
                if not cur.strip() or _indent_width(cur) > 0:
                    end += 1
                    continue
                break
            while end > idx + 1 and not lines[end - 1].strip():
                end -= 1
            return idx, rest, end
    return None


def _yaml_unmanaged_entry(lines, alias, blocks, span):
    """Return `(start_idx, end_idx)` of an unmanaged `mcp_servers.<alias>` entry, or `None`."""
    if span is None:
        return None
    header_idx, inline_val, end_excl = span
    if inline_val in ("{}", "null", "~"):
        return None
    inside = set()
    for begin, end in blocks.values():
        inside.update(range(begin, end + 1))

    target_re = re.compile(
        r'^\s{2}(?:' + re.escape(alias) + r'|"' + re.escape(alias) + r'"|\'' + re.escape(alias) + r'\')\s*:\s*(?:#.*)?$'
    )
    sibling_re = re.compile(r'^\s{2}[A-Za-z0-9_"\'-]+\s*:')
    starts = [
        i for i in range(header_idx + 1, end_excl)
        if i not in inside and target_re.match(lines[i])
    ]
    if len(starts) > 1:
        raise HermesConfigError(f"mcp_servers.{alias} appears more than once; repair the file by hand.")
    if not starts:
        return None
    start = starts[0]
    end = end_excl
    for j in range(start + 1, end_excl):
        if j in inside or sibling_re.match(lines[j]):
            end = j
            break
    while end - 1 > start and (not lines[end - 1].strip() or lines[end - 1].lstrip().startswith("#")):
        end -= 1
    return start, end - 1


def credential_fields_yaml(text):
    """Return suspicious credential field names or key markers inside a YAML snippet."""
    found = []
    for raw in (text or "").splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if ":" in stripped:
            key, _, val = stripped.partition(":")
            key_clean = key.strip().strip("\"'")
            val_clean = val.strip().strip("\"'")
            if CREDENTIAL_YAML_KEY_RE.search(key_clean) and val_clean and val_clean not in ("{}", "[]", "null"):
                found.append(f"mcp_servers.{key_clean}")
                continue
            if OPAQUE_YAML_VALUE_RE.fullmatch(val_clean):
                found.append(f"mcp_servers.{key_clean}")
                continue
        if TOKEN_VALUE_RE.search(stripped):
            key_clean = stripped.partition(":")[0].strip().strip("\"'") or "value"
            found.append(f"mcp_servers.{key_clean}")
    return found


def plan_hermes_yaml(path, alias, name, python_cmd, proxy_args, *, before_text, token=None,
                     holds_token_fn=None, refuse_fn=None):
    """Plan a minimal, block-managed edit to `$HERMES_HOME/config.yaml`.

    Returns dict with keys: `path`, `before`, `after`, `replaced`, `kept`,
    `createdContainer`, `unchanged`.
    """
    text = before_text or ""
    lines = text.split("\n")
    block = yaml_block(alias, python_cmd, proxy_args)
    manual = "\n".join(block[1:-1])

    try:
        has_yaml, parsed = _yaml_load(text)
    except ValueError as err:
        raise HermesConfigError(
            f"{path} is not valid YAML ({err}); the installer will not rewrite it. "
            f"Add this entry under mcp_servers by hand and re-run install:\n{manual}\nNothing was changed."
        ) from None

    blocks = yaml_managed_blocks(lines)
    for other, (begin, end) in blocks.items():
        if other != name and _yaml_block_alias(lines, begin, end) == alias:
            raise HermesConfigError(
                f"the MCP server {alias!r} in {path} belongs to connector {other!r}. "
                "Uninstall that one first, or choose another --alias. Nothing was changed."
            )

    span = _find_mcp_servers_span(lines)
    if span is not None and span[1] and span[1] not in ("{}", "null", "~"):
        raise HermesConfigError(
            f"{path} defines mcp_servers in an inline/non-block form the installer does not edit. "
            f"Add this entry by hand:\n{manual}\nNothing was changed."
        )

    section = _yaml_unmanaged_entry(lines, alias, blocks, span)
    ours = blocks.get(name)
    if ours is not None and section is not None:
        raise HermesConfigError(
            f"{path} has both a managed and a hand-written mcp_servers.{alias}; remove one by hand."
        )

    if has_yaml and section is None and ours is None:
        servers = parsed.get("mcp_servers")
        if isinstance(servers, dict) and alias in servers:
            raise HermesConfigError(
                f"{path} defines mcp_servers.{alias} in a form the installer does not edit. "
                f"Remove it, or add this entry by hand:\n{manual}\nNothing was changed."
            )

    replaced = False
    kept = None
    created_container = False

    if ours is not None:
        new_lines = lines[:ours[0]] + block + lines[ours[1] + 1:]
    elif section is not None:
        replaced = True
        kept = "\n".join(lines[section[0]:section[1] + 1]) + "\n"
        fields = credential_fields_yaml(kept)
        same = bool(holds_token_fn and token and holds_token_fn(kept, token))
        if fields or same:
            if refuse_fn is not None:
                refuse_fn(path, alias, fields, same, token)
            raise HermesConfigError(
                f"the existing {alias!r} entry in {path} holds a credential; remove it by hand before installing."
            )
        new_lines = lines[:section[0]] + block + lines[section[1] + 1:]
    elif span is not None:
        header_idx, inline_val, end_excl = span
        if inline_val in ("{}", "null", "~"):
            new_lines = lines[:header_idx] + ["mcp_servers:"] + block + lines[header_idx + 1:]
        else:
            new_lines = lines[:end_excl] + block + lines[end_excl:]
    else:
        created_container = True
        body = text.rstrip("\n")
        prefix_lines = body.split("\n") if body.strip() else []
        if prefix_lines:
            prefix_lines.append("")
        new_lines = prefix_lines + ["mcp_servers:"] + block

    after = "\n".join(new_lines)
    if not after.endswith("\n"):
        after += "\n"

    if before_text is not None and after == before_text:
        return {
            "path": Path(path),
            "before": before_text,
            "after": None,
            "replaced": False,
            "kept": None,
            "createdContainer": False,
            "unchanged": True,
        }

    try:
        has_check, check = _yaml_load(after)
    except ValueError:
        raise HermesConfigError(
            f"the edited {path} would not parse cleanly as YAML; nothing was changed."
        ) from None
    if has_check:
        written = (check.get("mcp_servers") or {}).get(alias) if isinstance(check.get("mcp_servers"), dict) else None
        if written != {"command": str(python_cmd), "args": list(proxy_args)}:
            raise HermesConfigError(
                f"the edited {path} would not read back as the intended entry; nothing was changed."
            )

    return {
        "path": Path(path),
        "before": before_text,
        "after": after,
        "replaced": replaced,
        "kept": kept,
        "createdContainer": created_container,
        "unchanged": False,
    }


def remove_hermes_yaml(current_text, manifest, record, backup_text=None):
    """Compute post-uninstall YAML content for `$HERMES_HOME/config.yaml`.

    Returns `(status, after_text, note)` where `status` is `'delete'` (delete
    file install created), `'write'` (write `after_text`), `'noop'`, or `'fail'`.
    """
    path = Path(record["path"])
    name = manifest["name"]
    alias = manifest["alias"]
    lines = current_text.split("\n")
    try:
        blocks = yaml_managed_blocks(lines)
    except HermesConfigError as err:
        return "fail", None, f"MCP entry: {err}"
    ours = blocks.get(name)
    if ours is None:
        return "noop", None, f"MCP entry: {path} no longer holds this connector's block; left as it is."

    replacement = []
    if record.get("replaced") and backup_text is not None:
        replacement = [line for line in backup_text.rstrip("\n").split("\n") if line != ""]
    begin, end = ours
    new_lines = lines[:begin] + replacement + lines[end + 1:]

    if not replacement:
        span = _find_mcp_servers_span(new_lines)
        if span is not None:
            header_idx, inline_val, end_excl = span
            body_lines = [
                ln for ln in new_lines[header_idx + 1:end_excl]
                if ln.strip() and not ln.lstrip().startswith("#")
            ]
            if not body_lines and (record.get("createdContainer") or not inline_val):
                del new_lines[header_idx:end_excl]
                while header_idx > 0 and header_idx <= len(new_lines) and not new_lines[header_idx - 1].strip():
                    del new_lines[header_idx - 1]
                    header_idx -= 1

    after = "\n".join(new_lines)
    if record.get("created") and not after.strip():
        return "delete", None, f"MCP entry: removed {path}, which install had created."
    if after and not after.endswith("\n"):
        after += "\n"
    action = "restored the earlier" if replacement else "removed the"
    return "write", after, f"MCP entry: {action} {alias!r} entry in {path}."


def hermes_config_present(text, connector_name):
    """True when `text` still contains this connector's managed YAML block."""
    try:
        return connector_name in yaml_managed_blocks(text.split("\n"))
    except HermesConfigError:
        return False


def render_run_hermes_config(proxy_command, *, model=None, provider=None):
    """Render minimal isolated per-run `config.yaml` pointing ONLY to `relayhall` proxy."""
    cmd = json.dumps(str(proxy_command[0]), ensure_ascii=True)
    args = json.dumps([str(a) for a in proxy_command[1:]], ensure_ascii=True)
    lines = []
    if model or provider:
        lines.append("model:")
        if model:
            lines.append(f"  default: {json.dumps(str(model), ensure_ascii=True)}")
        if provider:
            lines.append(f"  provider: {json.dumps(str(provider), ensure_ascii=True)}")
    lines.extend([
        "mcp_servers:",
        "  relayhall:",
        f"    command: {cmd}",
        f"    args: {args}",
    ])
    return "\n".join(lines) + "\n"


# ── binary integrity & ring run isolation ─────────────────────────────────────

def resolve_hermes_binary(binary_override=None, environ=None):
    """Resolve the `hermes` CLI executable from policy override, PATH, or common user install paths."""
    env = os.environ if environ is None else environ
    if binary_override:
        cand = Path(str(binary_override))
        if not cand.is_absolute():
            raise HermesTrustError("UNTRUSTED_BINARY")
        return cand
    found = shutil.which("hermes", path=env.get("PATH"))
    if found:
        return Path(found)
    candidates = []
    home_raw = str(env.get("USERPROFILE") or env.get("HOME") or "").strip()
    if home_raw:
        home_dir = Path(home_raw)
        candidates.extend((
            home_dir / ".local" / "bin" / "hermes",
            home_dir / ".local" / "bin" / "hermes.exe",
            home_dir / ".hermes" / "hermes-agent" / "venv" / "bin" / "hermes",
            home_dir / ".hermes" / "hermes-agent" / "venv" / "Scripts" / "hermes.exe",
        ))
    local_app = str(env.get("LOCALAPPDATA") or "").strip()
    if local_app:
        local_dir = Path(local_app)
        candidates.extend((
            local_dir / "Programs" / "hermes" / "hermes.exe",
            local_dir / "Microsoft" / "WindowsApps" / "hermes.exe",
        ))
    appdata = str(env.get("APPDATA") or "").strip()
    if appdata:
        candidates.append(Path(appdata) / "Python" / "Scripts" / "hermes.exe")
    for cand in candidates:
        if cand.is_file():
            return cand
    raise HermesTrustError("UNTRUSTED_BINARY")


def resolve_docker_binary(binary_override=None, environ=None):
    """Resolve the `docker` CLI executable from policy override or PATH."""
    env = os.environ if environ is None else environ
    if binary_override:
        cand = Path(str(binary_override))
        if not cand.is_absolute():
            raise HermesTrustError("UNTRUSTED_BINARY")
        return cand
    found = shutil.which("docker", path=env.get("PATH"))
    if not found:
        raise HermesTrustError("UNTRUSTED_BINARY")
    return Path(found)


def _hash_regular_executable(path):
    try:
        resolved = Path(path).resolve(strict=True)
        st = resolved.stat()
    except OSError:
        raise HermesTrustError("UNTRUSTED_BINARY") from None
    if not stat.S_ISREG(st.st_mode):
        raise HermesTrustError("UNTRUSTED_BINARY")
    if os.name != "nt" and (st.st_mode & stat.S_IWOTH):
        raise HermesTrustError("UNTRUSTED_BINARY")
    if not os.access(str(resolved), os.X_OK):
        raise HermesTrustError("UNTRUSTED_BINARY")
    digest = hashlib.sha256()
    try:
        with resolved.open("rb") as handle:
            for chunk in iter(lambda: handle.read(65536), b""):
                digest.update(chunk)
    except OSError:
        raise HermesTrustError("UNTRUSTED_BINARY") from None
    return resolved, digest.hexdigest(), st.st_size


def verify_hermes_binary(binary_path):
    """Compute integrity record before a bounded Hermes run."""
    resolved, sha256_hex, size_bytes = _hash_regular_executable(binary_path)
    return {
        "product": PRODUCT_NAME,
        "publisher": "nousresearch",
        "version": "hermes-cli",
        "runBinary": str(resolved),
        "sha256": sha256_hex,
        "size": size_bytes,
    }


def recheck_hermes_binary(verified):
    """Verify the exact file `(sha256, size)` matches what `verify_hermes_binary` checked."""
    if not isinstance(verified, dict) or not verified.get("runBinary"):
        raise HermesTrustError("UNTRUSTED_BINARY")
    _resolved, sha256_hex, size_bytes = _hash_regular_executable(verified["runBinary"])
    if sha256_hex != verified.get("sha256") or size_bytes != verified.get("size"):
        raise HermesTrustError("UNTRUSTED_BINARY")
    return True


def hermes_isolates(binary, env, runner):
    """Verify `hermes chat --help` supports non-interactive `-q/--query` and `--source`."""
    try:
        code, data = runner([str(binary), "chat", "--help"], env, 30, "HERMES_HELP")
    except Exception:
        return False
    if code != 0:
        return False
    has_query = (b"-q" in data) or (b"--query" in data)
    has_source = b"--source" in data
    return has_query and has_source


def hermes_docker_isolates(docker_binary, docker_image, env, runner):
    """Verify the pre-baked Hermes Docker image supports `hermes chat -q --format stream-json --source`."""
    if not docker_image or not DOCKER_IMAGE_SHAPE.fullmatch(str(docker_image)):
        return False
    try:
        code, data = runner(
            [str(docker_binary), "run", "--rm", "--init", str(docker_image), "hermes", "chat", "--help"],
            env,
            30,
            "HERMES_DOCKER_HELP",
        )
    except Exception:
        return False
    if code != 0:
        return False
    has_query = (b"-q" in data) or (b"--query" in data)
    has_source = b"--source" in data
    has_stream = (b"--format" in data) or (b"stream-json" in data)
    return has_query and has_source and has_stream


def _container_proxy_spec(proxy_host_python, proxy_host_script):
    """Build container-side proxy mounts and argv from the host connector interpreter and entrypoint."""
    mounts = []
    script_raw = Path(str(proxy_host_script))
    script_resolved = script_raw.resolve() if script_raw.exists() else script_raw
    if script_resolved.suffix == ".pyz":
        mounts.append(f"{script_resolved}:/opt/relayhall/relayhall-connector.pyz:ro")
        container_script = "/opt/relayhall/relayhall-connector.pyz"
    else:
        mounts.append(f"{script_resolved.parent}:/opt/relayhall/cli:ro")
        container_script = f"/opt/relayhall/cli/{script_resolved.name}"

    py_raw = Path(str(proxy_host_python))
    py_resolved = py_raw.resolve() if py_raw.exists() else py_raw
    is_bundled_runtime = (
        py_resolved.parent.name == "bin"
        and (py_resolved.parent.parent / "lib").is_dir()
        and py_resolved.parent.parent not in (Path("/usr"), Path("/usr/local"), Path("/"))
    )
    if is_bundled_runtime:
        mounts.append(f"{py_resolved.parent.parent}:/opt/relayhall/runtime:ro")
        container_python = f"/opt/relayhall/runtime/bin/{py_raw.name}"
    else:
        container_python = "python3"

    container_proxy = [container_python, "-I", "-B", container_script, "connector", "mcp", "--run", CONTAINER_RUN_STATE]
    return mounts, container_proxy


def stage_hermes_auth_copy(run_folder, auth_file):
    """Copy `auth_file` into `<run_folder>/hermes-home/auth.json` with 0700/0600 modes before spawn."""
    src = Path(str(auth_file))
    if not src.is_file():
        raise HermesTrustError("HERMES_CONFIG_UNREADABLE")
    raw = src.read_bytes()
    hermes_dir = Path(run_folder) / RUN_HERMES_HOME_DIR
    hermes_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(hermes_dir, 0o700)
    dst = hermes_dir / AUTH_FILENAME
    descriptor = os.open(str(dst), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(raw)
    return dst


def build_docker_run_invocation(
    docker_binary,
    docker_image,
    folder,
    workdir,
    task_id,
    kind,
    prompt,
    proxy_host_python,
    proxy_host_script,
    *,
    model=None,
    provider=None,
    auth_file=None,
    env_file=None,
    uid_gid=None,
):
    """Assemble `(argv, files)` for one pre-baked Hermes Docker container run."""
    if not docker_image or not DOCKER_IMAGE_SHAPE.fullmatch(str(docker_image)):
        raise HermesTrustError("HERMES_CONFIG_UNREADABLE")
    if auth_file and not Path(str(auth_file)).is_file():
        raise HermesTrustError("HERMES_CONFIG_UNREADABLE")
    if env_file and not Path(str(env_file)).is_file():
        raise HermesTrustError("HERMES_CONFIG_UNREADABLE")

    ws_mode = "rw" if kind == "implement" else "ro"
    extra_mounts, container_proxy = _container_proxy_spec(proxy_host_python, proxy_host_script)
    argv = [str(docker_binary), "run", "--rm", "--init", "--network", "host"]
    if uid_gid:
        argv += ["--user", str(uid_gid)]
    argv += [
        "-w", "/workspace",
        "-v", f"{workdir}:/workspace:{ws_mode}",
        "-v", f"{folder}:{CONTAINER_RUN_STATE}:rw",
    ]
    for mount_spec in extra_mounts:
        argv += ["-v", mount_spec]
    if env_file:
        argv += ["-v", f"{Path(str(env_file)).resolve()}:{CONTAINER_RUN_STATE}/hermes-home/.env:ro"]
    argv += [
        "-e", f"HERMES_HOME={CONTAINER_RUN_STATE}/hermes-home",
        "-e", f"HOME={CONTAINER_RUN_STATE}/hermes-home",
        "-e", "NO_COLOR=1",
        str(docker_image),
        "hermes", "chat",
        "-q", prompt,
        "--format", "stream-json",
        "--quiet",
        "--source", "tool",
    ]
    if model:
        argv += ["--model", str(model)]
    if provider:
        argv += ["--provider", str(provider)]

    cfg_path = Path(folder) / RUN_HERMES_HOME_DIR / CONFIG_FILENAME
    cfg_text = render_run_hermes_config(container_proxy, model=model, provider=provider)
    return argv, {cfg_path: cfg_text}


def hermes_run_env(base_env, run_folder, *, docker_mode=False):
    """Build per-run isolated Hermes environment pointing `HERMES_HOME` inside `run_folder`."""
    env = dict(base_env)
    if not docker_mode:
        hermes_dir = Path(run_folder) / RUN_HERMES_HOME_DIR
        env[HERMES_HOME_ENV] = str(hermes_dir)
    env["NO_COLOR"] = "1"
    return env


def _clean_model_id(value):
    return value if isinstance(value, str) and MODEL_SHAPE.fullmatch(value) else None


def _clean_usage_count(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_TOKENS else None


def _clean_usage_amount(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) and value >= 0 else None


def _clean_effort(value):
    allowed = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
    return value if isinstance(value, str) and value in allowed else None


def summarise_hermes_stream(line, summary):
    """Fold one stdout JSONL line from Hermes into Ring's bounded summary."""
    try:
        event = json.loads(line)
    except ValueError:
        summary["unparsed"] = summary.get("unparsed", 0) + 1
        return
    if not isinstance(event, dict):
        return
    kind = str(event.get("type") or "")[:40]
    counts = summary.setdefault("events", {})
    counts[kind] = counts.get(kind, 0) + 1

    if kind in ("system", "init", "session.start", "hermes.session"):
        servers = event.get("mcp_servers")
        if servers is None:
            servers = event.get("mcpServers")
        if isinstance(servers, list):
            named = set()
            for item in servers:
                if isinstance(item, dict) and item.get("name"):
                    named.add(str(item["name"])[:64])
                elif isinstance(item, str) and item:
                    named.add(item[:64])
            summary["mcpServers"] = sorted(set(summary.get("mcpServers") or []) | named)
        if summary.get("model") is None:
            summary["model"] = _clean_model_id(event.get("model"))
        if "reasoningEffort" not in summary:
            eff = _clean_effort(event.get("reasoning_effort") or event.get("reasoningEffort"))
            if eff is not None:
                summary["reasoningEffort"] = eff

    if kind in ("result", "session.end", "summary", "turn.completed") or isinstance(event.get("usage"), dict) or isinstance(event.get("tokens"), dict):
        if kind in ("result", "session.end", "summary", "turn.completed"):
            if "is_error" in event:
                summary["isError"] = bool(event.get("is_error"))
            elif isinstance(event.get("exit_code"), int) and not isinstance(event.get("exit_code"), bool):
                summary["isError"] = bool(event.get("exit_code") != 0)
            text = (
                event.get("result")
                if event.get("result") is not None
                else (event.get("response") if event.get("response") is not None else event.get("text"))
            )
            if isinstance(text, str):
                summary["resultText"] = text[:MAX_RESULT_TEXT]
        if summary.get("model") is None and event.get("model") is not None:
            summary["model"] = _clean_model_id(event.get("model"))
        raw_usage = event.get("usage")
        if not isinstance(raw_usage, dict):
            raw_usage = event.get("tokens")
        if isinstance(raw_usage, dict):
            parsed_usage = {
                "input": next(
                    (c for k in ("input_tokens", "prompt_tokens", "input") if (c := _clean_usage_count(raw_usage.get(k))) is not None),
                    None,
                ),
                "output": next(
                    (c for k in ("output_tokens", "completion_tokens", "output") if (c := _clean_usage_count(raw_usage.get(k))) is not None),
                    None,
                ),
                "cachedRead": next(
                    (c for k in ("cached_read_tokens", "cache_read_input_tokens", "cached_input_tokens", "cache_read")
                     if (c := _clean_usage_count(raw_usage.get(k))) is not None),
                    None,
                ),
                "reasoning": next(
                    (c for k in ("reasoning_tokens", "reasoning_output_tokens", "reasoning")
                     if (c := _clean_usage_count(raw_usage.get(k))) is not None),
                    None,
                ),
            }
            cached_write = next(
                (c for k in ("cache_creation_input_tokens", "cache_write")
                 if (c := _clean_usage_count(raw_usage.get(k))) is not None),
                None,
            )
            if cached_write is not None:
                parsed_usage["cachedWrite"] = cached_write
            summary["usage"] = parsed_usage
        cost = event.get("total_cost_usd") if event.get("total_cost_usd") is not None else event.get("cost_usd")
        cleaned_cost = _clean_usage_amount(cost)
        if cleaned_cost is not None:
            summary["costUsd"] = cleaned_cost


def summarise_hermes_stderr(line, summary):
    """Extract bounded MCP server names and `model="..."` from Hermes stderr log lines."""
    match_servers = HERMES_STDERR_SERVERS_RE.search(line)
    if match_servers:
        raw = match_servers.group(1).decode("utf-8", errors="replace")
        named = {part.strip()[:64] for part in raw.split(",") if part.strip()}
        summary["mcpServers"] = sorted(set(summary.get("mcpServers") or []) | named)
    match_registered = HERMES_STDERR_REGISTERED_RE.search(line)
    if match_registered:
        srv_name = match_registered.group(1).decode("utf-8", errors="replace").strip()[:64]
        if srv_name:
            summary["mcpServers"] = sorted(set(summary.get("mcpServers") or []) | {srv_name})
    if summary.get("model") is None:
        match_model = HERMES_STDERR_MODEL_RE.search(line)
        if match_model:
            candidate = match_model.group(1).decode("ascii", errors="ignore")
            summary["model"] = _clean_model_id(candidate)


def collect_hermes_run_logs(run_folder, summary):
    """Collect bounded MCP registration records from `<run_folder>/hermes-home/logs/`."""
    logs_dir = Path(run_folder) / RUN_HERMES_HOME_DIR / "logs"
    for log_name in ("agent.log", "gateway.log"):
        log_path = logs_dir / log_name
        if log_path.is_file():
            try:
                with log_path.open("rb") as handle:
                    for idx, raw_line in enumerate(handle):
                        if idx >= 5000:
                            break
                        summarise_hermes_stderr(raw_line, summary)
            except OSError:
                pass
    mcp_stderr = logs_dir / "mcp-stderr.log"
    if mcp_stderr.is_file():
        try:
            with mcp_stderr.open("rb") as handle:
                for idx, raw_line in enumerate(handle):
                    if idx >= 2000:
                        break
                    match = HERMES_MCP_START_RE.search(raw_line)
                    if match:
                        srv = match.group(1).decode("utf-8", errors="replace").strip()[:64]
                        if srv and srv != "relayhall":
                            summary["mcpServers"] = sorted(set(summary.get("mcpServers") or []) | {srv})
        except OSError:
            pass


# ── telemetry & session collector (read-only state.db + JSONL fallback) ───────

def discover_collector_config(environ, home, now_iso):
    """Build an `rh.connector-collector/1` dict if local Hermes state exists (no credentials read)."""
    hh = hermes_home(environ, home)
    if not (hh.is_dir() and ((hh / STATE_DB_FILENAME).is_file() or (hh / CONFIG_FILENAME).is_file())):
        return None
    pin = hashlib.sha256(f"{PRODUCT_NAME}:local".encode("ascii")).hexdigest()
    return {
        "schemaVersion": C.COLLECTOR_SCHEMA,
        "harness": PRODUCT_NAME,
        "registrations": [{
            "registrationId": "hermes-local",
            "provider": PRODUCT_NAME,
            "sourceProduct": PRODUCT_NAME,
            "providerAccountId": "local",
            "label": "hermes-local",
            "discoveredAt": now_iso,
            "configDir": str(hh),
            "accountPin": pin,
        }],
    }


def _safe_reg_dir(reg, environ):
    cfg = reg.get("configDir") if isinstance(reg, dict) else None
    if isinstance(cfg, str) and cfg.strip():
        return Path(cfg)
    return hermes_home(environ)


def _load_watermarks(path):
    raw = C._read_json(path)
    if isinstance(raw, dict) and raw.get("schemaVersion") == 1 and isinstance(raw.get("registrations"), dict):
        return raw
    return {"schemaVersion": 1, "registrations": {}}


def _save_watermarks(path, marks):
    C._write_json(path, marks)


def _extract_task_ids(text):
    if not isinstance(text, str):
        return []
    seen = []
    for m in UUID_RE.finditer(text):
        uid = m.group(0).lower()
        if uid not in seen:
            seen.append(uid)
            if len(seen) >= 16:
                break
    return seen


def _read_sqlite_sessions(db_path):
    """Read session summary rows from Hermes `state.db` in strict read-only URI mode.

    Returns `(rows, note_code)` where each row is a sanitized summary dict holding
    strictly numeric token totals, timestamps, model, source tag, and task UUIDs.
    """
    if not db_path.is_file() or db_path.is_symlink():
        return [], None
    uri = f"file:{db_path.resolve()}?mode=ro"
    conn = None
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        conn.row_factory = sqlite3.Row
        tables = {
            r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "sessions" not in tables:
            return [], "HERMES_DB_SCHEMA"
        cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
        id_col = "session_id" if "session_id" in cols else ("id" if "id" in cols else None)
        if not id_col:
            return [], "HERMES_DB_SCHEMA"
        select_cols = [id_col]
        optional = (
            "source", "model", "status", "started_at", "ended_at", "updated_at",
            "input_tokens", "output_tokens", "cached_read_tokens", "reasoning_tokens",
            "prompt_tokens", "completion_tokens", "total_cost_usd", "title", "task_id",
        )
        for col in optional:
            if col in cols:
                select_cols.append(col)
        order_col = "updated_at" if "updated_at" in cols else id_col
        query = f"SELECT {', '.join(select_cols)} FROM sessions ORDER BY {order_col} ASC LIMIT {MAX_SESSIONS_PER_CYCLE}"
        rows = []
        for rec in conn.execute(query):
            d = dict(rec)
            sid = str(d.get(id_col) or "").strip()
            if not sid or len(sid) > 128:
                continue
            src_val = str(d.get("source") or "")[:MAX_SCALAR]
            task_ids = _extract_task_ids(str(d.get("task_id") or "") + " " + src_val)
            inp = _clean_usage_count(d.get("input_tokens") if d.get("input_tokens") is not None else d.get("prompt_tokens"))
            out = _clean_usage_count(d.get("output_tokens") if d.get("output_tokens") is not None else d.get("completion_tokens"))
            cached = _clean_usage_count(d.get("cached_read_tokens"))
            reasoning = _clean_usage_count(d.get("reasoning_tokens"))
            rows.append({
                "sessionId": sid,
                "model": _clean_model_id(d.get("model")),
                "status": str(d.get("status") or "completed")[:32],
                "startedAt": d.get("started_at"),
                "endedAt": d.get("ended_at"),
                "updatedAt": d.get("updated_at") or d.get("ended_at") or d.get("started_at"),
                "input": inp or 0,
                "output": out or 0,
                "cachedRead": cached or 0,
                "reasoning": reasoning or 0,
                "costUsd": _clean_usage_amount(d.get("total_cost_usd")),
                "taskIds": task_ids,
            })
        return rows, None
    except sqlite3.OperationalError:
        return [], "HERMES_DB_UNREADABLE"
    except sqlite3.DatabaseError:
        return [], "HERMES_DB_SCHEMA"
    except OSError:
        return [], "HERMES_DB_UNREADABLE"
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


def _ts_to_iso(value, fallback_iso):
    if isinstance(value, str) and value.strip():
        try:
            return C._iso_normal(value)
        except C.Refusal:
            return fallback_iso
    if isinstance(value, (int, float)) and math.isfinite(value) and value > 0:
        secs = value / 1000.0 if value > 1e11 else float(value)
        return C._iso_from_epoch(secs)
    return fallback_iso


class HermesCollector(C.Collector):
    """Usage-quota + read-only SQLite session telemetry collector for Hermes."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.batch_pacer = A.BatchPacer(clock=self.clock, sleep=self.sleep)

    def _api(self, budget):
        try:
            credential = self.credential_loader()
        except Exception:  # noqa: BLE001
            raise C.Refusal("CREDENTIAL_UNAVAILABLE") from None
        return A.SessionBoard(self.manifest["board"], credential, self.opener, budget)

    def _accepted_minor(self, api):
        try:
            answer = api("GET", "/telemetry/discovery")
        except C.Refusal:
            return 0
        val = answer.get("acceptedMinor")
        return val if isinstance(val, int) and not isinstance(val, bool) and 0 <= val <= 9999 else 0

    def _load_or_default_config(self):
        cfg_file = Path(self.folder) / C.COLLECTOR_FILE
        if cfg_file.is_file():
            return C.load_config(self.folder, PRODUCT_NAME)
        hh = hermes_home(self.environ)
        return {
            "schemaVersion": C.COLLECTOR_SCHEMA,
            "harness": PRODUCT_NAME,
            "registrations": [{
                "registrationId": "hermes-local",
                "provider": PRODUCT_NAME,
                "sourceProduct": PRODUCT_NAME,
                "providerAccountId": "local",
                "label": "hermes-local",
                "discoveredAt": self.now(),
                "configDir": str(hh),
                "accountPin": hashlib.sha256(f"{PRODUCT_NAME}:local".encode("ascii")).hexdigest(),
            }],
        }

    def _cycle(self, mode, record):
        budget = C.Budget(self.budget_seconds, self.clock)
        self._cleanup_clear()
        config = self._load_or_default_config()
        api = self._api(budget)
        self._preflight(api)
        minor = self._accepted_minor(api)
        record["telemetryMinor"] = minor
        marks_path = self.runtime / WATERMARK_FILE
        marks = _load_watermarks(marks_path)

        for reg in config["registrations"]:
            entry = {
                "registrationId": reg["registrationId"],
                "phase": "unsupported",
                "quotaMode": "unsupported",
            }
            record["registrations"].append(entry)
            try:
                if mode == "once":
                    entry["outcome"] = self._post(
                        api, C.waiting_snapshot(reg, self.now(), "unsupported", None), budget, entry
                    )
                self._sessions(api, mode, reg, marks, marks_path, minor, budget, entry)
                entry["result"] = "ok"
            except C.Refusal as error:
                self._refused_entry(api, mode, reg, entry, record, error)
        refused = [e for e in record["registrations"] if e.get("result") != "ok"]
        record["status"] = ("checked" if mode == "check" else "ok") if not refused else "partial"

    def _refused_entry(self, api, mode, reg, entry, record, error):
        code = A.code_of(error)
        entry.update(result="refused", failureCode=code)
        for key in ("httpStatus", "boardCode", "retries"):
            if getattr(error, key, None):
                entry[key] = getattr(error, key)
        if code.startswith(("HTTP_", "READBACK_", "REPORT_")) or code in ("CYCLE_TIMEOUT", "CREDENTIAL_UNAVAILABLE"):
            return
        self._event(
            api, mode, record, "connector.collector.refused", code, "error",
            f"{reg['registrationId']}:{code}:{record['attemptId'][:12]}",
        )

    def _build_session_envelopes(self, row, prev_state, minor):
        sid = row["sessionId"]
        total_in = row["input"]
        total_out = row["output"]
        total_cached = row["cachedRead"]
        total_reasoning = row["reasoning"]

        prev_in = prev_state.get("input", 0)
        prev_out = prev_state.get("output", 0)
        prev_cached = prev_state.get("cachedRead", 0)
        prev_reasoning = prev_state.get("reasoning", 0)

        # If SQLite reset or shrunk, emit delta from 0 with a new revision salt.
        if total_in < prev_in or total_out < prev_out:
            prev_in = prev_out = prev_cached = prev_reasoning = 0

        d_in = total_in - prev_in
        d_out = total_out - prev_out
        d_cached = max(0, total_cached - prev_cached)
        d_reasoning = max(0, total_reasoning - prev_reasoning)
        started_sent = bool(prev_state.get("started"))

        envelopes = []
        now_iso = self.now()
        schema = "rh.ai.telemetry/1.2" if minor >= 2 and row["taskIds"] else "rh.ai.telemetry/1.0"
        source = {
            "product": PRODUCT_NAME,
            "adapter": ADAPTER_NAME,
            "adapter_version": C.COLLECTOR_VERSION,
            "mechanism": "push",
        }
        correlation = {"session_id": sid}
        if schema == "rh.ai.telemetry/1.2" and row["taskIds"]:
            correlation["task_ids"] = list(row["taskIds"])

        model_block = {"provider": PRODUCT_NAME, "resolved": row["model"], "operation": "chat"} if row["model"] else None

        if not started_sent:
            env = {
                "schema_version": schema,
                "event_id": f"hermes:{sid}:start"[:128],
                "occurred_at": _ts_to_iso(row["startedAt"], now_iso),
                "source": source,
                "kind": "session",
                "phase": "started",
                "correlation": correlation,
            }
            if model_block:
                env["model"] = model_block
            envelopes.append(env)

        if d_in > 0 or d_out > 0 or d_cached > 0 or d_reasoning > 0:
            rev = int(prev_state.get("revision", 0)) + 1
            usage_block = {"input_tokens": d_in, "output_tokens": d_out, "requests": 1}
            if d_cached > 0:
                usage_block["cached_read_tokens"] = d_cached
            if d_reasoning > 0:
                usage_block["reasoning_tokens"] = d_reasoning
            if row["costUsd"] is not None:
                usage_block["cost"] = {"amount": row["costUsd"], "currency": "USD", "basis": "estimated"}
            env = {
                "schema_version": schema,
                "event_id": f"hermes:{sid}:u:{rev}"[:128],
                "occurred_at": _ts_to_iso(row["updatedAt"], now_iso),
                "source": source,
                "kind": "usage",
                "phase": "completed",
                "correlation": correlation,
                "usage": usage_block,
                "outcome": {"status": "ok"},
            }
            if model_block:
                env["model"] = model_block
            envelopes.append(env)
            new_state = {
                "started": True,
                "input": total_in,
                "output": total_out,
                "cachedRead": total_cached,
                "reasoning": total_reasoning,
                "revision": rev,
            }
        elif not started_sent:
            new_state = {
                "started": True,
                "input": total_in,
                "output": total_out,
                "cachedRead": total_cached,
                "reasoning": total_reasoning,
                "revision": int(prev_state.get("revision", 0)),
            }
        else:
            new_state = prev_state

        return envelopes, new_state

    def _sessions(self, api, mode, reg, marks, marks_path, minor, budget, entry):
        stats = {
            "sessions": 0, "events": 0, "accepted": 0, "duplicates": 0,
            "refused": 0, "refusedBy": {}, "notes": [],
        }
        entry["sessions"] = stats
        hh = _safe_reg_dir(reg, self.environ)
        db_path = hh / STATE_DB_FILENAME
        if not db_path.is_file():
            stats["source"] = "absent"
            return

        rows, note = _read_sqlite_sessions(db_path)
        if note:
            stats["notes"].append(note)
        stats["sessions"] = len(rows)

        known = marks["registrations"].setdefault(reg["registrationId"], {})
        pending_updates = []
        batch = []

        for row in rows:
            sid = row["sessionId"]
            prev_state = known.get(sid) or {}
            envelopes, new_state = self._build_session_envelopes(row, prev_state, minor)
            if envelopes:
                batch.extend(envelopes)
                pending_updates.append((sid, new_state))

        stats["events"] = len(batch)
        if not batch or mode != "once":
            return

        # Send in bounded NDJSON chunks respecting the board batch limit (<= 500 records)
        for offset in range(0, len(batch), A.BATCH_MAX_RECORDS):
            chunk = batch[offset:offset + A.BATCH_MAX_RECORDS]
            payload = "".join(json.dumps(env, separators=(",", ":")) + "\n" for env in chunk).encode("utf-8")
            answer, retries = self.batch_pacer.post(
                lambda body=payload: api("POST", "/telemetry/events/batch", body), budget
            )
            if retries:
                stats["postRetries"] = stats.get("postRetries", 0) + retries
            results = answer.get("results") if isinstance(answer, dict) else None
            C.need(
                isinstance(answer, dict) and answer.get("success") is True
                and isinstance(results, list) and len(results) == len(chunk),
                "SESSIONS_BATCH_RESPONSE",
            )
            for res in results:
                if res.get("accepted") is True:
                    stats["duplicates" if res.get("duplicate") else "accepted"] += 1
                else:
                    code = res.get("code")
                    code = code if isinstance(code, str) and C.BOARD_CODE.fullmatch(code) else "UNNAMED"
                    C.need(code != "TELEMETRY_PRODUCT_NOT_DECLARED", "SESSIONS_PRODUCT_NOT_DECLARED")
                    C.need(code != "UNSUPPORTED_SCHEMA_MAJOR", "SESSIONS_SCHEMA_MAJOR")
                    stats["refused"] += 1
                    stats["refusedBy"][code] = stats["refusedBy"].get(code, 0) + 1

        for sid, new_state in pending_updates:
            known[sid] = new_state
        _save_watermarks(marks_path, marks)


# ── doctor probe helper ───────────────────────────────────────────────────────

def probe_hermes_health(environ=None, home=None, *, binary_override=None, docker_image=None,
                        docker_binary=None, runner=None):
    """Evaluate local Hermes binary (or Docker runner), config.yaml, and state.db readiness."""
    hh = hermes_home(environ, home)
    cfg = hh / CONFIG_FILENAME
    db = hh / STATE_DB_FILENAME
    report = {
        "hermesHome": str(hh),
        "configPath": str(cfg),
        "configExists": cfg.is_file(),
        "stateDbExists": db.is_file(),
        "binaryFound": False,
        "binaryTrusted": False,
        "binaryPath": None,
        "isolatesChatFlags": False,
    }
    if docker_image:
        report["dockerImage"] = str(docker_image)
    try:
        bin_path = (
            resolve_docker_binary(docker_binary, environ)
            if docker_image else resolve_hermes_binary(binary_override, environ)
        )
        report["binaryFound"] = True
        report["binaryPath"] = str(bin_path)
        verified = verify_hermes_binary(bin_path)
        report["binaryTrusted"] = True
        report["binarySha256"] = verified["sha256"][:16]
        if runner is not None:
            env = {k: v for k, v in (environ or {}).items()}
            if docker_image:
                report["isolatesChatFlags"] = bool(
                    hermes_docker_isolates(verified["runBinary"], docker_image, env, runner)
                )
            else:
                report["isolatesChatFlags"] = bool(hermes_isolates(verified["runBinary"], env, runner))
    except HermesTrustError:
        pass
    return report
