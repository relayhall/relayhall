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
        assert "relayhall-icon.png" in names
        assert "relayhall-icon.ico" in names
        assert "relayhall-icon.icns" in names
        assert "manifest.json" in names
        assert "NOTICE.runtime.txt" in names
        assert "runtime/idlelib/idle.py" not in names
        cmd = zf.read("relayhall.cmd").decode("utf-8")
        assert cmd.count("\n") == 1
        assert ' -X utf8 -I ' in cmd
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
            assert "relayhall_connector_notify.py" in pyz_names
            assert "relayhall-icon.png" in pyz_names
            assert "relayhall-icon.ico" in pyz_names
            assert "relayhall-icon.icns" in pyz_names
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


from connector_testkit import make_synthetic_posix_tar_gz


@pytest.mark.parametrize("platform_key,so_suffix,expected_plat,expected_arch", [
    ("linux-x64", "libpython3.13.so.1.0", "linux", "x64"),
    ("darwin-arm64", "libpython3.13.dylib", "darwin", "arm64"),
])
def test_posix_tar_gz_bundle_is_reproducible_resolves_symlinks_and_emits_sh_launcher(
    tmp_path, platform_key, so_suffix, expected_plat, expected_arch
):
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

    tar_path = tmp_path / f"{platform_key}.tar.gz"
    _, sha, size = make_synthetic_posix_tar_gz(tar_path, so_suffix=so_suffix)
    pins_path = repo_copy / "cli" / "connector-bundle-pins.json"
    pins = json.loads(pins_path.read_text(encoding="utf-8"))
    pins["platforms"][platform_key]["sha256"] = sha
    pins["platforms"][platform_key]["sizeBytes"] = size
    pins_path.write_text(json.dumps(pins, indent=2), encoding="utf-8")

    out_dir = tmp_path / "out"
    summary = builder.verify_reproducible(
        root=repo_copy,
        platform_key=platform_key,
        version="1.2.3",
        commit="deadbeef" * 5,
        cache_dir=None,
        offline_zip=tar_path,
        out_dir=out_dir,
        store_dir=tmp_path / "store",
    )
    assert summary["reproducible"] is True
    zip_path = out_dir / f"relayhall-connector-1.2.3-{platform_key}.zip"
    assert zip_path.is_file()

    with zipfile.ZipFile(zip_path, "r") as zf:
        names = set(zf.namelist())
        assert "relayhall" in names
        assert "relayhall.cmd" not in names
        assert "runtime/bin/python3" in names
        assert "runtime/bin/python3.13" in names
        assert f"runtime/lib/{so_suffix}" in names
        assert "runtime/lib/python3.13/json/__init__.py" in names
        assert "runtime/include/python3.13/Python.h" not in names
        assert "runtime/share/man/man1/python3.1" not in names
        assert "runtime/lib/python3.13/tkinter/__init__.py" not in names
        assert "runtime/lib/python3.13/site-packages/pip/__init__.py" not in names

        # No symlink entries; launcher & python3 carry executable bits (0o100755).
        for info in zf.infolist():
            mode_type = (info.external_attr >> 16) & 0o170000
            assert mode_type != 0o120000, f"symlink entry in zip: {info.filename}"
        assert ((zf.getinfo("relayhall").external_attr >> 16) & 0o111) != 0
        assert ((zf.getinfo("runtime/bin/python3").external_attr >> 16) & 0o111) != 0
        assert zf.read("runtime/bin/python3") == zf.read("runtime/bin/python3.13")

        sh_text = zf.read("relayhall").decode("utf-8")
        assert sh_text.startswith("#!/usr/bin/env sh\n")
        assert 'runtime/bin/python3" -I -B ' in sh_text

        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assert manifest["platform"] == expected_plat
        assert manifest["architecture"] == expected_arch
        assert manifest["launcher"]["filename"] == "relayhall"

    # Safe update extraction preserves POSIX executable mode on launcher & python3.
    sys.path.insert(0, str(ROOT / "cli"))
    import relayhall_connector_update as update_module
    extract_dir = tmp_path / "extracted"
    update_module._safe_extract_zip(zip_path.read_bytes(), extract_dir)
    if os.name != "nt":
        assert os.access(extract_dir / "relayhall", os.X_OK)
        assert os.access(extract_dir / "runtime" / "bin" / "python3", os.X_OK)


