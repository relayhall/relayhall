"""Client identity & §7.1 client-state report helpers (LC-L1, E1324 §5.3, §5.7, §7.1).

Stdlib-only. Reads bundled `manifest.json` beside `relayhall-connector.pyz` when
packaged, or falls back cleanly to `backend/package.json` in a source checkout.
"""
import json
import os
import platform as _platform
import re
from pathlib import Path

VERSION_RE = re.compile(r"^v?\d{1,6}(\.\d{1,6}){0,3}([.\-+][A-Za-z0-9.\-]{1,24})?$")
SOURCE_DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")

STATE_REPORT_SCHEMA = "rh.connector-client-state/1"
STATUS_VALUES = ("on", "off", "not_supported")
REASON_OFF_POLICY = "off by policy"
REASON_OFF_CHOICE = "off by your choice"
REASON_UNSUPPORTED = "not supported by this harness"


def _bundle_dir_for(script_path=None):
    target = Path(os.path.realpath(str(script_path or __file__)))
    if target.name.lower().endswith(".pyz"):
        return target.parent
    if target.parent.name.lower().endswith(".pyz"):
        return target.parent.parent
    if (target.parent / "manifest.json").is_file() and (target.parent / "relayhall-connector.pyz").is_file():
        return target.parent
    return None


def load_bundle_manifest(script_path=None):
    """Return the parsed bundle manifest.json dict when running from a bundle, else None."""
    bundle_dir = _bundle_dir_for(script_path)
    if bundle_dir is None:
        return None
    try:
        data = json.loads((bundle_dir / "manifest.json").read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _checkout_version(script_path=None):
    target = Path(os.path.realpath(str(script_path or __file__)))
    here = target.parent.parent if target.parent.name.lower().endswith(".pyz") else target.parent
    for base in (here, here.parent):
        pkg = base / "backend" / "package.json"
        if pkg.is_file():
            try:
                version = json.loads(pkg.read_text(encoding="utf-8")).get("version")
                if isinstance(version, str) and version:
                    return version
            except (OSError, ValueError, AttributeError):
                pass
    return "unknown"


def _normalize_platform(name=None):
    raw = (name or _platform.system() or "").strip().lower()
    if raw in ("win32", "windows"):
        return "windows"
    if raw in ("darwin", "macos"):
        return "macos"
    if raw.startswith("linux"):
        return "linux"
    return raw or "unknown"


def _normalize_arch(machine=None):
    raw = (machine or _platform.machine() or "").strip().lower()
    mapping = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "aarch64"}
    return mapping.get(raw, raw or "unknown")


def client_identity(script_path=None, *, platform_name=None, machine_name=None):
    """Return real client version, source digest, runtime details, and platform/arch."""
    manifest = load_bundle_manifest(script_path)
    version = None
    source_digest = None
    commit = None
    runtime_name = "python"
    runtime_version = _platform.python_version()
    runtime_digest = None
    plat = _normalize_platform(platform_name)
    arch = _normalize_arch(machine_name)

    if manifest is not None:
        m_ver = manifest.get("version")
        if isinstance(m_ver, str) and m_ver:
            version = m_ver
        m_sd = manifest.get("sourceDigest")
        if isinstance(m_sd, str) and SOURCE_DIGEST_RE.fullmatch(m_sd):
            source_digest = m_sd
        m_commit = manifest.get("commit")
        if isinstance(m_commit, str) and m_commit:
            commit = m_commit
        runtime = manifest.get("runtime") if isinstance(manifest.get("runtime"), dict) else {}
        if isinstance(runtime.get("name"), str) and runtime["name"]:
            runtime_name = runtime["name"]
        if isinstance(runtime.get("version"), str) and runtime["version"]:
            runtime_version = runtime["version"]
        if isinstance(runtime.get("archiveSha256"), str) and runtime["archiveSha256"]:
            runtime_digest = runtime["archiveSha256"]
        if isinstance(manifest.get("platform"), str) and manifest["platform"]:
            plat = _normalize_platform(manifest["platform"])
        if isinstance(manifest.get("architecture"), str) and manifest["architecture"]:
            arch = _normalize_arch(manifest["architecture"])

    if not version:
        version = _checkout_version(script_path)
    collector_version = version if VERSION_RE.fullmatch(version) else "0.0.0"

    return {
        "version": version,
        "collectorVersion": collector_version,
        "sourceDigest": source_digest,
        "commit": commit,
        "runtimeName": runtime_name,
        "runtimeVersion": runtime_version,
        "runtimeDigest": runtime_digest,
        "platform": plat,
        "architecture": arch,
        "bundled": manifest is not None,
    }


