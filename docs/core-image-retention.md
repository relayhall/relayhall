# Core Docker Image Retention Runbook & Proposal (`0ce4c73a`)

## Status & Scope
- **Default behavior:** Strictly **read-only preview** (`--dry-run` is default).
- **Timers & automatic cleanup:** **Disabled / pending owner decision.** No systemd timer, cron entry, or unattended deletion is installed or enabled.
- **Target repositories:** Shipped Core `relayhall-backend` and `relayhall-frontend` pairs only.

## Retention & Protection Rules
`scripts/core-image-retention.py` computes a deterministic retention plan:

1. **Retains the latest three (`--keep-pairs 3`) complete shipped Core pairs** matched against release history (`git` `v*` tags or `--release-history` JSON).
2. **Protects recovery-window & operational safety sets unconditionally:**
   - All images created within the proposed **7-day snapshot recovery window** (`--snapshot-window-days 7`, plus explicit `--snapshot-manifest` releases).
   - All images referenced by **any running or stopped container** (`docker ps -a`).
   - All **pinned images** (`--pinned-refs`, `pin`/`pinned`/`hold`/`keep` tags).
   - All **rollback candidates** (`--rollback-refs`, `previous`/`rollback`/`stable`/`lts` tags).
   - **Incomplete pairs** (e.g., an older `relayhall-backend` without a matching `relayhall-frontend`, or vice versa).
   - **Ambiguous or unknown tags** (and deduplicates multi-tag in-use image IDs cleanly so protecting one tag protects the image ID).
3. **Excludes non-Core assets unconditionally:**
   - Database images (`postgres`, `pgvector`, `relayhall-db`)
   - Data volumes (`docker volume`)
   - Plugins & companion services (`relayhall-orb`, `relayhall-usage-limits`, `relaybrain`)
   - Any unrelated repository.
4. **Fail-closed uncertainty stops (`ce40f120` & simultaneous deployment):**
   - Verifies that every shared BE/FE alias (`current`, `previous`, `rollback`, `prod`, `tst`, `latest`) resolves to the **same full release** `(version, revision)` on both `relayhall-backend` and `relayhall-frontend`. Any mismatch, ambiguity, or one-sided alias stops the plan with `uncertain: true`, `pruneCandidates: []`, and exit code `2`.
   - Detects simultaneous deployments (`--deploy-lock-file` or active migration/deploy/backup containers) and stops fail-closed with `pruneCandidates: []`.

## Read-Only Preview Usage

```bash
python3 scripts/core-image-retention.py --json
```

Deterministic offline / disposable fixture verification:

```bash
python3 scripts/test-core-image-retention.py
```

## Release Controls Required Before Any Production Deletion

Any future non-dry-run execution requires existing release controls, current operator authority, verified snapshot recovery, and explicit flags:

```bash
RELAYHALL_ALLOW_IMAGE_DELETE=1 python3 scripts/core-image-retention.py \
  --apply \
  --confirm-destructive \
  --release-ticket <approved-change-id> \
  --recovery-confirmed <verified-snapshot-ref> \
  --json
```