def test_cli_help_and_utf8_output_survive_cp1252_and_isolated_mode(tmp_path):
    """Windows -I + cp1252 console encoding must never crash on UTF-8 symbols like '\\u2192'."""
    runner = tmp_path / "cp1252_probe.py"
    runner.write_text(
        "\n".join([
            "import io, runpy, sys",
            "sys.stdout = io.TextIOWrapper(io.BytesIO(), encoding='cp1252', errors='strict', write_through=True)",
            "sys.stderr = io.TextIOWrapper(io.BytesIO(), encoding='cp1252', errors='strict', write_through=True)",
            "sys.argv = [sys.argv[1], *sys.argv[2:]]",
            "try:",
            "    runpy.run_path(sys.argv[0], run_name='__main__')",
            "except SystemExit as exc:",
            "    out = sys.stdout.buffer.getvalue().decode('utf-8', errors='strict')",
            "    if exc.code not in (0, None):",
            "        sys.exit(exc.code)",
            "    assert '\\u2192' in out",
        ]),
        encoding="utf-8",
    )
    cli_path = ROOT / "cli" / "relayhall"
    env = {"PATH": os.environ.get("PATH", ""), "PYTHONIOENCODING": "cp1252:strict"}
    for flag in ("--help", "--test"):
        proc = subprocess.run(
            [sys.executable, "-I", str(runner), str(cli_path), flag],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            timeout=30,
        )
        assert proc.returncode == 0, f"{flag} failed under cp1252/-I: stdout={proc.stdout!r} stderr={proc.stderr!r}"

    # Also verify -X utf8 -I with direct relayhall --help invocation under a restricted env.
    direct = subprocess.run(
        [sys.executable, "-X", "utf8", "-I", str(cli_path), "--help"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={"PATH": os.environ.get("PATH", "")},
        timeout=30,
    )
    assert direct.returncode == 0, direct.stderr
    assert "\u2192" in direct.stdout


def test_cli_text_file_reads_force_utf8_under_cp1252_locale(tmp_path):
    """Reading UTF-8 --usage-file / --file / token & config files must not rely on cp1252 locale."""
    import builtins
    import importlib.machinery
    import importlib.util
    import types

    cli_path = ROOT / "cli" / "relayhall"
    loader = importlib.machinery.SourceFileLoader("relayhall_cp1252_file_test", str(cli_path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    cli = importlib.util.module_from_spec(spec)
    loader.exec_module(cli)

    utf8_md = tmp_path / "skill.md"
    payload = "# Skill\nUse `relayhall` → HTTPS CLI — no MCP required.\n"
    utf8_md.write_text(payload, encoding="utf-8")

    real_open = builtins.open

    def cp1252_default_open(file, mode="r", *args, **kwargs):
        if "b" not in mode and kwargs.get("encoding") is None:
            kwargs["encoding"] = "cp1252"
        return real_open(file, mode, *args, **kwargs)

    seen = []

    def fake_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        seen.append((method, path, data))
        return {"success": True, "skill": {"id": "11111111-1111-4111-8111-111111111111", "name": "s"}}

    orig_open = builtins.open
    orig_api = cli.api
    try:
        builtins.open = cp1252_default_open
        cli.api = fake_api
        args = types.SimpleNamespace(
            name="s",
            category="workflow",
            description="desc",
            usage=None,
            usage_file=str(utf8_md),
            tags=None,
            project=None,
            json=True,
        )
        cli.cmd_skill_create(args)
    finally:
        builtins.open = orig_open
        cli.api = orig_api

    assert len(seen) == 1
    assert seen[0][2]["usage_instructions"] == payload
