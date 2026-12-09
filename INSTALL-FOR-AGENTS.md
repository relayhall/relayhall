# RelayHall + RelayBrain Agent Installation Guide

This document gives coding agents and automation scripts the exact commands, exit codes, human browser gates, and verification command to install RelayHall and RelayBrain together cleanly.

## Prerequisites

1. Repository cloned on a Linux host with Docker Engine and Docker Compose v2.24+. For RelayBrain the host also needs **root** (run the installer with `sudo`), **systemd** (the installer adds `relaybrain-clockd.service`) and **rootful Docker without userns-remap**: rootless Docker and Docker Desktop are refused (exit `1`). `./setup.sh --with-default-knowledge` checks all of this read-only first and names what is missing.
2. `relaybrain` CLI installed on `PATH` from the RelayBrain source tree, as root into a root-owned virtualenv (the commands are in [README.md](README.md#knowledge-search-over-your-own-documents-optional)), plus the clock probe binary and its sha256 passed with `--init-arg` below.
3. Time: the clock soak and the lifecycle soak each take at least 20 minutes (the clock soak about 68 with systemd-timesyncd defaults); `--non-interactive` waits them out, so plan for about 1.5 hours before RelayBrain is live.
4. Real secrets in `.env` and key sets in `relayhall.keys.env`.
   - Never copy `.env.example` unchanged and start services: both `setup.sh`, `install-stack.sh`, and `relayhall-backend` refuse placeholder values (`CHANGE_ME_SECURE_PASSWORD`, `change-this-to-a-random-string`, `changeme`).
   - Run `./setup.sh` interactively once to generate cryptographically random `.env` secrets and `relayhall.keys.env` key sets.
5. Persistent paths for the RelayBrain estate and virtualenv. Never put `--estate` or a `--venv` passed through `--init-arg` under `/tmp` or `/var/tmp`: `relaybrain-clockd.service` runs with `PrivateTmp=yes`, cannot see those paths, and fails with `status=203/EXEC`. `./install-stack.sh` refuses such paths (exit `1`).

## Unified Installer Command

The installer lives at the repository root: run `./install-stack.sh` (it is not under `scripts/`). From the repository root:

```bash
sudo ./install-stack.sh \
  --estate /var/lib/relaybrain \
  --non-interactive \
  --accept-measured-bounds \
  --keyword-only \
  --with-digester \
  --init-arg --source-dir=/opt/relaybrain \
  --init-arg --clock-probe=/opt/relaybrain/clock_probe \
  --init-arg --clock-probe-sha256=<64-char-sha256>
```

Optional flags:
- `--accept-measured-bounds`: passes `--accept-measured-bounds` to `relaybrain install soak-clock` and `relaybrain install soak-lifecycle`. Both full measurements still execute end to end; only the interactive `yes` prompt is automated.
- `--read-only`: forwards `--read-only` to `relaybrain install init`.
- `--keyword-only`: configures RelayBrain with `relaybrain install embedder --keyword-only` so no external embedding model download is required.
- `--with-digester`: runs `relaybrain install digester --weight-free` right after the clock soak and BEFORE the registration bundle is generated, so `config/api.json` has `documents.enabled: true` and the descriptor the core pins at registration declares `write.document`. Document upload then works on first install. Cannot be combined with `--read-only`.
- `--dry-run`: checks prerequisites and prints the next pending step without writing files or running containers.
- `--skip-build`: skips rebuilding containers from source when images were already built.

## Expected Output & Exit-Code Branches

`./install-stack.sh` uses strict exit codes so an agent can branch reliably:

- **Exit `0` — Complete & Verified:**
  - Expected output markers:
    - `[2/5] Validating Compose configuration and starting RelayHall (built from source)...`
    - `[3/5] Driving RelayBrain Solo-Compose setup...`
    - `[STEP 1c/6] Configuring the weight-free document digester before registration ...` (only with `--with-digester`)
    - `[5/5] Verifying RelayHall health and RelayBrain readiness...`
    - `RelayHall + RelayBrain stack installation verified`
- **Exit `1` — Prerequisite Failure or Refused Configuration:**
  - Returned when `.env` is missing, any `.env.example` placeholder secret is present (`Refusing placeholder ...`), an estate or venv path is under `/tmp` or `/var/tmp` (`Refusing --estate ...` / `Refusing --venv ...`), Docker is unreachable, `userns-remap` is enabled, clock sync fails, or a command returns an error.
  - Fix the reported error and re-run the exact same `./install-stack.sh` command (all completed steps are idempotent).
- **Exit `2` — Clean Pause at a Human Gate:**
  - Expected output markers: `[GATE:<gate-id>] Action required: ...`, the resume command, and the two browser links:
    1. `Create the first administrator:` `<public-origin>/dashboard/`
    2. `Approve Knowledge Source registration:` `<public-origin>/dashboard/admin/services?connector=relaybrain`
  - Typical gates:
    - `[GATE:register-step-up]`: Print the registration command/browser link to the human Administrator so they approve registration and confirm the pinned gateway SHA-256 fingerprint via single-use step-up.
    - `[GATE:knowledge-exporter]` / `[GATE:place-channel-bearer]` / `[GATE:restart-core]`: Configure the lifecycle exporter (`sudo ./setup.sh --with-knowledge-exporter`), place `knowledge-source/relaybrain` in `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS`, and run `docker compose up -d --wait relayhall-backend`. The exporter prompts can be answered from a pipe (non-TTY): its `docker compose exec -T` calls read `/dev/null`, so they no longer swallow the piped answers.
    - `[GATE:return-bundle]`: Export `<estate>/relaybrain-return.json` using `relayhall knowledge-source-registrations return-bundle <service-id> --json > <estate>/relaybrain-return.json`.
  - After the human completes the prompted action, re-run the exact same `sudo ./install-stack.sh --estate <dir> ...` command to resume from the next pending step.

## Enabling document upload after registration

Prefer `--with-digester` on the first run. If the Service was registered without it, `relaybrain install digester --weight-free` alone is not enough: it enables `documents.enabled` and rewrites `<estate>/registration-bundle.json`, but the descriptor the core pinned at registration still lacks `write.document`, so uploads are refused `403 source_not_write_capable`. To re-pin:

1. On the host: `sudo relaybrain install digester --estate /var/lib/relaybrain --weight-free`.
2. A signed-in administrator previews publishing the `descriptor` object of `<estate>/registration-bundle.json` as a new descriptor version for the Service on Administration → Services (`PUT /services/{id}/descriptor?dryRun=true`; bearer credentials, including the CLI token, are refused `403 BEARER_ACT_REQUIRES_SESSION`). The preview returns its `lifecycleStateDigest`.
3. Root on the host adds that digest to `acceptedServiceStates` (at most two digests) in `/etc/relayhall/knowledge-exporter/<service-id>/config.json` and restarts the core: `docker compose up -d --wait relayhall-backend`. Without this step the publish is refused `409 LIFECYCLE_STATE_NOT_ACCEPTED`.
4. The administrator publishes the descriptor for real, then checks `relayhall knowledge-status <service-id>`.

## Two Browser Links for the Human Operator

An automated agent must never bypass step-up approval or first-administrator creation. Present these exact links (using the configured `CORS_ORIGIN` or `http://localhost:<FRONTEND_PORT>`):

1. **Create the first administrator:** `<public-origin>/dashboard/`
2. **Approve Knowledge Source registration:** `<public-origin>/dashboard/admin/services?connector=relaybrain`

## Health Endpoints

- Backend (`BACKEND_PORT`, default `3001`): `GET /health`. The backend does not serve `/api/health` (it answers `404`).
- Frontend (`FRONTEND_PORT`, default `8082`, or the public origin): `GET /api/health`, the backend's health proxied through the frontend.

## Single Final Verification Command

Once `./install-stack.sh` exits `0`, verify both Core backend health and RelayBrain gateway readiness in one command:

```bash
relaybrain install verify --estate /var/lib/relaybrain && curl -fsS http://127.0.0.1:3001/health
```

Through the frontend (or a reverse proxy) the same check is `curl -fsS http://localhost:8082/api/health`.
