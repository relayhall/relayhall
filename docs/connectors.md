# Connectors

Connectors represent external harnesses, runtimes, and agents registered on
RelayHall as Service principals. For installation, pairing, and runtime health,
see [Connector Onboarding](connector-onboarding.md), [Service Registry](services.md),
and [CLI](cli.md).

## Selectability

Controls who may pick this Connector on Projects, Phases, Tasks, and Blueprints:

- **Personal:** Only the owning Account may select the Connector.
- **On approval:** Other Accounts may request use of the Connector through the
  approvals queue before runs start.
- **Shared:** Available for selection across the board.

Workspace-wide enforcement is governed by the platform selectability switch on
Administration -> Services (see [Service Registry](services.md#enforcement-switches)).

## Automation

Marks non-interactive or scheduled Connectors so Tasks and governance checks
distinguish headless automation from Connectors with a live human operator in
the loop. Connectors owned by non-person principals always carry the automation
mark.

## Object access

Caps which Projects, Tasks, or board rules a Connector and its minted Agents
may read or write (`own()` object cap). Main Connectors inherit their owning
Account's items automatically; ordinary Connectors start narrow and widen only
through governed [object access requests](grants.md).

## Transport pin

Restricts which transport plane accepts a Connector credential (`MCP`, `REST`,
or `Both`), enforced at credential authentication before route authorization runs.

## CLI handoff

Lets an authenticated Connector credential file an interactive CLI hand-off
request on behalf of its Account when a flow requires a signed-in login session
(see [CLI](cli.md)).

## Invoker disclosure

Controls what identity information RelayHall passes to a Connector when a human
or automation invokes a run (`GET` / `PUT /services/:id/invoker-disclosure`, see
[Service Registry](services.md#manage-services)):

- **Group list:** Only active Groups may be listed; non-empty disclosure reveals
  membership only within the approved Group set.
- **Subject mode:** `pairwise` (Connector-scoped pseudonymous subject) or
  `direct` (Account subject).
- **Handle and push:** Independent switches controlling whether the invoker's
  handle is included and whether RelayHall pushes disclosure assertions.
- **Authority:** Narrowing is immediate for the Connector owner or an
  administrator; widening requires an administrator login session with step-up
  or an approved `connector.invoker_disclosure` change request.

## Client bundle distribution and signing

Connector installer bundles served by Path A (`GET /api/connectors/client/served-set`)
use two separate Ed25519 trust roots, managed by different roles:

| Role | Frequency | Key & artifact responsibility | Runs `openssl`? |
| --- | --- | --- | --- |
| **Release Authority (publisher)** | Offline key created **once**; bundles signed at release time | Keeps `publisher-private.key` strictly outside git, commits public key to `cli/connector-publisher-key.json`, builds & signs releases via `scripts/setup-connector-distribution.py` | Only during release signing (automated by script) |
| **Instance Administrator** | **Once** per RelayHall server deployment | Sets `RELAYHALL_CONNECTOR_SIGNING_KEY` (`rh.connector-served-set/1`), mounts or bundles signed `dist/connector-client`, `client-signatures/`, and `cli/connector-publisher-key.json`, and checks readiness with `check-server` | Instance key generation once per server (no publisher key needed) |
| **End User (installing connector)** | Each workstation | Runs the Connect Agent wizard download / `relayhall connector`; verifies embedded publisher key + manifest signatures automatically | **Never** |

### Automated release signing & server check commands

```bash
# 1. Release Authority (one-time offline publisher key setup, outside repo):
python3 scripts/setup-connector-distribution.py init-publisher-key \
  --key-out "$HOME/.relayhall-signing/publisher-private.key" \
  --write-repo-key

# 2. Release Authority (per release build + reproducible verification + signing):
# Supported platforms: windows-x64, linux-x64, linux-arm64, darwin-arm64, darwin-x64
python3 scripts/setup-connector-distribution.py sign-bundle \
  --key "$HOME/.relayhall-signing/publisher-private.key" \
  --platform windows-x64 \
  --version 1.0.0-beta.269 \
  --commit "<RELEASE_SHA>"

# 3. Verify committed manifests & signatures:
python3 scripts/check-connector-signatures.py \
  --publisher-key cli/connector-publisher-key.json

# 4. Instance Administrator (verify live server distribution state):
python3 scripts/setup-connector-distribution.py check-server \
  --url https://relayhall.example.com
```

## Connector setup defaults (`GET /connectors/setup`)

A Connector reads `GET /api/connectors/setup` with its own bearer (`services:read`)
during `install` and `configure` to determine its reporting and wake defaults
from its active service descriptor:

| Descriptor `telemetry.tier` | `reporting.mode` | `reporting.allowed` | `reporting.defaultOn` |
| --- | --- | --- | --- |
| `none` | `disabled_by_policy` | `false` | `false` |
| `presence` | `off_by_default` | `true` | `false` |
| `full` | `on_by_default` | `true` | `true` |

When the Connector is published with `reporting.allowed: true` and declares
product `vscode`, `GET /api/connectors/setup` also emits `telemetrySetup`
(`transport: "loopback"`, `signal: "metrics"`, `temporality: "delta"`,
`requiresConsent: true`, `command: "relayhall connector telemetry on"`). See
[cli.md](cli.md#connector-reporting-defaults) and
[observability.md](observability.md#otlphttp-ingest--post-apitelemetryotlpv1traceslogsmetrics)
for local loopback relay setup and delta metric requirements.

## Hermes CLI (`--harness hermes`)

Hermes connects through `relayhall connector install --harness hermes`:

- **MCP entry & Skill:** Writes a block-managed stdio proxy entry under
  `mcp_servers:` in `$HERMES_HOME/config.yaml` (defaulting to
  `~/.hermes/config.yaml`) and installs `relayhall-connection/SKILL.md` into
  `$HERMES_HOME/skills/`. Hand-written entries containing credentials are never
  copied into backups.
- **Unattended Ring runs:** Invokes `hermes chat -q <prompt> --source tool-task-<taskId>`
  in a private per-run `HERMES_HOME` directory containing only the run's stdio
  `relayhall` proxy `config.yaml`, with closed stdin, scrubbed environment
  variables, pre/post SHA-256 binary integrity checks, and `-q`/`--source`
  isolation verification. Supports `implement`, `verify`, and `shepherd` roles.
- **Read-only telemetry:** `HermesCollector` reads `$HERMES_HOME/state.db` in
  read-only SQLite URI mode (`?mode=ro`) with `hermes-watermarks.json` to emit
  incremental `rh.ai.telemetry/1.x` session and usage events (`source.product = "hermes"`,
  `source.adapter = "hermes-sqlite"`) alongside an honest `unsupported` quota
  declaration.
- **Diagnostics:** `relayhall connector doctor [--name NAME] [--json]` verifies
  custody, MCP config presence, board reachability, capability matrix
  readiness, and local Hermes binary, `config.yaml`, and `state.db` health.
