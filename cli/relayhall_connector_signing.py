"""Pure-Python RFC 8032 Ed25519 verification & canonical signing helpers (E1324 §6.1, §6.2, §6.4)."""
import base64
import hashlib
import json
import re
import zipfile
from pathlib import Path

MANIFEST_DOMAIN = b"relayhall-client-manifest/v1\n"
SERVED_SET_DOMAIN = b"relayhall-served-set/v1\n"

PUBLISHER_KEY_FILE = "connector-publisher-key.json"
MANIFEST_SIG_SCHEMA = "rh.client-manifest-sig/1"
SERVED_SET_SCHEMA = "rh.connector-served-set/1"

# RFC 8032 §5.1 constants for Ed25519 (Curve25519 twisted Edwards)
_P = (1 << 255) - 19
_L = (1 << 252) + 27742317777372353535851937790883648493
_D = (-121665 * pow(121666, _P - 2, _P)) % _P
_I = pow(2, (_P - 1) // 4, _P)
_BY = (4 * pow(5, _P - 2, _P)) % _P
_SPKI_ED25519_PREFIX = bytes.fromhex("302a300506032b6570032100")

_SEMVER_RE = re.compile(
    r"^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)


class SigningError(Exception):
    """Typed failure during Ed25519 parsing, trust enforcement, or verification."""

    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code = code
        self.detail = detail


def _xrecover(y: int):
    xx = (y * y - 1) * pow((_D * y * y + 1) % _P, _P - 2, _P) % _P
    if xx == 0:
        return 0
    x = pow(xx, (_P + 3) // 8, _P)
    if (x * x - xx) % _P != 0:
        x = (x * _I) % _P
    if (x * x - xx) % _P != 0:
        return None
    if x % 2 != 0:
        x = _P - x
    return x


_BX = _xrecover(_BY)
_B = (_BX, _BY, 1, (_BX * _BY) % _P)
_IDENTITY = (0, 1, 1, 0)


def _point_add(p1, p2):
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _P
    b = ((y1 + x1) * (y2 + x2)) % _P
    c = (2 * _D * t1 * t2) % _P
    d = (2 * z1 * z2) % _P
    e = (b - a) % _P
    f = (d - c) % _P
    g = (d + c) % _P
    h = (b + a) % _P
    return (
        (e * f) % _P,
        (g * h) % _P,
        (f * g) % _P,
        (e * h) % _P,
    )


def _scalar_mult(s: int, point):
    result = _IDENTITY
    addend = point
    while s > 0:
        if s & 1:
            result = _point_add(result, addend)
        addend = _point_add(addend, addend)
        s >>= 1
    return result


def _point_equal(p1, p2) -> bool:
    x1, y1, z1, _ = p1
    x2, y2, z2, _ = p2
    if (x1 * z2 - x2 * z1) % _P != 0:
        return False
    if (y1 * z2 - y2 * z1) % _P != 0:
        return False
    return True


def _point_decompress(encoded: bytes):
    if len(encoded) != 32:
        return None
    y = int.from_bytes(encoded, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    if y >= _P:
        return None
    u = (y * y - 1) % _P
    v = (_D * y * y + 1) % _P
    if v == 0:
        return None
    v3 = pow(v, 3, _P)
    v7 = (v3 * v3 % _P) * v % _P
    x = (u * v3 % _P) * pow((u * v7) % _P, (_P - 5) // 8, _P) % _P
    vx2 = (v * x * x) % _P
    if vx2 == u:
        pass
    elif vx2 == (-u) % _P:
        x = (x * _I) % _P
    else:
        return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = _P - x
    return (x, y, 1, (x * y) % _P)


def verify_ed25519(public_key_bytes: bytes, message: bytes, signature: bytes) -> bool:
    """Verify an Ed25519 signature strictly per RFC 8032 §5.1.7 (public inputs only)."""
    if not isinstance(public_key_bytes, (bytes, bytearray)) or len(public_key_bytes) != 32:
        return False
    if not isinstance(signature, (bytes, bytearray)) or len(signature) != 64:
        return False
    if not isinstance(message, (bytes, bytearray)):
        return False

    pub_b = bytes(public_key_bytes)
    sig_b = bytes(signature)
    msg_b = bytes(message)

    r_point = _point_decompress(sig_b[:32])
    a_point = _point_decompress(pub_b)
    if r_point is None or a_point is None:
        return False

    s = int.from_bytes(sig_b[32:], "little")
    if s < 0 or s >= _L:
        return False

    digest = hashlib.sha512(sig_b[:32] + pub_b + msg_b).digest()
    k = int.from_bytes(digest, "little") % _L

    lhs = _scalar_mult(s, _B)
    rhs = _point_add(r_point, _scalar_mult(k, a_point))
    return _point_equal(lhs, rhs)


def parse_ed25519_public_key(value) -> bytes:
    """Parse a 32-byte raw, 64-hex, base64(32), base64(SPKI 44), or PEM Ed25519 public key."""
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if len(raw) == 32:
            return raw
        if len(raw) == 44 and raw.startswith(_SPKI_ED25519_PREFIX):
            return raw[len(_SPKI_ED25519_PREFIX):]
        raise SigningError("INVALID_PUBLIC_KEY", "Ed25519 public key must be 32 bytes (or 44-byte SPKI).")

    if not isinstance(value, str) or not value.strip():
        raise SigningError("INVALID_PUBLIC_KEY", "Ed25519 public key value is empty.")

    text = value.strip()
    if text.startswith("-----BEGIN PUBLIC KEY-----"):
        lines = [
            line.strip()
            for line in text.splitlines()
            if line.strip() and not line.strip().startswith("-----")
        ]
        text = "".join(lines)

    if re.fullmatch(r"[0-9a-fA-F]{64}", text):
        return bytes.fromhex(text)

    try:
        decoded = base64.b64decode(text, validate=True)
    except Exception:
        raise SigningError("INVALID_PUBLIC_KEY", "Ed25519 public key is neither 64-hex nor valid base64.") from None

    if len(decoded) == 32:
        return decoded
    if len(decoded) == 44 and decoded.startswith(_SPKI_ED25519_PREFIX):
        return decoded[len(_SPKI_ED25519_PREFIX):]
    raise SigningError("INVALID_PUBLIC_KEY", f"Decoded Ed25519 public key has unexpected length ({len(decoded)} bytes).")


def key_fingerprint(public_key_bytes: bytes) -> str:
    """Return the full 64-hex SHA-256 fingerprint of the 32-byte raw Ed25519 public key."""
    return hashlib.sha256(public_key_bytes).hexdigest()


def canonical_json_bytes(payload: dict) -> bytes:
    """Canonical compact sorted ASCII JSON matching the Node/TS verifier byte-for-byte."""
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def canonical_manifest_bytes(manifest: dict) -> bytes:
    """Domain-separated canonical payload signed over a connector bundle manifest."""
    if not isinstance(manifest, dict):
        raise SigningError("INVALID_MANIFEST", "Manifest must be a JSON object.")
    body = {k: v for k, v in manifest.items() if k != "signature"}
    return MANIFEST_DOMAIN + canonical_json_bytes(body)


def canonical_served_set_bytes(statement: dict) -> bytes:
    """Domain-separated canonical payload signed by the board's distribution key."""
    if not isinstance(statement, dict):
        raise SigningError("INVALID_SERVED_SET", "Served-set statement must be a JSON object.")
    body = {k: v for k, v in statement.items() if k != "signature"}
    return SERVED_SET_DOMAIN + canonical_json_bytes(body)


def parse_signature_envelope(raw_sig_bytes: bytes) -> dict:
    """Parse a detached `.manifest.json.sig` JSON envelope."""
    try:
        parsed = json.loads(raw_sig_bytes.decode("utf-8"))
    except Exception:
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Manifest signature file is not valid UTF-8 JSON.") from None
    if not isinstance(parsed, dict):
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Manifest signature must be a JSON object.")
    if parsed.get("schemaVersion") != MANIFEST_SIG_SCHEMA:
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Unsupported manifest signature schemaVersion.")
    if parsed.get("algorithm") != "Ed25519":
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Unsupported manifest signature algorithm.")
    signer_kind = parsed.get("signerKind")
    if signer_kind not in ("publisher", "instance"):
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Manifest signature signerKind must be publisher or instance.")
    sig_b64 = parsed.get("signatureBase64")
    if not isinstance(sig_b64, str) or not sig_b64:
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Manifest signatureBase64 is missing.")
    try:
        sig_bytes = base64.b64decode(sig_b64, validate=True)
    except Exception:
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Manifest signatureBase64 is not valid base64.") from None
    if len(sig_bytes) != 64:
        raise SigningError("INVALID_SIGNATURE_ENVELOPE", "Ed25519 signature must decode to 64 bytes.")
    return {
        "signerKind": signer_kind,
        "keyId": str(parsed.get("keyId") or ""),
        "publicKeyFingerprint": parsed.get("publicKeyFingerprint"),
        "signatureBytes": sig_bytes,
    }


def load_bundled_publisher_public_key(script_path=None, override_path=None) -> bytes:
    """Load the committed publisher Ed25519 public key from the currently installed client."""
    if override_path is not None:
        raw_text = Path(override_path).read_text(encoding="utf-8")
        data = json.loads(raw_text)
    else:
        entry = Path(script_path or __file__).resolve()
        data = None
        for candidate in (entry, *entry.parents):
            if candidate.suffix == ".pyz" and candidate.is_file():
                with zipfile.ZipFile(candidate, "r") as zf:
                    if PUBLISHER_KEY_FILE in zf.namelist():
                        data = json.loads(zf.read(PUBLISHER_KEY_FILE).decode("utf-8"))
                        break
            direct = candidate / PUBLISHER_KEY_FILE
            if direct.is_file():
                data = json.loads(direct.read_text(encoding="utf-8"))
                break
        if data is None:
            fallback = Path(__file__).resolve().parent / PUBLISHER_KEY_FILE
            if fallback.is_file():
                data = json.loads(fallback.read_text(encoding="utf-8"))
        if data is None:
            raise SigningError("PUBLISHER_KEY_MISSING", "connector-publisher-key.json was not found.")

    pub_b64 = data.get("publicKeyBase64") if isinstance(data, dict) else None
    if not pub_b64:
        raise SigningError(
            "PUBLISHER_KEY_UNCONFIGURED",
            "No publisher Ed25519 public key is configured in connector-publisher-key.json.",
        )
    return parse_ed25519_public_key(pub_b64)


def parse_semver_tuple(version_str: str):
    """Parse a semantic version string for downgrade/minimum comparisons (§6.2)."""
    if not isinstance(version_str, str):
        raise SigningError("INVALID_VERSION", "Version must be a string.")
    match = _SEMVER_RE.fullmatch(version_str.strip())
    if not match:
        raise SigningError("INVALID_VERSION", f"Invalid semantic version: {version_str!r}")
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    pre_raw = match.group(4)
    if pre_raw is None:
        return (major, minor, patch, 1, ())
    pre_parts = []
    for part in pre_raw.split("."):
        if part.isdigit():
            pre_parts.append((0, int(part), ""))
        else:
            pre_parts.append((1, 0, part))
    return (major, minor, patch, 0, tuple(pre_parts))


def compare_versions(left: str, right: str) -> int:
    """Return -1 if left < right, 0 if equal, 1 if left > right."""
    lt = parse_semver_tuple(left)
    rt = parse_semver_tuple(right)
    if lt < rt:
        return -1
    if lt > rt:
        return 1
    return 0
