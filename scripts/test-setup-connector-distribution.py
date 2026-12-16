#!/usr/bin/env python3
"""Unit & integration tests for scripts/setup-connector-distribution.py."""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "cli"))
sys.path.insert(0, str(ROOT / "scripts"))

import importlib.util
_spec = importlib.util.spec_from_file_location(
    'check_connector_signatures',
    ROOT / 'scripts' / 'check-connector-signatures.py',
)
assert _spec and _spec.loader
checker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(checker)
import relayhall_connector_signing as signing  # noqa: E402


class SetupConnectorDistributionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="rh-setup-dist-test-"))
        self.repo = self.tmp / "repo"
        (self.repo / "cli").mkdir(parents=True)
        (self.repo / "scripts").mkdir(parents=True)
        (self.repo / "client-signatures").mkdir(parents=True)
        # Copy minimal signing & verification helpers into synthetic repo
        for rel in (
            "cli/relayhall_connector_signing.py",
            "scripts/check-connector-signatures.py",
            "scripts/setup-connector-distribution.py",
        ):
            shutil.copy2(ROOT / rel, self.repo / rel)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_init_refuses_key_inside_repo_and_generates_valid_key_outside(self) -> None:
        inside = self.repo / "publisher-private.key"
        bad = subprocess.run(
            [
                sys.executable,
                str(self.repo / "scripts" / "setup-connector-distribution.py"),
                "--root",
                str(self.repo),
                "init-publisher-key",
                "--key-out",
                str(inside),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(bad.returncode, 2)
        self.assertIn("inside repository", bad.stderr)

        outside = self.tmp / "vault" / "publisher-private.key"
        good = subprocess.run(
            [
                sys.executable,
                str(self.repo / "scripts" / "setup-connector-distribution.py"),
                "--root",
                str(self.repo),
                "init-publisher-key",
                "--key-out",
                str(outside),
                "--write-repo-key",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(good.returncode, 0, good.stderr)
        out = json.loads(good.stdout)
        self.assertTrue(out["ok"])
        self.assertTrue(out["publicKeyBase64"].startswith("MCowBQYDK2VwAyEA"))
        repo_key = json.loads((self.repo / "cli" / "connector-publisher-key.json").read_text(encoding="utf-8"))
        self.assertEqual(repo_key["publicKeyBase64"], out["publicKeyBase64"])

    def test_sign_bundle_writes_verified_signature_and_detects_tampering(self) -> None:
        outside = self.tmp / "vault" / "publisher-private.key"
        init_res = subprocess.run(
            [
                sys.executable,
                str(self.repo / "scripts" / "setup-connector-distribution.py"),
                "--root",
                str(self.repo),
                "init-publisher-key",
                "--key-out",
                str(outside),
                "--write-repo-key",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertTrue(json.loads(init_res.stdout)["ok"])

        platform = "windows-x64"
        version = "1.0.0-beta.267"
        source_digest = "a" * 64
        payload_bytes = b"print('ok')\n"
        payload_sha = hashlib.sha256(payload_bytes).hexdigest()

        plat_dir = self.repo / "dist" / "connector-client" / platform
        plat_dir.mkdir(parents=True)
        manifest = {
            "schemaVersion": "rh.client-manifest/1",
            "version": version,
            "commit": "0" * 40,
            "platform": platform,
            "sourceDigest": source_digest,
            "files": [{"path": "relayhall-connector.pyz", "size": len(payload_bytes), "sha256": payload_sha}],
        }
        zip_path = plat_dir / f"relayhall-connector-{version}-{platform}.zip"
        manifest_path = plat_dir / f"relayhall-connector-{version}-{platform}.zip.manifest.json"
        manifest_bytes = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
        manifest_path.write_bytes(manifest_bytes)
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr("relayhall-connector.pyz", payload_bytes)
            zf.writestr("manifest.json", manifest_bytes)

        sign_res = subprocess.run(
            [
                sys.executable,
                str(self.repo / "scripts" / "setup-connector-distribution.py"),
                "--root",
                str(self.repo),
                "sign-bundle",
                "--skip-build",
                "--key",
                str(outside),
                "--platform",
                platform,
                "--version",
                version,
                "--commit",
                "0" * 40,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(sign_res.returncode, 0, sign_res.stderr)
        parsed = json.loads(sign_res.stdout)
        self.assertEqual(parsed["verifiedDigests"]["checked"], 1)

        # Tampering with committed manifest must fail fail-closed verifier.
        committed_manifest = self.repo / "client-signatures" / source_digest / f"{platform}.manifest.json"
        tampered = json.loads(committed_manifest.read_text(encoding="utf-8"))
        tampered["version"] = "9.9.9"
        committed_manifest.write_text(json.dumps(tampered, indent=2) + "\n", encoding="utf-8")
        with self.assertRaises(signing.SigningError):
            checker.verify_signatures_tree(
                self.repo,
                publisher_key_override=self.repo / "cli" / "connector-publisher-key.json",
                source_digest=source_digest,
            )


    def test_check_server_accepts_object_platforms_map(self) -> None:
        import importlib.util
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch

        spec = importlib.util.spec_from_file_location(
            "setup_connector_distribution",
            ROOT / "scripts" / "setup-connector-distribution.py",
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        def fake_http(url: str, token: str | None = None):
            if url.endswith("/connectors/client/served-set"):
                return 200, {
                    "schemaVersion": "rh.connector-served-set/1",
                    "sequence": 123,
                    "platforms": {"windows-x64": {"version": "1.0.0-beta.268"}},
                }
            return 200, {
                "configured": True,
                "publisherKeyConfigured": True,
                "platforms": [{"platform": "windows-x64"}],
                "missingBundlePlatforms": [],
                "message": "ok",
            }

        buf = io.StringIO()
        args = mod.build_parser().parse_args(["check-server", "--url", "https://board.example", "--token", "tok"])
        with patch.object(mod, "_http_json", side_effect=fake_http), redirect_stdout(buf):
            rc = mod.cmd_check_server(args)
        self.assertEqual(rc, 0)
        parsed = json.loads(buf.getvalue())
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["servedSet"]["platforms"], ["windows-x64"])
        self.assertTrue(parsed["status"]["publisherKeyConfigured"])


if __name__ == "__main__":
    unittest.main()
