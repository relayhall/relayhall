"""Per-board installed client layout & launcher management (LC-L1, E1324 §5.7, E1301, E1316).

Stdlib-only. Manages:
  <client_root>/<board_id>/runtimes/<runtime-digest>/
  <client_root>/<board_id>/apps/<source-digest>/
  <client_root>/<board_id>/current  -> apps/<source-digest> (junction/symlink)
  <client_root>/<board_id>/board.json
  <client_root>/boards.json
  <client_root>/bin/relayhall-<alias>(.cmd) & plain relayhall(.cmd) (first board only unless changed explicitly)
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import urllib.parse
from pathlib import Path

BOARD_ID_RE = re.compile(r"^[0-9a-f]{16}$")
HEX_RE = re.compile(r"^[0-9a-f]{16,128}$")
ALIAS_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,48}$")
TRUST_ROOTS = ("publisher", "instance")
BOARDS_REGISTRY = "boards.json"
BOARD_METADATA = "board.json"
RUNTIME_REF_FILE = "runtime.ref"

MULTI_BOARD_BOUNDARY_NOTICE = (
    "Note: Separate board installs do not build a security wall between boards. "
    "Both boards' clients run as your same OS user account, so each could read "
    "another board's keystore entry and alter its client."
)


class LayoutError(Exception):
    """A layout, staging, or launcher error."""


def default_client_root(environ=None, platform_name=None):
    """Per-user client layout root (§5.7) on Windows, macOS, or Linux."""
    env = os.environ if environ is None else environ
    plat = (platform_name or os.sys.platform).lower()
    if plat.startswith("win"):
        base = env.get("LOCALAPPDATA")
        if not base:
            raise LayoutError("LOCALAPPDATA is not set, so the per-user RelayHall client folder cannot be located.")
        return Path(base) / "RelayHall" / "client"
    home = Path(env.get("USERPROFILE") or env.get("HOME") or os.path.expanduser("~"))
    if plat == "darwin":
        return home / "Library" / "Application Support" / "RelayHall" / "client"
    xdg = env.get("XDG_DATA_HOME")
    base_dir = Path(xdg) if xdg else (home / ".local" / "share")
    return base_dir / "relayhall" / "client"


def board_id_for(board_url, instance_key=None):
    """16-hex board folder identifier from instance key fingerprint (or deterministic board origin hash)."""
    if instance_key:
        cleaned = str(instance_key).strip().lower().replace(":", "").replace("-", "").replace(" ", "")
        if HEX_RE.fullmatch(cleaned):
            return cleaned[:16]
        return hashlib.sha256(str(instance_key).strip().encode("utf-8")).hexdigest()[:16]
    parsed = urllib.parse.urlsplit(str(board_url or "").strip())
    origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}" if parsed.scheme and parsed.netloc else str(board_url)
    return hashlib.sha256(f"board:{origin}".encode("utf-8")).hexdigest()[:16]


def default_alias_for(board_url, existing_aliases=()):
    """Derive a clean [a-z0-9-] board launcher alias from the board origin."""
    parsed = urllib.parse.urlsplit(str(board_url or "").strip())
    host = (parsed.hostname or "board").lower()
    port = parsed.port
    raw = f"{host}-{port}" if port else host
    slug = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")[:36] or "board"
    taken = set(existing_aliases)
    if slug not in taken:
        return slug
    idx = 2
    while True:
        candidate = f"{slug[:32]}-{idx}"
        if candidate not in taken:
            return candidate
        idx += 1


def validate_board_alias(alias):
    value = str(alias or "").strip().lower()
    if not ALIAS_RE.fullmatch(value) or value == "default":
        raise LayoutError(f"board alias must match [a-z0-9][a-z0-9-]{{0,48}} and not be 'default', got {alias!r}.")
    return value


def _read_json(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _write_json(path, payload):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _sha256_file(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _safe_rel(rel_path):
    p = Path(rel_path)
    if p.is_absolute() or ".." in p.parts:
        raise LayoutError(f"unsafe relative file path in bundle manifest: {rel_path!r}")
    return p


def _atomic_copy_if_changed(src_path, dest_path, *, executable=False):
    src = Path(src_path)
    dest = Path(dest_path)
    if (
        dest.is_file()
        and not dest.is_symlink()
        and dest.stat().st_size == src.stat().st_size
        and _sha256_file(dest) == _sha256_file(src)
    ):
        if executable and os.name != "nt":
            os.chmod(dest, 0o755)
        return
    tmp = dest.with_name(f".{dest.name}.{os.getpid()}.tmp")
    shutil.copy2(src, tmp)
    if executable and os.name != "nt":
        os.chmod(tmp, 0o755)
    os.replace(tmp, dest)


def _refresh_existing_app_dir(bundle_dir, app_dir, manifest, runtime_digest):
    """Refresh verified manifest, signature, and changed files when sourceDigest matches an existing app dir."""
    bdir = Path(bundle_dir)
    adir = Path(app_dir)
    for item in bdir.iterdir():
        if item.name == "runtime" or not item.is_file():
            continue
        _atomic_copy_if_changed(item, adir / item.name, executable=(item.name == "relayhall"))
    sig_dest = adir / "manifest.json.sig"
    if not (bdir / "manifest.json.sig").is_file() and sig_dest.is_file():
        sig_dest.unlink()
    ref_payload = {
        "runtimeDigest": runtime_digest,
        "runtimeName": manifest["runtime"].get("name"),
        "runtimeVersion": manifest["runtime"].get("version"),
    }
    if _read_json(adir / RUNTIME_REF_FILE) != ref_payload:
        _write_json(adir / RUNTIME_REF_FILE, ref_payload)


def is_installed_app_dir(bundle_dir, client_root, *, manifest=None):
    """True only when `bundle_dir` resolves to `<client_root>/<board_id>/apps/<sourceDigest>` of an installed board."""
    if not bundle_dir or not client_root:
        return False
    try:
        resolved_bundle = Path(bundle_dir).resolve()
        resolved_client = Path(client_root).resolve()
    except OSError:
        return False
    if resolved_bundle.parent.name != "apps":
        return False
    board_dir = resolved_bundle.parent.parent
    if board_dir.parent != resolved_client or not BOARD_ID_RE.fullmatch(board_dir.name):
        return False
    if not (board_dir / BOARD_METADATA).is_file():
        return False
    if manifest is not None:
        expected_digest = str(manifest.get("sourceDigest") or "").lower()
        if not expected_digest or resolved_bundle.name.lower() != expected_digest:
            return False
    return True


def verify_staged_bundle(bundle_dir):
    """Verify manifest.json and every recorded file hash inside an unpacked bundle directory."""
    bdir = Path(bundle_dir)
    manifest_path = bdir / "manifest.json"
    manifest = _read_json(manifest_path)
    if not manifest:
        raise LayoutError(f"bundle manifest.json missing or invalid in {bdir}")
    source_digest = manifest.get("sourceDigest")
    version = manifest.get("version")
    runtime = manifest.get("runtime")
    files = manifest.get("files")
    if not isinstance(source_digest, str) or len(source_digest) != 64:
        raise LayoutError("bundle manifest missing valid 64-hex sourceDigest")
    if not isinstance(version, str) or not version:
        raise LayoutError("bundle manifest missing version")
    if not isinstance(runtime, dict) or not isinstance(runtime.get("archiveSha256"), str):
        raise LayoutError("bundle manifest missing runtime metadata")
    if not isinstance(files, list) or not files:
        raise LayoutError("bundle manifest files list is empty")

    for entry in files:
        rel = _safe_rel(entry.get("path", ""))
        fpath = bdir / rel
        if not fpath.is_file() or fpath.is_symlink():
            raise LayoutError(f"bundle file missing or symlinked: {rel}")
        actual_size = fpath.stat().st_size
        if actual_size != int(entry.get("size", -1)):
            raise LayoutError(f"bundle file size mismatch for {rel}: {actual_size}")
        actual_sha = _sha256_file(fpath)
        if actual_sha != entry.get("sha256"):
            raise LayoutError(f"bundle file sha256 mismatch for {rel}")
    return manifest


def detect_bundle_dir(script_path=None, explicit_dir=None):
    """Return verified unpacked bundle Path when running from or given a bundle, else None."""
    candidates = []
    if explicit_dir:
        candidates.append(Path(explicit_dir))
    elif script_path:
        resolved = Path(os.path.realpath(str(script_path)))
        if resolved.name.lower().endswith(".pyz"):
            candidates.append(resolved.parent)
        elif resolved.parent.name.lower().endswith(".pyz"):
            candidates.append(resolved.parent.parent)
    for cand in candidates:
        if (cand / "manifest.json").is_file() and (cand / "relayhall-connector.pyz").is_file() and (cand / "runtime").is_dir():
            return cand
        if explicit_dir:
            raise LayoutError(f"--bundle-dir {cand} does not contain manifest.json, relayhall-connector.pyz, and runtime/")
    return None


def switch_dir_link(target_dir, link_path, platform_name=None):
    """Point `link_path` at `target_dir` using a Windows directory junction or POSIX symlink."""
    target = Path(target_dir).resolve()
    link = Path(link_path)
    link.parent.mkdir(parents=True, exist_ok=True)
    plat = (platform_name or os.sys.platform).lower()

    if os.name == "nt":
        nxt = link.with_name(f".{link.name}.next.{os.getpid()}")
        old = link.with_name(f".{link.name}.old.{os.getpid()}")
        for stale in (nxt, old):
            if stale.exists() or stale.is_symlink():
                _remove_dir_link(stale, plat)
        res = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(nxt), str(target)],
            capture_output=True, text=True, check=False,
        )
        if res.returncode != 0:
            raise LayoutError(f"could not create Windows junction {link}: {res.stderr.strip() or res.stdout.strip()}")
        if link.exists() or link.is_symlink():
            os.replace(link, old)
        os.replace(nxt, link)
        if old.exists() or old.is_symlink():
            _remove_dir_link(old, plat)
        return link

    tmp = link.with_name(f".{link.name}.next.{os.getpid()}")
    if tmp.exists() or tmp.is_symlink():
        tmp.unlink()
    os.symlink(str(target), str(tmp), target_is_directory=True)
    os.replace(tmp, link)
    return link


def _remove_dir_link(link_path, platform_name=None):
    link = Path(link_path)
    if os.name == "nt":
        if link.is_dir() and not link.is_symlink():
            subprocess.run(["cmd", "/c", "rmdir", str(link)], capture_output=True, check=False)
            return
    try:
        link.unlink()
    except IsADirectoryError:
        link.rmdir()
    except FileNotFoundError:
        pass


def _launcher_filename(name, platform_name):
    return f"{name}.cmd" if (platform_name or os.sys.platform).lower().startswith("win") else name


def _write_launcher(bin_dir, launcher_name, current_dir, platform_name):
    plat = (platform_name or os.sys.platform).lower()
    bin_dir = Path(bin_dir)
    bin_dir.mkdir(parents=True, exist_ok=True)
    path = bin_dir / _launcher_filename(launcher_name, plat)
    if plat.startswith("win"):
        content = f'@echo off\r\n"{Path(current_dir) / "relayhall.cmd"}" %*\r\n'
        path.write_text(content, encoding="utf-8")
    else:
        py = Path(current_dir) / "runtime" / "bin" / "python3"
        if not py.exists():
            py = Path(current_dir) / "runtime" / "python3"
        pyz = Path(current_dir) / "relayhall-connector.pyz"
        content = f'#!/usr/bin/env sh\nexec "{py}" -I -B "{pyz}" "$@"\n'
        path.write_text(content, encoding="utf-8")
        try:
            os.chmod(path, 0o755)
        except OSError:
            pass
    return path


def update_windows_user_path(bin_dir, add=True):
    """Idempotently add or remove `bin_dir` from HKCU\\Environment\\Path on Windows."""
    if not os.sys.platform.startswith("win"):
        return False
    import winreg  # Windows only

    norm_target = os.path.normcase(os.path.normpath(str(bin_dir)))
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
        try:
            current_val, reg_type = winreg.QueryValueEx(key, "Path")
        except FileNotFoundError:
            current_val, reg_type = "", winreg.REG_EXPAND_SZ
        parts = [p for p in str(current_val).split(";") if p.strip()]
        kept = [p for p in parts if os.path.normcase(os.path.normpath(p)) != norm_target]
        if add:
            if len(kept) == len(parts):
                kept.append(str(bin_dir))
            else:
                return False
        else:
            if len(kept) == len(parts):
                return False
        new_val = ";".join(kept)
        winreg.SetValueEx(key, "Path", 0, reg_type, new_val)
        return True


def _load_registry(client_root):
    reg = _read_json(Path(client_root) / BOARDS_REGISTRY)
    if reg and isinstance(reg.get("boards"), dict):
        return reg
    return {"schemaVersion": "rh.client-boards/1", "defaultBoardId": None, "boards": {}}


def _save_registry(client_root, reg):
    _write_json(Path(client_root) / BOARDS_REGISTRY, reg)


def stage_and_install_bundle(
    client_root,
    board_url,
    bundle_dir,
    *,
    instance_key=None,
    instance_public_key=None,
    served_set_sequence=None,
    trust_root="publisher",
    board_alias=None,
    platform_name=None,
    link_fn=None,
    path_fn=None,
    now_iso=None,
):
    """Verify & install a self-contained bundle under `<client_root>/<board_id>/` (§5.7)."""
    if trust_root not in TRUST_ROOTS:
        raise LayoutError(f"trust root must be one of {TRUST_ROOTS}, got {trust_root!r}")
    manifest = verify_staged_bundle(bundle_dir)
    plat = (platform_name or os.sys.platform).lower()
    link = link_fn or (lambda tgt, lnk: switch_dir_link(tgt, lnk, plat))

    client_root = Path(client_root)
    client_root.mkdir(parents=True, exist_ok=True)
    board_id = board_id_for(board_url, instance_key)
    board_dir = client_root / board_id
    runtime_digest = str(manifest["runtime"]["archiveSha256"]).lower()
    source_digest = str(manifest["sourceDigest"]).lower()
    runtime_dir = board_dir / "runtimes" / runtime_digest
    app_dir = board_dir / "apps" / source_digest
    current_dir = board_dir / "current"

    # 1. Runtime layer: install once per digest under this board (shared across app updates).
    if not runtime_dir.is_dir():
        staging_rt = board_dir / "runtimes" / f".staging-{runtime_digest[:12]}-{os.getpid()}"
        if staging_rt.exists():
            shutil.rmtree(staging_rt, ignore_errors=True)
        staging_rt.mkdir(parents=True, exist_ok=True)
        src_rt = Path(bundle_dir) / "runtime"
        shutil.copytree(src_rt, staging_rt, dirs_exist_ok=True)
        if os.name != "nt":
            for exe_candidate in (staging_rt / "bin").glob("python*"):
                if exe_candidate.is_file() and not exe_candidate.is_symlink():
                    os.chmod(exe_candidate, 0o755)
            for lib_candidate in (staging_rt / "lib").glob("libpython*"):
                if lib_candidate.is_file() and not lib_candidate.is_symlink():
                    os.chmod(lib_candidate, 0o755)
        if runtime_dir.exists():
            shutil.rmtree(staging_rt, ignore_errors=True)
        else:
            os.replace(staging_rt, runtime_dir)

    # 2. Application layer: pyz, launcher, manifest, notice, optional manifest.sig, runtime link + ref.
    if not app_dir.is_dir():
        staging_app = board_dir / "apps" / f".staging-{source_digest[:12]}-{os.getpid()}"
        if staging_app.exists():
            shutil.rmtree(staging_app, ignore_errors=True)
        staging_app.mkdir(parents=True, exist_ok=True)
        for item in Path(bundle_dir).iterdir():
            if item.name == "runtime":
                continue
            if item.is_file():
                shutil.copy2(item, staging_app / item.name)
        posix_launcher = staging_app / "relayhall"
        if os.name != "nt" and posix_launcher.is_file() and not posix_launcher.is_symlink():
            os.chmod(posix_launcher, 0o755)
        _write_json(staging_app / RUNTIME_REF_FILE, {
            "runtimeDigest": runtime_digest,
            "runtimeName": manifest["runtime"].get("name"),
            "runtimeVersion": manifest["runtime"].get("version"),
        })
        if app_dir.exists():
            shutil.rmtree(staging_app, ignore_errors=True)
            _refresh_existing_app_dir(bundle_dir, app_dir, manifest, runtime_digest)
        else:
            os.replace(staging_app, app_dir)
    else:
        _refresh_existing_app_dir(bundle_dir, app_dir, manifest, runtime_digest)
    link(runtime_dir, app_dir / "runtime")

    # 3. Switch this board's `current` link/junction atomically; never touch other boards.
    link(app_dir, current_dir)

    # 4. Register board and create per-board + (only if first board) plain `relayhall` launcher.
    reg = _load_registry(client_root)
    existing = reg["boards"].get(board_id) or {}
    other_aliases = {
        info["alias"] for bid, info in reg["boards"].items()
        if bid != board_id and isinstance(info, dict) and info.get("alias")
    }
    if board_alias:
        alias = validate_board_alias(board_alias)
        if alias in other_aliases:
            raise LayoutError(f"board alias {alias!r} is already used by another installed board.")
    else:
        prev_alias = existing.get("alias")
        alias = prev_alias if (isinstance(prev_alias, str) and prev_alias not in other_aliases) else default_alias_for(board_url, other_aliases)

    default_board_id = reg.get("defaultBoardId")
    claimed_default = default_board_id is None or default_board_id == board_id
    if default_board_id is None:
        reg["defaultBoardId"] = board_id

    bin_dir = client_root / "bin"
    launcher_name = f"relayhall-{alias}"
    board_launcher = _write_launcher(bin_dir, launcher_name, current_dir, plat)
    if claimed_default:
        _write_launcher(bin_dir, "relayhall", current_dir, plat)
    if path_fn is not None:
        path_fn(bin_dir, True)
    else:
        update_windows_user_path(bin_dir, add=True)

    existing_board = _read_json(board_dir / BOARD_METADATA) or {}
    existing_trust = existing_board.get("trustRoot") or existing.get("trustRoot")
    if existing_trust and existing_trust != trust_root:
        raise LayoutError(
            f"board {board_url} is already installed with trust root {existing_trust!r}; "
            "switching trust root requires uninstall / a new pairing."
        )
    stamp = now_iso or existing_board.get("installedAt") or existing.get("installedAt") or ""
    prior_seq = existing_board.get("lastServedSetSequence") or 0
    next_seq = max(int(prior_seq), int(served_set_sequence)) if served_set_sequence is not None else int(prior_seq)
    prev_digest = existing_board.get("sourceDigest")
    prev_version = existing_board.get("installedVersion")
    switching_digest = bool(prev_digest and prev_digest != source_digest)
    switching_release = switching_digest or bool(prev_version and prev_version != manifest["version"])
    history = list(existing_board.get("installHistory") or [])
    if switching_release:
        history.append({
            "version": prev_version,
            "sourceDigest": prev_digest,
            "runtimeDigest": existing_board.get("runtimeDigest"),
            "replacedAt": stamp,
        })
    board_record = {
        "schemaVersion": "rh.client-board/1",
        "boardId": board_id,
        "board": board_url,
        "alias": alias,
        "trustRoot": existing_trust or trust_root,
        "instanceKeyFingerprint": instance_key or existing_board.get("instanceKeyFingerprint"),
        "instancePublicKey": instance_public_key or existing_board.get("instancePublicKey"),
        "lastServedSetSequence": next_seq,
        "installedVersion": manifest["version"],
        "sourceDigest": source_digest,
        "runtimeDigest": runtime_digest,
        "previousSourceDigest": prev_digest if switching_release else existing_board.get("previousSourceDigest"),
        "previousVersion": prev_version if switching_release else existing_board.get("previousVersion"),
        "installHistory": history[-10:],
        "installedAt": existing_board.get("installedAt") or existing.get("installedAt") or stamp,
        "updatedAt": stamp,
    }
    _write_json(board_dir / BOARD_METADATA, board_record)
    reg["boards"][board_id] = {
        "boardId": board_id,
        "board": board_url,
        "alias": alias,
        "trustRoot": board_record["trustRoot"],
        "launcher": launcher_name,
        "isDefault": reg.get("defaultBoardId") == board_id,
    }
    _save_registry(client_root, reg)

    py_rel = Path("runtime") / ("python.exe" if plat.startswith("win") else ("bin/python3" if (current_dir / "runtime" / "bin" / "python3").exists() else "python3"))
    pyw_rel = Path("runtime") / ("pythonw.exe" if plat.startswith("win") else py_rel.relative_to("runtime"))
    return {
        "boardId": board_id,
        "board": board_url,
        "alias": alias,
        "trustRoot": board_record["trustRoot"],
        "instanceKeyFingerprint": board_record["instanceKeyFingerprint"],
        "installedVersion": manifest["version"],
        "sourceDigest": source_digest,
        "runtimeDigest": runtime_digest,
        "clientRoot": str(client_root),
        "boardDir": str(board_dir),
        "runtimeDir": str(runtime_dir),
        "appDir": str(app_dir),
        "currentDir": str(current_dir),
        "pythonPath": str(current_dir / py_rel),
        "pythonwPath": str(current_dir / pyw_rel),
        "scriptPath": str(current_dir / "relayhall-connector.pyz"),
        "binDir": str(bin_dir),
        "launcherPath": str(board_launcher),
        "defaultClaimed": claimed_default,
        "defaultBoardId": reg["defaultBoardId"],
    }


def set_default_board(client_root, selector, platform_name=None):
    """Explicitly move plain `relayhall` launcher to `selector` (alias, boardId, or board URL; E1316)."""
    plat = (platform_name or os.sys.platform).lower()
    client_root = Path(client_root)
    reg = _load_registry(client_root)
    boards = reg.get("boards") or {}
    sel = str(selector or "").strip()
    match_id = None
    for bid, info in boards.items():
        if sel in (bid, info.get("alias"), info.get("board")):
            match_id = bid
            break
    if not match_id:
        raise LayoutError(f"no installed board matches {selector!r}.")
    current_dir = client_root / match_id / "current"
    if not current_dir.exists():
        raise LayoutError(f"board {match_id} has no `current` client installed.")
    bin_dir = client_root / "bin"
    plain_path = _write_launcher(bin_dir, "relayhall", current_dir, plat)
    reg["defaultBoardId"] = match_id
    for bid, info in boards.items():
        info["isDefault"] = (bid == match_id)
    _save_registry(client_root, reg)
    return {"boardId": match_id, "alias": boards[match_id].get("alias"), "board": boards[match_id].get("board"), "launcherPath": str(plain_path)}


def rollback_board_bundle(
    client_root,
    board_id,
    *,
    platform_name=None,
    link_fn=None,
    path_fn=None,
    now_iso="",
):
    """Atomically switch `<board_id>/current` back to the prior verified app layer."""
    plat = (platform_name or os.sys.platform).lower()
    link = link_fn or _default_link
    client_root = Path(client_root)
    board_dir = client_root / board_id
    board_record = _read_json(board_dir / BOARD_METADATA)
    if not isinstance(board_record, dict):
        raise LayoutError(f"ROLLBACK_UNAVAILABLE: board metadata missing for {board_id}.")
    target_digest = board_record.get("previousSourceDigest")
    cur_digest = board_record.get("sourceDigest")
    if not isinstance(target_digest, str) or len(target_digest) != 64 or target_digest == cur_digest:
        raise LayoutError("ROLLBACK_UNAVAILABLE: no previous verified bundle digest recorded for rollback.")

    target_app_dir = board_dir / "apps" / target_digest
    if not target_app_dir.is_dir():
        raise LayoutError(f"ROLLBACK_UNAVAILABLE: previous app layer {target_digest[:12]} is missing.")
    try:
        manifest = verify_staged_bundle(target_app_dir)
    except LayoutError as error:
        raise LayoutError(f"ROLLBACK_INTEGRITY_FAILED: {error}") from None

    runtime_ref = _read_json(target_app_dir / RUNTIME_REF_FILE) or {}
    runtime_digest = runtime_ref.get("runtimeDigest")
    if not isinstance(runtime_digest, str) or not (board_dir / "runtimes" / runtime_digest).is_dir():
        raise LayoutError("ROLLBACK_INTEGRITY_FAILED: previous runtime layer is missing.")
    if manifest.get("sourceDigest") != target_digest:
        raise LayoutError("ROLLBACK_INTEGRITY_FAILED: bundle manifest sourceDigest mismatch.")

    link(board_dir / "runtimes" / runtime_digest, target_app_dir / "runtime")
    current_dir = board_dir / "current"
    link(target_app_dir, current_dir)

    reg = _load_registry(client_root)
    info = reg["boards"].get(board_id) or {}
    alias = board_record.get("alias") or info.get("alias") or default_alias_for(board_record.get("board"))
    bin_dir = client_root / "bin"
    launcher_name = f"relayhall-{alias}"
    board_launcher = _write_launcher(bin_dir, launcher_name, current_dir, plat)
    if reg.get("defaultBoardId") == board_id:
        _write_launcher(bin_dir, "relayhall", current_dir, plat)
    if path_fn is not None:
        path_fn(bin_dir, True)
    else:
        update_windows_user_path(bin_dir, add=True)

    cur_version = board_record.get("installedVersion")
    updated = dict(board_record)
    updated["installedVersion"] = manifest["version"]
    updated["sourceDigest"] = target_digest
    updated["runtimeDigest"] = runtime_digest
    updated["previousSourceDigest"] = cur_digest
    updated["previousVersion"] = cur_version
    updated["rolledBackAt"] = now_iso
    updated["updatedAt"] = now_iso or board_record.get("updatedAt", "")
    _write_json(board_dir / BOARD_METADATA, updated)

    return {
        "boardId": board_id,
        "board": board_record.get("board"),
        "alias": alias,
        "rolledBackFromVersion": cur_version,
        "rolledBackFromDigest": cur_digest,
        "installedVersion": manifest["version"],
        "sourceDigest": target_digest,
        "runtimeDigest": runtime_digest,
        "currentDir": str(current_dir),
        "launcherPath": str(board_launcher),
    }


def list_boards(client_root):
    reg = _load_registry(client_root)
    out = []
    for bid in sorted(reg.get("boards") or {}):
        info = dict(reg["boards"][bid])
        meta = _read_json(Path(client_root) / bid / BOARD_METADATA) or {}
        info["installedVersion"] = meta.get("installedVersion")
        info["sourceDigest"] = meta.get("sourceDigest")
        info["runtimeDigest"] = meta.get("runtimeDigest")
        info["currentDir"] = str(Path(client_root) / bid / "current")
        info["isDefault"] = (reg.get("defaultBoardId") == bid)
        out.append(info)
    return out


def remove_board_launcher(client_root, board_id, *, platform_name=None, path_fn=None):
    """Clean up a board's launcher on uninstall when no connectors remain on that board."""
    plat = (platform_name or os.sys.platform).lower()
    client_root = Path(client_root)
    reg = _load_registry(client_root)
    boards = reg.get("boards") or {}
    info = boards.pop(board_id, None)
    if not info:
        return False
    bin_dir = client_root / "bin"
    per_board = bin_dir / _launcher_filename(f"relayhall-{info.get('alias')}", plat)
    try:
        per_board.unlink()
    except FileNotFoundError:
        pass
    if reg.get("defaultBoardId") == board_id:
        reg["defaultBoardId"] = None
        plain = bin_dir / _launcher_filename("relayhall", plat)
        try:
            plain.unlink()
        except FileNotFoundError:
            pass
    _save_registry(client_root, reg)
    if not boards:
        if path_fn is not None:
            path_fn(bin_dir, False)
        else:
            update_windows_user_path(bin_dir, add=False)
    return True
