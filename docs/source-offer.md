# RelayHall Core — Written Source Offer & Container SBOM Policy

This document records RelayHall Core's source-distribution boundary, third-party
licence elections, and the mandatory prerequisites before any prebuilt container
image may be published (`F5 · N8`, `E1115`).

## 1. Current Distribution Mode: Source and Dockerfiles Only

RelayHall Core is distributed as source code (`LICENSE`, MIT) and deterministic
`Dockerfile` definitions (`backend/Dockerfile`, `frontend/Dockerfile`,
`docs/example-plugin/Dockerfile`). Operators build images locally from the
pinned lockfiles (`npm ci`) and digest-pinned base images:

- `node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d`
- `nginx:1.31.10-alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae`
- `postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d`

No prebuilt RelayHall Core OCI container images are published by default.

## 2. Mandatory Gate Before Publishing Any Prebuilt Container Image

Per `E1115`, **no prebuilt container image may be published** until:

1. **System-Package SBOM:** A full CycloneDX 1.6 OS-package SBOM is generated
   from the built image (`scripts/build-sbom.py --image-os`) capturing every
   installed Debian (`dpkg`) or Alpine (`apk`) package with name, version,
   architecture, and package URL (`pkg:deb/...` or `pkg:apk/...`).
2. **Written Source Offer & Mirroring:** `deployment/sbom/source-offer.json` and
   this document are updated for that release tag to cover all redistributed
   GPL/LGPL base OS packages (such as `libc6`, `bash`, `coreutils`, `tar`,
   `gzip`, `musl`, `busybox`) via pinned Debian Snapshot / Alpine `aports`
   source archives mirrored alongside the published image artifact, valid for
   at least three years from distribution.
3. **Verification Gate:** `scripts/check-sbom.py` confirms both the application
   CycloneDX 1.6 SBOMs (`deployment/sbom/sbom.{backend,frontend,cli}.json`) and
   any published image's system-package SBOM + source offer pass with zero
   unreviewed copyleft runtime packages.

## 3. Application Dependency Elections & Exceptions

- **`dompurify@3.4.13` (`frontend` runtime):** Dual-licensed `(MPL-2.0 OR Apache-2.0)`.
  RelayHall elects **`Apache-2.0`** in `dependency-policy.json`.
- **Verified MIT Metadata Overrides:** `busboy@1.6.0`, `streamsearch@1.1.0`,
  `exit@0.1.2`, and `khroma@2.1.0` lack a `license` field in `package-lock.json`
  and are pinned by lockfile SHA-512 integrity hash and verified MIT `LICENSE`
  SHA-256 digest in `dependency-policy.json`.
- **Dev-Only Exemptions:** `axe-core@4.13.0` (`MPL-2.0`) and
  `caniuse-lite@1.0.30001766` (`CC-BY-4.0`) are admitted solely as `dev: true`
  development/test dependencies and are refused by `scripts/check-licenses.py`
  if ever promoted to production dependencies.
