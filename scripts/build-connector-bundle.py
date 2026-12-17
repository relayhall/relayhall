#!/usr/bin/env python3
"""Deterministic, reproducible self-contained connector bundle builder (LC-L0, E1324 §5.3–§5.7, §6.4)."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import posixpath
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PINS_REL = Path("cli") / "connector-bundle-pins.json"
BUILDER_REL = Path("scripts") / "build-connector-bundle.py"
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
ZIP_FILE_MODE = 0o100644 << 16
ZIP_EXEC_MODE = 0o100755 << 16

ONE_LINE_CMD_LAUNCHER = '@"%~dp0runtime\\python.exe" -X utf8 -I "%~dp0relayhall-connector.pyz" %*\r\n'
ONE_LINE_POSIX_LAUNCHER = (
    '#!/usr/bin/env sh\n'
    'HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\n'
    'exec "$HERE/runtime/bin/python3" -I -B "$HERE/relayhall-connector.pyz" "$@"\n'
)
EXCLUDED_CLI_FILES = {
    "connector_testkit.py",
    "connector_fake_harness.py",
    "connector-bundle-pins.json",
    "requirements-ci.txt",
}
PROTOCOL_VERSIONS = {
    "mcp": "2025-03-26",
    "wake": "1",
    "telemetry": "rh.ai.telemetry/1.2",
    "clientState": "1",
}


class BundleBuildError(RuntimeError):
    """Fail-closed builder/verification error."""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_platform_pin(root: Path, platform_key: str) -> dict:
    pins_path = root / PINS_REL
    if not pins_path.is_file():
        raise BundleBuildError(f"missing bundle pins file: {pins_path}")
    data = json.loads(pins_path.read_text(encoding="utf-8"))
    platforms = data.get("platforms") or {}
    if platform_key not in platforms:
        raise BundleBuildError(f"unknown platform {platform_key!r}; expected one of {sorted(platforms)}")
    pin = dict(platforms[platform_key])
    for req in ("platform", "architecture", "runtimeName", "pythonVersion", "archiveFilename", "url", "sha256", "sizeBytes"):
        if req not in pin:
            raise BundleBuildError(f"pin for {platform_key} missing required key {req!r}")
    if "stdlibZip" not in pin and "stdlibDir" not in pin:
        raise BundleBuildError(f"pin for {platform_key} missing required key 'stdlibZip' or 'stdlibDir'")
    return pin


def collect_app_inputs(root: Path) -> list[tuple[str, bytes]]:
    """Collect the exact cli/ application files packaged into relayhall-connector.pyz."""
    cli_dir = root / "cli"
    if not cli_dir.is_dir():
        raise BundleBuildError(f"missing cli directory: {cli_dir}")

    entries: list[tuple[str, bytes]] = []
    cli_entry = cli_dir / "relayhall"
    if not cli_entry.is_file():
        raise BundleBuildError(f"missing CLI entrypoint: {cli_entry}")
    main_bytes = cli_entry.read_bytes().replace(b"\r\n", b"\n")
    entries.append(("__main__.py", main_bytes))

    for path in sorted(cli_dir.iterdir(), key=lambda p: p.name):
        if not path.is_file():
            continue
        name = path.name
        if name == "relayhall" or name in EXCLUDED_CLI_FILES or name.startswith("test_"):
            continue
        if name.endswith(".py"):
            entries.append((name, path.read_bytes().replace(b"\r\n", b"\n")))
        elif name in ("connector_trust_policy.json", "connector-publisher-key.json"):
            entries.append((name, path.read_bytes().replace(b"\r\n", b"\n")))
        elif name in ("relayhall-icon.png", "relayhall-icon.ico"):
            entries.append((name, path.read_bytes()))

    if "relayhall-icon.icns" not in {n for n, _ in entries}:
        png_pair = next(((n, b) for n, b in entries if n == "relayhall-icon.png"), None)
        if png_pair is not None:
            sys.path.insert(0, str(cli_dir))
            try:
                import relayhall_connector_notify as _notify_helper
                entries.append(("relayhall-icon.icns", _notify_helper.build_icns_from_png(png_pair[1])))
            finally:
                if str(cli_dir) in sys.path:
                    sys.path.remove(str(cli_dir))

    entries.sort(key=lambda item: item[0])
    return entries


def compute_source_digest(root: Path, platform_key: str, pin: dict, app_inputs: list[tuple[str, bytes]]) -> tuple[str, str]:
    """Compute §5.3 source digest over app inputs, runtime pin, and builder script."""
    builder_path = root / BUILDER_REL
    builder_sha = sha256_bytes(builder_path.read_bytes().replace(b"\r\n", b"\n"))
    payload = {
        "schema": "rh.connector-source-digest/1",
        "platformKey": platform_key,
        "appInputs": [
            {"path": name, "sha256": sha256_bytes(content)}
            for name, content in app_inputs
        ],
        "runtimePin": {
            "runtimeName": pin["runtimeName"],
            "pythonVersion": pin["pythonVersion"],
            "archiveFilename": pin["archiveFilename"],
            "url": pin["url"],
            "sha256": pin["sha256"],
            "sizeBytes": int(pin["sizeBytes"]),
            "prunePrefixes": list(pin.get("prunePrefixes", [])),
            "pruneExact": list(pin.get("pruneExact", [])),
            **({"archiveFormat": pin["archiveFormat"]} if "archiveFormat" in pin else {}),
            **({"archivePrefix": pin["archivePrefix"]} if "archivePrefix" in pin else {}),
            **({"stdlibDir": pin["stdlibDir"]} if "stdlibDir" in pin else {}),
        },
        "builderSha256": builder_sha,
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return sha256_bytes(encoded), builder_sha


def write_deterministic_zip_bytes(entries: list[tuple[str, bytes, bool]]) -> bytes:
    """Write a reproducible ZIP archive in memory with sorted paths and fixed timestamps."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for arcname, data, executable in sorted(entries, key=lambda row: row[0]):
            info = zipfile.ZipInfo(filename=arcname, date_time=FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 0
            info.external_attr = ZIP_EXEC_MODE if executable else ZIP_FILE_MODE
            zf.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    return buf.getvalue()


def build_pyz_bytes(app_inputs: list[tuple[str, bytes]]) -> bytes:
    entries = [(name, data, name == "__main__.py") for name, data in app_inputs]
    return write_deterministic_zip_bytes(entries)


def verify_pinned_archive(archive_path: Path, pin: dict) -> None:
    expected_sha = str(pin["sha256"]).lower()
    expected_size = int(pin["sizeBytes"])
    actual_size = archive_path.stat().st_size
    if actual_size != expected_size:
        raise BundleBuildError(
            f"runtime archive {archive_path} size mismatch: got {actual_size}, expected {expected_size}"
        )
    actual_sha = sha256_file(archive_path).lower()
    if actual_sha != expected_sha:
        raise BundleBuildError(
            f"runtime archive {archive_path} sha256 mismatch: got {actual_sha}, expected {expected_sha}"
        )


def resolve_runtime_archive(pin: dict, cache_dir: Path | None, offline_zip: Path | None) -> Path:
    if offline_zip is not None:
        if not offline_zip.is_file():
            raise BundleBuildError(f"offline runtime zip not found: {offline_zip}")
        verify_pinned_archive(offline_zip, pin)
        return offline_zip

    if cache_dir is None:
        raise BundleBuildError("--cache-dir or --offline-runtime-zip is required")
    cache_dir.mkdir(parents=True, exist_ok=True)
    cached = cache_dir / pin["archiveFilename"]
    if cached.is_file():
        verify_pinned_archive(cached, pin)
        return cached

    tmp = cache_dir / f".{pin['archiveFilename']}.tmp.{os.getpid()}"
    try:
        req = urllib.request.Request(pin["url"], headers={"User-Agent": "RelayHall-BundleBuilder/1"})
        with urllib.request.urlopen(req, timeout=60) as resp, tmp.open("wb") as out:
            if getattr(resp, "status", 200) != 200:
                raise BundleBuildError(f"runtime download failed: HTTP {resp.status}")
            shutil.copyfileobj(resp, out)
        verify_pinned_archive(tmp, pin)
        tmp.replace(cached)
        return cached
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _should_prune(name: str, prefixes: tuple[str, ...], exact: set[str]) -> bool:
    norm = name.lstrip("./")
    if norm in exact:
        return True
    return any(norm.startswith(pref) for pref in prefixes)


def prune_stdlib_zip(raw_zip: bytes, prefixes: tuple[str, ...], exact: set[str]) -> tuple[bytes, int]:
    """Deterministically prune unused stdlib documentation/GUI/legacy modules."""
    pruned_count = 0
    kept: list[tuple[str, bytes, bool]] = []
    with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as src:
        for info in sorted(src.infolist(), key=lambda i: i.filename):
            if info.is_dir():
                continue
            if _should_prune(info.filename, prefixes, exact):
                pruned_count += 1
                continue
            kept.append((info.filename, src.read(info.filename), False))
    return write_deterministic_zip_bytes(kept), pruned_count


def _extract_pruned_tar_gz(runtime_tar_path: Path, pin: dict) -> tuple[list[tuple[str, bytes, bool]], str, int]:
    prefixes = tuple(pin.get("prunePrefixes", []))
    exact = set(pin.get("pruneExact", []))
    strip_prefix = str(pin.get("archivePrefix") or "")
    stdlib_dir = str(pin.get("stdlibDir") or "lib/python3.13").rstrip("/")

    with tarfile.open(runtime_tar_path, "r:gz") as tf:
        members_by_raw: dict[str, tarfile.TarInfo] = {}
        rel_entries: list[tuple[str, tarfile.TarInfo]] = []
        for member in tf.getmembers():
            if member.isdir():
                continue
            raw_name = member.name.lstrip("./")
            members_by_raw[raw_name] = member
            rel = raw_name[len(strip_prefix):] if (strip_prefix and raw_name.startswith(strip_prefix)) else raw_name
            rel_entries.append((rel, member))

        def resolve_regular(member: tarfile.TarInfo) -> tarfile.TarInfo | None:
            cur = member
            seen = set()
            while cur.issym() or cur.islnk():
                cur_raw = cur.name.lstrip("./")
                if cur_raw in seen:
                    return None
                seen.add(cur_raw)
                if cur.islnk():
                    target_raw = cur.linkname.lstrip("./")
                else:
                    parent = posixpath.dirname(cur_raw)
                    target_raw = posixpath.normpath(posixpath.join(parent, cur.linkname)).lstrip("./")
                nxt = members_by_raw.get(target_raw)
                if nxt is None:
                    return None
                cur = nxt
            return cur if cur.isfile() else None

        runtime_entries: list[tuple[str, bytes, bool]] = []
        stdlib_hashes: list[tuple[str, str]] = []
        total_pruned = 0

        for rel, member in sorted(rel_entries, key=lambda item: item[0]):
            if not rel or rel.startswith("/") or ".." in Path(rel).parts:
                raise BundleBuildError(f"unsafe runtime archive path: {member.name!r}")
            if _should_prune(rel, prefixes, exact):
                total_pruned += 1
                continue
            target = resolve_regular(member)
            if target is None:
                raise BundleBuildError(f"unresolvable runtime link inside {runtime_tar_path}: {member.name!r}")
            fh = tf.extractfile(target)
            if fh is None:
                raise BundleBuildError(f"could not read runtime member: {target.name!r}")
            data = fh.read()
            is_exec = bool(target.mode & 0o111) or rel.startswith("bin/") or ".so" in rel or rel.endswith(".dylib")
            runtime_entries.append((f"runtime/{rel}", data, is_exec))
            if rel.startswith(stdlib_dir + "/"):
                stdlib_hashes.append((rel, sha256_bytes(data)))

    if not stdlib_hashes:
        raise BundleBuildError(f"expected stdlib directory {stdlib_dir!r} inside runtime package")
    stdlib_digest = sha256_bytes(
        json.dumps(stdlib_hashes, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    )
    return runtime_entries, stdlib_digest, total_pruned


def extract_pruned_runtime(runtime_zip_path: Path, pin: dict) -> tuple[list[tuple[str, bytes, bool]], str, int]:
    fmt = str(pin.get("archiveFormat") or "").lower()
    if fmt == "tar.gz" or str(runtime_zip_path).lower().endswith((".tar.gz", ".tgz")):
        return _extract_pruned_tar_gz(runtime_zip_path, pin)

    prefixes = tuple(pin.get("prunePrefixes", []))
    exact = set(pin.get("pruneExact", []))
    stdlib_name = pin["stdlibZip"]
    pth_name = pin.get("pthFile")

    runtime_entries: list[tuple[str, bytes, bool]] = []
    pruned_stdlib_sha = ""
    total_pruned = 0

    with zipfile.ZipFile(runtime_zip_path, "r") as zf:
        for info in sorted(zf.infolist(), key=lambda i: i.filename):
            if info.is_dir():
                continue
            name = info.filename
            if _should_prune(name, prefixes, exact):
                total_pruned += 1
                continue
            data = zf.read(name)
            if name == stdlib_name:
                data, pruned_here = prune_stdlib_zip(data, prefixes, exact)
                total_pruned += pruned_here
                pruned_stdlib_sha = sha256_bytes(data)
            elif name == pth_name:
                # Ensure LF-normalized deterministic ._pth content; isolated -I stays enforced by launcher.
                data = data.replace(b"\r\n", b"\n")
            is_exec = name.lower().endswith((".exe", ".dll", ".pyd"))
            runtime_entries.append((f"runtime/{name}", data, is_exec))

    if not pruned_stdlib_sha:
        raise BundleBuildError(f"expected stdlib archive {stdlib_name!r} inside runtime package")
    return runtime_entries, pruned_stdlib_sha, total_pruned


def build_runtime_notice(pin: dict) -> bytes:
    license_hint = "runtime/LICENSE.txt" if pin["platform"] == "windows" else "runtime/lib/python3.13/LICENSE.txt"
    lines = [
        f"RelayHall Connector Bundled Runtime Notice ({pin['platform']}-{pin['architecture']})",
        f"Runtime: {pin['runtimeName']} {pin['pythonVersion']} ({pin['archiveFilename']})",
        f"Pinned upstream SHA-256: {pin['sha256']}",
        f"Upstream license text is included in {license_hint}.",
        "",
        "Bundled components:",
    ]
    for comp in pin.get("runtimeComponents", []):
        lines.append(f"- {comp['name']} {comp['version']} ({comp['license']}): {', '.join(comp['files'])}")
    return ("\n".join(lines) + "\n").encode("utf-8")


def default_version(root: Path) -> str:
    env_ver = os.environ.get("RELAYHALL_RELEASE_VERSION", "").strip()
    if env_ver:
        return env_ver
    pkg = json.loads((root / "backend" / "package.json").read_text(encoding="utf-8"))
    return str(pkg["version"])


def default_commit(root: Path) -> str:
    env_sha = os.environ.get("RELEASE_SHA", "").strip()
    if env_sha:
        return env_sha
    res = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True, check=False)
    if res.returncode == 0 and res.stdout.strip():
        return res.stdout.strip()
    return "unknown"


def verify_bundle_archive(zip_path: Path, expected_source_digest: str | None = None) -> dict:
    if not zip_path.is_file():
        raise BundleBuildError(f"bundle archive not found: {zip_path}")
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = set(zf.namelist())
        if "manifest.json" not in names:
            raise BundleBuildError(f"{zip_path} missing manifest.json")
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        if expected_source_digest and manifest.get("sourceDigest") != expected_source_digest:
            raise BundleBuildError(
                f"sourceDigest mismatch: {manifest.get('sourceDigest')} != {expected_source_digest}"
            )
        recorded = {item["path"]: item for item in manifest.get("files", [])}
        if not recorded:
            raise BundleBuildError("manifest.json files list is empty")
        if set(recorded) != (names - {"manifest.json"}):
            raise BundleBuildError(
                f"archive entries mismatch manifest.json: extra={sorted((names - {'manifest.json'}) - set(recorded))} "
                f"missing={sorted(set(recorded) - (names - {'manifest.json'}))}"
            )
        for rel, meta in sorted(recorded.items()):
            raw = zf.read(rel)
            if len(raw) != int(meta["size"]) or sha256_bytes(raw) != meta["sha256"]:
                raise BundleBuildError(f"file digest/size mismatch inside {zip_path}: {rel}")
    return manifest


def build_bundle(
    *,
    root: Path,
    platform_key: str,
    version: str,
    commit: str,
    cache_dir: Path | None,
    offline_zip: Path | None,
    out_dir: Path,
    store_dir: Path | None,
    use_reuse_store: bool,
) -> dict:
    pin = load_platform_pin(root, platform_key)
    app_inputs = collect_app_inputs(root)
    source_digest, builder_sha = compute_source_digest(root, platform_key, pin, app_inputs)

    archive_name = f"relayhall-connector-{version}-{platform_key}.zip"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_zip = out_dir / archive_name
    out_manifest = out_dir / f"{archive_name}.manifest.json"
    out_pyz = out_dir / "relayhall-connector.pyz"
    out_sha = out_dir / f"{archive_name}.sha256"

    store_bucket = (store_dir / source_digest / platform_key) if store_dir is not None else None
    if use_reuse_store and store_bucket is not None:
        stored_zip = store_bucket / archive_name
        stored_manifest = store_bucket / f"{archive_name}.manifest.json"
        stored_pyz = store_bucket / "relayhall-connector.pyz"
        if stored_zip.is_file() and stored_manifest.is_file() and stored_pyz.is_file():
            manifest = verify_bundle_archive(stored_zip, expected_source_digest=source_digest)
            if manifest.get("version") == version and manifest.get("commit") == commit:
                shutil.copy2(stored_zip, out_zip)
                shutil.copy2(stored_manifest, out_manifest)
                shutil.copy2(stored_pyz, out_pyz)
                digest_hex = sha256_file(out_zip)
                out_sha.write_text(f"{digest_hex}  {archive_name}\n", encoding="utf-8")
                return {
                    "reused": True,
                    "archivePath": str(out_zip),
                    "archiveSha256": digest_hex,
                    "archiveBytes": out_zip.stat().st_size,
                    "pyzPath": str(out_pyz),
                    "pyzSha256": sha256_file(out_pyz),
                    "manifestPath": str(out_manifest),
                    "sourceDigest": source_digest,
                    "version": version,
                }

    runtime_zip = resolve_runtime_archive(pin, cache_dir, offline_zip)
    pyz_bytes = build_pyz_bytes(app_inputs)
    is_windows = pin["platform"] == "windows"
    launcher_name = "relayhall.cmd" if is_windows else "relayhall"
    launcher_bytes = (ONE_LINE_CMD_LAUNCHER if is_windows else ONE_LINE_POSIX_LAUNCHER).encode("utf-8")
    notice_bytes = build_runtime_notice(pin)
    runtime_entries, pruned_stdlib_sha, pruned_count = extract_pruned_runtime(runtime_zip, pin)

    icon_entries = [
        (name, data, False)
        for name, data in app_inputs
        if name in ("relayhall-icon.png", "relayhall-icon.ico", "relayhall-icon.icns")
    ]
    payload_entries: list[tuple[str, bytes, bool]] = [
        ("relayhall-connector.pyz", pyz_bytes, False),
        (launcher_name, launcher_bytes, True),
        ("NOTICE.runtime.txt", notice_bytes, False),
        *icon_entries,
        *runtime_entries,
    ]
    payload_entries.sort(key=lambda item: item[0])

    manifest_obj = {
        "schemaVersion": "rh.connector-bundle-manifest/1",
        "version": version,
        "commit": commit,
        "platform": pin["platform"],
        "architecture": pin["architecture"],
        "sourceDigest": source_digest,
        "builderSha256": builder_sha,
        "runtime": {
            "name": pin["runtimeName"],
            "version": pin["pythonVersion"],
            "archiveFilename": pin["archiveFilename"],
            "archiveSha256": pin["sha256"],
            "prunedStdlibSha256": pruned_stdlib_sha,
            "prunedEntriesRemoved": pruned_count,
        },
        "appLayer": {
            "filename": "relayhall-connector.pyz",
            "sha256": sha256_bytes(pyz_bytes),
            "size": len(pyz_bytes),
        },
        "launcher": {
            "filename": launcher_name,
            "sha256": sha256_bytes(launcher_bytes),
            "size": len(launcher_bytes),
        },
        "protocolVersions": PROTOCOL_VERSIONS,
        "files": [
            {"path": path, "sha256": sha256_bytes(data), "size": len(data)}
            for path, data, _exec in payload_entries
        ],
    }
    manifest_bytes = (json.dumps(manifest_obj, indent=2, sort_keys=True, ensure_ascii=True) + "\n").encode("utf-8")
    archive_bytes = write_deterministic_zip_bytes([*payload_entries, ("manifest.json", manifest_bytes, False)])

    out_zip.write_bytes(archive_bytes)
    out_manifest.write_bytes(manifest_bytes)
    out_pyz.write_bytes(pyz_bytes)
    archive_sha = sha256_bytes(archive_bytes)
    out_sha.write_text(f"{archive_sha}  {archive_name}\n", encoding="utf-8")

    verify_bundle_archive(out_zip, expected_source_digest=source_digest)

    if store_bucket is not None:
        store_bucket.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out_zip, store_bucket / archive_name)
        shutil.copy2(out_manifest, store_bucket / f"{archive_name}.manifest.json")
        shutil.copy2(out_pyz, store_bucket / "relayhall-connector.pyz")
        shutil.copy2(out_sha, store_bucket / f"{archive_name}.sha256")

    return {
        "reused": False,
        "archivePath": str(out_zip),
        "archiveSha256": archive_sha,
        "archiveBytes": len(archive_bytes),
        "pyzPath": str(out_pyz),
        "pyzSha256": sha256_bytes(pyz_bytes),
        "pyzBytes": len(pyz_bytes),
        "manifestPath": str(out_manifest),
        "sourceDigest": source_digest,
        "prunedEntriesRemoved": pruned_count,
        "version": version,
    }


