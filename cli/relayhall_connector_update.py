"""Client update verification and whole-artefact replacement (E1324 §6.2, §6.4, LC-L2a)."""
import base64
import hashlib
import io
import json
import os
import shutil
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import relayhall_connector_identity as identity_module
import relayhall_connector_layout as layout_module
import relayhall_connector_signing as signing_module

UPDATE_STAGING_PREFIX = ".update-staging-"
MAX_SERVED_SET_BYTES = 1024 * 1024
MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_BUNDLE_ZIP_BYTES = 128 * 1024 * 1024


class UpdateVerificationError(Exception):
    """Typed failure when any §6.2 update check refuses an offered bundle."""

    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code = code
        self.detail = detail


class DowngradePinConfirmationRequired(UpdateVerificationError):
    """Raised when an older version is offered as admin-pinned and needs the second yes."""

    def __init__(self, target_version: str, installed_version: str):
        super().__init__(
            "DOWNGRADE_PIN_CONFIRMATION_REQUIRED",
            f"this is an older version ({target_version} < {installed_version}) chosen by your administrator.",
        )
        self.target_version = target_version
        self.installed_version = installed_version


def _parse_iso_utc(raw: str, field_name: str) -> datetime:
    if not isinstance(raw, str) or not raw.strip():
        raise UpdateVerificationError("INVALID_SERVED_SET", f"Served-set {field_name} is missing.")
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        raise UpdateVerificationError("INVALID_SERVED_SET", f"Served-set {field_name} is not valid ISO-8601.") from None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _safe_rel(rel: str) -> Path:
    candidate = Path(rel)
    if not rel or candidate.is_absolute() or ".." in candidate.parts or "\\" in rel:
        raise UpdateVerificationError("INVALID_MANIFEST_PATH", f"Unsafe bundle path in manifest: {rel!r}")
    return Path(*candidate.parts)


def verify_served_set_statement(
    statement: dict,
    *,
    instance_public_key: bytes,
    last_sequence: int = 0,
    now_utc: datetime | None = None,
    expected_board_url: str | None = None,
) -> dict:
    """Verify board Ed25519 signature, fingerprint match, monotonic sequence, and expiry (§6.2 step 5)."""
    if not isinstance(statement, dict):
        raise UpdateVerificationError("INVALID_SERVED_SET", "Served-set payload must be a JSON object.")
    if statement.get("schemaVersion") != signing_module.SERVED_SET_SCHEMA:
        raise UpdateVerificationError("INVALID_SERVED_SET", "Unsupported served-set schemaVersion.")

    sig_obj = statement.get("signature")
    if not isinstance(sig_obj, dict) or sig_obj.get("algorithm") != "Ed25519":
        raise UpdateVerificationError("SERVED_SET_SIGNATURE_INVALID", "Served-set Ed25519 signature is missing.")
    sig_b64 = sig_obj.get("signatureBase64")
    if not isinstance(sig_b64, str) or not sig_b64:
        raise UpdateVerificationError("SERVED_SET_SIGNATURE_INVALID", "Served-set signatureBase64 is missing.")
    try:
        sig_bytes = base64.b64decode(sig_b64, validate=True)
    except Exception:
        raise UpdateVerificationError("SERVED_SET_SIGNATURE_INVALID", "Served-set signatureBase64 is invalid.") from None

    expected_fp = signing_module.key_fingerprint(instance_public_key)
    stmt_fp = str(statement.get("instanceKeyFingerprint") or "").lower()
    if stmt_fp != expected_fp.lower():
        raise UpdateVerificationError(
            "INSTANCE_KEY_MISMATCH",
            f"Served-set instanceKeyFingerprint ({stmt_fp[:16]}) does not match pinned board key ({expected_fp[:16]}).",
        )

    payload_bytes = signing_module.canonical_served_set_bytes(statement)
    if not signing_module.verify_ed25519(instance_public_key, payload_bytes, sig_bytes):
        raise UpdateVerificationError(
            "SERVED_SET_SIGNATURE_INVALID",
            "Served-set Ed25519 signature verification failed.",
        )

    if expected_board_url:
        stmt_board = str(statement.get("board") or "").rstrip("/")
        if stmt_board and stmt_board != expected_board_url.rstrip("/"):
            raise UpdateVerificationError(
                "SERVED_SET_BOARD_MISMATCH",
                f"Served-set board origin {stmt_board!r} does not match installed board {expected_board_url!r}.",
            )

    seq = statement.get("sequence")
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 1:
        raise UpdateVerificationError("INVALID_SERVED_SET", "Served-set sequence must be a positive integer.")
    if seq <= int(last_sequence):
        raise UpdateVerificationError(
            "SERVED_SET_REPLAYED",
            f"Served-set sequence {seq} goes backwards against last accepted sequence {last_sequence}.",
        )

    now_dt = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    expires_dt = _parse_iso_utc(statement.get("expiresAt"), "expiresAt")
    if now_dt >= expires_dt:
        raise UpdateVerificationError(
            "SERVED_SET_EXPIRED",
            f"Served-set statement expired at {expires_dt.isoformat()}.",
        )
    issued_raw = statement.get("issuedAt")
    if issued_raw is not None:
        issued_dt = _parse_iso_utc(issued_raw, "issuedAt")
        if (issued_dt - now_dt).total_seconds() > 300:
            raise UpdateVerificationError(
                "SERVED_SET_NOT_YET_VALID",
                f"Served-set issuedAt {issued_dt.isoformat()} is too far in the future.",
            )

    return statement


