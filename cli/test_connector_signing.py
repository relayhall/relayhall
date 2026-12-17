"""LC-L2a: Pure-Python RFC 8032 Ed25519 verification & §6.2 client update checks."""
import base64
import hashlib
import http.server
import importlib.util
import json
import shutil
import socketserver
import threading
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

CLI = Path(__file__).resolve().parent
ROOT = CLI.parent
BUILDER_PATH = ROOT / "scripts" / "build-connector-bundle.py"

import relayhall_connector as connector
import relayhall_connector_signing as signing_module
import relayhall_connector_update as update_module
from connector_testkit import StubBoard, make_runtime, output, run_verb


# ─── Minimal RFC 8032 test-only signer (never shipped in production cli/) ───
def _encode_point(pt) -> bytes:
    x, y, z, _ = pt
    inv_z = pow(z, signing_module._P - 2, signing_module._P)
    x_aff = (x * inv_z) % signing_module._P
    y_aff = (y * inv_z) % signing_module._P
    val = y_aff | ((x_aff & 1) << 255)
    return val.to_bytes(32, "little")


def _ed25519_keypair(seed_bytes: bytes):
    assert len(seed_bytes) == 32
    h = hashlib.sha512(seed_bytes).digest()
    a_bytes = bytearray(h[:32])
    a_bytes[0] &= 248
    a_bytes[31] &= 63
    a_bytes[31] |= 64
    a = int.from_bytes(a_bytes, "little")
    pub = _encode_point(signing_module._scalar_mult(a, signing_module._B))
    return seed_bytes, pub


def _ed25519_sign(seed_bytes: bytes, message: bytes) -> bytes:
    h = hashlib.sha512(seed_bytes).digest()
    a_bytes = bytearray(h[:32])
    a_bytes[0] &= 248
    a_bytes[31] &= 63
    a_bytes[31] |= 64
    a = int.from_bytes(a_bytes, "little")
    prefix = h[32:]
    pub = _encode_point(signing_module._scalar_mult(a, signing_module._B))
    r = int.from_bytes(hashlib.sha512(prefix + message).digest(), "little") % signing_module._L
    r_enc = _encode_point(signing_module._scalar_mult(r, signing_module._B))
    k = int.from_bytes(hashlib.sha512(r_enc + pub + message).digest(), "little") % signing_module._L
    s = (r + k * a) % signing_module._L
    return r_enc + s.to_bytes(32, "little")


def _sign_manifest_envelope(seed: bytes, pub: bytes, manifest_dict: dict, *, signer_kind: str = "publisher", key_id: str = "pub-v1") -> bytes:
    sig = _ed25519_sign(seed, signing_module.canonical_manifest_bytes(manifest_dict))
    env = {
        "schemaVersion": signing_module.MANIFEST_SIG_SCHEMA,
        "signerKind": signer_kind,
        "keyId": key_id,
        "algorithm": "Ed25519",
        "publicKeyFingerprint": signing_module.key_fingerprint(pub),
        "signatureBase64": base64.b64encode(sig).decode("ascii"),
    }
    return (json.dumps(env, indent=2, sort_keys=True) + "\n").encode("utf-8")


def _sign_served_set(seed: bytes, pub: bytes, body: dict, *, key_id: str = "inst-v1") -> dict:
    sig = _ed25519_sign(seed, signing_module.canonical_served_set_bytes(body))
    out = dict(body)
    out["signature"] = {
        "keyId": key_id,
        "algorithm": "Ed25519",
        "signatureBase64": base64.b64encode(sig).decode("ascii"),
    }
    return out


# ─── RFC 8032 §7.1 official test vectors ───
RFC8032_VECTORS = [
    (
        "TEST 1 (empty message)",
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        b"",
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    ),
    (
        "TEST 2 (1 byte 0x72)",
        "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
        bytes.fromhex("72"),
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
        "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    ),
    (
        "TEST 3 (2 bytes 0xaf82)",
        "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
        "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
        bytes.fromhex("af82"),
        "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac"
        "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
    ),
    (
        "TEST SHA(abc)",
        "833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42",
        "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
        hashlib.sha512(b"abc").digest(),
        "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b589"
        "09351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704",
    ),
]


@pytest.mark.parametrize("label,seed_hex,pub_hex,msg,sig_hex", RFC8032_VECTORS)
def test_ed25519_rfc8032_official_vectors(label, seed_hex, pub_hex, msg, sig_hex):
    pub = bytes.fromhex(pub_hex)
    sig = bytes.fromhex(sig_hex)
    seed = bytes.fromhex(seed_hex)
    _, derived_pub = _ed25519_keypair(seed)
    assert derived_pub == pub, label
    assert _ed25519_sign(seed, msg) == sig, label
    assert signing_module.verify_ed25519(pub, msg, sig) is True, label

    # Flipped signature bit, modified message, wrong key, and S >= L must fail.
    bad_sig = bytearray(sig)
    bad_sig[-1] ^= 0x01
    assert signing_module.verify_ed25519(pub, msg, bytes(bad_sig)) is False
    assert signing_module.verify_ed25519(pub, msg + b"x", sig) is False
    bad_pub = bytearray(pub)
    bad_pub[0] ^= 0x01
    assert signing_module.verify_ed25519(bytes(bad_pub), msg, sig) is False

    # Strict S < L malleability rejection
    s_val = int.from_bytes(sig[32:], "little") + signing_module._L
    if s_val < (1 << 256):
        malleable = sig[:32] + s_val.to_bytes(32, "little")
        assert signing_module.verify_ed25519(pub, msg, malleable) is False


def test_parse_ed25519_public_key_formats_and_domain_separation():
    _, pub = _ed25519_keypair(bytes.fromhex(RFC8032_VECTORS[0][1]))
    spki_der = signing_module._SPKI_ED25519_PREFIX + pub
    spki_b64 = base64.b64encode(spki_der).decode("ascii")
    pem = f"-----BEGIN PUBLIC KEY-----\n{spki_b64}\n-----END PUBLIC KEY-----\n"

    assert signing_module.parse_ed25519_public_key(pub) == pub
    assert signing_module.parse_ed25519_public_key(pub.hex()) == pub
    assert signing_module.parse_ed25519_public_key(base64.b64encode(pub).decode("ascii")) == pub
    assert signing_module.parse_ed25519_public_key(spki_b64) == pub
    assert signing_module.parse_ed25519_public_key(pem) == pub

    # Domain separation: manifest bytes != served-set bytes
    sample = {"version": "1.0.0"}
    assert signing_module.canonical_manifest_bytes(sample) != signing_module.canonical_served_set_bytes(sample)


# ─── Bundle fixture builder + HTTP client distribution server ───
def _make_runtime_zip(dest: Path, tag: bytes = b"v1"):
    stdlib_buf = io_bytes_zip([("json/__init__.pyc", b"std-json-" + tag)])
    return io_bytes_zip([
        ("python.exe", b"MZ-python-" + tag),
        ("pythonw.exe", b"MZ-pythonw-" + tag),
        ("python313.dll", b"MZ-dll-" + tag),
        ("python313._pth", b"python313.zip\r\n.\r\n"),
        ("python313.zip", stdlib_buf),
        ("LICENSE.txt", b"PSF License\n"),
    ], dest)


def io_bytes_zip(files, dest: Path | None = None):
    import io
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, content in files:
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, content)
    raw = buf.getvalue()
    if dest is not None:
        dest.write_bytes(raw)
    return raw


