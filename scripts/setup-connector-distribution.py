#!/usr/bin/env python3
"""Automate connector publisher key provisioning, bundle signing, and server checks."""
from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "cli"))
sys.path.insert(0, str(ROOT / "scripts"))

import relayhall_connector_signing as signing  # noqa: E402


class SetupError(RuntimeError):
    """Fail-closed setup/signing error with actionable message."""


def _is_inside_dir(candidate: Path, parent: Path) -> bool:
    try:
        candidate.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _run_checked(cmd: list[str], *, capture_bytes: bool = False) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        out = proc.stdout.decode("utf-8", errors="replace").strip()
        raise SetupError(f"command failed ({' '.join(cmd)}): {err or out or proc.returncode}")
    if not capture_bytes and proc.stdout:
        proc.stdout = proc.stdout.decode("utf-8", errors="replace")  # type: ignore[assignment]
    return proc


def _lock_private_key_permissions(key_path: Path) -> None:
    if os.name == "nt":
        user = os.environ.get("USERNAME") or os.getlogin()
        _run_checked(["icacls", str(key_path), "/inheritance:r", "/grant:r", f"{user}:(R,W)"])
    else:
        os.chmod(key_path, 0o600)


def _extract_spki_b64_and_raw(key_path: Path) -> tuple[str, bytes]:
    proc = _run_checked(
        ["openssl", "pkey", "-in", str(key_path), "-pubout", "-outform", "DER"],
        capture_bytes=True,
    )
    spki_der = bytes(proc.stdout)
    raw_pub = signing.parse_ed25519_public_key(spki_der)
    return base64.b64encode(spki_der).decode("ascii"), raw_pub


def _publisher_key_path(root: Path, override: str | None) -> Path:
    return Path(override).resolve() if override else (root / "cli" / signing.PUBLISHER_KEY_FILE)


def cmd_init_publisher_key(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    key_out = Path(args.key_out).expanduser().resolve()
    if _is_inside_dir(key_out, root):
        raise SetupError(
            f"Refusing to place private publisher key inside repository ({key_out}). "
            "Store it in an offline/user directory outside git (e.g. ~/.relayhall-signing/publisher-private.key)."
        )

    if key_out.exists() and not args.force:
        raise SetupError(f"Key already exists at {key_out} (pass --force only if rotating).")

    key_out.parent.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        os.chmod(key_out.parent, 0o700)

    _run_checked(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(key_out)])
    _lock_private_key_permissions(key_out)

    spki_b64, raw_pub = _extract_spki_b64_and_raw(key_out)
    fp = signing.key_fingerprint(raw_pub)

    pub_out = Path(args.pub_out).expanduser().resolve() if args.pub_out else key_out.with_name("publisher-public.pem")
    _run_checked(["openssl", "pkey", "-in", str(key_out), "-pubout", "-out", str(pub_out)])

    if args.write_repo_key:
        repo_key_file = _publisher_key_path(root, args.publisher_key_file)
        payload = {
            "schemaVersion": "rh.connector-publisher-key/1",
            "keyId": args.key_id,
            "algorithm": "Ed25519",
            "publicKeyBase64": spki_b64,
            "note": "Public Ed25519 verification key for signed Path A connector client manifests.",
        }
        repo_key_file.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "ok": True,
                "privateKeyPath": str(key_out),
                "publicPemPath": str(pub_out),
                "keyId": args.key_id,
                "publicKeyBase64": spki_b64,
                "publicKeyFingerprint": fp,
                "wroteRepoKeyFile": bool(args.write_repo_key),
            },
            indent=2,
        )
    )
    return 0


def _locate_built_artifacts(root: Path, platform: str, version: str | None) -> tuple[Path, Path]:
    plat_dir = root / "dist" / "connector-client" / platform
    if not plat_dir.is_dir():
        raise SetupError(f"Built platform directory not found: {plat_dir}")
    if version:
        zip_path = plat_dir / f"relayhall-connector-{version}-{platform}.zip"
        manifest_path = plat_dir / f"relayhall-connector-{version}-{platform}.zip.manifest.json"
        if not zip_path.is_file() or not manifest_path.is_file():
            raise SetupError(f"Expected built archive/manifest for {version} ({platform}) in {plat_dir}")
        return zip_path, manifest_path

    manifests = sorted(plat_dir.glob(f"relayhall-connector-*-{platform}.zip.manifest.json"))
    if len(manifests) != 1:
        raise SetupError(f"Expected 1 manifest in {plat_dir}, found {len(manifests)}; pass --version explicitly.")
    manifest_path = manifests[0]
    zip_path = plat_dir / manifest_path.name[: -len(".manifest.json")]
    if not zip_path.is_file():
        raise SetupError(f"Archive matching {manifest_path.name} missing at {zip_path}")
    return zip_path, manifest_path


