# RelayHall Load Test Harness (50 People + 20 Agents)

A dependency-free Node 20 ESM load test harness simulating concurrent human browser sessions and background agents against a RelayHall deployment.

## Overview

- **50 People**: Simulates signed-in human browser sessions navigating core SPA pages (`/`, `/tasks`, `/tasks/:id`, `/stats`, `/sessions`, `/knowledge`, `/tools`, `/action-center`) while keeping persistent background pollers firing at real frontend cadences (`/api/notifications/actions`, `/api/plugins`).
- **20 Agents**: Simulates agents inspecting tasks, emitting periodic telemetry frames (`/api/telemetry/frames`), and posting task stream progress updates.
- **Metrics**: Measures and outputs exact request counts, error histograms, 429 rate limit events, and latency percentiles (p50, p95, p99, max) per endpoint and per page.
- **Safety Watchdog**: Continuously polls `/api/health` and automatically halts if health fails or if non-429 error rates exceed 5%.
- **Zero Secret Residue**: Passwords and tokens are read exclusively from local credential files passed via CLI flags or environment variables. No secrets are logged or included in output reports.
- **Multi-Host Sharding**: Supports splitting load generation across multiple worker nodes (`--shard i/n`) without evading rate limiting, and merging shard JSON outputs with `--merge`.

## Provisioning & Cleanup

Before running load against a stack, provision synthetic operator accounts, agent connectors, and a dedicated project/task pool:

```bash
node scripts/load-test/provision.mjs \
  --action provision \
  --base "$TARGET_URL" \
  --admin-creds /path/to/admin-creds.json \
  --people 50 --agents 20 \
  --people-out /tmp/creds/people.json \
  --agent-out /tmp/creds/agents.json \
  --meta-out /tmp/creds/manifest.json
```

After testing, revoke issued credentials, terminate the test principals, and archive the synthetic project:

```bash
node scripts/load-test/provision.mjs \
  --action cleanup \
  --base "$TARGET_URL" \
  --admin-creds /path/to/admin-creds.json \
  --manifest /tmp/creds/manifest.json
```

## Running the Load Test

```bash
node scripts/load-test/load-50p20a.mjs [options]
```

### Options

| Flag | Description | Default |
| :--- | :--- | :--- |
| `--base <url>` | Target base URL | `http://127.0.0.1:13201` or `$RELAYHALL_BASE_URL` |
| `--people <n>` | Total number of concurrent people | `50` |
| `--agents <n>` | Total number of concurrent agents | `20` |
| `--people-creds <file>` | Path to JSON file containing user credentials | (none) |
| `--agent-creds <file>` | Path to JSON file containing agent bearer tokens | (none) |
| `--manifest <file>` | Path to manifest JSON file containing synthetic task IDs | (none) |
| `--ramp <steps>` | Comma-separated concurrency ramp stages | `10,25,50` |
| `--step-min <mins>` | Duration of each ramp step in minutes | `5` |
| `--hold-min <mins>` | Duration of peak hold stage in minutes | `10` |
| `--shard <i/n>` | Shard index and total shards (e.g. `1/2`) | `1/1` |
| `--out <dir>` | Output directory for report and raw metrics | `./results` |
| `--dry-run` | Short dry-run (15s per stage at configured concurrency) | `false` |
| `--merge <files>` | Comma-separated raw JSON files from shards to merge | (none) |
| `-h`, `--help` | Show usage help | `false` |

### Credential Formats

#### People Credentials JSON (`--people-creds`)
```json
[
  { "account": "user1", "password": "..." },
  { "account": "user2", "password": "..." }
]
```

#### Agent Credentials JSON (`--agent-creds`)
```json
[
  "rh_agent_token_1",
  "rh_agent_token_2"
]
```

### Multi-Host Sharding (Avoiding Artificial Rate Limits)

To simulate legitimate traffic from multiple source networks without IP spoofing:

Host 1:
```bash
node scripts/load-test/load-50p20a.mjs --base "$TARGET_URL" --people-creds creds/people.json --agent-creds creds/agents.json --manifest creds/manifest.json --shard 1/2 --out /tmp/shard1
```

Host 2:
```bash
node scripts/load-test/load-50p20a.mjs --base "$TARGET_URL" --people-creds creds/people.json --agent-creds creds/agents.json --manifest creds/manifest.json --shard 2/2 --out /tmp/shard2
```

Merge reports:
```bash
node scripts/load-test/load-50p20a.mjs --merge /tmp/shard1/load-test-raw-*.json,/tmp/shard2/load-test-raw-*.json --out /tmp/merged
```