def _build_signed_bundle(tmp_path, *, version: str, name_tag: str, sign_seed: bytes, sign_pub: bytes, signer_kind: str = "publisher", runtime_tag: str | None = None):
    repo_copy = tmp_path / f"repo-{name_tag}"
    (repo_copy / "cli").mkdir(parents=True)
    (repo_copy / "backend").mkdir(parents=True)
    (repo_copy / "scripts").mkdir(parents=True)
    for src in CLI.iterdir():
        if src.is_file():
            (repo_copy / "cli" / src.name).write_bytes(src.read_bytes())
    (repo_copy / "backend" / "package.json").write_text(json.dumps({"version": version}), encoding="utf-8")
    (repo_copy / "scripts" / "build-connector-bundle.py").write_bytes(BUILDER_PATH.read_bytes())

    embed_zip = tmp_path / f"embed-{name_tag}.zip"
    rt_bytes = _make_runtime_zip(embed_zip, tag=(runtime_tag or name_tag).encode("ascii"))
    pins_path = repo_copy / "cli" / "connector-bundle-pins.json"
    pins = json.loads(pins_path.read_text(encoding="utf-8"))
    pins["platforms"]["windows-x64"]["sha256"] = hashlib.sha256(rt_bytes).hexdigest()
    pins["platforms"]["windows-x64"]["sizeBytes"] = len(rt_bytes)
    pins_path.write_text(json.dumps(pins, indent=2), encoding="utf-8")

    spec = importlib.util.spec_from_file_location(f"builder_{name_tag}", str(BUILDER_PATH))
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    out_dir = tmp_path / f"dist-{name_tag}"
    summary = builder.build_bundle(
        root=repo_copy,
        platform_key="windows-x64",
        version=version,
        commit="a" * 40,
        cache_dir=None,
        offline_zip=embed_zip,
        out_dir=out_dir,
        store_dir=None,
        use_reuse_store=False,
    )
    manifest_bytes = Path(summary["manifestPath"]).read_bytes()
    manifest_obj = json.loads(manifest_bytes.decode("utf-8"))
    sig_bytes = _sign_manifest_envelope(sign_seed, sign_pub, manifest_obj, signer_kind=signer_kind)
    zip_bytes = Path(summary["archivePath"]).read_bytes()
    bundle_dir = tmp_path / f"unpacked-{name_tag}"
    with zipfile.ZipFile(summary["archivePath"], "r") as zf:
        zf.extractall(bundle_dir)
    (bundle_dir / "manifest.json.sig").write_bytes(sig_bytes)
    return {
        "bundleDir": bundle_dir,
        "summary": summary,
        "manifestBytes": manifest_bytes,
        "manifest": manifest_obj,
        "sigBytes": sig_bytes,
        "archiveBytes": zip_bytes,
        "archiveName": Path(summary["archivePath"]).name,
    }


class _StubClientDistServer:
    def __init__(self, statement_bytes: bytes, routes: dict[str, bytes]):
        self.statement_bytes = statement_bytes
        self.routes = routes
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/connectors/client/served-set":
                    body = outer.statement_bytes
                    ctype = "application/json"
                elif self.path in outer.routes:
                    body = outer.routes[self.path]
                    ctype = "application/octet-stream" if self.path.endswith(".zip") else "application/json"
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                return

        self._httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self._httpd.server_address[1]}"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *args):
        self._httpd.shutdown()
        self._httpd.server_close()


def _install_initial_board(tmp_path, board_origin, *, pub_pub_key, inst_pub_key, version="1.2.0", trust_root="publisher", seed_tag="v1", runtime_tag=None):
    Path(tmp_path).mkdir(parents=True, exist_ok=True)
    pub_seed, pub_pub = pub_pub_key
    inst_seed, inst_pub = inst_pub_key
    pub_key_file = tmp_path / "pub-key.json"
    pub_key_file.write_text(json.dumps({
        "schemaVersion": "rh.connector-publisher-key/1",
        "keyId": "pub-v1",
        "algorithm": "Ed25519",
        "publicKeyBase64": base64.b64encode(pub_pub).decode("ascii"),
    }), encoding="utf-8")

    b1 = _build_signed_bundle(
        tmp_path, version=version, name_tag=seed_tag,
        sign_seed=pub_seed if trust_root == "publisher" else inst_seed,
        sign_pub=pub_pub if trust_root == "publisher" else inst_pub,
        signer_kind=trust_root,
        runtime_tag=runtime_tag,
    )
    client_root = tmp_path / "client"
    inst_fp = signing_module.key_fingerprint(inst_pub)
    import relayhall_connector_layout as layout_module
    info = layout_module.stage_and_install_bundle(
        client_root,
        board_origin,
        b1["bundleDir"],
        instance_key=inst_fp,
        instance_public_key=base64.b64encode(inst_pub).decode("ascii"),
        served_set_sequence=10,
        trust_root=trust_root,
        platform_name="win32",
        link_fn=lambda tgt, lnk: layout_module.switch_dir_link(tgt, lnk, "linux"),
        path_fn=lambda _b, _a=True: None,
        now_iso="2026-12-02T00:00:00+00:00",
    )
    return client_root, Path(info["boardDir"]), pub_key_file, b1