def _sign_bytes_with_openssl(key_path: Path, message: bytes) -> bytes:
    with tempfile.TemporaryDirectory(prefix="rh-sign-") as tmp_dir:
        tmp = Path(tmp_dir)
        msg_path = tmp / "payload.bin"
        sig_path = tmp / "payload.sig"
        msg_path.write_bytes(message)
        _run_checked(
            ["openssl", "pkeyutl", "-sign", "-inkey", str(key_path), "-rawin", "-in", str(msg_path), "-out", str(sig_path)],
            capture_bytes=True,
        )
        sig_bytes = sig_path.read_bytes()
    if len(sig_bytes) != 64:
        raise SetupError(f"Expected 64-byte Ed25519 signature, got {len(sig_bytes)} bytes")
    return sig_bytes


def cmd_sign_bundle(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    key_path = Path(args.key).expanduser().resolve()
    if not key_path.is_file():
        raise SetupError(f"Private publisher key not found: {key_path}")
    if _is_inside_dir(key_path, root):
        raise SetupError(f"Refusing to read a private key stored inside repository: {key_path}")

    pub_json_path = _publisher_key_path(root, args.publisher_key_file)
    repo_pub_meta = json.loads(pub_json_path.read_text(encoding="utf-8"))
    repo_pub_raw = signing.load_bundled_publisher_public_key(override_path=pub_json_path)
    _, key_pub_raw = _extract_spki_b64_and_raw(key_path)
    if key_pub_raw != repo_pub_raw:
        raise SetupError(
            "Private key public half does not match cli/connector-publisher-key.json "
            f"(key={signing.key_fingerprint(key_pub_raw)[:12]} != repo={signing.key_fingerprint(repo_pub_raw)[:12]})."
        )

    if not args.skip_build:
        build_cmd = [
            sys.executable,
            str(root / "scripts" / "build-connector-bundle.py"),
            "--platform",
            args.platform,
            "--version",
            args.version,
            "--commit",
            args.commit,
            "--out-dir",
            str(root / "dist" / "connector-client" / args.platform),
            "--verify-reproducible",
        ]
        if args.offline_runtime_zip:
            build_cmd.extend(["--offline-runtime-zip", args.offline_runtime_zip])
        else:
            cache_dir = Path(args.cache_dir).expanduser() if args.cache_dir else (Path.home() / ".cache" / "relayhall-connector-bundles")
            build_cmd.extend(["--cache-dir", str(cache_dir)])
        res = subprocess.run(build_cmd, cwd=root, check=False)
        if res.returncode != 0:
            raise SetupError(f"Bundle build failed with exit code {res.returncode}")

    zip_path, manifest_path = _locate_built_artifacts(root, args.platform, args.version)
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    source_digest = str(manifest.get("sourceDigest") or "").strip()
    if not source_digest:
        raise SetupError(f"Manifest {manifest_path} is missing sourceDigest")

    canonical = signing.canonical_manifest_bytes(manifest)
    sig_bytes = _sign_bytes_with_openssl(key_path, canonical)
    if not signing.verify_ed25519(repo_pub_raw, canonical, sig_bytes):
        raise SetupError("Internal verification failed immediately after signing manifest")

    envelope = {
        "schemaVersion": signing.MANIFEST_SIG_SCHEMA,
        "algorithm": "Ed25519",
        "signerKind": "publisher",
        "keyId": str(repo_pub_meta.get("keyId") or args.key_id),
        "publicKeyFingerprint": signing.key_fingerprint(repo_pub_raw),
        "signatureBase64": base64.b64encode(sig_bytes).decode("ascii"),
    }
    sig_text = json.dumps(envelope, indent=2) + "\n"

    # Write sidecar signature next to built bundle manifest and under committed client-signatures/
    local_sig_path = manifest_path.with_name(manifest_path.name + ".sig")
    local_sig_path.write_text(sig_text, encoding="utf-8")

    committed_dir = root / "client-signatures" / source_digest
    committed_dir.mkdir(parents=True, exist_ok=True)
    committed_manifest = committed_dir / f"{args.platform}.manifest.json"
    committed_sig = committed_dir / f"{args.platform}.manifest.json.sig"
    committed_manifest.write_bytes(manifest_bytes)
    committed_sig.write_text(sig_text, encoding="utf-8")

    # Verify extracted archive + committed signatures fail-closed using check-connector-signatures.
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        'check_connector_signatures',
        root / 'scripts' / 'check-connector-signatures.py',
    )
    assert spec and spec.loader
    checker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(checker)

    with tempfile.TemporaryDirectory(prefix="rh-verify-") as tmp_dir:
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(tmp_dir)
        verify_res = checker.verify_signatures_tree(
            root,
            publisher_key_override=pub_json_path,
            bundle_dir=Path(tmp_dir),
            source_digest=source_digest,
        )

    print(
        json.dumps(
            {
                "ok": True,
                "platform": args.platform,
                "version": manifest.get("version"),
                "sourceDigest": source_digest,
                "zipPath": str(zip_path),
                "localSigPath": str(local_sig_path),
                "committedManifest": str(committed_manifest),
                "committedSig": str(committed_sig),
                "verifiedDigests": verify_res,
            },
            indent=2,
        )
    )
    return 0


