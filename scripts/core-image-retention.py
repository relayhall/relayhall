#!/usr/bin/env python3
"""Safe read-only-by-default retention preview for shipped RelayHall Core Docker image pairs.

Task 0ce4c73a:
- Default mode is strictly read-only preview (--dry-run); zero automatic deletion
  and zero timers/cron/systemd units.
- Scoped exclusively to Core pairs (relayhall-backend + relayhall-frontend);
  database images, data volumes, plugins, and unrelated repositories are excluded.
- Retains the latest N (default 3) shipped complete Core pairs, all in-use and
  stopped-container images, pinned images, rollback candidates, incomplete pairs,
  ambiguous/unknown tags, and images inside the snapshot recovery window (default 7 days).
- Enforces cross-half BE/FE shared alias consistency (Report ce40f120) and stops
  fail-closed with an empty prune candidate list on any uncertainty or simultaneous
  deployment.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any


DEFAULT_BACKEND_REPO = "relayhall-backend"
DEFAULT_FRONTEND_REPO = "relayhall-frontend"
DEFAULT_SHARED_ALIASES = ("current", "previous", "rollback", "prod", "tst", "latest")
DEFAULT_KEEP_PAIRS = 3
DEFAULT_SNAPSHOT_WINDOW_DAYS = 7

EXCLUDED_REPO_KEYWORDS = (
    "postgres",
    "pgvector",
    "timescale",
    "relayhall-db",
    "relayhall-orb",
    "usage-limits",
    "relaybrain",
    "nginx",
    "traefik",
    "caddy",
    "redis",
    "qdrant",
    "minio",
)

PROTECTED_TAG_KEYWORDS = ("pin", "pinned", "hold", "keep", "rollback", "stable", "lts", "last-known-good")
DEPLOY_CONTAINER_KEYWORDS = ("migrate", "migration", "deploy", "pg_dump", "restore", "backup")

SEMVER_TAG_RE = re.compile(r"^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$")
SHA_TAG_RE = re.compile(r"^(?:sha-)?([0-9a-f]{7,40})$", re.IGNORECASE)


def parse_utc(iso_str: str) -> datetime:
    text = iso_str.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def split_repo_tag(ref: str) -> tuple[str, str]:
    """Split a Docker reference into (repository_basename, tag)."""
    cleaned = ref.strip()
    if "@" in cleaned:
        cleaned = cleaned.split("@", 1)[0]
    last_slash = cleaned.rfind("/")
    last_colon = cleaned.rfind(":")
    if last_colon > last_slash:
        repo = cleaned[:last_colon]
        tag = cleaned[last_colon + 1 :]
    else:
        repo = cleaned
        tag = "<none>"
    repo_base = repo.rsplit("/", 1)[-1] if "/" in repo else repo
    return repo_base, tag


@dataclass
class ImageRecord:
    image_id: str
    repo_tags: list[str]
    created_at: datetime
    size_bytes: int = 0
    labels: dict[str, str] = field(default_factory=dict)

    @property
    def primary_repos(self) -> set[str]:
        return {split_repo_tag(rt)[0] for rt in self.repo_tags if rt and rt != "<none>:<none>"}


@dataclass
class ContainerRecord:
    container_id: str
    name: str
    image_ref: str
    image_id: str
    state: str  # running, exited, created, paused, dead, etc.


@dataclass
class ReleaseRecord:
    version: str
    revision: str
    shipped_at: datetime
    tags: list[str] = field(default_factory=list)

    @property
    def canonical_key(self) -> str:
        return f"{self.version}@{self.revision[:12].lower()}"


def normalize_revision(value: str | None) -> str:
    if not value:
        return ""
    return value.strip().lower()


def classify_repository(
    repo_base: str,
    backend_repo: str = DEFAULT_BACKEND_REPO,
    frontend_repo: str = DEFAULT_FRONTEND_REPO,
) -> str:
    if repo_base == backend_repo:
        return "core_backend"
    if repo_base == frontend_repo:
        return "core_frontend"
    lowered = repo_base.lower()
    if any(k in lowered for k in ("postgres", "pgvector", "relayhall-db")):
        return "excluded_database"
    if any(k in lowered for k in ("orb", "usage-limits", "plugin", "relaybrain")):
        return "excluded_plugin_or_companion"
    if any(k in lowered for k in EXCLUDED_REPO_KEYWORDS):
        return "excluded_unrelated"
    return "excluded_unrelated"


def parse_release_history_from_json(raw: Any) -> list[ReleaseRecord]:
    if not isinstance(raw, list):
        raise ValueError("release-history JSON must be a list of release entries")
    releases: list[ReleaseRecord] = []
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("release-history entry must be an object")
        version = str(item.get("version") or "").strip().lstrip("v")
        revision = normalize_revision(str(item.get("revision") or ""))
        shipped_raw = str(item.get("shippedAt") or item.get("shipped_at") or "").strip()
        if not version or not revision or not shipped_raw:
            raise ValueError(f"release-history entry missing version/revision/shippedAt: {item!r}")
        tags = [str(t).strip() for t in item.get("tags", []) if str(t).strip()]
        releases.append(ReleaseRecord(version=version, revision=revision, shipped_at=parse_utc(shipped_raw), tags=tags))
    releases.sort(key=lambda r: r.shipped_at, reverse=True)
    return releases


def load_release_history_from_git(repo_root: Path) -> list[ReleaseRecord]:
    cmd = [
        "git",
        "-C",
        str(repo_root),
        "for-each-ref",
        "--sort=-creatordate",
        "--format=%(refname:short)|%(objectname)|%(*objectname)|%(creatordate:iso-strict)",
        "refs/tags/v*",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return []
    releases: list[ReleaseRecord] = []
    for line in proc.stdout.splitlines():
        parts = line.split("|")
        if len(parts) != 4:
            continue
        tag, obj_sha, peeled_sha, date_str = parts
        revision = normalize_revision(peeled_sha or obj_sha)
        version = tag.strip().lstrip("v")
        if not version or not revision or not date_str:
            continue
        releases.append(
            ReleaseRecord(
                version=version,
                revision=revision,
                shipped_at=parse_utc(date_str),
                tags=[tag.strip()],
            )
        )
    releases.sort(key=lambda r: r.shipped_at, reverse=True)
    return releases


def load_inventory_from_json(raw: dict[str, Any]) -> tuple[list[ImageRecord], list[ContainerRecord], list[str]]:
    images: list[ImageRecord] = []
    for item in raw.get("images", []):
        images.append(
            ImageRecord(
                image_id=str(item["id"]),
                repo_tags=[str(t) for t in item.get("repoTags", [])],
                created_at=parse_utc(str(item["createdAt"])),
                size_bytes=int(item.get("sizeBytes", 0)),
                labels={str(k): str(v) for k, v in (item.get("labels") or {}).items()},
            )
        )
    containers: list[ContainerRecord] = []
    for c in raw.get("containers", []):
        containers.append(
            ContainerRecord(
                container_id=str(c["id"]),
                name=str(c.get("name", "")),
                image_ref=str(c.get("imageRef", "")),
                image_id=str(c["imageId"]),
                state=str(c.get("state", "unknown")).lower(),
            )
        )
    volumes = [str(v) for v in raw.get("volumes", [])]
    return images, containers, volumes


def load_inventory_from_docker() -> tuple[list[ImageRecord], list[ContainerRecord], list[str]]:
    img_ids_proc = subprocess.run(["docker", "image", "ls", "-aq", "--no-trunc"], capture_output=True, text=True, check=True)
    raw_ids = sorted({line.strip() for line in img_ids_proc.stdout.splitlines() if line.strip()})
    images: list[ImageRecord] = []
    if raw_ids:
        insp_proc = subprocess.run(["docker", "image", "inspect", *raw_ids], capture_output=True, text=True, check=True)
        for item in json.loads(insp_proc.stdout):
            images.append(
                ImageRecord(
                    image_id=str(item["Id"]),
                    repo_tags=[str(t) for t in (item.get("RepoTags") or [])],
                    created_at=parse_utc(str(item["Created"])),
                    size_bytes=int(item.get("Size", 0)),
                    labels={str(k): str(v) for k, v in ((item.get("Config") or {}).get("Labels") or {}).items()},
                )
            )
    ps_proc = subprocess.run(
        ["docker", "ps", "-a", "--no-trunc", "--format", "{{.ID}}|{{.Names}}|{{.Image}}|{{.State}}"],
        capture_output=True,
        text=True,
        check=True,
    )
    containers: list[ContainerRecord] = []
    for line in ps_proc.stdout.splitlines():
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        cid, name, image_ref, state = parts
        c_insp = subprocess.run(["docker", "inspect", "--format", "{{.Image}}", cid], capture_output=True, text=True, check=False)
        image_id = c_insp.stdout.strip() if c_insp.returncode == 0 else ""
        containers.append(
            ContainerRecord(
                container_id=cid.strip(),
                name=name.strip(),
                image_ref=image_ref.strip(),
                image_id=image_id,
                state=state.strip().lower(),
            )
        )
    vol_proc = subprocess.run(["docker", "volume", "ls", "-q"], capture_output=True, text=True, check=False)
    volumes = [v.strip() for v in vol_proc.stdout.splitlines() if v.strip()] if vol_proc.returncode == 0 else []
    return images, containers, volumes


def resolve_image_release_candidates(
    image: ImageRecord,
    releases: list[ReleaseRecord],
    shared_aliases: set[str],
) -> tuple[set[str], list[str], bool]:
    """Return (matched_release_keys, unknown_or_ambiguous_tags, has_ambiguous_conflict)."""
    by_version = {r.version: r for r in releases}
    matched: set[str] = set()
    unknown_tags: list[str] = []

    label_ver = (image.labels.get("org.opencontainers.image.version") or "").strip().lstrip("v")
    label_rev = normalize_revision(image.labels.get("org.opencontainers.image.revision"))

    if label_ver and label_rev:
        rel = by_version.get(label_ver)
        if rel and (rel.revision.startswith(label_rev) or label_rev.startswith(rel.revision)):
            matched.add(rel.canonical_key)
        else:
            # Label names a release version/revision not matching shipped history -> treat cautiously.
            unknown_tags.append(f"label:{label_ver}@{label_rev[:12]}")
    elif label_ver or label_rev:
        unknown_tags.append(f"partial-label:{label_ver or '?'}/{label_rev[:12] or '?'}")

    for rt in image.repo_tags:
        if not rt or rt == "<none>:<none>":
            unknown_tags.append("<none>:<none>")
            continue
        _, tag = split_repo_tag(rt)
        if tag == "<none>":
            unknown_tags.append(rt)
            continue
        if tag in shared_aliases or any(k in tag.lower() for k in PROTECTED_TAG_KEYWORDS):
            continue
        ver_match = SEMVER_TAG_RE.match(tag)
        if ver_match:
            ver = ver_match.group(1)
            rel = by_version.get(ver)
            if rel:
                matched.add(rel.canonical_key)
            else:
                unknown_tags.append(rt)
            continue
        sha_match = SHA_TAG_RE.match(tag)
        if sha_match:
            prefix = sha_match.group(1).lower()
            hits = [r for r in releases if r.revision.startswith(prefix)]
            if len(hits) == 1:
                matched.add(hits[0].canonical_key)
            else:
                unknown_tags.append(rt)
            continue
        unknown_tags.append(rt)

    has_conflict = len(matched) > 1
    return matched, unknown_tags, has_conflict


def evaluate_shared_aliases(
    images: list[ImageRecord],
    releases: list[ReleaseRecord],
    backend_repo: str,
    frontend_repo: str,
    shared_aliases: tuple[str, ...],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Report ce40f120: ensure every shared BE/FE alias resolves to the SAME full release."""
    shared_set = set(shared_aliases)
    by_ref: dict[tuple[str, str], list[ImageRecord]] = {}
    for img in images:
        for rt in img.repo_tags:
            repo, tag = split_repo_tag(rt)
            if repo in (backend_repo, frontend_repo) and tag in shared_set:
                by_ref.setdefault((repo, tag), []).append(img)

    checks: list[dict[str, Any]] = []
    errors: list[str] = []

    for alias in shared_aliases:
        be_imgs = by_ref.get((backend_repo, alias), [])
        fe_imgs = by_ref.get((frontend_repo, alias), [])
        if not be_imgs and not fe_imgs:
            continue
        if len(be_imgs) != 1 or len(fe_imgs) != 1:
            msg = f"ONE_SIDED_OR_MULTI_ALIAS:{alias} (backend_count={len(be_imgs)}, frontend_count={len(fe_imgs)})"
            errors.append(msg)
            checks.append({"alias": alias, "status": "uncertain", "reason": msg})
            continue

        be_keys, be_unknown, be_conflict = resolve_image_release_candidates(be_imgs[0], releases, shared_set)
        fe_keys, fe_unknown, fe_conflict = resolve_image_release_candidates(fe_imgs[0], releases, shared_set)
        if be_conflict or fe_conflict or len(be_keys) != 1 or len(fe_keys) != 1:
            msg = (
                f"AMBIGUOUS_ALIAS_RELEASE:{alias} "
                f"(be_keys={sorted(be_keys)}, fe_keys={sorted(fe_keys)}, be_unknown={be_unknown}, fe_unknown={fe_unknown})"
            )
            errors.append(msg)
            checks.append({"alias": alias, "status": "uncertain", "reason": msg})
            continue

        be_key = next(iter(be_keys))
        fe_key = next(iter(fe_keys))
        if be_key != fe_key:
            msg = f"SHARED_ALIAS_MISMATCH:{alias} (backend={be_key} != frontend={fe_key})"
            errors.append(msg)
            checks.append({"alias": alias, "status": "mismatch", "backendRelease": be_key, "frontendRelease": fe_key})
        else:
            checks.append({"alias": alias, "status": "consistent", "release": be_key})

    return checks, errors