def _make_update_runtime(tmp_path, client_root, pub_key_file, stdin_text="yes\n"):
    rt = make_runtime(tmp_path, stdin_text=stdin_text)
    rt.platform = "win32"
    rt.machine = "AMD64"
    rt.client_dir = str(client_root)
    rt.publisher_key_path = pub_key_file
    rt.update_user_path = lambda _b, add=True: None
    import relayhall_connector_layout as layout_module
    rt.link_dir = lambda tgt, lnk: layout_module.switch_dir_link(tgt, lnk, "linux")
    rt.now = lambda: datetime(2026, 12, 2, 1, 0, 0, tzinfo=timezone.utc)
    return rt


def _serve_bundle_payload(origin, bundle, inst_seed, inst_pub, *, sequence=11, expires_delta=900, pin=None, withdrawn=None, minimum=None, override_archive_bytes=None, override_manifest_bytes=None, override_sig_bytes=None, corrupt_stmt_sig=False):
    plat_key = "windows-x64"
    arch_bytes = override_archive_bytes if override_archive_bytes is not None else bundle["archiveBytes"]
    stmt_body = {
        "schemaVersion": signing_module.SERVED_SET_SCHEMA,
        "board": origin,
        "instanceKeyFingerprint": signing_module.key_fingerprint(inst_pub),
        "instancePublicKeyBase64": base64.b64encode(inst_pub).decode("ascii"),
        "sequence": sequence,
        "issuedAt": "2026-12-02T00:55:00Z",
        "expiresAt": (datetime(2026, 12, 2, 1, 0, 0, tzinfo=timezone.utc) + timedelta(seconds=expires_delta)).isoformat().replace("+00:00", "Z"),
        "trustMode": "publisher",
        "pin": pin,
        "minimum": minimum,
        "withdrawnVersions": withdrawn or [],
        "platforms": {
            plat_key: {
                "version": bundle["manifest"]["version"],
                "sourceDigest": bundle["summary"]["sourceDigest"],
                "archiveFilename": bundle["archiveName"],
                "archiveSha256": hashlib.sha256(arch_bytes).hexdigest(),
            }
        },
    }
    signed = _sign_served_set(inst_seed, inst_pub, stmt_body)
    if corrupt_stmt_sig:
        raw_sig = bytearray(base64.b64decode(signed["signature"]["signatureBase64"]))
        raw_sig[0] ^= 0xFF
        signed["signature"]["signatureBase64"] = base64.b64encode(bytes(raw_sig)).decode("ascii")

    routes = {
        f"/connectors/client/{plat_key}/manifest": override_manifest_bytes if override_manifest_bytes is not None else bundle["manifestBytes"],
        f"/connectors/client/{plat_key}/{bundle['archiveName']}.manifest.json.sig": override_sig_bytes if override_sig_bytes is not None else bundle["sigBytes"],
        f"/connectors/client/{plat_key}/{bundle['archiveName']}": arch_bytes,
    }
    return json.dumps(signed).encode("utf-8"), routes


def test_update_happy_path_and_machine_decline(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b2 = _build_signed_bundle(tmp_path, version="1.3.0", name_tag="v2", sign_seed=pub_kp[0], sign_pub=pub_kp[1])

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, pub_file, b1 = _install_initial_board(tmp_path, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp)
        stmt_bytes, routes = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=11)
        srv.statement_bytes = stmt_bytes
        srv.routes = routes

        # Declining at machine prompt leaves current untouched
        rt_no = _make_update_runtime(tmp_path, client_root, pub_file, stdin_text="no\n")
        assert run_verb(rt_no, ["update", "--board", srv.origin]) == connector.EXIT_FAILED
        assert "nothing was changed" in output(rt_no).lower()
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b1["summary"]["sourceDigest"]).resolve()

        # Accepting at machine prompt switches whole artefact
        rt_yes = _make_update_runtime(tmp_path, client_root, pub_file, stdin_text="yes\n")
        assert run_verb(rt_yes, ["update", "--board", srv.origin]) == 0, output(rt_yes)
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b2["summary"]["sourceDigest"]).resolve()
        meta = json.loads((board_dir / "board.json").read_text(encoding="utf-8"))
        assert meta["installedVersion"] == "1.3.0"
        assert meta["lastServedSetSequence"] == 11
        assert meta["trustRoot"] == "publisher"


def test_update_refuses_tampered_file_including_runtime(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b2 = _build_signed_bundle(tmp_path, version="1.3.0", name_tag="tamper", sign_seed=pub_kp[0], sign_pub=pub_kp[1])

    # Tamper runtime/python.exe inside the zip while re-computing archiveSha256 so manifest verification catches it!
    import io
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(b2["archiveBytes"]), "r") as zin, zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if info.filename == "runtime/python.exe":
                data = b"TAMPERED-RUNTIME-BINARY"
            zout.writestr(info, data)
    tampered_zip = buf.getvalue()

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, pub_file, b1 = _install_initial_board(tmp_path, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp)
        stmt_bytes, routes = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=12, override_archive_bytes=tampered_zip)
        srv.statement_bytes = stmt_bytes
        srv.routes = routes

        rt = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "mismatch" in output(rt).lower()
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b1["summary"]["sourceDigest"]).resolve()


