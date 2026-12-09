---
name: ci-design
description: "Portable design guide for fast, reliable repository CI: two-tier triggers, duration-balanced parallel sharding, ephemeral databases without durability, narrow rerun helpers, p95-derived timeouts, capacity sizing (threads/4), Windows/WSL2 runner hygiene, add-a-machine provisioning, and byte-identical multi-forge workflows enforced by a shape gate."
metadata:
  relayhall-category: engineering
  version: "1.0.0"
---

# CI Design Guide

Use this Skill when designing, splitting, scaling, or troubleshooting a repository's automated verification pipeline and dedicated runner hosts. Never store credentials, tokens, passwords, private hostnames, IP addresses, or machine-specific local paths in workflow files, scripts, or receipts.

## 1. Two-tier and drill-tier architecture

Separate cheap per-commit checks from slow real-infrastructure suites and expensive test-strength drills:

1. **Fast tier (`ci.yml`) — every push and pull request:**
   - Trigger on ordinary branches and pull requests, explicitly excluding dedicated full-tier and drill-tier branches (`ci-full/**`, `ci-drills/**`) and final release tags (`v*`) so one push never queues two competing workflows on the same ref.
   - Start with an unconditional `changes` job (path filter) that fails **open** when uncertain, plus an unconditional lightweight repository-contract job that **never** skips on doc-only pushes so required branch checks always pass cleanly.
   - Run static type checks, production builds, schema/terminology/residue gates, mocked backend suites, CLI unit suites, and sharded frontend unit suites (`<= 15 min` target wall clock).
2. **Full tier (`ci-full.yml`) — per candidate release / on demand:**
   - Trigger only on explicit dispatch (`workflow_dispatch`) and dedicated branch prefixes (`push` to `ci-full/**`).
   - Run real-database authorization parity, integration, installation, compiled-process, and scale contracts against disposable databases (`<= 30–60 min` target across parallel slots).
3. **Drill tier (`ci-drills.yml`) — nightly schedule + explicit dispatch:**
   - Separate mutation / red-proof drills (which verify test strength rather than product behavior and consume the majority of raw runner minutes) into a nightly schedule on the default branch plus explicit `ci-drills/**` / public-cut runs.
   - Never gate ordinary feature branches on hours-long mutation drills; record missed or red nightly runs promptly and triage product regressions before machinery/oracle drift.

### Single-workflow-per-ref rule

For forges with auto-cancellation (`cancel-in-progress` or concurrency slot reclamation), never trigger both fast and full workflows from the same ref pattern (`release/**` or `v*` tags). Keep release branches on the fast tier and ask for full/drill verification explicitly against the exact 40-hex commit SHA (`git push origin <sha>:refs/heads/ci-full/<tag>`).

## 2. Balanced parallel sharding from measured durations

Do not pack dozens of heavy integration or mutation suites into one serial job:

1. **Decompose by measured runtime:** Inspect step timings from recent green/completed runs before splitting. Break outlier jobs (for example, multi-hour mutation jobs) into equal-duration parallel jobs, and move single long drills (70+ min) into their own job so critical-path wall clock tracks the slowest individual drill rather than the sum.
2. **Definition order is load order:** Order jobs in the workflow file from **longest expected duration to shortest**. Runners dequeue jobs top-to-bottom as slots open; placing slow jobs last strands the tail waiting on one long job after other slots sit idle.
3. **Verify shard completeness mechanically:** When sharding Jest/Vitest/pytest files across parallel workers (`--maxWorkers=4` or `--shard k/N`), verify programmatically **before running** that the union of matched test files equals `100%` of `--listTests` / discovery output. Never rely on unverified glob/regex splits that could silently skip suites.
4. **Isolate timing-budget tests cleanly:** Never loosen elapsed-time budgets to survive CPU contention. Split wall-clock latency assertions into an isolated `--runInBand` pass or quiet job while letting deterministic tests run in parallel.

