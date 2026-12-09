#!/usr/bin/env python3
"""Verify committed connector client manifests & detached Ed25519 signatures (E1324 §6.4)."""
import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "cli"))

import relayhall_connector_signing as signing_module


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_signatures_tree(
    root: Path = ROOT,
    *,
    publisher_key_override: Path | None = None,
    bundle_dir: Path | None = None,
    source_digest: str | None = None,
) -> dict:
    sig_root = root / "client-signatures"
    if not sig_root.is_dir():
        return {"checked": 0, "digests": []}

    digest_dirs = sorted(
        p for p in sig_root.iterdir() if p.is_dir() and not p.name.startswith(".")
    )
    if source_digest:
        digest_dirs = [p for p in digest_dirs if p.name == source_digest]
        if not digest_dirs:
            raise signing_module.SigningError(
                "MISSING_COMMITTED_SIGNATURES",
                f"No committed client-signatures directory found for sourceDigest {source_digest}.",
            )

    if not digest_dirs:
        return {"checked": 0, "digests": []}

    pub_key = signing_module.load_bundled_publisher_public_key(
        override_path=publisher_key_override or (root / "cli" / "connector-publisher-key.json")
    )
    checked = 0
    for ddir in digest_dirs:
        manifests = sorted(ddir.glob("*.manifest.json"))
        if not manifests:
            raise signing_module.SigningError(
                "EMPTY_SIGNATURE_DIR",
                f"Committed signature directory {ddir} has no *.manifest.json files.",
            )
        for manifest_path in manifests:
            sig_path = manifest_path.with_name(manifest_path.name + ".sig")
            if not sig_path.is_file():
                raise signing_module.SigningError(
                    "MISSING_SIGNATURE_FILE",
                    f"Missing detached signature for {manifest_path.name}.",
                )
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            sig_env = signing_module.parse_signature_envelope(sig_path.read_bytes())
            if sig_env["signerKind"] != "publisher":
                raise signing_module.SigningError(
                    "INVALID_SIGNER_KIND",
                    f"Committed manifest signature {sig_path.name} must carry signerKind='publisher'.",
                )
            if manifest.get("sourceDigest") != ddir.name:
                raise signing_module.SigningError(
                    "SOURCE_DIGEST_MISMATCH",
                    f"{manifest_path.name} sourceDigest {manifest.get('sourceDigest')} != directory {ddir.name}.",
                )
            if not signing_module.verify_ed25519(
                pub_key,
                signing_module.canonical_manifest_bytes(manifest),
                sig_env["signatureBytes"],
            ):
                raise signing_module.SigningError(
                    "MANIFEST_SIGNATURE_INVALID",
                    f"Publisher signature invalid for {manifest_path}.",
                )
            if bundle_dir is not None:
                for row in manifest.get("files", []):
                    candidate = bundle_dir / row["path"]
                    if not candidate.is_file() or _sha256_file(candidate).lower() != str(row["sha256"]).lower():
                        raise signing_module.SigningError(
                            "BUNDLE_HASH_MISMATCH",
                            f"Local bundle file {row['path']} does not match committed {manifest_path.name}.",
                        )
            checked += 1
    return {"checked": checked, "digests": [d.name for d in digest_dirs]}


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify committed connector client manifest signatures")
    parser.add_argument("--root", default=str(ROOT), help="Repository root")
    parser.add_argument("--publisher-key", help="Override publisher public key JSON path")
    parser.add_argument("--bundle-dir", help="Optional unpacked bundle directory to compare file hashes against")
    parser.add_argument("--source-digest", help="Specific sourceDigest under client-signatures/")
    args = parser.parse_args()
    try:
        res = verify_signatures_tree(
            Path(args.root),
            publisher_key_override=Path(args.publisher_key) if args.publisher_key else None,
            bundle_dir=Path(args.bundle_dir) if args.bundle_dir else None,
            source_digest=args.source_digest,
        )
    except signing_module.SigningError as error:
        print(f"check-connector-signatures FAILED [{error.code}]: {error.detail}", file=sys.stderr)
        return 1
    print(f"check-connector-signatures OK: checked {res['checked']} manifest(s) across {len(res['digests'])} digest(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
