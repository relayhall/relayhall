# Kubernetes Multi-Replica & Remote `[C11]` Runbook

RelayHall Core can run as a stateless multi-replica Kubernetes `Deployment` backed by external/HA PostgreSQL and an opt-in `[C11]` remote RelayBrain service.

## Architecture & Connection Budget

Multi-replica pods split database traffic across two distinct paths:

| Path | Env Vars | Default K8s Budget / Pod | Purpose |
|---|---|---|---|
| Pooled app queries | `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_POOL_MAX`, `RELAYHALL_TELEMETRY_DB_POOL_MAX` | `10` (`pool`) + `2` (`telemetryReadPool`) + `2` (`PostgresLifecyclePolicyDecisionStore`) = `14` | REST/MCP SQL queries, telemetry reads, lifecycle denial evidence (`PgBouncer` transaction pooling supported). |
| Direct primary channel | `DB_DIRECT_HOST`, `DB_DIRECT_PORT` | `1` persistent connection | `PgListenNotifyTransport` (`LISTEN relayhall_realtime`) when `RELAYHALL_REALTIME_TRANSPORT=postgres`, plus pre-upgrade `migration-job.yaml` session-level `pg_advisory_lock`. Never route through transaction-pooled `PgBouncer`. |

Total connections per Core pod at default K8s settings: **`15`** (`14` pooled + `1` direct). Size PostgreSQL `max_connections` and `PgBouncer` pool limits for `(15 * maxReplicas) + headroom`.

## Chart Components (`deployment/k8s/`)

- **`templates/deployment.yaml`**: Runs `replicas >= 2` with `RELAYHALL_REALTIME_TRANSPORT=postgres`, `RELAYHALL_MIGRATE_ON_BOOT=false`, `RELAYHALL_STRICT_SCHEMA_READINESS=true`, `RELAYHALL_SHUTDOWN_DRAIN_MS=15000`, `preStop` sleep (`5s`), `terminationGracePeriodSeconds: 45`, `/livez`, `/readiness`, non-root `RuntimeDefault` seccomp, `readOnlyRootFilesystem: true`, `automountServiceAccountToken: false`, and optional `topologySpreadConstraints` / `affinity`.
- **`templates/migration-job.yaml`**: Pre-install / pre-upgrade Helm hook running `npm run migrate` against `DB_DIRECT_HOST` on `database.directPort` under `withPgAdvisoryLock`.
- **`templates/service.yaml` & `templates/ingress.yaml`**: ClusterIP with `sessionAffinity: None`; opt-in WebSocket-aware `Ingress` (`proxy-http-version: "1.1"`, `proxy-read-timeout: "3600"`).
- **`templates/pdb.yaml` & `templates/hpa.yaml`**: `PodDisruptionBudget` (`minAvailable: 1` default, or mutually exclusive `maxUnavailable`) and opt-in `autoscaling/v2` `HorizontalPodAutoscaler` with CPU/memory targets and `scaleDown.stabilizationWindowSeconds: 300` to avoid WebSocket churn.
- **`templates/networkpolicy.yaml`**: Default-on `Ingress`/`Egress` scoping CoreDNS (`53`), PostgreSQL (`database.directPort` + distinct `database.pooledPort`), outbound HTTPS (`443`), and opt-in `[C11]` RelayBrain API traffic (`relaybrainRemote.enabled=true`).
- **`templates/relaybrain-remote.yaml`**: Opt-in (`relaybrainRemote.enabled=true` + `relaybrainRemote.manageManifests=true`) RelayBrain `[C11]` multi-replica `Service`, `Deployment` (`replicas >= 2`, `readOnlyRootFilesystem: true`, `/livez`, `/readyz`), `PodDisruptionBudget`, and `NetworkPolicy` configuring `S3CasBackend` (`RELAYBRAIN_CAS_BACKEND=s3`, `RELAYBRAIN_CAS_VERIFY_RD=true`), `K8sRemotePgClockProvider`, PG-backed governor state (`RELAYBRAIN_GOVERNOR_STATE=postgres`), and PG advisory leader-lease coordination (`RELAYBRAIN_LEADER_LEASE_MODE=pg-advisory-lock`).
- **`values-k8s-remote.yaml`**: Opt-in `[C11]` remote-HA overlay enabling `replicaCount: 3`, `hpa` (`3..10`), `pdb.minAvailable: 2`, zone/node spread, `PgBouncer` `:6432` + direct `:5432`, and managed RelayBrain remote manifests.

## Prerequisites for `[C11]` Remote RelayBrain

1. Configure RelayBrain with `K8sRemotePgClockProvider` (enforcing `runc`/`crun`, kernel `adjtimex` discipline, TLS-verified primary PostgreSQL reads within the `25ms` RTT ceiling) and `S3CasBackend` on an unversioned S3/MinIO bucket passing strict Rule `R-d` (no bucket versioning, no Object Lock, no replication).
2. Configure `networkPolicy.postgresCidrs`, `networkPolicy.egressHttpsCidrs`, and `relaybrainRemote.egressCidrs` (or matching `relaybrainRemote.podSelectorLabels`) for your cluster topology before applying `values-k8s-remote.yaml`.
3. Create the database Secret (`relayhall-db-credentials` by default) containing `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_DIRECT_HOST`, and `DATABASE_URL`.

## Deployment & Rolling Upgrade Verification

```bash
# Dry-run render base chart or opt-in remote HA profile
helm template relayhall ./deployment/k8s -f ./deployment/k8s/values.yaml
helm template relayhall ./deployment/k8s -f ./deployment/k8s/values.yaml -f ./deployment/k8s/values-k8s-remote.yaml

# Upgrade with pre-upgrade migration hook and zero-downtime drain
helm upgrade --install relayhall ./deployment/k8s \
  -f ./deployment/k8s/values.yaml \
  -f ./deployment/k8s/values-k8s-remote.yaml

# Run chart verification + live 2-replica PG16 rehearsal drill
python3 scripts/drill-k8s-multi-replica.py --chart-only
python3 scripts/drill-k8s-multi-replica.py
```

### W135-B Rolling-Deploy Window (`principals: null`)

When deleting or archiving a Task with more than 100 authorized pre-delete readers, pods emit a compact id-less `{ kind: "task.deleted", principals: null, projectId }` envelope over PostgreSQL `NOTIFY` (`W135 = B`). Newer receiving pods require `projectId` to scope the refetch strictly to Project readers and fail closed when `projectId` is missing (no-Project Tasks or pre-`W135-B` emitter pods).

- **Standard zero-downtime upgrade (`RollingUpdate`, `maxUnavailable: 0`):** Safe whenever all running replicas already emit `projectId` (`>= v1.0.0-beta.169`).
- **Crossing the `W135-B` emitter boundary:** If upgrading from a pre-`W135-B` build where older emitters still omit `projectId`, either roll in two steps (upgrade emitters to emit `projectId` first, then enforce receiver check) or apply a single-version rollout window (`--set strategy.type=Recreate`) so stale mixed-version `task.deleted` envelopes never leave cards un-refetched until manual page refresh. Keep `RELAYHALL_MIGRATE_ON_BOOT=false` on application pods so `/readiness` blocks traffic to unmigrated replicas until the migration hook completes.