def verify_reproducible(
    *,
    root: Path,
    platform_key: str,
    version: str,
    commit: str,
    cache_dir: Path | None,
    offline_zip: Path | None,
    out_dir: Path,
    store_dir: Path | None,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="rh-repro-") as td:
        base = Path(td)
        res_a = build_bundle(
            root=root, platform_key=platform_key, version=version, commit=commit,
            cache_dir=cache_dir, offline_zip=offline_zip, out_dir=base / "a",
            store_dir=None, use_reuse_store=False,
        )
        res_b = build_bundle(
            root=root, platform_key=platform_key, version=version, commit=commit,
            cache_dir=cache_dir, offline_zip=offline_zip, out_dir=base / "b",
            store_dir=None, use_reuse_store=False,
        )
        for key in ("archivePath", "pyzPath", "manifestPath"):
            bytes_a = Path(res_a[key]).read_bytes()
            bytes_b = Path(res_b[key]).read_bytes()
            if bytes_a != bytes_b:
                raise BundleBuildError(f"reproducibility failure: {key} differs between fresh builds")

        out_dir.mkdir(parents=True, exist_ok=True)
        for key in ("archivePath", "pyzPath", "manifestPath"):
            shutil.copy2(res_a[key], out_dir / Path(res_a[key]).name)
        sha_src = Path(res_a["archivePath"] + ".sha256")
        shutil.copy2(sha_src, out_dir / sha_src.name)

        if store_dir is not None:
            build_bundle(
                root=root, platform_key=platform_key, version=version, commit=commit,
                cache_dir=cache_dir, offline_zip=offline_zip, out_dir=out_dir,
                store_dir=store_dir, use_reuse_store=False,
            )
            reused_res = build_bundle(
                root=root, platform_key=platform_key, version=version, commit=commit,
                cache_dir=cache_dir, offline_zip=offline_zip, out_dir=out_dir,
                store_dir=store_dir, use_reuse_store=True,
            )
            if not reused_res.get("reused"):
                raise BundleBuildError("reuse store check failed: second lookup did not hit store")
    res_a["reproducible"] = True
    return res_a


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--platform", default="windows-x64")
    parser.add_argument("--version", default="")
    parser.add_argument("--commit", default="")
    parser.add_argument("--cache-dir", type=Path, default=None)
    parser.add_argument("--offline-runtime-zip", type=Path, default=None)
    parser.add_argument("--out-dir", type=Path, default=ROOT / "dist" / "connector-client")
    parser.add_argument("--store-dir", type=Path, default=None)
    parser.add_argument("--no-reuse", action="store_true")
    parser.add_argument("--verify-reproducible", action="store_true")
    parser.add_argument("--verify-bundle", type=Path, default=None)
    args = parser.parse_args()

    root = args.root.resolve()
    try:
        if args.verify_bundle is not None:
            manifest = verify_bundle_archive(args.verify_bundle.resolve())
            print(json.dumps({"verified": True, "sourceDigest": manifest["sourceDigest"], "files": len(manifest["files"])}, indent=2))
            return 0
        version = args.version or default_version(root)
        commit = args.commit or default_commit(root)
        if args.verify_reproducible:
            summary = verify_reproducible(
                root=root, platform_key=args.platform, version=version, commit=commit,
                cache_dir=args.cache_dir, offline_zip=args.offline_runtime_zip,
                out_dir=args.out_dir, store_dir=args.store_dir,
            )
        else:
            summary = build_bundle(
                root=root, platform_key=args.platform, version=version, commit=commit,
                cache_dir=args.cache_dir, offline_zip=args.offline_runtime_zip,
                out_dir=args.out_dir, store_dir=args.store_dir, use_reuse_store=not args.no_reuse,
            )
        print(json.dumps(summary, indent=2))
        return 0
    except BundleBuildError as exc:
        print(f"Bundle build failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
