"""LC-L1: Client identity and the per-board installed layout (E1324 §5.7, §7.1, E1301, E1316)."""
import importlib.util
import io
import json
import zipfile
from pathlib import Path

import pytest

CLI = Path(__file__).resolve().parent
ROOT = CLI.parent
BUILDER_PATH = ROOT / "scripts" / "build-connector-bundle.py"

import relayhall_connector as connector
import relayhall_connector_antigravity as antigravity_module
import relayhall_connector_collector as collector_module
import relayhall_connector_custody as custody_module
import relayhall_connector_identity as identity_module
import relayhall_connector_layout as layout_module
from connector_testkit import HANDLE, StubBoard, make_runtime, output, run_verb

OTHER_TOKEN = "rh_live_cd34ef56ab12.OtherS3cretValueThatMustNeverLeak"


def _make_synthetic_embed_zip(dest: Path):
    stdlib_buf = io.BytesIO()
    with zipfile.ZipFile(stdlib_buf, "w", compression=zipfile.ZIP_DEFLATED) as stdz:
        stdz.writestr("json/__init__.pyc", b"stub-json")
        stdz.writestr("encodings/__init__.pyc", b"stub-encodings")
    embed_buf = io.BytesIO()
    with zipfile.ZipFile(embed_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("python.exe", b"MZ-python-stub")
        zf.writestr("pythonw.exe", b"MZ-pythonw-stub")
        zf.writestr("python313.dll", b"MZ-dll-stub")
        zf.writestr("python313._pth", b"python313.zip\r\n.\r\n")
        zf.writestr("python313.zip", stdlib_buf.getvalue())
        zf.writestr("LICENSE.txt", b"PSF License Version 2\n")
    raw = embed_buf.getvalue()
    dest.write_bytes(raw)
    import hashlib
    return raw, hashlib.sha256(raw).hexdigest(), len(raw)


def _build_test_bundle(tmp_path, version="1.2.3", name_tag="b1"):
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
    _, sha, size = _make_synthetic_embed_zip(embed_zip)
    pins_path = repo_copy / "cli" / "connector-bundle-pins.json"
    pins = json.loads(pins_path.read_text(encoding="utf-8"))
    pins["platforms"]["windows-x64"]["sha256"] = sha
    pins["platforms"]["windows-x64"]["sizeBytes"] = size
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
    bundle_dir = tmp_path / f"unpacked-{name_tag}"
    with zipfile.ZipFile(summary["archivePath"], "r") as zf:
        zf.extractall(bundle_dir)
    return bundle_dir, summary


def _make_layout_runtime(tmp_path, stdin_text=""):
    rt = make_runtime(tmp_path, stdin_text=stdin_text)
    rt.client_dir = str(tmp_path / "client")
    rt.path_updates = []
    rt.update_user_path = lambda bin_dir, add=True: rt.path_updates.append((str(bin_dir), bool(add)))
    return rt


def test_client_identity_reads_real_version_and_source_digest(tmp_path):
    checkout_id = identity_module.client_identity()
    expected_pkg = json.loads((ROOT / "backend" / "package.json").read_text(encoding="utf-8"))["version"]
    assert checkout_id["version"] == expected_pkg
    assert checkout_id["collectorVersion"] == expected_pkg
    assert collector_module.COLLECTOR_VERSION == expected_pkg
    assert antigravity_module.ADAPTER_VERSION == expected_pkg

    bundle_dir, summary = _build_test_bundle(tmp_path, version="2.4.0-beta.7", name_tag="id")
    bundled_id = identity_module.client_identity(bundle_dir / "relayhall-connector.pyz")
    assert bundled_id["bundled"] is True
    assert bundled_id["version"] == "2.4.0-beta.7"
    assert bundled_id["collectorVersion"] == "2.4.0-beta.7"
    assert bundled_id["sourceDigest"] == summary["sourceDigest"]
    assert bundled_id["platform"] == "windows"
    assert bundled_id["architecture"] == "x64"

    manifest = {
        "name": "laptop-claude-code",
        "harness": "claude-code",
        "board": "https://board-a.example",
        "boardId": "0123456789abcdef",
        "trustRoot": "publisher",
        "skill": {"version": "1.0.0", "sha256": "deadbeef"},
    }
    report = identity_module.build_client_state_report(
        manifest,
        script_path=bundle_dir / "relayhall-connector.pyz",
        collector_configured=True,
        otlp_relay_on=False,
        policy_reporting_off=True,
        wake_ring_on=True,
    )
    assert report["installedVersion"] == "2.4.0-beta.7"
    assert report["sourceDigest"] == summary["sourceDigest"]
    assert report["components"]["mcpProxy"]["status"] == "on"
    assert report["components"]["collector"]["status"] == "off"
    assert report["components"]["collector"]["reason"] == "off by policy"
    assert report["components"]["otlpRelay"]["reason"] == "off by policy"
    assert report["components"]["wakeRing"]["status"] == "on"
    assert report["components"]["connectionSkill"]["digest"] == "deadbeef"


def test_mcp_probe_and_check_send_real_client_info_version(tmp_path):
    with StubBoard() as board:
        rt = _make_layout_runtime(tmp_path, stdin_text=board.token + "\n")
        assert run_verb(rt, ["install", "--harness", "claude-code", "--board", board.origin, "--token-stdin"]) == 0
        assert run_verb(rt, ["check"]) == 0
    inits = [
        json.loads(req["body"].decode("utf-8"))
        for req in board.mcp_requests()
        if json.loads(req["body"].decode("utf-8")).get("method") == "initialize"
    ]
    client_versions = {msg["params"]["clientInfo"]["name"]: msg["params"]["clientInfo"]["version"] for msg in inits}
    expected_pkg = json.loads((ROOT / "backend" / "package.json").read_text(encoding="utf-8"))["version"]
    assert client_versions["relayhall-connector-install"] == expected_pkg
    assert client_versions["relayhall-connector-check"] == expected_pkg


def test_dpapi_custody_keys_entries_by_board_and_connector(tmp_path):
    class FakeDpapi:
        @classmethod
        def protect(cls, plaintext, entropy, description):
            key = sum(entropy) % 251 + 1
            return b"DP2" + bytes(b ^ key for b in plaintext) + entropy

        @classmethod
        def unprotect(cls, blob, entropy):
            if not blob.startswith(b"DP2") or not blob.endswith(entropy):
                raise custody_module.CustodyError("wrong entropy")
            key = sum(entropy) % 251 + 1
            return bytes(b ^ key for b in blob[3:-len(entropy)])

    old_p, old_u = custody_module.WindowsDpapiCustody.protect, custody_module.WindowsDpapiCustody.unprotect
    custody_module.WindowsDpapiCustody.protect = FakeDpapi.protect
    custody_module.WindowsDpapiCustody.unprotect = FakeDpapi.unprotect
    try:
        store = custody_module.WindowsDpapiCustody(tmp_path)
        board_a = "1111111111111111"
        board_b = "2222222222222222"
        path_a = store.store("my-claude", connector.validate_token("rh_live_ab12cd34ef56.S3cretValueThatMustNeverLeak0000"), board_id=board_a)
        assert path_a == tmp_path / "boards" / board_a / "my-claude" / "token.dpapi"
        assert store.load("my-claude", board_id=board_a).startswith("rh_live_")
        with pytest.raises(custody_module.CustodyError):
            store.load("my-claude", board_id=board_b)
        path_b = store.path("my-claude", board_id=board_b)
        path_b.parent.mkdir(parents=True, exist_ok=True)
        path_b.write_bytes(path_a.read_bytes())
        with pytest.raises(custody_module.CustodyError):
            store.load("my-claude", board_id=board_b)

        legacy_path = store.store("legacy-one", OTHER_TOKEN)
        assert legacy_path == tmp_path / "legacy-one" / "token.dpapi"
        assert custody_module.migrate_legacy_to_board(store, "legacy-one", board_a) is True
        assert not legacy_path.exists()
        assert store.load("legacy-one", board_id=board_a) == OTHER_TOKEN
    finally:
        custody_module.WindowsDpapiCustody.protect = old_p
        custody_module.WindowsDpapiCustody.unprotect = old_u


def test_per_board_layout_isolation_plain_launcher_and_default_switch(tmp_path):
    bundle_a, sum_a = _build_test_bundle(tmp_path, version="1.2.0", name_tag="a")
    bundle_b, sum_b = _build_test_bundle(tmp_path, version="1.3.0", name_tag="b")

    with StubBoard() as board_a, StubBoard(token=OTHER_TOKEN) as board_b:
        rt = _make_layout_runtime(tmp_path, stdin_text=board_a.token + "\n")
        assert run_verb(rt, [
            "install", "--harness", "claude-code", "--board", board_a.origin,
            "--name", "conn-a", "--alias", "board-a", "--board-alias", "alpha",
            "--instance-key", "aaaaaaaaaaaaaaaa1111111111111111", "--trust-root", "publisher",
            "--bundle-dir", str(bundle_a), "--token-stdin", "--yes",
        ]) == 0, output(rt)

        rt2 = _make_layout_runtime(tmp_path, stdin_text=board_b.token + "\n")
        rt2.client_dir = rt.client_dir
        rt2.state_root = rt.state_root
        rt2.environ = dict(rt.environ)
        rt2.scheduler = rt.scheduler
        assert run_verb(rt2, [
            "install", "--harness", "claude-code", "--board", board_b.origin,
            "--name", "conn-b", "--alias", "board-b", "--board-alias", "beta",
            "--instance-key", "bbbbbbbbbbbbbbbb2222222222222222", "--trust-root", "instance",
            "--bundle-dir", str(bundle_b), "--token-stdin", "--yes",
        ]) == 0, output(rt2)

    client_root = Path(rt.client_dir)
    dir_a = client_root / "aaaaaaaaaaaaaaaa"
    dir_b = client_root / "bbbbbbbbbbbbbbbb"
    assert (dir_a / "current").resolve() == (dir_a / "apps" / sum_a["sourceDigest"]).resolve()
    assert (dir_b / "current").resolve() == (dir_b / "apps" / sum_b["sourceDigest"]).resolve()
    assert (dir_a / "runtimes" / json.loads((bundle_a / "manifest.json").read_text())["runtime"]["archiveSha256"]).is_dir()
    assert json.loads((dir_a / "board.json").read_text())["trustRoot"] == "publisher"
    assert json.loads((dir_b / "board.json").read_text())["trustRoot"] == "instance"

    servers = json.loads((Path(rt.environ["USERPROFILE"]) / ".claude.json").read_text())["mcpServers"]
    assert str(dir_a / "current") in servers["board-a"]["command"]
    assert str(dir_a / "current") in servers["board-a"]["args"][0]
    assert str(dir_b / "current") in servers["board-b"]["command"]
    assert str(dir_b / "current") in servers["board-b"]["args"][0]
    assert str(dir_a / "current") in rt.scheduler.tasks["RelayHall Connector conn-a"]
    assert str(dir_b / "current") in rt.scheduler.tasks["RelayHall Connector conn-b"]

    bin_dir = client_root / "bin"
    assert (bin_dir / "relayhall-alpha.cmd").is_file()
    assert (bin_dir / "relayhall-beta.cmd").is_file()
    assert str(dir_a / "current") in (bin_dir / "relayhall.cmd").read_text(encoding="utf-8")
    assert (str(bin_dir), True) in rt.path_updates
    assert "not build a security wall" in output(rt2)

    rt3 = _make_layout_runtime(tmp_path)
    rt3.client_dir = rt.client_dir
    rt3.state_root = rt.state_root
    rt3.environ = dict(rt.environ)
    assert run_verb(rt3, ["default", "beta"]) == 0, output(rt3)
    assert str(dir_b / "current") in (bin_dir / "relayhall.cmd").read_text(encoding="utf-8")


def test_tampered_staged_bundle_refused_and_legacy_install_migrates(tmp_path):
    bundle_dir, summary = _build_test_bundle(tmp_path, version="1.2.4", name_tag="mig")

    with StubBoard() as board:
        rt = _make_layout_runtime(tmp_path, stdin_text=board.token + "\n")
        assert run_verb(rt, ["install", "--harness", "claude-code", "--board", board.origin, "--token-stdin"]) == 0
        manifest_v1 = connector.load_manifest(rt, HANDLE)
        legacy_bid = manifest_v1.pop("boardId")
        rt.custody().delete(HANDLE, board_id=legacy_bid)
        rt.custody().store(HANDLE, board.token)
        connector.save_manifest(rt, manifest_v1)

        rt_mig = _make_layout_runtime(tmp_path)
        rt_mig.client_dir = rt.client_dir
        rt_mig.state_root = rt.state_root
        rt_mig.environ = dict(rt.environ)
        rt_mig.scheduler = rt.scheduler
        rt_mig._custody = rt.custody()
        assert run_verb(rt_mig, [
            "install", "--harness", "claude-code", "--board", board.origin,
            "--name", HANDLE, "--bundle-dir", str(bundle_dir), "--migrate",
            "--instance-key", "cccccccccccccccc3333333333333333", "--yes",
        ]) == 0, output(rt_mig)

        migrated = connector.load_manifest(rt_mig, HANDLE)
        assert migrated["boardId"] == "cccccccccccccccc"
        assert migrated["bundleLayout"]["sourceDigest"] == summary["sourceDigest"]
        assert rt.custody().exists(HANDLE, board_id="cccccccccccccccc")
        assert not rt.custody().exists(HANDLE, board_id=None)
        servers = json.loads((Path(rt.environ["USERPROFILE"]) / ".claude.json").read_text())["mcpServers"]
        assert "cccccccccccccccc" in servers["relayhall"]["command"]

        (bundle_dir / "NOTICE.runtime.txt").write_text("tampered", encoding="utf-8")
        rt_bad = _make_layout_runtime(tmp_path, stdin_text=board.token + "\n")
        rt_bad.client_dir = str(tmp_path / "client-bad")
        assert run_verb(rt_bad, [
            "install", "--harness", "vscode", "--board", board.origin,
            "--bundle-dir", str(bundle_dir), "--token-stdin", "--yes",
        ]) == 1
        assert "sha256 mismatch" in rt_bad.stderr.getvalue() or "size mismatch" in rt_bad.stderr.getvalue()
        assert not (tmp_path / "client-bad").exists()