def test_update_refuses_wrong_signature(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    wrong_kp = _ed25519_keypair(bytes(range(65, 97)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    # Manifest signed by wrong key
    b2 = _build_signed_bundle(tmp_path, version="1.3.0", name_tag="bad-sig", sign_seed=wrong_kp[0], sign_pub=wrong_kp[1])

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, pub_file, b1 = _install_initial_board(tmp_path, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp)
        stmt_bytes, routes = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=12)
        srv.statement_bytes = stmt_bytes
        srv.routes = routes

        rt = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "signature" in output(rt).lower()
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b1["summary"]["sourceDigest"]).resolve()

        # Also test wrong served-set signature
        b2_good = _build_signed_bundle(tmp_path, version="1.3.1", name_tag="good-sig", sign_seed=pub_kp[0], sign_pub=pub_kp[1])
        stmt_bad, routes2 = _serve_bundle_payload(srv.origin, b2_good, inst_kp[0], inst_kp[1], sequence=13, corrupt_stmt_sig=True)
        srv.statement_bytes = stmt_bad
        srv.routes = routes2
        rt2 = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt2, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED


def test_update_refuses_downgrade_unless_pinned_and_confirmed_twice(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b_older = _build_signed_bundle(tmp_path, version="1.1.0", name_tag="older", sign_seed=pub_kp[0], sign_pub=pub_kp[1])

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, pub_file, b1 = _install_initial_board(tmp_path, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp, version="1.2.0")
        # 1. Unpinned older version is refused
        stmt_unpinned, routes = _serve_bundle_payload(srv.origin, b_older, inst_kp[0], inst_kp[1], sequence=12)
        srv.statement_bytes = stmt_unpinned
        srv.routes = routes
        rt = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "downgrade" in output(rt).lower()

        # 2. Pinned older version asks a second time ("older version chosen by your administrator")
        stmt_pinned, routes2 = _serve_bundle_payload(srv.origin, b_older, inst_kp[0], inst_kp[1], sequence=13, pin="1.1.0")
        srv.statement_bytes = stmt_pinned
        srv.routes = routes2
        rt_one_yes = _make_update_runtime(tmp_path, client_root, pub_file, stdin_text="yes\nno\n")
        assert run_verb(rt_one_yes, ["update", "--board", srv.origin]) == connector.EXIT_FAILED
        assert "older version" in output(rt_one_yes).lower()
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b1["summary"]["sourceDigest"]).resolve()

        # 3. With second yes (yes\nyes\n), pinned downgrade succeeds
        rt_two_yes = _make_update_runtime(tmp_path, client_root, pub_file, stdin_text="yes\nyes\n")
        assert run_verb(rt_two_yes, ["update", "--board", srv.origin]) == 0, output(rt_two_yes)
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b_older["summary"]["sourceDigest"]).resolve()


def test_update_refuses_replayed_expired_and_withdrawn_statements(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b2 = _build_signed_bundle(tmp_path, version="1.3.0", name_tag="replay", sign_seed=pub_kp[0], sign_pub=pub_kp[1])

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, _, pub_file, _ = _install_initial_board(tmp_path, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp)

        # Replayed sequence <= 10
        stmt_rep, routes = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=10)
        srv.statement_bytes = stmt_rep
        srv.routes = routes
        rt_rep = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt_rep, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "backwards" in output(rt_rep).lower()

        # Expired statement
        stmt_exp, routes_exp = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=12, expires_delta=-10)
        srv.statement_bytes = stmt_exp
        srv.routes = routes_exp
        rt_exp = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt_exp, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "expired" in output(rt_exp).lower()

        # Withdrawn version
        stmt_wd, routes_wd = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=12, withdrawn=["1.3.0"])
        srv.statement_bytes = stmt_wd
        srv.routes = routes_wd
        rt_wd = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt_wd, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "withdrawn" in output(rt_wd).lower()


def test_publisher_trust_refuses_board_signed_core_code(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    # Core bundle signed by instance key, even validly with inst_kp!
    b_inst = _build_signed_bundle(
        tmp_path, version="1.4.0", name_tag="inst-signed",
        sign_seed=inst_kp[0], sign_pub=inst_kp[1], signer_kind="instance",
    )

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, pub_file, b1 = _install_initial_board(
            tmp_path, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp, trust_root="publisher",
        )
        stmt_bytes, routes = _serve_bundle_payload(srv.origin, b_inst, inst_kp[0], inst_kp[1], sequence=20)
        srv.statement_bytes = stmt_bytes
        srv.routes = routes

        rt = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "publisher trust" in output(rt).lower()
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b1["summary"]["sourceDigest"]).resolve()

        # By contrast, a client installed under instance trust accepts instance-signed core code.
        client_root_2, board_dir_2, pub_file_2, _ = _install_initial_board(
            tmp_path / "inst-client", srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp, trust_root="instance", seed_tag="v1-inst",
        )
        rt_inst = _make_update_runtime(tmp_path, client_root_2, pub_file_2)
        assert run_verb(rt_inst, ["update", "--board", srv.origin, "--yes"]) == 0, output(rt_inst)
        assert (board_dir_2 / "current").resolve() == (board_dir_2 / "apps" / b_inst["summary"]["sourceDigest"]).resolve()