def detect_simultaneous_deployment(
    containers: list[ContainerRecord],
    deploy_lock_file: Path | None,
) -> list[str]:
    reasons: list[str] = []
    if deploy_lock_file and deploy_lock_file.exists():
        reasons.append(f"deploy_lock_present:{deploy_lock_file}")
    for c in containers:
        if c.state in ("running", "restarting", "created"):
            lowered = c.name.lower()
            if any(tok in lowered for tok in DEPLOY_CONTAINER_KEYWORDS):
                reasons.append(f"active_deploy_or_backup_container:{c.name} ({c.state})")
    return reasons


def plan_core_image_retention(
    images: list[ImageRecord],
    containers: list[ContainerRecord],
    volumes: list[str],
    releases: list[ReleaseRecord],
    *,
    backend_repo: str = DEFAULT_BACKEND_REPO,
    frontend_repo: str = DEFAULT_FRONTEND_REPO,
    keep_pairs: int = DEFAULT_KEEP_PAIRS,
    snapshot_window_days: int = DEFAULT_SNAPSHOT_WINDOW_DAYS,
    shared_aliases: tuple[str, ...] = DEFAULT_SHARED_ALIASES,
    pinned_refs: tuple[str, ...] = (),
    rollback_refs: tuple[str, ...] = (),
    snapshot_releases: tuple[str, ...] = (),
    deploy_lock_file: Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    if keep_pairs < 3:
        raise ValueError("keep_pairs must be >= 3 to protect the latest three shipped Core pairs")
    if snapshot_window_days < 1:
        raise ValueError("snapshot_window_days must be >= 1")
    if not releases:
        return {
            "mode": "dry-run",
            "uncertain": True,
            "stoppedReason": "MISSING_RELEASE_HISTORY",
            "uncertaintyDetails": ["No shipped release history available; stopping fail-closed."],
            "keepPairs": keep_pairs,
            "snapshotWindowDays": snapshot_window_days,
            "protectedImages": [],
            "pruneCandidates": [],
            "excludedInventory": {"images": [], "volumes": volumes},
        }

    current_time = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    window_cutoff = current_time - timedelta(days=snapshot_window_days)
    shared_set = set(shared_aliases)
    pin_set = {r.strip() for r in pinned_refs if r.strip()}
    rollback_set = {r.strip() for r in rollback_refs if r.strip()}
    snapshot_rel_set = {r.strip() for r in snapshot_releases if r.strip()}

    # Index containers (BOTH running and stopped) referencing image IDs or refs.
    container_image_ids: dict[str, list[str]] = {}
    container_refs: dict[str, list[str]] = {}
    for c in containers:
        if c.image_id:
            container_image_ids.setdefault(c.image_id, []).append(f"{c.name}:{c.state}")
        if c.image_ref:
            container_refs.setdefault(c.image_ref, []).append(f"{c.name}:{c.state}")

    # Partition Core vs excluded repositories.
    core_images: list[ImageRecord] = []
    excluded_images: list[dict[str, Any]] = []
    for img in images:
        repos = img.primary_repos
        is_core = any(r in (backend_repo, frontend_repo) for r in repos)
        has_non_core = any(r not in (backend_repo, frontend_repo) for r in repos)
        if not is_core:
            cats = sorted({classify_repository(r, backend_repo, frontend_repo) for r in repos} or {"excluded_unrelated"})
            excluded_images.append({"id": img.image_id, "repoTags": img.repo_tags, "categories": cats})
            continue
        if has_non_core:
            # Shared image ID tagged as both Core and non-Core must never be pruned.
            excluded_images.append({"id": img.image_id, "repoTags": img.repo_tags, "categories": ["mixed_core_and_non_core_protected"]})
            continue
        core_images.append(img)

    # Check shared BE/FE alias consistency (ce40f120) and simultaneous deployment.
    alias_checks, alias_errors = evaluate_shared_aliases(
        core_images, releases, backend_repo, frontend_repo, shared_aliases
    )
    deploy_blocks = detect_simultaneous_deployment(containers, deploy_lock_file)

    # Map shipped releases -> BE and FE image sets.
    release_by_key = {r.canonical_key: r for r in releases}
    pair_be: dict[str, list[ImageRecord]] = {}
    pair_fe: dict[str, list[ImageRecord]] = {}
    img_meta: dict[str, dict[str, Any]] = {}

    for img in core_images:
        repos = img.primary_repos
        matched_keys, unknown_tags, has_conflict = resolve_image_release_candidates(img, releases, shared_set)
        img_meta[img.image_id] = {
            "repos": sorted(repos),
            "matchedKeys": sorted(matched_keys),
            "unknownTags": unknown_tags,
            "hasConflict": has_conflict,
        }
        if has_conflict or len(matched_keys) != 1 or len(repos) != 1:
            continue
        key = next(iter(matched_keys))
        repo = next(iter(repos))
        if repo == backend_repo:
            pair_be.setdefault(key, []).append(img)
        elif repo == frontend_repo:
            pair_fe.setdefault(key, []).append(img)

    complete_pairs: list[ReleaseRecord] = []
    for rel in releases:
        if pair_be.get(rel.canonical_key) and pair_fe.get(rel.canonical_key):
            complete_pairs.append(rel)
    complete_pairs.sort(key=lambda r: r.shipped_at, reverse=True)
    retained_pair_keys = {r.canonical_key for r in complete_pairs[:keep_pairs]}

    protected_images: list[dict[str, Any]] = []
    prune_candidates: list[dict[str, Any]] = []
    uncertain_reasons: list[str] = [*alias_errors, *deploy_blocks]

    for img in core_images:
        meta = img_meta[img.image_id]
        reasons: list[str] = []

        if img.image_id in container_image_ids:
            reasons.append(f"referenced_by_container:{','.join(sorted(container_image_ids[img.image_id]))}")
        for rt in img.repo_tags:
            if rt in container_refs:
                reasons.append(f"container_ref:{rt}")
            if rt in pin_set or img.image_id in pin_set:
                reasons.append("pinned_ref")
            if rt in rollback_set or img.image_id in rollback_set:
                reasons.append("rollback_candidate")
            _, tag = split_repo_tag(rt)
            if tag in shared_set:
                reasons.append(f"shared_alias:{tag}")
            if any(k in tag.lower() for k in PROTECTED_TAG_KEYWORDS):
                reasons.append(f"protected_tag:{tag}")

        if img.created_at >= window_cutoff:
            reasons.append(f"within_snapshot_window_{snapshot_window_days}d")

        if meta["hasConflict"]:
            reasons.append("ambiguous_multi_release_tags")
            uncertain_reasons.append(f"ambiguous_multi_release_tags:{img.image_id}")

        if meta["unknownTags"]:
            reasons.append(f"unknown_or_ambiguous_tags:{','.join(meta['unknownTags'][:5])}")

        if len(meta["repos"]) != 1:
            reasons.append("mixed_or_untagged_repo")

        if len(meta["matchedKeys"]) == 1:
            key = meta["matchedKeys"][0]
            rel = release_by_key.get(key)
            if key in retained_pair_keys:
                reasons.append("latest_3_shipped_pair")
            if key in snapshot_rel_set or (rel and rel.version in snapshot_rel_set):
                reasons.append("snapshot_recovery_release")
            has_be = bool(pair_be.get(key))
            has_fe = bool(pair_fe.get(key))
            if not (has_be and has_fe):
                reasons.append("incomplete_pair")

        dedup_reasons = sorted(set(reasons))
        entry = {
            "id": img.image_id,
            "repoTagsCount": len(img.repo_tags),
            "sampleTags": img.repo_tags[:10],
            "createdAt": img.created_at.isoformat(),
            "sizeBytes": img.size_bytes,
            "matchedReleases": meta["matchedKeys"],
            "protectionReasons": dedup_reasons,
        }
        if dedup_reasons:
            protected_images.append(entry)
        else:
            prune_candidates.append(entry)

    uncertain = len(uncertain_reasons) > 0
    if uncertain:
        # Fail-closed: never emit prune candidates on uncertainty.
        prune_candidates = []

    return {
        "mode": "dry-run",
        "evaluatedAt": current_time.isoformat(),
        "uncertain": uncertain,
        "stoppedReason": uncertain_reasons[0] if uncertain_reasons else None,
        "uncertaintyDetails": sorted(set(uncertain_reasons)),
        "keepPairs": keep_pairs,
        "snapshotWindowDays": snapshot_window_days,
        "completeShippedPairsFound": [r.canonical_key for r in complete_pairs],
        "retainedLatestPairs": [r.canonical_key for r in complete_pairs[:keep_pairs]],
        "sharedAliasChecks": alias_checks,
        "protectedImages": protected_images,
        "pruneCandidates": prune_candidates,
        "excludedInventory": {
            "excludedImagesCount": len(excluded_images),
            "excludedImages": excluded_images,
            "excludedVolumesCount": len(volumes),
            "excludedVolumes": volumes,
        },
        "timersInstalled": False,
        "deletionsPerformed": [],
    }


def apply_retention_plan(
    plan: dict[str, Any],
    *,
    confirm_destructive: bool,
    release_ticket: str | None,
    recovery_confirmed: str | None,
) -> dict[str, Any]:
    """Execute explicit guarded image removal ONLY when all release controls pass."""
    if plan["uncertain"]:
        raise PermissionError(f"Refusing apply while uncertain: {plan['stoppedReason']}")
    if not confirm_destructive:
        raise PermissionError("Missing --confirm-destructive flag")
    if not release_ticket or not release_ticket.strip():
        raise PermissionError("Missing --release-ticket authorization reference")
    if not recovery_confirmed or not recovery_confirmed.strip():
        raise PermissionError("Missing --recovery-confirmed snapshot verification reference")
    if os.environ.get("RELAYHALL_ALLOW_IMAGE_DELETE") != "1":
        raise PermissionError("RELAYHALL_ALLOW_IMAGE_DELETE=1 environment guard is required")

    deleted: list[str] = []
    for candidate in plan["pruneCandidates"]:
        img_id = candidate["id"]
        proc = subprocess.run(["docker", "image", "rm", img_id], capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(f"Failed removing image {img_id}: {proc.stderr.strip()}")
        deleted.append(img_id)

    updated = dict(plan)
    updated["mode"] = "applied"
    updated["releaseTicket"] = release_ticket.strip()
    updated["recoveryConfirmed"] = recovery_confirmed.strip()
    updated["deletionsPerformed"] = deleted
    return updated


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Safe dry-run-default Core Docker image retention planner")
    parser.add_argument("--dry-run", action="store_true", default=True, help="Read-only preview (default)")
    parser.add_argument("--apply", action="store_true", help="Remove approved candidates (requires all release controls)")
    parser.add_argument("--confirm-destructive", action="store_true", help="Explicit confirmation for --apply")
    parser.add_argument("--release-ticket", default=None, help="Approved release/change control reference")
    parser.add_argument("--recovery-confirmed", default=None, help="Verified snapshot/backup recovery reference")
    parser.add_argument("--keep-pairs", type=int, default=DEFAULT_KEEP_PAIRS)
    parser.add_argument("--snapshot-window-days", type=int, default=DEFAULT_SNAPSHOT_WINDOW_DAYS)
    parser.add_argument("--backend-repo", default=DEFAULT_BACKEND_REPO)
    parser.add_argument("--frontend-repo", default=DEFAULT_FRONTEND_REPO)
    parser.add_argument("--shared-aliases", default=",".join(DEFAULT_SHARED_ALIASES))
    parser.add_argument("--pinned-refs", default="")
    parser.add_argument("--rollback-refs", default="")
    parser.add_argument("--snapshot-manifest", default=None, help="Optional JSON snapshot manifest path")
    parser.add_argument("--deploy-lock-file", default=None, help="Optional deployment lock file path")
    parser.add_argument("--release-history", default=None, help="JSON release history file (defaults to git tags)")
    parser.add_argument("--inventory-json", default=None, help="Offline inventory JSON (defaults to live docker CLI)")
    parser.add_argument("--repo-root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--now", default=None, help="ISO-8601 UTC timestamp override for deterministic previews")
    parser.add_argument("--json", action="store_true", help="Emit JSON output")
    args = parser.parse_args(argv)

    try:
        if args.release_history:
            releases = parse_release_history_from_json(json.loads(Path(args.release_history).read_text(encoding="utf-8")))
        else:
            releases = load_release_history_from_git(Path(args.repo_root))

        if args.inventory_json:
            images, containers, volumes = load_inventory_from_json(
                json.loads(Path(args.inventory_json).read_text(encoding="utf-8"))
            )
        else:
            images, containers, volumes = load_inventory_from_docker()

        snapshot_releases: list[str] = []
        if args.snapshot_manifest:
            manifest = json.loads(Path(args.snapshot_manifest).read_text(encoding="utf-8"))
            for snap in manifest if isinstance(manifest, list) else manifest.get("snapshots", []):
                for r in snap.get("releases", []):
                    snapshot_releases.append(str(r))

        plan = plan_core_image_retention(
            images,
            containers,
            volumes,
            releases,
            backend_repo=args.backend_repo,
            frontend_repo=args.frontend_repo,
            keep_pairs=args.keep_pairs,
            snapshot_window_days=args.snapshot_window_days,
            shared_aliases=tuple(a.strip() for a in args.shared_aliases.split(",") if a.strip()),
            pinned_refs=tuple(r.strip() for r in args.pinned_refs.split(",") if r.strip()),
            rollback_refs=tuple(r.strip() for r in args.rollback_refs.split(",") if r.strip()),
            snapshot_releases=tuple(snapshot_releases),
            deploy_lock_file=Path(args.deploy_lock_file) if args.deploy_lock_file else None,
            now=parse_utc(args.now) if args.now else None,
        )

        if args.apply:
            plan = apply_retention_plan(
                plan,
                confirm_destructive=args.confirm_destructive,
                release_ticket=args.release_ticket,
                recovery_confirmed=args.recovery_confirmed,
            )
    except PermissionError as exc:
        if args.json:
            print(json.dumps({"error": "CONTROL_GATE_REFUSED", "message": str(exc), "deletionsPerformed": []}, indent=2))
        else:
            print(f"REFUSED: {exc}", file=sys.stderr)
        return 2
    except (ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(plan, indent=2))
    else:
        print(f"Core image retention mode={plan['mode']} uncertain={plan['uncertain']}")
        if plan["stoppedReason"]:
            print(f"  stoppedReason={plan['stoppedReason']}")
        print(f"  retainedLatestPairs={plan['retainedLatestPairs']}")
        print(f"  protectedImages={len(plan['protectedImages'])} pruneCandidates={len(plan['pruneCandidates'])}")
        print(
            f"  excludedImages={plan['excludedInventory']['excludedImagesCount']} "
            f"excludedVolumes={plan['excludedInventory']['excludedVolumesCount']}"
        )
    return 2 if plan["uncertain"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