def _component_entry(identity, status, reason=None, extra=None):
    if status not in STATUS_VALUES:
        raise ValueError(f"invalid component status: {status!r}")
    entry = {
        "installedVersion": identity["version"],
        "sourceDigest": identity["sourceDigest"],
        "runtimeName": identity["runtimeName"],
        "runtimeVersion": identity["runtimeVersion"],
        "runtimeDigest": identity["runtimeDigest"],
        "platform": identity["platform"],
        "architecture": identity["architecture"],
        "status": status,
        "reason": reason,
    }
    if extra:
        entry.update(extra)
    return entry


def build_client_state_report(
    manifest,
    *,
    script_path=None,
    platform_name=None,
    machine_name=None,
    mcp_entry_present=True,
    skill_digest=None,
    skill_version=None,
    session_hook_present=False,
    collector_configured=False,
    otlp_relay_on=False,
    wake_ring_on=False,
    policy_reporting_off=False,
    choice_reporting_off=False,
):
    """Build §7.1 client-state report over all seven connector components."""
    identity = client_identity(script_path, platform_name=platform_name, machine_name=machine_name)
    harness = str((manifest or {}).get("harness") or "")
    supports_hook = harness == "claude-code"
    supports_relay = harness in ("claude-code", "codex", "vscode")
    supports_ring = harness in ("claude-code", "codex", "antigravity", "hermes")
    supports_collector = harness in ("claude-code", "codex", "antigravity", "hermes")

    def off_reason(supported, by_policy=False):
        if not supported:
            return REASON_UNSUPPORTED
        if by_policy:
            return REASON_OFF_POLICY
        return REASON_OFF_CHOICE

    skill_info = (manifest or {}).get("skill") if isinstance((manifest or {}).get("skill"), dict) else {}
    skill_ok = bool(skill_info)
    components = {
        "mcpProxy": _component_entry(identity, "on"),
        "harnessMcpEntry": _component_entry(
            identity,
            "on" if mcp_entry_present else "off",
            None if mcp_entry_present else REASON_OFF_CHOICE,
        ),
        "connectionSkill": _component_entry(
            identity,
            "on" if skill_ok else "off",
            None if skill_ok else REASON_OFF_CHOICE,
            extra={
                "version": skill_version or skill_info.get("version") or identity["version"],
                "digest": skill_digest or skill_info.get("sha256"),
            },
        ),
        "sessionHook": _component_entry(
            identity,
            "on" if (supports_hook and session_hook_present) else ("not_supported" if not supports_hook else "off"),
            None if (supports_hook and session_hook_present) else off_reason(supports_hook),
        ),
        "collector": _component_entry(
            identity,
            "on" if (supports_collector and collector_configured and not policy_reporting_off and not choice_reporting_off)
            else ("not_supported" if not supports_collector else "off"),
            None if (supports_collector and collector_configured and not policy_reporting_off and not choice_reporting_off)
            else off_reason(supports_collector, by_policy=policy_reporting_off),
        ),
        "otlpRelay": _component_entry(
            identity,
            "on" if (supports_relay and otlp_relay_on and not policy_reporting_off and not choice_reporting_off)
            else ("not_supported" if not supports_relay else "off"),
            None if (supports_relay and otlp_relay_on and not policy_reporting_off and not choice_reporting_off)
            else off_reason(supports_relay, by_policy=policy_reporting_off),
        ),
        "wakeRing": _component_entry(
            identity,
            "on" if (supports_ring and wake_ring_on) else ("not_supported" if not supports_ring else "off"),
            None if (supports_ring and wake_ring_on) else off_reason(supports_ring),
        ),
    }

    return {
        "schemaVersion": STATE_REPORT_SCHEMA,
        "connectorName": (manifest or {}).get("name"),
        "board": (manifest or {}).get("board"),
        "boardId": (manifest or {}).get("boardId"),
        "harness": harness or None,
        "trustRoot": (manifest or {}).get("trustRoot"),
        "installedVersion": identity["version"],
        "sourceDigest": identity["sourceDigest"],
        "runtimeName": identity["runtimeName"],
        "runtimeVersion": identity["runtimeVersion"],
        "runtimeDigest": identity["runtimeDigest"],
        "platform": identity["platform"],
        "architecture": identity["architecture"],
        "components": components,
    }