## 3. Ephemeral test databases: `--no-sync`, `fsync=off`, and `--tmpfs` trade-offs

CI test databases are disposable; paying durability fsync cost on every transaction wastes time and saturates consumer SSDs:

1. **Disable PostgreSQL durability via service environment:**
   - Set `POSTGRES_INITDB_ARGS: "--no-sync -c fsync=off -c synchronous_commit=off -c full_page_writes=off"` and `PGCTLTIMEOUT: "300"` on disposable `postgres:16` service containers. Using container `env` preserves default entrypoints across runners with no custom `command:` flags.
   - Always pass an explicit health check (`--health-cmd`, e.g., 120s start period) followed by a host-side readiness handshake (two sequential `SELECT 1` probes before loading schema or running migrations) so temporary initdb sockets never masquerade as ready.
2. **Disk-backed `fsync=off` vs `--tmpfs` in RAM:**
   - Use `--tmpfs /var/lib/postgresql/data` **only** when per-job database footprints stay small (`<= 500 MB`) and runner RAM comfortably covers concurrent slots.
   - Keep PGDATA **on disk with `fsync=off`** when integration or whole-board mutation drills allocate `0.5–6+ GB` per job; forcing multiple multi-GB databases into RAM risks OOM kills on `12–16 GiB` runners, while `fsync=off` lets the OS page cache serve hot reads/writes lazily.
3. **Per-drill database isolation & JIT discipline:**
   - Drills that copy/measure whole-board state must migrate one fresh template once and clone disposable databases per control rather than accumulating rows sequentially across steps (which slows later queries and crosses PostgreSQL JIT compilation thresholds; use `SET LOCAL jit = off` inside heavy read collectors when warranted).
   - Guard live test entrypoints with strict loopback + disposable-database-name checks (`CI=true` with exact CI service name or local `*_test` name), failing closed rather than skipping quietly or touching non-test databases.

## 4. Narrow rerun helpers and repository allowlists

When a multi-hour full or drill run loses a single job to a runner kill or transient load flake, re-running every job wastes hours:

1. **Expose a bounded rerun/cancel helper:** Use forge API endpoints (`/actions/runs/{id}/rerun-failed-jobs`, `/actions/jobs/{id}/rerun`, `/cancel`) through a minimal dedicated wrapper script rather than manual web clicks or empty commits.
2. **Fail-closed safety guards in the wrapper:**
   - Hard-code an explicit `owner/repo` allowlist; refuse any unknown repository, `force-cancel`, whole-run re-run, delete, or dispatch verbs.
   - Pre-check current state via `GET` before sending any `POST`: require `status == completed` and `conclusion in {failure, cancelled}` (never re-run a succeeded job); print exact `head_sha` for confirmation.
   - Default to dry-run mode (require `--apply` or `--execute` to mutate state), enforce a low per-hour rate cap, keep API tokens off CLI `argv`/stdout (read from a vault/secret helper), and log structured call receipts (`verb`, `repo`, `run`, `job`, `sha`, HTTP status).
3. **Gate integrity on re-runs:** Retain the original failed attempt's log and explicitly classify the failure cause (machinery kill, load flake, vs real defect) before counting the re-run green on the same exact commit SHA. Real code/test defects require a forward fix and new commit.

## 5. Job timeouts, continuation-after-red, and verdict guards

1. **Formula for `timeout-minutes`:** Treat job timeouts strictly as **hang detectors**, never performance goals:
   ```text
   timeout_minutes = max(2 * p95_minutes, p95_minutes + 30)
   ```
   Size against busy-host p95 measurements (`>= 30`–`45` min minimum for short jobs; `180–300` min ceiling for heavy live/drill jobs).
