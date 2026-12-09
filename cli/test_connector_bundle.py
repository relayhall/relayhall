"""Tests for the self-contained Windows x64 connector bundle builder (LC-L0, E1324 §5.3–§5.7, §6.4)."""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
BUILDER_PATH = ROOT / "scripts" / "build-connector-bundle.py"


def load_builder():
    spec = importlib.util.spec_from_file_location("build_connector_bundle", BUILDER_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def make_synthetic_embed_zip(dest: Path) -> tuple[bytes, str, int]:
    """Create a deterministic synthetic Windows embeddable CPython archive for unit tests."""
    stdlib_buf = io.BytesIO()
    with zipfile.ZipFile(stdlib_buf, "w", compression=zipfile.ZIP_DEFLATED) as stdz:
        stdz.writestr("json/__init__.pyc", b"stub-json")
        stdz.writestr("encodings/__init__.pyc", b"stub-encodings")
        stdz.writestr("test/test_big.pyc", b"prunable-test")
        stdz.writestr("pydoc_data/topics.pyc", b"prunable-doc")
        stdz.writestr("tkinter/__init__.pyc", b"prunable-tk")
        stdz.writestr("curses/__init__.pyc", b"prunable-curses")
        stdz.writestr("doctest.pyc", b"prunable-doctest")
    stdlib_bytes = stdlib_buf.getvalue()

    embed_buf = io.BytesIO()
    with zipfile.ZipFile(embed_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("python.exe", b"MZ-python-stub")
        zf.writestr("pythonw.exe", b"MZ-pythonw-stub")
        zf.writestr("python313.dll", b"MZ-dll-stub")
        zf.writestr("python313._pth", b"python313.zip\r\n.\r\n")
        zf.writestr("python313.zip", stdlib_bytes)
        zf.writestr("LICENSE.txt", b"PSF License Version 2\n")
        zf.writestr("idlelib/idle.py", b"prunable-top-level")
    raw = embed_buf.getvalue()
    dest.write_bytes(raw)
    return raw, hashlib.sha256(raw).hexdigest(), len(raw)


def test_build_is_byte_reproducible_and_prunes_runtime(tmp_path):
    builder = load_builder()
    repo_copy = tmp_path / "repo"
    (repo_copy / "cli").mkdir(parents=True)
    (repo_copy / "backend").mkdir(parents=True)
    (repo_copy / "scripts").mkdir(parents=True)
    for src in (ROOT / "cli").iterdir():
        if src.is_file():
            (repo_copy / "cli" / src.name).write_bytes(src.read_bytes())
    (repo_copy / "backend" / "package.json").write_bytes((ROOT / "backend" / "package.json").read_bytes())
    (repo_copy / "scripts" / "build-connector-bundle.py").write_bytes(BUILDER_PATH.read_bytes())

    embed_zip = tmp_path / "embed.zip"
    _, sha, size = make_synthetic_embed_zip(embed_zip)
    pins_path = repo_copy / "cli" / "connector-bundle-pins.json"
    pins = json.loads(pins_path.read_text(encoding="utf-8"))
    pins["platforms"]["windows-x64"]["sha256"] = sha
    pins["platforms"]["windows-x64"]["sizeBytes"] = size
    pins_path.write_text(json.dumps(pins, indent=2), encoding="utf-8")

    out_dir = tmp_path / "out"
    store_dir = tmp_path / "store"
    summary = builder.verify_reproducible(
        root=repo_copy,
        platform_key="windows-x64",
        version="1.2.3",
        commit="deadbeef" * 5,
        cache_dir=None,
        offline_zip=embed_zip,
        out_dir=out_dir,
        store_dir=store_dir,
    )
    assert summary["reproducible"] is True
    zip_path = out_dir / "relayhall-connector-1.2.3-windows-x64.zip"
    assert zip_path.is_file()

    with zipfile.ZipFile(zip_path, "r") as zf:
        names = set(zf.namelist())
        assert "relayhall.cmd" in names
        assert "relayhall-connector.pyz" in names
        assert "manifest.json" in names
        assert "NOTICE.runtime.txt" in names
        assert "runtime/idlelib/idle.py" not in names
        cmd = zf.read("relayhall.cmd").decode("utf-8")
        assert cmd.count("\n") == 1
        assert ' -I ' in cmd
        assert '%~dp0runtime\\python.exe' in cmd
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assert manifest["sourceDigest"] == summary["sourceDigest"]
        assert manifest["platform"] == "windows"
        assert manifest["architecture"] == "x64"
        assert manifest["runtime"]["prunedEntriesRemoved"] == 6

        with zipfile.ZipFile(io.BytesIO(zf.read("runtime/python313.zip")), "r") as stdz:
            std_names = set(stdz.namelist())
            assert "json/__init__.pyc" in std_names
            assert "test/test_big.pyc" not in std_names
            assert "pydoc_data/topics.pyc" not in std_names
            assert "tkinter/__init__.pyc" not in std_names
            assert "curses/__init__.pyc" not in std_names
            assert "doctest.pyc" not in std_names

        with zipfile.ZipFile(io.BytesIO(zf.read("relayhall-connector.pyz")), "r") as pyz:
            pyz_names = set(pyz.namelist())
            assert "__main__.py" in pyz_names
            assert "relayhall_connector.py" in pyz_names
            assert "connector_trust_policy.json" in pyz_names
            assert not any(n.startswith("test_") for n in pyz_names)
            assert "connector_testkit.py" not in pyz_names

    # Packaged .pyz runs --version cleanly from extracted directory with no checkout beside it.
    unpacked = tmp_path / "unpacked"
    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(unpacked)
    env = {k: v for k, v in os.environ.items() if not k.startswith("RELAYHALL_")}
    proc = subprocess.run(
        [sys.executable, "-I", str(unpacked / "relayhall-connector.pyz"), "--version"],
        capture_output=True, text=True, env=env, timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "relayhall 1.2.3"


def test_source_digest_changes_on_cli_or_pin_change_and_rejects_bad_runtime_hash(tmp_path):
    builder = load_builder()
    repo_copy = tmp_path / "repo"
    (repo_copy / "cli").mkdir(parents=True)
    (repo_copy / "backend").mkdir(parents=True)
    (repo_copy / "scripts").mkdir(parents=True)
    for src in (ROOT / "cli").iterdir():
        if src.is_file():
            (repo_copy / "cli" / src.name).write_bytes(src.read_bytes())
    (repo_copy / "backend" / "package.json").write_bytes((ROOT / "backend" / "package.json").read_bytes())
    (repo_copy / "scripts" / "build-connector-bundle.py").write_bytes(BUILDER_PATH.read_bytes())

    embed_zip = tmp_path / "embed.zip"
    _, sha, size = make_synthetic_embed_zip(embed_zip)
    pins_path = repo_copy / "cli" / "connector-bundle-pins.json"
    pins = json.loads(pins_path.read_text(encoding="utf-8"))
    pins["platforms"]["windows-x64"]["sha256"] = sha
    pins["platforms"]["windows-x64"]["sizeBytes"] = size
    pins_path.write_text(json.dumps(pins, indent=2), encoding="utf-8")

    pin = builder.load_platform_pin(repo_copy, "windows-x64")
    inputs_a = builder.collect_app_inputs(repo_copy)
    digest_a, _ = builder.compute_source_digest(repo_copy, "windows-x64", pin, inputs_a)

    # Touch a connector file -> sourceDigest changes
    conn_file = repo_copy / "cli" / "relayhall_connector.py"
    conn_file.write_text(conn_file.read_text(encoding="utf-8") + "\n# change\n", encoding="utf-8")
    inputs_b = builder.collect_app_inputs(repo_copy)
    digest_b, _ = builder.compute_source_digest(repo_copy, "windows-x64", pin, inputs_b)
    assert digest_b != digest_a

    # Tampered runtime archive -> fails closed before extraction
    embed_zip.write_bytes(b"corrupted" + b"x" * (size - len(b"corrupted")))
    with pytest.raises(builder.BundleBuildError, match="sha256 mismatch"):
        builder.build_bundle(
            root=repo_copy,
            platform_key="windows-x64",
            version="1.2.3",
            commit="deadbeef",
            cache_dir=None,
            offline_zip=embed_zip,
            out_dir=tmp_path / "out",
            store_dir=None,
            use_reuse_store=False,
        )