def _http_json(url: str, token: str | None = None) -> tuple[int, dict]:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body)
        except Exception:
            parsed = {"rawBody": body}
        return exc.code, parsed


def cmd_check_server(args: argparse.Namespace) -> int:
    base = args.url.rstrip("/")
    if not base.endswith("/api"):
        api_base = f"{base}/api"
    else:
        api_base = base

    served_code, served_body = _http_json(f"{api_base}/connectors/client/served-set")
    raw_platforms = served_body.get("platforms")
    if isinstance(raw_platforms, dict):
        served_platforms = sorted(str(k) for k in raw_platforms.keys())
    elif isinstance(raw_platforms, list):
        served_platforms = [p.get("platform") for p in raw_platforms if isinstance(p, dict) and p.get("platform")]
    else:
        served_platforms = []
    report: dict[str, object] = {
        "apiBase": api_base,
        "servedSetStatus": served_code,
        "servedSet": {
            "schemaVersion": served_body.get("schemaVersion"),
            "sequence": served_body.get("sequence"),
            "platforms": served_platforms,
            "error": served_body.get("error"),
            "code": served_body.get("code"),
        },
    }

    remediations: list[str] = []
    if served_code == 503:
        remediations.append("Server Admin: set RELAYHALL_CONNECTOR_SIGNING_KEY on relayhall-backend and restart.")
    elif served_code != 200:
        remediations.append(f"Served-set returned HTTP {served_code}; verify relayhall-backend availability.")
    elif not report["servedSet"]["platforms"]:  # type: ignore[index]
        remediations.append(
            "Mount or bake signed dist/connector-client, client-signatures/, and cli/connector-publisher-key.json into relayhall-backend."
        )

    if args.token:
        st_code, st_body = _http_json(f"{api_base}/connectors/client/status", token=args.token)
        report["statusEndpointCode"] = st_code
        report["status"] = {
            "configured": st_body.get("configured"),
            "publisherKeyConfigured": st_body.get("publisherKeyConfigured"),
            "availablePlatforms": st_body.get("platforms"),
            "missingBundlePlatforms": st_body.get("missingBundlePlatforms"),
            "message": st_body.get("message"),
        }
        if st_code == 200:
            if not st_body.get("publisherKeyConfigured"):
                remediations.append(
                    "Mount cli/connector-publisher-key.json at RELAYHALL_CONNECTOR_PUBLISHER_KEY_FILE inside relayhall-backend."
                )
            missing = st_body.get("missingBundlePlatforms") or []
            if missing:
                remediations.append(
                    f"Build & sign bundles (scripts/setup-connector-distribution.py sign-bundle) for: {', '.join(missing)}"
                )

    report["ok"] = served_code == 200 and bool(report["servedSet"]["platforms"])  # type: ignore[index]
    report["remediations"] = remediations
    print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(ROOT), help="Repository root directory")
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init-publisher-key", help="Generate offline Ed25519 publisher keypair outside git")
    p_init.add_argument("--key-out", required=True, help="Output private key PEM path (must be outside repo)")
    p_init.add_argument("--pub-out", help="Output public PEM path (defaults next to private key)")
    p_init.add_argument("--key-id", default="relayhall-publisher-v1", help="Publisher keyId")
    p_init.add_argument("--publisher-key-file", help="Target path for connector-publisher-key.json")
    p_init.add_argument("--write-repo-key", action="store_true", help="Write cli/connector-publisher-key.json")
    p_init.add_argument("--force", action="store_true", help="Allow overwriting an existing private key")
    p_init.set_defaults(func=cmd_init_publisher_key)

    p_sign = sub.add_parser("sign-bundle", help="Build (unless --skip-build), sign, and verify connector bundle")
    p_sign.add_argument("--key", required=True, help="Offline Ed25519 publisher private key path")
    p_sign.add_argument("--platform", default="windows-x64", help="Target platform (default: windows-x64)")
    p_sign.add_argument("--version", required=True, help="Release semver version (e.g. 1.0.0-beta.267)")
    p_sign.add_argument("--commit", required=True, help="Git commit SHA embedded in the manifest")
    p_sign.add_argument("--key-id", default="relayhall-publisher-v1", help="Fallback publisher keyId")
    p_sign.add_argument("--publisher-key-file", help="Override cli/connector-publisher-key.json path")
    p_sign.add_argument("--cache-dir", help="Runtime archive cache directory passed to build-connector-bundle.py")
    p_sign.add_argument("--offline-runtime-zip", help="Pre-downloaded runtime archive passed to build-connector-bundle.py")
    p_sign.add_argument("--skip-build", action="store_true", help="Sign an already-built dist/connector-client bundle")
    p_sign.set_defaults(func=cmd_sign_bundle)

    p_check = sub.add_parser("check-server", help="Verify RelayHall server bundle distribution readiness")
    p_check.add_argument("--url", required=True, help="RelayHall base URL (e.g. https://board.example)")
    p_check.add_argument("--token", help="Optional bearer token (services:read) to inspect /api/connectors/client/status")
    p_check.set_defaults(func=cmd_check_server)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return int(args.func(args))
    except SetupError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