2. **Align all timeout layers:** Workflow `timeout-minutes` is ineffective if the runner's `config.yaml` (`timeout`) or the forge instance ceiling (`[actions] ENDLESS_TASK_TIMEOUT`) terminates the task earlier. Raise runner and forge limits strictly above the longest workflow job timeout.
3. **Never hide broken setup or skip downstream gates:**
   - Avoid `continue-on-error: true` anywhere (it converts red gates into green checkmarks).
   - In multi-gate full/drill jobs, prefix infrastructure steps with `setup_*` (no `if:`, failing fast on checkout/install/DB/build errors), prefix each test/drill gate with `gate_*` using an explicit status guard over all setup steps (`if: ${{ !cancelled() && steps.setup_migrate.outcome == 'success' && ... }}`) so one failing gate still evaluates subsequent independent checks, and end every job with an explicit `verdict` step (`if: ${{ !cancelled() }}`) that prints all failed/skipped steps and exits non-zero if any did not succeed.
   - Wrap multi-command steps with a sequential runner (such as `ci-run-all.py`) that executes every quoted command under `set -e -o pipefail`, verifies zero-test/filter-miss outputs on Jest/node test summaries, and surfaces every failing command together.

## 6. Runner capacity, memory, and `floor(threads / 4)` sizing

1. **Concurrency limit (`floor(threads / 4)`):** Bound parallel job slots on a host running heavy Node builds and PostgreSQL services to at most `floor(logical_threads / 4)`. On a cold or shared machine, start **one slot lower** and soak-test for 24 hours before raising capacity.
2. **Per-slot resource budget:** Budget roughly `2` vCPU and `2–3 GB` RAM per heavy real-DB job slot (fast mocked frontend/backend jobs peak around `0.8–1.2 GB` each). Keep full-tier / drill runners off interactive developer hosts where IDE workspaces or local database containers cause cross-talk and timing flakes.
3. **Measure before upgrading:** Sample host memory (`free -m`), kernel PSI (`/proc/pressure/memory`, `/proc/pressure/io`), and `docker stats --no-stream` during multi-job overlap. Software scheduling fixes (parallel splits, `fsync=off`, rerun helpers) yield larger speedups than premature CPU hardware upgrades; upgrade I/O (DRAM-cached NVMe) or RAM only once telemetry proves saturation.

## 7. Windows and WSL2 runner gotchas

When running Linux container CI runners inside Windows hosts via WSL2:

1. **Dedicated SSD distro only:** Create an isolated Ubuntu LTS WSL2 distro on a healthy **non-system SSD** (`>= 250 GB` free). Never install onto HDDs, degraded storage mirrors, or the host user's interactive WSL distro, and never run `wsl --set-default`.
2. **Cap global `.wslconfig` conservatively:** Allocate `~50%` of host physical RAM (reducing if browser/desktop commit spikes starves Windows memory; enable `autoMemoryReclaim=dropCache`), `processors = threads - 4`, and a dedicated swap file on the CI SSD.
3. **Always pass script files to `wsl.exe`:** Execute provisioning scripts from files (`wsl.exe -d <distro> -u root -- bash /path/to/NN.sh`), never long inline `sh -c '...'` strings (`wsl.exe` re-splits arguments cleanly breaking quotes and risking secret leakage).
4. **Native Docker Engine inside systemd WSL2 (not Docker Desktop):** Enable `systemd=true` and `appendWindowsPath=false` in `/etc/wsl.conf`, and install Docker Engine directly inside the distro.
5. **Defeat the Windows DNS search-suffix leak:** Windows automatically injects connection DNS suffixes (e.g., corporate domains with wildcards) into WSL resolv config, causing negative DNS tests (`*.invalid`) inside job containers to resolve instead of returning `NXDOMAIN`. Configure `/etc/docker/daemon.json` with `{"dns-search": ["."]}` and verify `nslookup no-such-host.invalid` returns `NXDOMAIN` inside an ephemeral container before registering the runner.
6. **Pre-seed external named volumes & use modern runner images (`>= 5.x`):** Declare `runner-data` (holding `.runner` registration state) and `runner-actions-cache` as **`external: true`** Docker volumes so `docker compose down -v` never wipes runner identity, and pre-seed the actions cache (`checkout`, `setup-node`, `setup-python`) to prevent cold multi-slot clone races.
7. **Unattended S4U startup & drain discipline:** Register a Task Scheduler keepalive running `conhost.exe --headless wsl.exe -d <distro> -u root --exec /bin/sleep infinity` under `LogonType S4U` (Highest privileges, no stored password, AC sleep disabled). Warn owners that Windows Update auto-restarts kill WSL without a 31-min drain; keep VPNs off or split-tunneled for forge access; **always** drain (`docker stop` + verify zero active task containers) before editing runner config (`docker restart` when drained — never run `docker compose up -d` over an active runner).