def test_check_connector_signatures_script_verifies_and_rejects_tamper(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    bundle = _build_signed_bundle(tmp_path, version="1.5.0", name_tag="sigcheck", sign_seed=pub_kp[0], sign_pub=pub_kp[1])
    source_digest = bundle["summary"]["sourceDigest"]

    repo_root = tmp_path / "sig-repo"
    (repo_root / "cli").mkdir(parents=True)
    sig_dir = repo_root / "client-signatures" / source_digest
    sig_dir.mkdir(parents=True)
    (repo_root / "cli" / "connector-publisher-key.json").write_text(json.dumps({
        "schemaVersion": "rh.connector-publisher-key/1",
        "keyId": "pub-v1",
        "algorithm": "Ed25519",
        "publicKeyBase64": base64.b64encode(pub_kp[1]).decode("ascii"),
    }), encoding="utf-8")
    m_path = sig_dir / "windows-x64.manifest.json"
    s_path = sig_dir / "windows-x64.manifest.json.sig"
    m_path.write_bytes(bundle["manifestBytes"])
    s_path.write_bytes(bundle["sigBytes"])

    spec = importlib.util.spec_from_file_location("check_sigs", str(ROOT / "scripts" / "check-connector-signatures.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    res = mod.verify_signatures_tree(repo_root, bundle_dir=bundle["bundleDir"], source_digest=source_digest)
    assert res["checked"] == 1

    # Tampering a file in bundle_dir causes check to fail
    (bundle["bundleDir"] / "relayhall.cmd").write_bytes(b"@echo tampered\r\n")
    with pytest.raises(signing_module.SigningError) as exc_info:
        mod.verify_signatures_tree(repo_root, bundle_dir=bundle["bundleDir"], source_digest=source_digest)
    assert exc_info.value.code == "BUNDLE_HASH_MISMATCH"


def test_install_confirms_trust_root_refuses_switch_and_verifies_bundle_signature(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    bundle = _build_signed_bundle(
        tmp_path, version="1.6.0", name_tag="instsig", sign_seed=pub_kp[0], sign_pub=pub_kp[1], signer_kind="publisher",
    )
    pub_file = tmp_path / "pub.json"
    pub_file.write_text(json.dumps({
        "schemaVersion": "rh.connector-publisher-key/1",
        "keyId": "pub-v1",
        "algorithm": "Ed25519",
        "publicKeyBase64": base64.b64encode(pub_kp[1]).decode("ascii"),
    }), encoding="utf-8")

    with StubBoard() as board:
        for sub in ("decline", "bad-sig", "wrong-signer", "accept"):
            (tmp_path / sub).mkdir(parents=True, exist_ok=True)
        # 1. Declining trust-root prompt aborts install cleanly without writing anything.
        rt_dec = make_runtime(tmp_path / "decline", stdin_text=board.token + "\nn\n")
        rt_dec.client_dir = str(tmp_path / "decline" / "client")
        rt_dec.publisher_key_path = pub_file
        assert run_verb(rt_dec, [
            "install", "--harness", "claude-code", "--board", board.origin,
            "--bundle-dir", str(bundle["bundleDir"]), "--trust-root", "publisher", "--token-stdin",
        ]) == 1
        assert "Trust root for " in rt_dec.stdout.getvalue()
        assert not (Path(rt_dec.client_dir) / "boards.json").exists()

        # 2. Tampered manifest signature on --bundle-dir is refused before install.
        bad_bundle = tmp_path / "bad-sig-bundle"
        shutil.copytree(bundle["bundleDir"], bad_bundle)
        bad_sig = json.loads((bad_bundle / "manifest.json.sig").read_text(encoding="utf-8"))
        bad_sig["signatureBase64"] = base64.b64encode(b"\x00" * 64).decode("ascii")
        (bad_bundle / "manifest.json.sig").write_text(json.dumps(bad_sig), encoding="utf-8")
        rt_bad = make_runtime(tmp_path / "bad-sig", stdin_text=board.token + "\ny\n")
        rt_bad.client_dir = str(tmp_path / "bad-sig" / "client")
        rt_bad.publisher_key_path = pub_file
        assert run_verb(rt_bad, [
            "install", "--harness", "claude-code", "--board", board.origin,
            "--bundle-dir", str(bad_bundle), "--trust-root", "publisher", "--token-stdin", "--yes",
        ]) == 1
        assert "signature" in output(rt_bad).lower()

        # 3. Wrong-signer (instance-signed under publisher trust) is refused on first install.
        inst_bundle = _build_signed_bundle(
            tmp_path, version="1.6.1", name_tag="instwrong", sign_seed=inst_kp[0], sign_pub=inst_kp[1], signer_kind="instance",
        )
        rt_wrong = make_runtime(tmp_path / "wrong-signer", stdin_text=board.token + "\n")
        rt_wrong.client_dir = str(tmp_path / "wrong-signer" / "client")
        rt_wrong.publisher_key_path = pub_file
        assert run_verb(rt_wrong, [
            "install", "--harness", "claude-code", "--board", board.origin,
            "--bundle-dir", str(inst_bundle["bundleDir"]), "--trust-root", "publisher",
            "--instance-public-key", base64.b64encode(inst_kp[1]).decode("ascii"),
            "--token-stdin", "--yes",
        ]) == 1
        assert "publisher trust" in output(rt_wrong).lower()

        # 4. Accepting prompt ("y") installs signed bundle cleanly; re-installing with conflicting --trust-root refuses.
        rt_ok = make_runtime(tmp_path / "accept", stdin_text=board.token + "\ny\n")
        rt_ok.client_dir = str(tmp_path / "accept" / "client")
        rt_ok.publisher_key_path = pub_file
        assert run_verb(rt_ok, [
            "install", "--harness", "claude-code", "--board", board.origin,
            "--bundle-dir", str(bundle["bundleDir"]), "--trust-root", "publisher", "--token-stdin",
        ]) == 0, output(rt_ok)
        assert "Trust root for " in rt_ok.stdout.getvalue()

        rt_switch = make_runtime(tmp_path / "accept", stdin_text=board.token + "\ny\n")
        rt_switch.client_dir = rt_ok.client_dir
        rt_switch.state_root = rt_ok.state_root
        rt_switch.environ = dict(rt_ok.environ)
        rt_switch.scheduler = rt_ok.scheduler
        rt_switch.publisher_key_path = pub_file
        assert run_verb(rt_switch, [
            "install", "--harness", "claude-code", "--board", board.origin,
            "--bundle-dir", str(bundle["bundleDir"]), "--trust-root", "instance", "--token-stdin", "--yes",
        ]) == 1
        assert "switching trust root requires uninstall" in output(rt_switch).lower()


def test_verify_staged_files_platform_launchers_and_unexpected_files(tmp_path):
    from connector_testkit import build_posix_signed_bundle

    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))

    # Linux and macOS POSIX bundles declare `relayhall`, not `relayhall.cmd`.
    linux_b = build_posix_signed_bundle(
        tmp_path, platform_key="linux-x64", version="1.7.0", name_tag="linux-ok",
        sign_seed=pub_kp[0], sign_pub=pub_kp[1],
    )
    darwin_b = build_posix_signed_bundle(
        tmp_path, platform_key="darwin-arm64", version="1.7.0", name_tag="darwin-ok",
        sign_seed=pub_kp[0], sign_pub=pub_kp[1],
    )
    win_b = _build_signed_bundle(
        tmp_path, version="1.7.0", name_tag="win-ok",
        sign_seed=pub_kp[0], sign_pub=pub_kp[1],
    )
    update_module.verify_staged_files_against_manifest(linux_b["bundleDir"], linux_b["manifest"])
    update_module.verify_staged_files_against_manifest(darwin_b["bundleDir"], darwin_b["manifest"])
    update_module.verify_staged_files_against_manifest(win_b["bundleDir"], win_b["manifest"])

    # Full verify_update_candidate works cleanly on a Linux manifest + served-set statement.
    stmt_body = {
        "schemaVersion": signing_module.SERVED_SET_SCHEMA,
        "board": "https://board.example",
        "instanceKeyFingerprint": signing_module.key_fingerprint(inst_kp[1]),
        "instancePublicKeyBase64": base64.b64encode(inst_kp[1]).decode("ascii"),
        "sequence": 1,
        "issuedAt": "2026-12-02T00:55:00Z",
        "expiresAt": "2099-01-01T00:00:00Z",
        "trustMode": "publisher",
        "withdrawnVersions": [],
        "platforms": {
            "linux-x64": {
                "version": "1.7.0",
                "sourceDigest": linux_b["summary"]["sourceDigest"],
                "archiveFilename": linux_b["archiveName"],
                "archiveSha256": hashlib.sha256(linux_b["archiveBytes"]).hexdigest(),
            }
        },
    }
    signed_stmt = _sign_served_set(inst_kp[0], inst_kp[1], stmt_body)
    res = update_module.verify_update_candidate(
        linux_b["bundleDir"],
        linux_b["manifestBytes"],
        linux_b["sigBytes"],
        installed_version=None,
        trust_root="publisher",
        statement=signed_stmt,
        publisher_public_key=pub_kp[1],
        instance_public_key=inst_kp[1],
        last_sequence=0,
        platform_key="linux-x64",
        now_utc=datetime(2026, 12, 2, 1, 0, 0, tzinfo=timezone.utc),
    )
    assert res["version"] == "1.7.0"

    # Missing launcher in manifest -> rejected.
    missing_launcher = json.loads(linux_b["manifestBytes"].decode("utf-8"))
    missing_launcher["files"] = [f for f in missing_launcher["files"] if f["path"] != "relayhall"]
    with pytest.raises(update_module.UpdateVerificationError) as exc_missing:
        update_module.verify_staged_files_against_manifest(linux_b["bundleDir"], missing_launcher)
    assert exc_missing.value.code == "INVALID_MANIFEST"

    # Mismatched launcher (POSIX manifest declaring relayhall.cmd, or Windows declaring relayhall) -> rejected.
    bad_plat_manifest = json.loads(linux_b["manifestBytes"].decode("utf-8"))
    bad_plat_manifest["platform"] = "windows"
    with pytest.raises(update_module.UpdateVerificationError) as exc_mismatch:
        update_module.verify_staged_files_against_manifest(linux_b["bundleDir"], bad_plat_manifest)
    assert exc_mismatch.value.code == "INVALID_MANIFEST"

    # Fresh staging bundle with runtime.ref or arbitrary extra file -> rejected!
    ref_stage = tmp_path / "fresh-with-ref"
    shutil.copytree(linux_b["bundleDir"], ref_stage)
    (ref_stage / "runtime.ref").write_text(json.dumps({
        "runtimeDigest": linux_b["manifest"]["runtime"]["archiveSha256"],
    }), encoding="utf-8")
    with pytest.raises(update_module.UpdateVerificationError) as exc_ref:
        update_module.verify_staged_files_against_manifest(ref_stage, linux_b["manifest"])
    assert exc_ref.value.code == "UNEXPECTED_STAGED_FILE"

    evil_stage = tmp_path / "fresh-with-evil"
    shutil.copytree(linux_b["bundleDir"], evil_stage)
    (evil_stage / "evil.txt").write_text("injected", encoding="utf-8")
    with pytest.raises(update_module.UpdateVerificationError) as exc_evil:
        update_module.verify_staged_files_against_manifest(evil_stage, linux_b["manifest"])
    assert exc_evil.value.code == "UNEXPECTED_STAGED_FILE"


def test_connector_update_same_source_digest_refreshes_version_and_manifest(tmp_path):
    import subprocess
    import sys
    import relayhall_connector_identity as identity_module

    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b2 = _build_signed_bundle(
        tmp_path,
        version="1.0.0-beta.278",
        name_tag="b278",
        sign_seed=pub_kp[0],
        sign_pub=pub_kp[1],
        runtime_tag="shared",
    )

    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, pub_file, b1 = _install_initial_board(
            tmp_path,
            srv.origin,
            pub_pub_key=pub_kp,
            inst_pub_key=inst_kp,
            version="1.0.0-beta.277",
            seed_tag="b277",
            runtime_tag="shared",
        )
        assert b1["summary"]["sourceDigest"] == b2["summary"]["sourceDigest"]
        current_dir = board_dir / "current"
        assert identity_module.client_identity(current_dir / "relayhall-connector.pyz")["version"] == "1.0.0-beta.277"

        stmt_bytes, routes = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=12)
        srv.statement_bytes = stmt_bytes
        srv.routes = routes

        rt_yes = _make_update_runtime(tmp_path, client_root, pub_file)
        assert run_verb(rt_yes, ["update", "--board", srv.origin, "--yes"]) == 0, output(rt_yes)

    assert (current_dir).resolve() == (board_dir / "apps" / b2["summary"]["sourceDigest"]).resolve()
    refreshed_manifest = json.loads((current_dir / "manifest.json").read_text(encoding="utf-8"))
    assert refreshed_manifest["version"] == "1.0.0-beta.278"
    assert (current_dir / "manifest.json.sig").read_bytes() == b2["sigBytes"]
    assert identity_module.client_identity(current_dir / "relayhall-connector.pyz")["version"] == "1.0.0-beta.278"

    ver_proc = subprocess.run(
        [sys.executable, str(current_dir / "relayhall-connector.pyz"), "--version"],
        capture_output=True, text=True, check=True,
    )
    assert ver_proc.stdout.strip() == "relayhall 1.0.0-beta.278"

    meta = json.loads((board_dir / "board.json").read_text(encoding="utf-8"))
    assert meta["installedVersion"] == "1.0.0-beta.278"
    assert meta["previousVersion"] == "1.0.0-beta.277"
    assert meta["installHistory"][-1]["version"] == "1.0.0-beta.277"


def test_rh22_instance_trust_client_without_publisher_key_upgrades_via_compat_sig_and_served_set_key(tmp_path):
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b_pub = _build_signed_bundle(
        tmp_path, version="1.0.0-beta.287", name_tag="v287",
        sign_seed=pub_kp[0], sign_pub=pub_kp[1], signer_kind="publisher",
    )
    inst_compat_sig = signing_module.canonical_manifest_bytes(b_pub["manifest"])
    inst_sig_raw = json.dumps({
        "schemaVersion": signing_module.MANIFEST_SIG_SCHEMA,
        "signerKind": "instance",
        "keyId": f"instance-{signing_module.key_fingerprint(inst_kp[1])[:16]}",
        "algorithm": "Ed25519",
        "publicKeyFingerprint": signing_module.key_fingerprint(inst_kp[1]),
        "signatureBase64": base64.b64encode(_ed25519_sign(inst_kp[0], inst_compat_sig)).decode("ascii"),
    }).encode("utf-8")

    # Install legacy client with trust_root="instance" and publicKeyBase64: null
    with _StubClientDistServer(b"{}", {}) as srv:
        client_root, board_dir, _, _ = _install_initial_board(
            tmp_path / "compat", srv.origin,
            pub_pub_key=pub_kp, inst_pub_key=inst_kp,
            version="1.0.0-beta.284", trust_root="instance", seed_tag="b284",
        )
        null_pub_file = tmp_path / "null-pub-key.json"
        null_pub_file.write_text(json.dumps({
            "schemaVersion": "rh.connector-publisher-key/1",
            "keyId": "null",
            "algorithm": "Ed25519",
            "publicKeyBase64": None,
        }), encoding="utf-8")

        # 1. Upgrade via companion .instance.sig advertised in served-set
        inst_sig_name = f"{b_pub['archiveName']}.manifest.json.instance.sig"
        stmt_bytes, routes = _serve_bundle_payload(srv.origin, b_pub, inst_kp[0], inst_kp[1], sequence=50)
        stmt_obj = json.loads(stmt_bytes.decode("utf-8"))
        stmt_obj["platforms"]["windows-x64"]["instanceSigFilename"] = inst_sig_name
        stmt_obj["publisherKeyFingerprint"] = signing_module.key_fingerprint(pub_kp[1])
        stmt_obj["publisherPublicKeyBase64"] = base64.b64encode(pub_kp[1]).decode("ascii")
        signed_stmt = _sign_served_set(inst_kp[0], inst_kp[1], {k: v for k, v in stmt_obj.items() if k != "signature"})
        routes[f"/connectors/client/windows-x64/{inst_sig_name}"] = inst_sig_raw
        srv.statement_bytes = json.dumps(signed_stmt).encode("utf-8")
        srv.routes = routes

        (tmp_path / "compat-rt").mkdir(parents=True, exist_ok=True)
        rt_compat = _make_update_runtime(tmp_path / "compat-rt", client_root, null_pub_file)
        assert run_verb(rt_compat, ["update", "--board", srv.origin, "--yes"]) == 0, output(rt_compat)
        assert (board_dir / "current").resolve() == (board_dir / "apps" / b_pub["summary"]["sourceDigest"]).resolve()

        # 2. Without .instance.sig, instance-trust client still verifies publisher sig via instance-signed served-set publisherKeyFingerprint + key
        client_root_2, board_dir_2, _, _ = _install_initial_board(
            tmp_path / "stmtkey", srv.origin,
            pub_pub_key=pub_kp, inst_pub_key=inst_kp,
            version="1.0.0-beta.284", trust_root="instance", seed_tag="b284-2",
        )
        stmt_bytes2, routes2 = _serve_bundle_payload(srv.origin, b_pub, inst_kp[0], inst_kp[1], sequence=60)
        stmt_obj2 = json.loads(stmt_bytes2.decode("utf-8"))
        stmt_obj2["publisherKeyFingerprint"] = signing_module.key_fingerprint(pub_kp[1])
        stmt_obj2["publisherPublicKeyBase64"] = base64.b64encode(pub_kp[1]).decode("ascii")
        signed_stmt2 = _sign_served_set(inst_kp[0], inst_kp[1], {k: v for k, v in stmt_obj2.items() if k != "signature"})
        srv.statement_bytes = json.dumps(signed_stmt2).encode("utf-8")
        srv.routes = routes2

        (tmp_path / "stmt-rt").mkdir(parents=True, exist_ok=True)
        rt_stmt = _make_update_runtime(tmp_path / "stmt-rt", client_root_2, null_pub_file)
        assert run_verb(rt_stmt, ["update", "--board", srv.origin, "--yes"]) == 0, output(rt_stmt)
        assert (board_dir_2 / "current").resolve() == (board_dir_2 / "apps" / b_pub["summary"]["sourceDigest"]).resolve()

        # 3. Mismatched publisherPublicKeyBase64 vs publisherKeyFingerprint fails closed
        stmt_obj2["publisherKeyFingerprint"] = "0" * 64
        signed_bad = _sign_served_set(inst_kp[0], inst_kp[1], {k: v for k, v in stmt_obj2.items() if k != "signature"})
        srv.statement_bytes = json.dumps(signed_bad).encode("utf-8")
        client_root_3, _, _, _ = _install_initial_board(
            tmp_path / "badfp", srv.origin,
            pub_pub_key=pub_kp, inst_pub_key=inst_kp,
            version="1.0.0-beta.284", trust_root="instance", seed_tag="b284-3",
        )
        (tmp_path / "badfp-rt").mkdir(parents=True, exist_ok=True)
        rt_bad = _make_update_runtime(tmp_path / "badfp-rt", client_root_3, null_pub_file)
        assert run_verb(rt_bad, ["update", "--board", srv.origin, "--yes"]) == connector.EXIT_FAILED
        assert "publisherKeyFingerprint" in output(rt_bad)


def test_rh23_cmd_update_restarts_service_or_warns_gracefully(tmp_path):
    import types
    pub_kp = _ed25519_keypair(bytes(range(1, 33)))
    inst_kp = _ed25519_keypair(bytes(range(33, 65)))
    b2 = _build_signed_bundle(tmp_path, version="1.0.0-beta.287", name_tag="rh23", sign_seed=pub_kp[0], sign_pub=pub_kp[1])

    with _StubClientDistServer(b"{}", {}) as srv:
        for plat_case, task_rec, expected_cmd in (
            ("linux", {"kind": "systemd-user", "name": "relayhall-connector-c1.service"}, ["systemctl", "--user", "restart", "relayhall-connector-c1.service"]),
            ("darwin", {"kind": "launchd", "name": "com.relayhall.connector.c1"}, ["launchctl", "kickstart", "-k"]),
            ("win32", {"name": "RelayHallConnector-c1"}, ["schtasks", "/Run", "/TN", "RelayHallConnector-c1"]),
        ):
            case_dir = tmp_path / plat_case
            client_root, board_dir, pub_file, b1 = _install_initial_board(
                case_dir, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp, version="1.0.0-beta.285", seed_tag=f"s1-{plat_case}",
            )
            stmt_bytes, routes = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=100)
            srv.statement_bytes = stmt_bytes
            srv.routes = routes

            (case_dir / "rt").mkdir(parents=True, exist_ok=True)
            rt = _make_update_runtime(case_dir / "rt", client_root, pub_file)
            rt.platform = plat_case
            calls = []

            def fake_run(argv, _c=calls, _plat=plat_case):
                _c.append(argv)
                if len(argv) >= 2 and argv[0] == "schtasks" and "/XML" in argv:
                    return types.SimpleNamespace(returncode=0, stdout="<Command>connector run --name c1</Command>", stderr="")
                return types.SimpleNamespace(returncode=0, stdout="", stderr="")

            rt.run = fake_run
            # Write synthetic plist/unit when testing posix task_is_ours
            if plat_case == "linux":
                upath = case_dir / "unit.service"
                upath.write_text("ExecStart=python relayhall.pyz connector run --name c1\n", encoding="utf-8")
                task_rec["unitPath"] = str(upath)
            elif plat_case == "darwin":
                ppath = case_dir / "agent.plist"
                ppath.write_text("<string>connector</string><string>run</string><string>c1</string>", encoding="utf-8")
                task_rec["plistPath"] = str(ppath)

            connector.save_manifest(rt, {
                "name": "c1",
                "board": srv.origin,
                "harness": "codex",
                "instanceKeyFingerprint": signing_module.key_fingerprint(inst_kp[1]),
                "task": task_rec,
                "bundleLayout": {
                    "boardDir": str(board_dir),
                    "currentDir": str(board_dir / "current"),
                    "sourceDigest": b1["summary"]["sourceDigest"],
                },
            })
            # Bypass platform guard in cmd_update when simulating non-linux host test
            orig_ours = connector.task_is_ours
            connector.task_is_ours = lambda _rt, _rec, _nm: True
            try:
                assert run_verb(rt, ["update", "--name", "c1", "--platform", "windows-x64", "--yes"]) == 0, output(rt)
            finally:
                connector.task_is_ours = orig_ours
            assert any(all(part in argv for part in expected_cmd) for argv in calls), f"{plat_case} calls: {calls}"
            assert "service" in output(rt).lower()

        # Non-service-managed connector emits graceful warning instead of failing
        ns_dir = tmp_path / "nosvc"
        client_root_ns, board_dir_ns, pub_file_ns, b1_ns = _install_initial_board(
            ns_dir, srv.origin, pub_pub_key=pub_kp, inst_pub_key=inst_kp, version="1.0.0-beta.285", seed_tag="s1-ns",
        )
        stmt_bytes_ns, routes_ns = _serve_bundle_payload(srv.origin, b2, inst_kp[0], inst_kp[1], sequence=110)
        srv.statement_bytes = stmt_bytes_ns
        srv.routes = routes_ns
        (ns_dir / "rt").mkdir(parents=True, exist_ok=True)
        rt_ns = _make_update_runtime(ns_dir / "rt", client_root_ns, pub_file_ns)
        connector.save_manifest(rt_ns, {
            "name": "c-nosvc",
            "board": srv.origin,
            "harness": "codex",
            "instanceKeyFingerprint": signing_module.key_fingerprint(inst_kp[1]),
            "bundleLayout": {"boardDir": str(board_dir_ns), "currentDir": str(board_dir_ns / "current"), "sourceDigest": b1_ns["summary"]["sourceDigest"]},
        })
        assert run_verb(rt_ns, ["update", "--name", "c-nosvc", "--platform", "windows-x64", "--yes"]) == 0, output(rt_ns)
        assert "not service-managed" in output(rt_ns)