def verify_bundle_manifest_signature(
    manifest_bytes: bytes,
    sig_bytes: bytes,
    *,
    trust_root: str,
    publisher_public_key: bytes | None,
    instance_public_key: bytes | None,
    statement: dict | None = None,
) -> tuple[dict, dict]:
    """Verify detached Ed25519 signature enforcing fixed trust root (§6.2 step 2, §6.4)."""
    if trust_root not in layout_module.TRUST_ROOTS:
        raise UpdateVerificationError("INVALID_TRUST_ROOT", f"Unsupported trust root {trust_root!r}.")

    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except Exception:
        raise UpdateVerificationError("INVALID_MANIFEST", "Bundle manifest.json is not valid UTF-8 JSON.") from None
    if not isinstance(manifest, dict):
        raise UpdateVerificationError("INVALID_MANIFEST", "Bundle manifest.json must be a JSON object.")

    try:
        sig_env = signing_module.parse_signature_envelope(sig_bytes)
    except signing_module.SigningError as error:
        raise UpdateVerificationError(error.code, error.detail) from None

    signer_kind = sig_env["signerKind"]
    if trust_root == "publisher":
        # §6.4: a client installed under publisher trust NEVER accepts board-signed core code.
        if signer_kind != "publisher":
            raise UpdateVerificationError(
                "TRUST_ROOT_MISMATCH",
                "This client uses publisher trust and refuses board-signed core code.",
            )
        verify_key = publisher_public_key
        if not verify_key:
            raise UpdateVerificationError(
                "PUBLISHER_KEY_UNCONFIGURED",
                "Publisher public key is not configured on the installed client.",
            )
    else:
        if signer_kind == "instance":
            verify_key = instance_public_key
            if not verify_key:
                raise UpdateVerificationError(
                    "INSTANCE_KEY_MISSING",
                    "No pinned instance public key is recorded for this board.",
                )
        else:
            verify_key = publisher_public_key
            if not verify_key and isinstance(statement, dict):
                stmt_pub_b64 = statement.get("publisherPublicKeyBase64")
                stmt_pub_fp = statement.get("publisherKeyFingerprint")
                if isinstance(stmt_pub_b64, str) and stmt_pub_b64.strip() and isinstance(stmt_pub_fp, str) and stmt_pub_fp.strip():
                    try:
                        cand_key = signing_module.parse_ed25519_public_key(stmt_pub_b64)
                    except signing_module.SigningError as error:
                        raise UpdateVerificationError(error.code, error.detail) from None
                    if signing_module.key_fingerprint(cand_key).lower() != stmt_pub_fp.strip().lower():
                        raise UpdateVerificationError(
                            "PUBLISHER_KEY_MISMATCH",
                            "Served-set publisherPublicKeyBase64 does not match publisherKeyFingerprint.",
                        )
                    verify_key = cand_key
            if not verify_key:
                raise UpdateVerificationError(
                    "PUBLISHER_KEY_UNCONFIGURED",
                    "Publisher public key is not configured for publisher-signed bundle; re-pair or re-install this connector.",
                )

    expected_fp = signing_module.key_fingerprint(verify_key).lower()
    if sig_env.get("publicKeyFingerprint") and str(sig_env["publicKeyFingerprint"]).lower() != expected_fp:
        raise UpdateVerificationError(
            "MANIFEST_SIGNATURE_INVALID",
            "Manifest signature publicKeyFingerprint does not match the trusted key.",
        )

    canonical_payload = signing_module.canonical_manifest_bytes(manifest)
    if not signing_module.verify_ed25519(verify_key, canonical_payload, sig_env["signatureBytes"]):
        raise UpdateVerificationError(
            "MANIFEST_SIGNATURE_INVALID",
            f"Bundle manifest Ed25519 signature ({signer_kind}) verification failed.",
        )
    return manifest, sig_env


