#!/usr/bin/env python3
"""Disposable verification suite for scripts/core-image-retention.py (Task 0ce4c73a)."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().with_name("core-image-retention.py")
SPEC = importlib.util.spec_from_file_location("core_image_retention", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


def make_release_history() -> list[dict]:
    return [
        {"version": "1.0.0-beta.266", "revision": "7d4122d900000000000000000000000000000266", "shippedAt": "2026-12-13T16:00:00Z"},
        {"version": "1.0.0-beta.265", "revision": "137d4a4700000000000000000000000000000265", "shippedAt": "2026-12-12T16:00:00Z"},
        {"version": "1.0.0-beta.264", "revision": "5fd3e2d400000000000000000000000000000264", "shippedAt": "2026-12-11T16:00:00Z"},
        {"version": "1.0.0-beta.263", "revision": "e8ffe31f00000000000000000000000000000263", "shippedAt": "2026-12-03T16:00:00Z"},
        {"version": "1.0.0-beta.262", "revision": "a111111100000000000000000000000000000262", "shippedAt": "2026-12-02T16:00:00Z"},
        {"version": "1.0.0-beta.261", "revision": "7639768800000000000000000000000000000261", "shippedAt": "2026-12-01T16:00:00Z"},
    ]


def make_core_pair(ver: str, rev: str, created_at: str, extra_be_tags: list[str] | None = None, extra_fe_tags: list[str] | None = None) -> list[dict]:
    short = ver.split(".")[-1]
    return [
        {
            "id": f"sha256:be_{short}",
            "repoTags": [f"relayhall-backend:{ver}", f"relayhall-backend:sha-{rev[:8]}", *(extra_be_tags or [])],
            "createdAt": created_at,
            "sizeBytes": 300_000_000,
            "labels": {"org.opencontainers.image.version": ver, "org.opencontainers.image.revision": rev},
        },
        {
            "id": f"sha256:fe_{short}",
            "repoTags": [f"relayhall-frontend:{ver}", f"relayhall-frontend:sha-{rev[:8]}", *(extra_fe_tags or [])],
            "createdAt": created_at,
            "sizeBytes": 120_000_000,
            "labels": {"org.opencontainers.image.version": ver, "org.opencontainers.image.revision": rev},
        },
    ]


class CoreImageRetentionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.now = MOD.parse_utc("2026-12-13T17:00:00Z")
        self.releases = MOD.parse_release_history_from_json(make_release_history())

    def test_dry_run_retains_latest_three_pairs_277_tags_and_excludes_db_volumes_plugins(self) -> None:
        # Mirrors the 12 Dec handover scenario: 5+ shipped pairs, 1 older container-ref BE,
        # 277 tags on one in-use image, DB/volumes/plugins/unrelated images excluded.
        many_tags = [f"relayhall-backend:tag-{i}" for i in range(275)]
        raw_images = [
            *make_core_pair("1.0.0-beta.266", "7d4122d900000000000000000000000000000266", "2026-12-13T16:00:00Z", ["relayhall-backend:current"], ["relayhall-frontend:current"]),
            *make_core_pair("1.0.0-beta.265", "137d4a4700000000000000000000000000000265", "2026-12-12T16:00:00Z", ["relayhall-backend:previous"], ["relayhall-frontend:previous"]),
            *make_core_pair("1.0.0-beta.264", "5fd3e2d400000000000000000000000000000264", "2026-12-11T16:00:00Z"),
            *make_core_pair("1.0.0-beta.263", "e8ffe31f00000000000000000000000000000263", "2026-12-03T16:00:00Z"),
            *make_core_pair("1.0.0-beta.262", "a111111100000000000000000000000000000262", "2026-12-02T16:00:00Z"),
            {
                "id": "sha256:be_261_277tags",
                "repoTags": ["relayhall-backend:1.0.0-beta.261", "relayhall-backend:sha-76397688", *many_tags],
                "createdAt": "2026-12-01T16:00:00Z",
                "sizeBytes": 300_000_000,
                "labels": {"org.opencontainers.image.version": "1.0.0-beta.261", "org.opencontainers.image.revision": "7639768800000000000000000000000000000261"},
            },
            # Excluded non-Core inventory:
            {"id": "sha256:db_pg16", "repoTags": ["pgvector/pgvector:pg16"], "createdAt": "2026-11-01T00:00:00Z", "labels": {}},
            {"id": "sha256:plugin_orb", "repoTags": ["relayhall-orb:3.1.1"], "createdAt": "2026-11-01T00:00:00Z", "labels": {}},
            {"id": "sha256:plugin_ul", "repoTags": ["relayhall-usage-limits:1.8.0"], "createdAt": "2026-11-01T00:00:00Z", "labels": {}},
            {"id": "sha256:relaybrain", "repoTags": ["relaybrain-api:prod"], "createdAt": "2026-11-01T00:00:00Z", "labels": {}},
            {"id": "sha256:nginx", "repoTags": ["nginx:1.27-alpine"], "createdAt": "2026-11-01T00:00:00Z", "labels": {}},
        ]
        raw_containers = [
            {"id": "c-be-live", "name": "relayhall-backend", "imageRef": "relayhall-backend:current", "imageId": "sha256:be_266", "state": "running"},
            {"id": "c-fe-live", "name": "relayhall-frontend", "imageRef": "relayhall-frontend:current", "imageId": "sha256:fe_266", "state": "running"},
            {"id": "c-be-old", "name": "relayhall-backend-rescue", "imageRef": "relayhall-backend:1.0.0-beta.262", "imageId": "sha256:be_262", "state": "exited"},
            {"id": "c-be-277", "name": "relayhall-backend-277", "imageRef": "relayhall-backend:1.0.0-beta.261", "imageId": "sha256:be_261_277tags", "state": "running"},
            {"id": "c-db", "name": "relayhall-db", "imageRef": "pgvector/pgvector:pg16", "imageId": "sha256:db_pg16", "state": "running"},
        ]
        images, containers, volumes = MOD.load_inventory_from_json(
            {"images": raw_images, "containers": raw_containers, "volumes": ["relayhall_pgdata", "relayhall_uploads"]}
        )
        plan = MOD.plan_core_image_retention(images, containers, volumes, self.releases, now=self.now)

        self.assertFalse(plan["uncertain"])
        self.assertEqual(plan["mode"], "dry-run")
        self.assertFalse(plan["timersInstalled"])
        self.assertEqual(plan["deletionsPerformed"], [])
        self.assertEqual(
            plan["retainedLatestPairs"],
            ["1.0.0-beta.266@7d4122d90000", "1.0.0-beta.265@137d4a470000", "1.0.0-beta.264@5fd3e2d40000"],
        )
        # Only beta.263 (BE+FE) and beta.262 FE (since BE is held by stopped container) are prune candidates.
        prune_ids = {p["id"] for p in plan["pruneCandidates"]}
        self.assertEqual(prune_ids, {"sha256:be_263", "sha256:fe_263", "sha256:fe_262"})
        protected_ids = {p["id"] for p in plan["protectedImages"]}
        self.assertIn("sha256:be_262", protected_ids)  # stopped container
        self.assertIn("sha256:be_261_277tags", protected_ids)  # 277-tag in-use image
        # Excluded items are completely separate from Core pruning.
        self.assertEqual(plan["excludedInventory"]["excludedImagesCount"], 5)
        self.assertEqual(plan["excludedInventory"]["excludedVolumesCount"], 2)

    def test_protects_pinned_rollback_incomplete_unknown_and_snapshot_window(self) -> None:
        raw_images = [
            *make_core_pair("1.0.0-beta.266", "7d4122d900000000000000000000000000000266", "2026-12-13T16:00:00Z"),
            *make_core_pair("1.0.0-beta.265", "137d4a4700000000000000000000000000000265", "2026-12-12T16:00:00Z"),
            *make_core_pair("1.0.0-beta.264", "5fd3e2d400000000000000000000000000000264", "2026-12-11T16:00:00Z"),
            # Old beta.263 inside 7-day snapshot window (created Dec 9 vs Dec 13 now):
            *make_core_pair("1.0.0-beta.263", "e8ffe31f00000000000000000000000000000263", "2026-12-09T10:00:00Z"),
            # Incomplete old pair (only backend exists for beta.262):
            make_core_pair("1.0.0-beta.262", "a111111100000000000000000000000000000262", "2026-12-01T00:00:00Z")[0],
            # Pinned / rollback / unknown tag images:
            {
                "id": "sha256:be_pinned",
                "repoTags": ["relayhall-backend:1.0.0-beta.261"],
                "createdAt": "2026-11-20T00:00:00Z",
                "labels": {"org.opencontainers.image.version": "1.0.0-beta.261", "org.opencontainers.image.revision": "7639768800000000000000000000000000000261"},
            },
            {
                "id": "sha256:fe_rollback",
                "repoTags": ["relayhall-frontend:1.0.0-beta.261"],
                "createdAt": "2026-11-20T00:00:00Z",
                "labels": {"org.opencontainers.image.version": "1.0.0-beta.261", "org.opencontainers.image.revision": "7639768800000000000000000000000000000261"},
            },
            {
                "id": "sha256:be_unknown",
                "repoTags": ["relayhall-backend:custom-debug-build"],
                "createdAt": "2026-11-15T00:00:00Z",
                "labels": {},
            },
        ]
        images, containers, volumes = MOD.load_inventory_from_json({"images": raw_images, "containers": [], "volumes": []})
        plan = MOD.plan_core_image_retention(
            images,
            containers,
            volumes,
            self.releases,
            pinned_refs=("sha256:be_pinned",),
            rollback_refs=("relayhall-frontend:1.0.0-beta.261",),
            now=self.now,
        )
        self.assertFalse(plan["uncertain"])
        self.assertEqual(plan["pruneCandidates"], [])
        self.assertEqual(len(plan["protectedImages"]), len(raw_images))
        reasons_by_id = {p["id"]: p["protectionReasons"] for p in plan["protectedImages"]}
        self.assertIn("pinned_ref", reasons_by_id["sha256:be_pinned"])
        self.assertIn("rollback_candidate", reasons_by_id["sha256:fe_rollback"])
        self.assertIn("incomplete_pair", reasons_by_id["sha256:be_262"])
        self.assertIn("within_snapshot_window_7d", reasons_by_id["sha256:be_263"])
        self.assertTrue(any(r.startswith("unknown_or_ambiguous_tags:") for r in reasons_by_id["sha256:be_unknown"]))

    def test_ce40f120_shared_be_fe_alias_mismatch_stops_fail_closed_with_empty_candidates(self) -> None:
        raw_images = [
            *make_core_pair("1.0.0-beta.266", "7d4122d900000000000000000000000000000266", "2026-12-13T16:00:00Z", ["relayhall-backend:current"]),
            # Frontend 'current' points to beta.265 while backend 'current' points to beta.266!
            *make_core_pair("1.0.0-beta.265", "137d4a4700000000000000000000000000000265", "2026-12-12T16:00:00Z", [], ["relayhall-frontend:current"]),
            *make_core_pair("1.0.0-beta.264", "5fd3e2d400000000000000000000000000000264", "2026-12-11T16:00:00Z"),
            *make_core_pair("1.0.0-beta.263", "e8ffe31f00000000000000000000000000000263", "2026-12-01T16:00:00Z"),
        ]
        images, containers, volumes = MOD.load_inventory_from_json({"images": raw_images, "containers": [], "volumes": []})
        plan = MOD.plan_core_image_retention(images, containers, volumes, self.releases, now=self.now)

        self.assertTrue(plan["uncertain"])
        self.assertTrue(str(plan["stoppedReason"]).startswith("SHARED_ALIAS_MISMATCH:current"))
        self.assertEqual(plan["pruneCandidates"], [])

        # One-sided alias also stops fail-closed.
        raw_one_sided = [
            *make_core_pair("1.0.0-beta.266", "7d4122d900000000000000000000000000000266", "2026-12-13T16:00:00Z", ["relayhall-backend:rollback"]),
            *make_core_pair("1.0.0-beta.265", "137d4a4700000000000000000000000000000265", "2026-12-12T16:00:00Z"),
            *make_core_pair("1.0.0-beta.264", "5fd3e2d400000000000000000000000000000264", "2026-12-11T16:00:00Z"),
            *make_core_pair("1.0.0-beta.263", "e8ffe31f00000000000000000000000000000263", "2026-12-01T16:00:00Z"),
        ]
        images2, _, _ = MOD.load_inventory_from_json({"images": raw_one_sided, "containers": [], "volumes": []})
        plan2 = MOD.plan_core_image_retention(images2, [], [], self.releases, now=self.now)
        self.assertTrue(plan2["uncertain"])
        self.assertIn("ONE_SIDED_OR_MULTI_ALIAS:rollback", str(plan2["stoppedReason"]))
        self.assertEqual(plan2["pruneCandidates"], [])

    def test_simultaneous_deployment_stops_on_lock_file_or_active_deploy_container(self) -> None:
        raw_images = [
            *make_core_pair("1.0.0-beta.266", "7d4122d900000000000000000000000000000266", "2026-12-13T16:00:00Z"),
            *make_core_pair("1.0.0-beta.265", "137d4a4700000000000000000000000000000265", "2026-12-12T16:00:00Z"),
            *make_core_pair("1.0.0-beta.264", "5fd3e2d400000000000000000000000000000264", "2026-12-11T16:00:00Z"),
            *make_core_pair("1.0.0-beta.263", "e8ffe31f00000000000000000000000000000263", "2026-12-01T16:00:00Z"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / "deploy.lock"
            lock.write_text("beta.267", encoding="utf-8")
            images, _, _ = MOD.load_inventory_from_json({"images": raw_images, "containers": [], "volumes": []})
            plan = MOD.plan_core_image_retention(images, [], [], self.releases, deploy_lock_file=lock, now=self.now)
            self.assertTrue(plan["uncertain"])
            self.assertIn("deploy_lock_present", str(plan["stoppedReason"]))
            self.assertEqual(plan["pruneCandidates"], [])

        # Active migration container also blocks cleanup.
        images, containers, _ = MOD.load_inventory_from_json(
            {
                "images": raw_images,
                "containers": [{"id": "c-mig", "name": "relayhall-migrate-job", "imageRef": "relayhall-backend:1.0.0-beta.266", "imageId": "sha256:be_266", "state": "running"}],
                "volumes": [],
            }
        )
        plan_mig = MOD.plan_core_image_retention(images, containers, [], self.releases, now=self.now)
        self.assertTrue(plan_mig["uncertain"])
        self.assertEqual(plan_mig["pruneCandidates"], [])

    def test_disposable_cli_preview_gate_and_controlled_apply_preserve_recovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            bin_dir = tmp_dir / "bin"
            bin_dir.mkdir()
            removed_log = tmp_dir / "removed.log"
            # Mock `docker` wrapper so we test real CLI argument gating & subprocess handling safely.
            docker_bin = bin_dir / "docker"
            docker_bin.write_text(
                f"#!/usr/bin/env bash\n"
                f"if [ \"$1\" = 'image' ] && [ \"$2\" = 'rm' ]; then\n"
                f"  printf '%s\\n' \"$3\" >> '{removed_log}'\n"
                f"  exit 0\n"
                f"fi\n"
                f"exit 1\n",
                encoding="utf-8",
            )
            docker_bin.chmod(0o755)

            inv_path = tmp_dir / "inventory.json"
            hist_path = tmp_dir / "history.json"
            hist_path.write_text(json.dumps(make_release_history()), encoding="utf-8")
            inv_path.write_text(
                json.dumps(
                    {
                        "images": [
                            *make_core_pair("1.0.0-beta.266", "7d4122d900000000000000000000000000000266", "2026-12-13T16:00:00Z"),
                            *make_core_pair("1.0.0-beta.265", "137d4a4700000000000000000000000000000265", "2026-12-12T16:00:00Z"),
                            *make_core_pair("1.0.0-beta.264", "5fd3e2d400000000000000000000000000000264", "2026-12-11T16:00:00Z"),
                            *make_core_pair("1.0.0-beta.261", "7639768800000000000000000000000000000261", "2026-12-01T16:00:00Z"),
                        ],
                        "containers": [],
                        "volumes": ["relayhall_pgdata"],
                    }
                ),
                encoding="utf-8",
            )

            env = dict(os.environ)
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"

            # 1. Default dry-run invocation performs 0 deletions.
            dry = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--inventory-json", str(inv_path), "--release-history", str(hist_path), "--now", "2026-12-13T17:00:00Z", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dry.returncode, 0, dry.stderr)
            self.assertFalse(removed_log.exists())
            dry_json = json.loads(dry.stdout)
            self.assertEqual({c["id"] for c in dry_json["pruneCandidates"]}, {"sha256:be_261", "sha256:fe_261"})

            # 2. --apply without release ticket / recovery confirmation / env guard refuses (exit 2, 0 deletions).
            refused = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--apply", "--confirm-destructive", "--inventory-json", str(inv_path), "--release-history", str(hist_path), "--now", "2026-12-13T17:00:00Z", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(refused.returncode, 2)
            self.assertFalse(removed_log.exists())

            # 3. Full release controls + recovery confirmation deletes ONLY approved old candidate pair (latest 3 untouched).
            env_apply = dict(env, RELAYHALL_ALLOW_IMAGE_DELETE="1")
            applied = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--apply",
                    "--confirm-destructive",
                    "--release-ticket",
                    "CHG-0ce4c73a-approved",
                    "--recovery-confirmed",
                    "rh-pre7d4-20261213-163846",
                    "--inventory-json",
                    str(inv_path),
                    "--release-history",
                    str(hist_path),
                    "--now",
                    "2026-12-13T17:00:00Z",
                    "--json",
                ],
                env=env_apply,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(applied.returncode, 0, applied.stderr)
            applied_json = json.loads(applied.stdout)
            self.assertEqual(applied_json["mode"], "applied")
            self.assertEqual(set(applied_json["deletionsPerformed"]), {"sha256:be_261", "sha256:fe_261"})
            self.assertEqual(set(removed_log.read_text(encoding="utf-8").splitlines()), {"sha256:be_261", "sha256:fe_261"})

    def test_keep_pairs_below_three_rejected(self) -> None:
        with self.assertRaises(ValueError):
            MOD.plan_core_image_retention([], [], [], self.releases, keep_pairs=2, now=self.now)


if __name__ == "__main__":
    unittest.main(verbosity=2)