def test_rh23_settings_watch_detects_client_update_and_check_warns_on_version_skew(tmp_path):
    import os
    import threading
    import time
    rt = make_runtime(tmp_path)
    rt.settings_poll_seconds = 0.05
    bdir = tmp_path / "board-x"
    cur_v1 = bdir / "apps" / ("a" * 64)
    cur_v2 = bdir / "apps" / ("b" * 64)
    cur_v1.mkdir(parents=True)
    cur_v2.mkdir(parents=True)
    (bdir / "board.json").write_text(json.dumps({"installedVersion": "1.0.0-beta.285", "sourceDigest": "a" * 64}), encoding="utf-8")
    connector.save_manifest(rt, {
        "name": "c-watch",
        "board": "https://board.example",
        "harness": "codex",
        "clientVersion": "1.0.0-beta.285",
        "bundleLayout": {"boardDir": str(bdir), "currentDir": str(bdir / "current"), "sourceDigest": "a" * 64},
    })

    # 1. SettingsWatch triggers clean stop when on-disk board.json updates while daemon runs
    started = connector.daemon_settings_shape(None, None)
    watch = connector.SettingsWatch(rt, "c-watch", started)
    stopped = threading.Event()
    watch.follow(stopped.set, idle=lambda: True)
    try:
        assert not stopped.wait(0.1)
        (bdir / "board.json").write_text(json.dumps({"installedVersion": "1.0.0-beta.287", "sourceDigest": "b" * 64}), encoding="utf-8")
        assert stopped.wait(2.0)
        assert watch.client_changed.is_set()
        assert "client updated" in watch.note()
    finally:
        watch.close()

    # 1b. SettingsWatch also detects external `current` target swap without modifying board.json
    if hasattr(os, "symlink"):
        cur_link = bdir / "current"
        cur_link.symlink_to(cur_v1)
        started_link = connector.daemon_client_state(rt, "c-watch")
        watch_link = connector.SettingsWatch(rt, "c-watch", started, started_client=started_link)
        stopped_link = threading.Event()
        watch_link.follow(stopped_link.set, idle=lambda: True)
        try:
            assert not stopped_link.wait(0.1)
            tmp_link = bdir / ".current.next"
            tmp_link.symlink_to(cur_v2)
            os.replace(tmp_link, cur_link)
            assert stopped_link.wait(2.0)
            assert watch_link.client_changed.is_set()
            assert "client updated" in watch_link.note()
        finally:
            watch_link.close()

    # 2. Live daemon version skew emits clear WARN in detect_live_daemon_skew & cmd_check
    rt_path = connector.daemon_runtime_path(rt, "c-watch")
    rt_path.parent.mkdir(parents=True, exist_ok=True)
    rt_path.write_text(json.dumps({
        "pid": os.getpid(),
        "version": "1.0.0-beta.285",
        "sourceDigest": "a" * 64,
        "startedAt": "2026-12-16T00:00:00Z",
    }), encoding="utf-8")
    skew = connector.detect_live_daemon_skew(rt, "c-watch", connector.load_manifest(rt, "c-watch"))
    assert skew is not None and "1.0.0-beta.285" in skew and "1.0.0-beta.287" in skew

    import types
    rt.stdout.truncate(0)
    rt.stdout.seek(0)
    connector.cmd_check(types.SimpleNamespace(name="c-watch"), rt)
    check_out = output(rt)
    assert "WARN  version skew:" in check_out and "1.0.0-beta.285" in check_out and "1.0.0-beta.287" in check_out
    time.sleep(0.01)