## 8. Add-a-machine provisioning sequence

Follow this repeatable staged onboarding pattern and capture every script, checksum, and measurement in a runbook receipt:

1. **Host readiness (owner step):** Enable OpenSSH, configure power/sleep off on AC, confirm target storage disk.
2. **Read-only survey:** Inspect OS build, CPU logical processors, physical RAM, disk health/free space, WSL/Virtualization features, NIC DNS suffixes, and pending reboots. **Stop immediately** if Windows feature installation or a reboot is required.
3. **WSL & memory sizing:** Backup any existing `.wslconfig`, write capped `.wslconfig`, install dedicated SSD WSL2 distro, configure `/etc/wsl.conf`.
4. **Container runtime & DNS proof:** Install Docker Engine, apply `{"dns-search": ["."]}`, verify systemd pid 1, cgroup v2, forge/registry connectivity, and `NXDOMAIN` on `.invalid` lookups. Pre-pull runner, base job, and database images.
5. **Runner staging & external volumes:** Create pre-seeded external named volumes, write `config.yaml` (instance-scoped or repo-scoped as decided, `privileged: false`, `cache.enabled: false`, `docker_host: "-"`, `capacity` bounded) and compose manifest.
6. **Headless keepalive & pre-registration gate:** Create idempotent S4U scheduled task; assert zero active runner containers and `> 100 GB` free disk.
7. **Piped stdin registration BEFORE first start:** Pipe the ephemeral registration secret via `/dev/stdin` into `docker compose run --rm --no-deps -T ... register --token-file /dev/stdin`, redact secrets from output, verify `.runner` state size cleanly without launching the daemon.
8. **Single start, benchmark & receipt:** Start once (`docker compose up -d`), confirm idle visibility in forge Admin -> Runners, benchmark initial jobs against baseline runners while sampling `free -m`, PSI, and `docker stats`, and record exact pause/drain/resume/uninstall instructions in the receipt.

## 9. Identical multi-forge workflows enforced by a shape gate

When mirroring workflows across multiple forges (for example `.gitea/workflows/` and `.github/workflows/`):

1. **Byte-identical workflows:** Require corresponding workflow files across all forges to remain **byte-identical** (`cmp` check at the top of the contract job). Forge-specific behavior lives in runner labels and secrets configuration, never divergent workflow YAML copies.
2. **Mechanical shape & census gate (`check-workflow-shape`):** Enforce invariants automatically on every fast-tier push with a dedicated contract test and negative mutation self-proof (`test-workflow-shape-gate.py`):
   - Trigger isolation: fast workflows reject full/drill/tag overlap; full/drill workflows permit only approved triggers and ban unguarded `if:` / `continue-on-error`.
   - Gate census conservation: maintain an explicit manifest of every required gate step (`ci-gate-steps`) and fail if any gate is silently dropped OR duplicated into both fast and full tiers.
   - Structural continuation check: verify every full/drill job adheres to the `setup_*` -> `gate_*` -> `verdict` lifecycle and wraps multi-command test steps in `ci-run-all.py`.
   - Base-image hygiene: enforce pinned `@sha256:` digests on exact patched runtime releases across all workflows, Dockerfiles, and compose definitions.