def _expected_launcher_for_manifest(manifest: dict) -> str:
    raw_plat = str(manifest.get("platform") or manifest.get("os") or "").strip().lower()
    if not raw_plat:
        raise UpdateVerificationError("INVALID_MANIFEST", "Manifest missing platform field.")
    if raw_plat == "windows" or raw_plat.startswith("win"):
        return "relayhall.cmd"
    if raw_plat in ("linux", "darwin") or raw_plat.startswith(("linux-", "darwin-", "macos")):
        return "relayhall"
    raise UpdateVerificationError("INVALID_MANIFEST", f"Unsupported manifest platform: {raw_plat!r}.")


def verify_staged_files_against_manifest(
    staging_dir: Path,
    manifest: dict,
    *,
    allow_installed_runtime_ref: bool = False,
) -> None:
    """Verify every file (app, launcher, NOTICE, and entire runtime layer) against the signed manifest (§6.2 step 3)."""
    staging_dir = Path(staging_dir)
    if manifest.get("schemaVersion") != "rh.connector-bundle-manifest/1":
        raise UpdateVerificationError("INVALID_MANIFEST", "Unexpected bundle manifest schemaVersion.")

    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise UpdateVerificationError("INVALID_MANIFEST", "Manifest files list is missing or empty.")

    expected_paths: set[Path] = {Path("manifest.json"), Path("manifest.json.sig")}
    seen_rel: set[str] = set()
    for entry in files:
        if not isinstance(entry, dict):
            raise UpdateVerificationError("INVALID_MANIFEST", "Invalid entry in manifest files list.")
        rel_str = entry.get("path")
        expected_sha = str(entry.get("sha256") or "").lower()
        expected_size = entry.get("size")
        if not isinstance(rel_str, str) or len(expected_sha) != 64 or not isinstance(expected_size, int):
            raise UpdateVerificationError("INVALID_MANIFEST", f"Incomplete file entry in manifest: {rel_str!r}")
        if rel_str in seen_rel:
            raise UpdateVerificationError("INVALID_MANIFEST", f"Duplicate manifest entry: {rel_str!r}")
        seen_rel.add(rel_str)
        rel = _safe_rel(rel_str)
        expected_paths.add(rel)

        target = staging_dir / rel
        if not target.is_file() or target.is_symlink():
            raise UpdateVerificationError("FILE_MISSING_OR_SYMLINK", f"Expected bundle file missing or invalid: {rel_str}")
        actual_size = target.stat().st_size
        if actual_size != expected_size:
            raise UpdateVerificationError(
                "FILE_TAMPERED",
                f"Size mismatch for {rel_str}: got {actual_size}, expected {expected_size}.",
            )
        actual_sha = _sha256_file(target).lower()
        if actual_sha != expected_sha:
            raise UpdateVerificationError(
                "FILE_TAMPERED",
                f"SHA-256 mismatch for {rel_str}: got {actual_sha}, expected {expected_sha}.",
            )

    expected_launcher = _expected_launcher_for_manifest(manifest)
    other_launcher = "relayhall" if expected_launcher == "relayhall.cmd" else "relayhall.cmd"
    if "relayhall-connector.pyz" not in seen_rel or expected_launcher not in seen_rel:
        raise UpdateVerificationError(
            "INVALID_MANIFEST",
            f"Manifest must declare relayhall-connector.pyz and {expected_launcher}.",
        )
    if other_launcher in seen_rel:
        raise UpdateVerificationError(
            "INVALID_MANIFEST",
            f"Manifest declares mismatched launcher {other_launcher!r} for platform {manifest.get('platform') or manifest.get('os')!r}.",
        )
    declared_launcher = (manifest.get("launcher") or {}).get("filename")
    if declared_launcher and declared_launcher != expected_launcher:
        raise UpdateVerificationError(
            "INVALID_MANIFEST",
            f"Manifest launcher {declared_launcher!r} does not match expected {expected_launcher!r}.",
        )
    if not any(rel.startswith("runtime/") for rel in seen_rel):
        raise UpdateVerificationError("INVALID_MANIFEST", "Manifest must declare runtime/ files.")

    # Also cross-check top-level appLayer & runtime metadata match the files table.
    app_layer = manifest.get("appLayer") or {}
    runtime_meta = manifest.get("runtime") or {}
    if not runtime_meta.get("archiveSha256") or not app_layer.get("sha256"):
        raise UpdateVerificationError("INVALID_MANIFEST", "Manifest missing appLayer or runtime digest.")

    if allow_installed_runtime_ref:
        ref_path = staging_dir / "runtime.ref"
        if ref_path.is_file() and not ref_path.is_symlink():
            try:
                ref_data = json.loads(ref_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                ref_data = None
            expected_rt_digest = str(runtime_meta.get("archiveSha256") or "").lower()
            if isinstance(ref_data, dict) and str(ref_data.get("runtimeDigest") or "").lower() == expected_rt_digest:
                expected_paths.add(Path("runtime.ref"))

    # Reject any unexpected extra files in staging (prevent unverified payload injection).
    for dirpath, _dirnames, filenames in os.walk(staging_dir):
        for fname in filenames:
            rel_found = (Path(dirpath) / fname).relative_to(staging_dir)
            if rel_found not in expected_paths:
                raise UpdateVerificationError(
                    "UNEXPECTED_STAGED_FILE",
                    f"Unexpected file present in staging bundle: {rel_found.as_posix()}",
                )


def verify_version_policy(
    *,
    candidate_version: str,
    candidate_source_digest: str,
    installed_version: str | None,
    statement: dict,
    pin_confirmed: bool = False,
) -> bool:
    """Enforce withdrawn check, minimum check, and downgrade check (§6.2 step 4).

    Returns True if candidate is an admin-pinned older version and pin confirmation applied.
    """
    withdrawn = statement.get("withdrawnVersions") or []
    if not isinstance(withdrawn, list):
        raise UpdateVerificationError("INVALID_SERVED_SET", "served-set withdrawnVersions must be an array.")
    withdrawn_set = {str(v) for v in withdrawn}
    if candidate_version in withdrawn_set or candidate_source_digest in withdrawn_set:
        raise UpdateVerificationError(
            "VERSION_WITHDRAWN",
            f"Version {candidate_version} ({candidate_source_digest[:12]}) is withdrawn by the board.",
        )

    minimum = statement.get("minimum")
    try:
        if minimum:
            if signing_module.compare_versions(candidate_version, str(minimum)) < 0:
                raise UpdateVerificationError(
                    "BELOW_MINIMUM_VERSION",
                    f"Version {candidate_version} is below board minimum {minimum}.",
                )

        if installed_version:
            cmp_res = signing_module.compare_versions(candidate_version, installed_version)
            if cmp_res < 0:
                pin = statement.get("pin")
                pin_matches = (
                    isinstance(pin, str) and pin in (candidate_version, candidate_source_digest)
                ) or (
                    isinstance(pin, dict) and (
                        pin.get("version") == candidate_version
                        or pin.get("sourceDigest") == candidate_source_digest
                    )
                )
                if not pin_matches:
                    raise UpdateVerificationError(
                        "DOWNGRADE_REFUSED",
                        f"Refusing downgrade from {installed_version} to {candidate_version}: not pinned by administrator.",
                    )
                if not pin_confirmed:
                    raise DowngradePinConfirmationRequired(candidate_version, installed_version)
                return True
    except signing_module.SigningError as error:
        raise UpdateVerificationError(error.code, error.detail) from None

    return False


def verify_update_candidate(
    staging_dir: Path,
    manifest_bytes: bytes,
    sig_bytes: bytes,
    *,
    installed_version: str | None,
    trust_root: str,
    statement: dict,
    publisher_public_key: bytes | None,
    instance_public_key: bytes | None,
    last_sequence: int,
    platform_key: str,
    now_utc: datetime | None = None,
    expected_board_url: str | None = None,
    pin_confirmed: bool = False,
) -> dict:
    """Run EVERY §6.2 check in order on an unexecuted staging directory before anything runs."""
    # Step 5 (freshness & served-set signature)
    verify_served_set_statement(
        statement,
        instance_public_key=instance_public_key,
        last_sequence=last_sequence,
        now_utc=now_utc,
        expected_board_url=expected_board_url,
    )

    platforms = statement.get("platforms") or {}
    if platform_key not in platforms or not isinstance(platforms[platform_key], dict):
        raise UpdateVerificationError("PLATFORM_NOT_SERVED", f"Board does not offer platform {platform_key!r}.")
    offered = platforms[platform_key]

    # Step 2 (manifest signature under fixed trust root — publisher refuses board-signed core)
    manifest, sig_env = verify_bundle_manifest_signature(
        manifest_bytes,
        sig_bytes,
        trust_root=trust_root,
        publisher_public_key=publisher_public_key,
        instance_public_key=instance_public_key,
        statement=statement,
    )

    # Confirm manifest matches the statement's offered version & sourceDigest.
    cand_version = str(manifest.get("version") or "")
    cand_digest = str(manifest.get("sourceDigest") or "")
    if offered.get("version") and cand_version != offered.get("version"):
        raise UpdateVerificationError(
            "SERVED_SET_MANIFEST_MISMATCH",
            f"Manifest version {cand_version!r} does not match served-set {offered.get('version')!r}.",
        )
    if offered.get("sourceDigest") and cand_digest != offered.get("sourceDigest"):
        raise UpdateVerificationError(
            "SERVED_SET_MANIFEST_MISMATCH",
            "Manifest sourceDigest does not match served-set statement.",
        )

    # Step 3 (every file hash & size, including runtime/)
    verify_staged_files_against_manifest(staging_dir, manifest)

    # Step 4 (withdrawn, minimum, and downgrade checks)
    pinned_downgrade = verify_version_policy(
        candidate_version=cand_version,
        candidate_source_digest=cand_digest,
        installed_version=installed_version,
        statement=statement,
        pin_confirmed=pin_confirmed,
    )

    return {
        "manifest": manifest,
        "signature": sig_env,
        "sequence": statement["sequence"],
        "pinnedDowngrade": pinned_downgrade,
        "version": cand_version,
        "sourceDigest": cand_digest,
    }


def _http_get_bytes(opener, url: str, *, max_bytes: int) -> bytes:
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": "RelayHall-Connector-Update/1"})
    try:
        with opener.open(req, timeout=30) as resp:
            status = getattr(resp, "status", 200)
            if status != 200:
                raise UpdateVerificationError("BOARD_FETCH_FAILED", f"HTTP {status} fetching {url}")
            chunks = []
            total = 0
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise UpdateVerificationError("DOWNLOAD_TOO_LARGE", f"Response exceeded {max_bytes} bytes from {url}")
                chunks.append(chunk)
            return b"".join(chunks)
    except urllib.error.HTTPError as err:
        raise UpdateVerificationError("BOARD_FETCH_FAILED", f"HTTP {err.code} fetching {url}") from None
    except urllib.error.URLError as err:
        raise UpdateVerificationError("BOARD_FETCH_FAILED", f"Network error fetching {url}: {err.reason}") from None


def _safe_extract_zip(archive_bytes: bytes, staging_dir: Path) -> None:
    """Extract ZIP entries safely without path traversal, symlinks, or execution."""
    staging_resolved = staging_dir.resolve()
    with zipfile.ZipFile(io.BytesIO(archive_bytes), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            # Reject symlinks stored via Unix file mode in zip external_attr.
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise UpdateVerificationError("UNSAFE_ARCHIVE_ENTRY", f"Symlink entry refused in archive: {info.filename}")
            rel = _safe_rel(info.filename)
            dest = (staging_dir / rel).resolve()
            if staging_resolved not in dest.parents:
                raise UpdateVerificationError("UNSAFE_ARCHIVE_ENTRY", f"Archive entry escapes staging: {info.filename}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, dest.open("wb") as out:
                shutil.copyfileobj(src, out)
            if os.name != "nt":
                perm_bits = (info.external_attr >> 16) & 0o777
                if perm_bits & 0o111:
                    os.chmod(dest, 0o755)


def platform_key_for_identity(plat_name: str | None = None, machine_name: str | None = None) -> str:
    ident = identity_module.client_identity(platform_name=plat_name, machine_name=machine_name)
    return f"{ident['platform']}-{ident['architecture']}"


def perform_board_update(
    *,
    client_root: Path,
    board_dir: Path,
    board_url: str,
    instance_key_fingerprint: str | None,
    trust_root: str,
    installed_version: str | None,
    installed_source_digest: str | None,
    instance_public_key: bytes | None,
    publisher_public_key: bytes | None,
    last_sequence: int,
    platform_key: str,
    opener,
    ask_yes_fn,
    platform_name: str,
    link_fn=None,
    path_fn=None,
    now_utc: datetime | None = None,
    yes: bool = False,
    confirm_downgrade: bool = False,
) -> dict:
    """Download into isolated staging, verify all §6.2 checks, confirm at machine, and switch whole artefact."""
    if not instance_public_key:
        raise UpdateVerificationError(
            "INSTANCE_KEY_MISSING",
            "No pinned instance public key is saved for this board; re-install or provide the instance key.",
        )

    base = board_url.rstrip("/")
    stmt_bytes = _http_get_bytes(opener, f"{base}/connectors/client/served-set", max_bytes=MAX_SERVED_SET_BYTES)
    try:
        statement = json.loads(stmt_bytes.decode("utf-8"))
    except Exception:
        raise UpdateVerificationError("INVALID_SERVED_SET", "Served-set response is not valid UTF-8 JSON.") from None

    verify_served_set_statement(
        statement,
        instance_public_key=instance_public_key,
        last_sequence=last_sequence,
        now_utc=now_utc,
        expected_board_url=board_url,
    )

    platforms = statement.get("platforms") or {}
    if platform_key not in platforms or not isinstance(platforms[platform_key], dict):
        raise UpdateVerificationError("PLATFORM_NOT_SERVED", f"Board serves no client bundle for {platform_key!r}.")
    offered = platforms[platform_key]
    target_version = str(offered.get("version") or "")
    target_digest = str(offered.get("sourceDigest") or "")
    archive_name = str(offered.get("archiveFilename") or "")
    expected_archive_sha = str(offered.get("archiveSha256") or "").lower()
    if not archive_name or "/" in archive_name or "\\" in archive_name:
        raise UpdateVerificationError("INVALID_SERVED_SET", "Served-set platform entry missing valid archiveFilename.")

    if installed_source_digest and target_digest == installed_source_digest and target_version == installed_version:
        return {
            "status": "up_to_date",
            "version": installed_version,
            "sourceDigest": installed_source_digest,
            "sequence": statement["sequence"],
        }

    # Pre-check version policy before downloading large archive; catch pin confirmation need gracefully.
    pinned_downgrade = False
    try:
        verify_version_policy(
            candidate_version=target_version,
            candidate_source_digest=target_digest,
            installed_version=installed_version,
            statement=statement,
            pin_confirmed=False,
        )
    except DowngradePinConfirmationRequired:
        pinned_downgrade = True

    quoted_plat = urllib.parse.quote(platform_key, safe="")
    quoted_arch = urllib.parse.quote(archive_name, safe="")
    manifest_bytes = _http_get_bytes(opener, f"{base}/connectors/client/{quoted_plat}/manifest", max_bytes=MAX_MANIFEST_BYTES)
    sig_bytes = None
    inst_sig_name = offered.get("instanceSigFilename") if trust_root == "instance" and publisher_public_key is None else None
    if isinstance(inst_sig_name, str) and inst_sig_name and "/" not in inst_sig_name and "\\" not in inst_sig_name:
        try:
            sig_bytes = _http_get_bytes(
                opener,
                f"{base}/connectors/client/{quoted_plat}/{urllib.parse.quote(inst_sig_name, safe='')}",
                max_bytes=64 * 1024,
            )
        except UpdateVerificationError:
            sig_bytes = None
    if sig_bytes is None:
        sig_bytes = _http_get_bytes(opener, f"{base}/connectors/client/{quoted_plat}/{quoted_arch}.manifest.json.sig", max_bytes=64 * 1024)
    archive_bytes = _http_get_bytes(opener, f"{base}/connectors/client/{quoted_plat}/{quoted_arch}", max_bytes=MAX_BUNDLE_ZIP_BYTES)

    if expected_archive_sha and _sha256_bytes(archive_bytes).lower() != expected_archive_sha:
        raise UpdateVerificationError("ARCHIVE_HASH_MISMATCH", "Downloaded client archive SHA-256 does not match served-set.")

    staging_dir = Path(board_dir) / f"{UPDATE_STAGING_PREFIX}{os.getpid()}"
    if staging_dir.exists():
        shutil.rmtree(staging_dir, ignore_errors=True)
    staging_dir.mkdir(parents=True, exist_ok=True)
    try:
        _safe_extract_zip(archive_bytes, staging_dir)
        (staging_dir / "manifest.json").write_bytes(manifest_bytes)
        (staging_dir / "manifest.json.sig").write_bytes(sig_bytes)

        # First verify signature + files + version policy without pin_confirmed to verify provenance before asking!
        verify_update_candidate(
            staging_dir,
            manifest_bytes,
            sig_bytes,
            installed_version=installed_version,
            trust_root=trust_root,
            statement=statement,
            publisher_public_key=publisher_public_key,
            instance_public_key=instance_public_key,
            last_sequence=last_sequence,
            platform_key=platform_key,
            now_utc=now_utc,
            expected_board_url=board_url,
            pin_confirmed=True,
        )

        # Machine-side yes (§6.2 step 6, §8.4, E1204)
        if not yes:
            prompt = (
                f"Install RelayHall connector update {installed_version or 'none'} -> {target_version} "
                f"(digest {target_digest[:12]}, trust root {trust_root})? [yes/no]: "
            )
            if not ask_yes_fn(prompt):
                raise UpdateVerificationError("UPDATE_DECLINED", "Update canceled at the machine; nothing was changed.")

        if pinned_downgrade and not confirm_downgrade:
            second_prompt = (
                f"WARNING: this is an older version ({target_version} < {installed_version}) chosen by your "
                "administrator. Type yes to confirm downgrade: "
            )
            if not ask_yes_fn(second_prompt):
                raise UpdateVerificationError("DOWNGRADE_DECLINED", "Downgrade canceled at second confirmation; nothing was changed.")

        now_iso = (now_utc or datetime.now(timezone.utc)).isoformat()
        layout_info = layout_module.stage_and_install_bundle(
            client_root,
            board_url,
            staging_dir,
            instance_key=instance_key_fingerprint,
            trust_root=trust_root,
            platform_name=platform_name,
            link_fn=link_fn,
            path_fn=path_fn,
            now_iso=now_iso,
        )
        return {
            "status": "updated",
            "version": layout_info["installedVersion"],
            "sourceDigest": layout_info["sourceDigest"],
            "sequence": statement["sequence"],
            "pinnedDowngrade": pinned_downgrade,
            "layoutInfo": layout_info,
        }
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def review_distribution_trust(
    *,
    board_url: str,
    platform_key: str,
    trust_root: str = "publisher",
    instance_public_key: bytes | None = None,
    publisher_public_key: bytes | None = None,
    publisher_key_error: str | None = None,
    installed_version: str | None = None,
    last_sequence: int = 0,
    opener=None,
    now_utc: datetime | None = None,
) -> dict:
    """Inspect distribution served-set & publisher/instance trust BEFORE downloading or installing."""
    issues = []
    if trust_root == "publisher" and publisher_public_key is None:
        issues.append(publisher_key_error or "PUBLISHER_KEY_UNCONFIGURED")

    statement = None
    served_entry = None
    base = board_url.rstrip("/")
    try:
        stmt_bytes = _http_get_bytes(opener, f"{base}/connectors/client/served-set", max_bytes=MAX_SERVED_SET_BYTES)
        statement = json.loads(stmt_bytes.decode("utf-8"))
    except UpdateVerificationError as error:
        issues.append(error.code)
    except Exception:
        issues.append("SERVED_SET_UNREADABLE")

    if isinstance(statement, dict):
        if instance_public_key is None:
            cand_pub = statement.get("instancePublicKeyBase64")
            if isinstance(cand_pub, str) and cand_pub.strip():
                try:
                    instance_public_key = signing_module.parse_ed25519_public_key(cand_pub)
                except signing_module.SigningError as error:
                    issues.append(error.code)
            else:
                issues.append("INSTANCE_KEY_MISSING")

        if instance_public_key is not None:
            try:
                verify_served_set_statement(
                    statement,
                    instance_public_key=instance_public_key,
                    last_sequence=last_sequence,
                    now_utc=now_utc,
                    expected_board_url=board_url,
                )
            except UpdateVerificationError as error:
                issues.append(error.code)

        platforms = statement.get("platforms") or {}
        if platform_key not in platforms or not isinstance(platforms.get(platform_key), dict):
            issues.append("PLATFORM_NOT_SERVED")
        else:
            served_entry = platforms[platform_key]
            target_version = str(served_entry.get("version") or "")
            target_digest = str(served_entry.get("sourceDigest") or "")
            try:
                verify_version_policy(
                    candidate_version=target_version,
                    candidate_source_digest=target_digest,
                    installed_version=installed_version,
                    statement=statement,
                    pin_confirmed=True,
                )
            except UpdateVerificationError as error:
                issues.append(error.code)

    deduped = []
    for code in issues:
        if code not in deduped:
            deduped.append(code)
    return {
        "trusted": len(deduped) == 0,
        "board": board_url,
        "platform": platform_key,
        "trustRoot": trust_root,
        "publisherKeyConfigured": publisher_public_key is not None,
        "instanceKeyFingerprint": (statement or {}).get("instanceKeyFingerprint"),
        "sequence": (statement or {}).get("sequence"),
        "servedVersion": (served_entry or {}).get("version"),
        "servedArchiveSha256": (served_entry or {}).get("archiveSha256"),
        "signerKind": (served_entry or {}).get("signerKind"),
        "issues": deduped,
    }
