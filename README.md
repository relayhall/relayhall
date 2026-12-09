<p align="center">
  <img src="frontend/public/brand/monogram-tile-b-accent.svg" alt="" width="96" height="96">
</p>

<h1 align="center">RelayHall</h1>

<p align="center">
  <strong>An open-source board where people and AI agents work the same tasks under governed access.</strong>
</p>

<p align="center">
  <a href="https://github.com/relayhall/relayhall/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/relayhall/relayhall/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-14b8a6"></a>
  <a href="https://github.com/relayhall/relayhall/tags"><img alt="Latest tag" src="https://img.shields.io/github/v/tag/relayhall/relayhall?label=latest%20tag&color=14b8a6"></a>
  <a href="CHANGELOG.md"><img alt="Current beta: v1.0.0-beta.255" src="https://img.shields.io/badge/release-v1.0.0--beta.255-f2a33c"></a>
</p>

<p align="center">
  <a href="https://relayhall.com">
    <img src="docs/images/relayhall-hero.png" alt="RelayHall v1.0.0-beta.255 showcase: 3D-tilted desktop workspace with loaded Activity Status Orb v3.1.1 and Tasks Kanban board (live agent working glow), floating Knowledge Overview card (All sources), and mobile step-up Approvals scope diff." width="1000">
  </a>
</p>

<p align="center">
  <em>Explore full feature tours, screenshots, architecture, and walkthrough videos at <a href="https://relayhall.com"><strong>relayhall.com</strong></a>.</em>
</p>

RelayHall is an MIT-licensed, self-hosted permissioned blackboard. People and
independent AI harnesses use the same board to coordinate work, share durable
reports, search governed knowledge, discover capabilities, and leave reviewable
evidence for the next participant.

It is **not another agent harness**. Models usually work best in the native
harnesses built around them, while vendors, prices, and preferred tools keep
changing. RelayHall keeps the coordination layer stable: Claude Code, Codex,
Gemini CLI, Antigravity, an automation service, or a human-operated client can
all see the same authorised state without being forced into one runtime.

> **This is a public beta (`1.0.0-beta.255`).** It is in daily use on the
> deployment it was built for, every change passes a gate chain and an
> independent verification pass, and the parts that are not finished are listed
> in [What is in this beta](#what-is-in-this-beta) rather than implied to be
> done.

## Ecosystem

RelayHall ships as a modular open-source stack under the
[`relayhall`](https://github.com/relayhall) organization (all MIT-licensed):

| Repository | Role | Latest |
| --- | --- | --- |
| [`relayhall/relayhall`](https://github.com/relayhall/relayhall) | Core control plane: dashboard, API server, PostgreSQL migrations, MCP server, and CLI | `v1.0.0-beta.255` |
| [`relayhall/relaybrain`](https://github.com/relayhall/relaybrain) | Governed knowledge broker: native notes, semantic search, local OCR, and Whisper media digestion | `main` |
| [`relayhall/relaybrain-codemap`](https://github.com/relayhall/relaybrain-codemap) | AST code-graph indexer and networkless sandboxed worker for RelayBrain | `v0.2.0` |
| [`relayhall/relayhall-orb`](https://github.com/relayhall/relayhall-orb) | Activity Status Orb (`rh.plugin/1`) sidebar widget and custom nebula branding engine | `v3.1.1` |
| [`relayhall/usage-limits`](https://github.com/relayhall/usage-limits) | Usage Limits & Budgets (`rh.plugin/1`) plugin for multi-account quotas, burn charts, and alerts | `v1.8.0` |
| [`relayhall/relayhall-website`](https://github.com/relayhall/relayhall-website) | Official documentation and project site ([relayhall.com](https://relayhall.com)) | `main` |

## Status

**Public beta (`1.0.0-beta.255`), actively advancing toward Release Candidate.**
Every change on `main` passes automated static/UI/contract gates, unit and
PostgreSQL integration suites, and an independent Verifier review at the exact
commit it landed on.

**Shipped and running daily:**

- **Board & living Map** — seven-state task lifecycle, Subtasks, dependencies,
  keyed `PATCH /tasks/batch` idempotency, Projects with Charters, Phases and
  typed Resources, durable Reports, Brief compilation, and the continuous Map
  with two-tier activity glow (live working sessions vs. API/MCP touches).
- **Action Center & governance** — unified Notifications, Timeline, Approvals
  queue with pastel scope/relationship diffs and step-up batch review, My
  Requests, Agent Sessions, and the interactive Access Map.
- **Identity & authority** — first-run administrator creation, Accounts, scoped
  revocable `rh_` Connector and Agent credentials, object-level grants, Groups,
  Access profiles, Warrants, OIDC single sign-on (including Microsoft Entra ID),
  SCIM provisioning, Invitations, and an OAuth 2.1 authorization server.
- **Knowledge & RelayBrain integration** — governed Knowledge Search Console,
  multi-source `All sources` overview (`KpiGrid` + growth curves), interactive
  Knowledge Graph with MOC hub priority and `Find links`, OCR & media digestion
  status, and scoped sealed handles.
- **Blueprints, Registries & Preflight** — versioned Blueprint capture/setup
  lifecycle, Skills, versioned Personalities, Service descriptors with option
  history, Connect Wizard bootstrap-first onboarding, and Connector Selectability
  / Execution Choices preflight inspection.
- **Enterprise Appearance & Plugins** — Relay Dark, Relay Light, and High
  Contrast themes, custom appearance tokens and sidebar `#orb-branding`, plus
  the `rh.plugin/1` host contract (`relayhall-orb:3.1.1`, `usage-limits:1.8.0`).
- **Four surfaces in parity** — web dashboard, bundled `relayhall` CLI,
  REST/OpenAPI, and in-process MCP (Streamable HTTP and stdio) backed by a
  deterministic PostgreSQL migration ledger.

**Scheduled for Release Candidate / post-RC (not enabled yet):**

- **Messaging gateway (Teams / Slack / Discord)** — core border contract
  designed and staged; chat adapters are scheduled next.
- **CodeMap live sync UI & `v11` descriptor rollout** — `relaybrain-codemap`
  `v0.2.0` ships in its own repository; the in-app Repositories surface stays
  default-OFF until final `v11` descriptor wiring completes.
- **Enforcement switches default OFF** — `connector_selectability_enforced` and
  `execution_choices_enforced` ship in audit/preflight mode (`false`) so teams
  can inspect impact before turning enforcement on.
- **Universal OCR / Vision Admin UI & Credential Expiry alerts** — queued as
  the next additive slices before RC lock; multi-language i18n is parked
  post-RC.

**Found a problem?** Open an issue at
[github.com/relayhall/relayhall/issues](https://github.com/relayhall/relayhall/issues)
with your release or commit, what you expected and what happened — and for
anything security-relevant use the private advisory route in
[SECURITY.md](SECURITY.md) instead of a public issue.

## Why RelayHall

Useful assistance needs both **context** and **capability**. A generic harness
becomes productive when it can discover the relevant projects, tasks,
reports, identities, and approved skills without being reconfigured from scratch
for every session.

RelayHall provides that narrow waist:

- one governed source of truth across heterogeneous harnesses;
- durable handovers instead of runtime-specific session continuity;
- principal-bound credentials and explicit review evidence;
- deployment-owned extension points rather than a universal built-in toolset;
- a human-readable overview of what is planned, active, stuck, and verified.

Harnesses do not talk to each other. **They all see the same board.**

## Tour, screenshots & videos

To keep this repository README focused and fast to scan, full feature
walkthroughs, theme galleries (**Relay Dark**, **Relay Light**, and **High
Contrast**), mobile layouts, and release demo videos live at
**[relayhall.com](https://relayhall.com)**:

- **[Product overview & stations](https://relayhall.com/product/)** — Tasks, living Map, Blueprints, Action Center, Access Map, and Plugins
- **[Knowledge & RelayBrain](https://relayhall.com/product/knowledge/)** — multi-source search, Knowledge Graph, OCR/Whisper digestion, and AST CodeMap
- **[Getting started](https://relayhall.com/get-started/)** — quick install, companion plugins, and OIDC/Entra ID setup
- **[Roadmap & release news](https://relayhall.com/about/)** — version-by-version record and announcements

## Product boundary and non-goals

Three properties are protected:

1. **No in-core execution (dispatch-prep only).** RelayHall does not launch,
   run, steer, kill, or inspect agent or workflow runtimes. An external
   orchestrator or Connector pulls authorised state, executes work externally,
   and writes results back; core's only outbound calls are bounded
   dispatch-preparation actions (identifier-only notification webhooks,
   Connector health probes, and Connector unit/option discovery).
2. **Identity and grants remain core.** Authority belongs to server-verified
   principals and credentials, not caller-written attribution fields.
3. **Skills are governed distribution.** Capability instructions belong in a
   curated, versioned standard format rather than drifting independently in
   every harness.

RelayHall deliberately does **not** aim to be:

- a hosted SaaS;
- an all-purpose “life OS” with every feature in core;
- a Microsoft-gravity enterprise suite;
- a model gateway, agent runtime, workflow engine, reverse proxy, artifact
  store, secret manager, or knowledge base;
- a system that silently reads host workspaces, transcripts, process state, or
  harness configuration.

Those capabilities may be connected as deployment-owned services or plugins
with their own credentials and security boundaries.

## What ships in the core

- Kanban tasks with subtasks, dependencies, priorities, keyed batch updates,
  Assignees, and explicit review gates
- Continuous living Map with Horizontal, Vertical and Organic organizations and
  two-tier live activity glow
- Projects with Charters, Phases, links, and structured resource references
- Durable reports for handover and evidence
- Action Center with Notifications, Timeline, Approvals queue (pastel scope and
  relationship diffs + batch step-up review), My Requests, and Agent Sessions
- Accounts for people and services, and the Connectors and Agents that hold
  the scoped, revocable `rh_` credentials — an Account itself holds none:
  people act through login sessions and a service Account through its
  Connectors
- Interactive Access Map, OIDC SSO, SCIM provisioning, Invitations, and OAuth 2.1
- Knowledge Search Console, multi-source Overview, and interactive Knowledge Graph
- Blueprints, versioned Personalities, and Skills registries
- Brief compilation for external harnesses
- Authenticated REST/OpenAPI, WebSocket feed, signed webhooks, bundled CLI, and
  in-process MCP server (Streamable HTTP and stdio)
- Sessions and Stats as always-on surfaces that render a documented empty
  state: no reporter ships in core, and the board never reads harness state —
  a Connector that declared a telemetry tier and works through the board's
  MCP server appears there from its own tool calls
- PostgreSQL migrations, backup/restore helpers, and a self-contained Compose
  deployment

Optional journals, content pipelines, image generation, external knowledge
brokers, and harness observers belong outside the core.

## Terminology

RelayHall calls the board object a **task** in public prose, and the REST
paths, database schema, and CLI use the same word: `/tasks`, `<task-id>`, and
friends. The capitalised **MCP Tasks extension** is a separate protocol term,
always written in full. See [docs/terminology.md](docs/terminology.md).

## Quick start

### Requirements

- Linux host with Docker Engine
- Docker Compose v2.24 or newer
- OpenSSL
- Git
- 2 GB RAM and one CPU core for a small installation

On Windows, run the install inside WSL2 (or clone with Git configured for LF
line endings). The repository pins LF in `.gitattributes`, so a clone made with
`core.autocrlf=true` still checks `setup.sh` and the entrypoints out as LF.

### Install

```bash
git clone https://github.com/relayhall/relayhall.git
cd relayhall
git checkout "$(git -c versionsort.suffix=- tag --list 'v*' --sort=-v:refname | head -n 1)"
./setup.sh
docker compose config --quiet
docker compose up -d --build --wait
```

`./setup.sh` writes `.env` and generates the database password and the signing
secret. It also asks for a break-glass dashboard password: it is read without
echo, hashed immediately, and only the **hash** is written into `.env` — the
plaintext is passed to the hashing container as an environment variable and is
never persisted by the script.

It also generates the backend's four key sets (credential secrets, telemetry
pseudonyms, knowledge result links, knowledge assertions) into
`relayhall.keys.env`, once: running it again never changes a key that exists.
**Back up `relayhall.keys.env` with the database**, stored apart from the dumps;
a database restored without its keys cannot read its credential secrets. See
[Key sets](DEPLOYMENT.md#key-sets).

It asks for the public address too: the host name, scheme and port people's
browsers use (by default `localhost`, `http` and the frontend port). It writes
`CORS_ORIGIN` from them and, for `https`, `RELAYHALL_PUBLIC_API_URL`, the
address every agent's setup pack names and single sign-on needs. The stack listens on `127.0.0.1`
only: another machine reaches it through a TLS reverse proxy, as
[Domain and TLS](DEPLOYMENT.md#domain-and-tls) shows with a Caddy and an nginx
example.

The sign-in page and About link the source, licence, documentation and issue
tracker in every build; no setting turns them off. A plain
build identifies itself as `<version>+unreleased` with an unknown commit. Pass
the provenance build arguments, as the
[upgrade steps](DEPLOYMENT.md#an-ordinary-upgrade) do, to record the release
and its commit; a source archive without `.git` has no commit to record.

To run a second stack on the same Docker host, give it its own
`COMPOSE_PROJECT_NAME` and ports first:
[Running a second stack](DEPLOYMENT.md#running-a-second-stack-on-one-docker-host).

Then open <http://localhost:8082/dashboard/>. Because the deployment has no
administrator yet, the sign-in screen offers **Create the first administrator**:
choose a handle, a display name and a password. That creates your own
administrator Account, signs you in as it, and records the act in the audit log.
The step is offered only while no administrator exists — once one does, it is
gone, and a second attempt is refused.

A fresh installation contains no tasks, projects, reports, agents, external
integrations, credentials, or legacy access grants. It includes five built-in
Personalities, five starter Skills, the reserved in-process board knowledge
source, and the core access catalogue. The bootstrap and internal automation
actors are infrastructure, not preconfigured user accounts. No access bundle is
assigned to anyone until configured. First administrator creation adds your
Account and its login/audit records.

**That Account is the way in.** The break-glass password stays available for the
day you lock yourself out; using it while an administrator exists is audited and
says so on screen.

> **Open it at `localhost`, or put TLS in front first.** The login session is
> carried by a `Secure` cookie, which a browser stores only from a trustworthy
> origin. `http://localhost:8082` is one. The same deployment reached over
> plain HTTP at a LAN address or hostname is not, and the administrator you
> just created will not be able to sign in there — only the deployment
> password will. The sign-in screen says so on such an origin.
> [Domain and TLS](DEPLOYMENT.md#domain-and-tls) covers putting TLS in front.

Single sign-on is optional and comes later: connect an identity provider when
you want one, as described in [docs/principals.md](docs/principals.md#with-single-sign-on)
(Microsoft Entra ID and other OpenID Connect providers). It needs
`RELAYHALL_PUBLIC_API_URL`, which `./setup.sh` writes only when you answer
`https`: the provider's redirect URI is built from it and from nothing else. A
deployment with no identity provider configured is a complete deployment.
([docs/oauth.md](docs/oauth.md) is the other direction: the board as an OAuth
server for MCP clients.)

### Knowledge search over your own documents (optional)

The board's own knowledge source (Tasks, Reports, Projects) works out of the
box. Search over your own notes and documents, including **Search by Meaning**,
local OCR, and Whisper audio/video transcription, comes from the default
knowledge connector, [**RelayBrain**](https://github.com/relayhall/relaybrain),
a separate component installed beside the stack from its own repository (along
with optional AST code-graph indexing via
[**relaybrain-codemap**](https://github.com/relayhall/relaybrain-codemap)).
Check its host requirements before you plan for it; its installer refuses a
host without them:

- **root** on the host (every `relaybrain install` step runs as root);
- **systemd** (the installer adds the `relaybrain-clockd` service);
- **rootful Docker Engine without userns-remap** — rootless Docker and Docker
  Desktop are refused;
- the clock probe binary and its sha256, from RelayBrain's installer documentation;
- about 1.5 hours of wall time: a clock soak and a lifecycle soak of at least
  20 minutes each (the clock soak takes about 68 minutes with
  systemd-timesyncd defaults), plus the embedding model download.

`./setup.sh --with-default-knowledge` checks this host for all of the above
(read-only; exit 1 names what is missing) and prints the six set-up steps.
[INSTALL-FOR-AGENTS.md](INSTALL-FOR-AGENTS.md) describes the driven installer,
`./install-stack.sh`, for an agent or a script.

The steps call the `relaybrain` command. Install it as root into a root-owned
virtualenv, from the RelayBrain source tree, with its locked dependencies:

```bash
git clone https://github.com/relayhall/relaybrain.git
cd relaybrain
sudo python3 -m venv /opt/relaybrain-venv
sudo /opt/relaybrain-venv/bin/pip install --require-hashes -r requirements-ci.txt
sudo /opt/relaybrain-venv/bin/pip install --no-deps --no-build-isolation .
sudo ln -s /opt/relaybrain-venv/bin/relaybrain /usr/local/bin/relaybrain
relaybrain install --help
```

Keep the virtualenv and the estate directory you choose at `relaybrain install
init` out of `/tmp` and `/var/tmp`: the clock service cannot see them there.

### Verify

```bash
docker compose ps
curl --fail http://localhost:8082/health
curl --fail http://localhost:8082/api/health
```

All three services should report healthy. The browser uses same-origin `/api`
and `/ws` routes through the frontend container; no deployment hostname is
baked into the image.

### Stop or remove

```bash
docker compose down             # keep database data
docker compose down --volumes   # destructive: also remove database data
```

See [docs/getting-started.md](docs/getting-started.md) for the manual setup path
and [DEPLOYMENT.md](DEPLOYMENT.md) before putting RelayHall behind an ingress.

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/architecture.svg">
    <img alt="RelayHall architecture: callers — a browser, the CLI, an external harness or automation — reach the core through an optional deployment-owned ingress; the core is a frontend, a backend and PostgreSQL 16 in one Compose stack with its host ports bound to loopback; plugins and reporter outposts sit beside the core." src="docs/brand/architecture-light.svg" width="960">
  </picture>
</p>

The default Compose stack binds database, backend, and frontend host ports to
`127.0.0.1`. TLS, DNS, SSO proxies, monitoring, secrets, artifact storage, and
plugin runtime mounts remain deployment concerns.

Core mounts only its own configuration and data. A reporter **outpost** — which
is not a plugin, and runs beside someone else's agent runtime rather than inside
this deployment — may observe a harness locally and push bounded telemetry, but
core never receives host-level runtime authority.

## What is in this beta

Integrated, gated, and running in `1.0.0-beta.255`:

- **The board & living Map** — Tasks with Subtasks, dependencies, priorities,
  keyed batch updates, Assignees and an explicit review lifecycle; Projects
  with a Charter, Phases and typed Resources; durable Reports; and one
  continuous, size-truthful Map plane in Horizontal, Vertical and Organic
  organizations with two-tier live activity glow.
- **Action Center & governance** — Notifications, Timeline, Approvals queue
  with pastel scope/relationship diffs and step-up batch review, My Requests,
  Agent Sessions, and the interactive Access Map.
- **Identity and authority** — first-run administrator creation with audited
  break-glass password fallback, Accounts and scoped revocable `rh_`
  credentials, object-level grants, Access profiles, Groups, Warrants, OIDC
  SSO, SCIM provisioning, Invitations, and OAuth 2.1.
- **Knowledge** — governed Knowledge Search Console, multi-source `All sources`
  overview (`KpiGrid` + growth curves), interactive Knowledge Graph with MOC
  hub priority and `Find links`, plus optional RelayBrain + CodeMap integration.
- **Surfaces** — the dashboard, the bundled `relayhall` CLI, REST with OpenAPI,
  an authenticated WebSocket feed, signed webhook delivery, and an MCP server
  over both Streamable HTTP and stdio, generated from a single registry of
  MCP Tools so the two transports cannot drift.
- **Blueprints** — portable, versioned plans with a draft, review and
  published lifecycle: save a Phase as a Blueprint, use one in a single
  form, carry placeholders into the task editor, and instantiate under a
  separate Warrant-bound setup with its own ledger.
- **Registries & preflight** — Skills, versioned Personalities, Service
  registry with Connectors, capability descriptor option history, Connect
  Wizard bootstrap-first setup, and Connector Selectability / Execution Choices
  preflight diagnostics.
- **Reliability** — an idempotency contract for mutating MCP Tools and
  `PATCH /tasks/batch`. Once a call is recorded, an exact retry under the same
  key returns the original result; the same key with a different request is
  always refused; and Agent minting refuses a repeated key rather than
  replaying, because the one-time pack is never stored.
- **Telemetry** — reporter outposts and OTLP/HTTP + OTLP/gRPC ingest into a
  governed raw store with retention, quarantine, Sessions and Stats views, and
  optional outbound OTLP export (off by default).
- **Enterprise Appearance & Plugins** — Relay Dark, Relay Light, and High
  Contrast themes, runtime branding tokens and `#orb-branding`, plus the
  `rh.plugin/1` plugin host (`relayhall-orb:3.1.1`, `usage-limits:1.8.0`).
- **Operations** — a deterministic migration ledger with fresh-install replay
  proofs, backup and restore helpers, a side-effect-free boot check, CycloneDX
  1.6 SBOMs, and the Compose deployment.

### Known limitations

Named here rather than discovered later. Each is scheduled, not abandoned.

- **Availability under load.** A beta deployment is comfortable at a few
  thousand tasks and has been measured there; multi-replica Kubernetes and
  high-concurrency load hardening close across the Release Candidate track.
- **Enforcement switches default OFF.** `connector_selectability_enforced` and
  `execution_choices_enforced` ship disabled by default so operators can audit
  preflight impact before enabling strict enforcement.
- **CodeMap UI & descriptor `v11` pending.** `relaybrain-codemap` `v0.2.0` is
  published separately, while the in-app Repositories surface stays off by
  default until `v11` descriptor wiring and clean-host install drills finish.
- **Messaging gateway not yet shipped.** The core border contract is designed;
  Teams, Slack, and Discord adapters follow on the roadmap.
- **Group administration is mostly central.** Groups, grants and Access
  profiles are administered by the deployment's own authority, and directory
  groups arrive over SCIM with a remote-group catalogue. Group owners carry
  delegated acts on signed-in step-up sessions.
- **Non-escalation is a rule, not yet an arm.** Automatic enforcement on
  grants, groups and Access profiles is post-v1.
- **Signing in as an Account needs HTTPS, or `localhost`.** The login session
  is carried by a `Secure` cookie, so a browser stores it only from a
  trustworthy origin (`http://localhost:8082` or HTTPS). Put TLS in front
  before anyone else uses it, as [Domain and TLS](DEPLOYMENT.md#domain-and-tls)
  describes.
- **No formal external accessibility audit.** The interface is built and gated
  to WCAG 2.2 AA, with automated checks in CI and every screen walked by hand;
  an independent audit is not part of v1.

Every limitation above is tracked; [CHANGELOG.md](CHANGELOG.md) records what each
release changes.

## Using an external harness

Give each client its own narrow credential. The CLI ships in the repository at
`cli/relayhall` (Python 3 — no install step): run it as `./cli/relayhall`, or
put `cli/` on your `PATH` to call it as `relayhall`. Point it at your
deployment with `--api http://<host>:<backend-port>` or the
`RELAYHALL_API_URL` environment variable (default `http://localhost:3001`).

Everyday CLI work runs on a **Connector credential**: an `rh_` credential of a
Connector registered under your own Account. Get one in the dashboard
(**Connect your agent** on My connections), or from the CLI with your
administrator Account from the first-run step:

```bash
relayhall login --account <your handle>       # your Account; password at a terminal prompt
relayhall connectors create --name "My laptop CLI"
export RELAYHALL_TOKEN=<the rh_ credential it shows once>
relayhall whoami
```

`connectors create` makes the same request as the dashboard wizard: it
registers the Connector and issues its first credential in one act, shown once,
with a bootstrap prompt for a fresh agent session. Accounts themselves hold no
credential, so `credential issue` on an Account (or on a service Account made
with `principal create --kind service`) is refused before anything is sent;
give a service Account its Connector with
`relayhall connectors create --name <name> --owner <account-id>`.
`relayhall login --account` keeps a session that `connectors create`,
`access request` and `approval` use; other verbs use the credential.

Plain `relayhall login`, with no `--account`, is the **break-glass** sign-in:
the deployment password from `./setup.sh`, acting as the deployment identity
with scope `root`. Keep it for the day you are locked out; once an
administrator exists its use is audited as break-glass. Every password is typed
at a terminal prompt; the CLI never reads one from the environment. Its token
is cached at `~/.config/relayhall/token.json`, readable by you only (override
the directory with `RELAYHALL_CONFIG_DIR`); `--token` and `RELAYHALL_TOKEN` take
precedence over the cache.

A new connection's one-time pack also carries a short bootstrap prompt for a
fresh session, and `relayhall connection-skill install --harness claude-code`
(or `--harness codex`) records a local pointer to the connection without the
credential; see [Connector onboarding](docs/connector-onboarding.md).

A typical pull loop is:

```bash
relayhall next
relayhall get <task-id>
relayhall brief <task-id>
# Run the chosen external harness.
# Update the task and attach a report containing evidence.
```

`relayhall` is the CLI command.

Capture existing work with
`relayhall blueprint capture --phase <phase-uuid> --name "Reusable work"`. This
saves a draft for independent review. See
[Authoring and using Blueprints](docs/blueprints/README.md).

Compiling a task Brief is a disclosure act gated by `tasks:read` (the former
`tasks:prompt` scope retired into it). `POST /tasks/{id}/brief` produces text;
it does not execute anything. The older `/tasks/{id}/prompt` and
`/tasks/{id}/spawn-prompt` spellings were removed, not aliased.

The current foundation exposes REST/OpenAPI, compare-and-set claim/lease routes,
the bundled CLI, and an authenticated MCP surface served **in-process** —
Streamable HTTP at `/mcp` plus a stdio entry, both generated from one tool
registry, so the two transports cannot drift. Its toolset covers Tasks, claim
and lease, Briefs, Reports, Projects, Phases, the agent plane, and read-only
introspection of the capability and identity planes; personality and principal
*mutation* was deliberately removed from it. The cursor event feed and signed
webhook delivery have shipped — over REST and the delivery worker — and the
feed and webhook CRUD are precisely what is deliberately left off MCP. See
[MCP server](docs/mcp.md).

## Plugins and reporters

Plugins are separate services registered through `relayhall.plugins.json` and
installed **into the board deployment**: own container, manifest, proxy route.
They own their private mounts, credentials, media policy, and lifecycle.
Official plugins include [`relayhall-orb`](https://github.com/relayhall/relayhall-orb)
(`v3.1.1`) and [`usage-limits`](https://github.com/relayhall/usage-limits) (`v1.8.0`).

Outposts are the other half, and they are not plugins. An outpost is a reporter
that runs **beside someone else's agent runtime** and pushes session/activity
frames into RelayHall instead of granting core read access to runtime state.
Different trust model, different install story — the distinction is the trust
boundary.

- [Plugin development](docs/plugin-development.md)
- [Observability boundary](docs/observability.md)
- [Deployment seams](docs/seams.md)

## Operations

```bash
./database/backup.sh
./database/restore.sh ./backups/relayhall_YYYYMMDD_HHMMSS.sql.gz
```

Backups are written outside the database volume. They do not contain the key
sets: keep a copy of `relayhall.keys.env` with them, stored apart from the
dumps. Test restore procedures on a disposable deployment before relying on
them for production recovery.

## Development and CI

Identical workflows under `.gitea/workflows/` and `.github/workflows/` keep the
private working repository and public promotion target on the same gates.

CI runs in **two tiers**. `ci.yml` — the **fast tier** — runs on every push and
every pull request: the repository and deployment contract, type checking, the
mocked backend suite, the frontend build and unit tests, the accessibility smoke
set, and the CLI tests. `ci-full.yml` — the **full tier** — runs on demand and
carries every gate that needs a real PostgreSQL, every mutation drill and every
red-proof control. A shape gate requires each gate step to appear exactly once
across the two workflows, so a gate cannot be dropped, and cannot be quietly
duplicated into both tiers either. [docs/ci.md](docs/ci.md) lists every job,
the local command that reproduces it, and how to ask for a full run.

The main compile and test checks, as run locally:

```bash
(cd backend && npm ci && npx tsc --noEmit && npx jest --silent)
(cd frontend && npm ci && npx tsc --noEmit && npx vite build && npm run test:unit)
(cd cli && python3 -m pytest -q)
bash -n setup.sh database/backup.sh database/restore.sh backend/entrypoint.sh
docker compose config --quiet
```

A direct backend boot check runs in boot-check mode
(`RELAYHALL_BOOT_CHECK=1`): the server constructs its routes, binds the port,
reports, and exits on its own — exit `0` is a pass, anything else is a
failure. In this mode the database pool is pinned to an unreachable endpoint
at construction, no background job starts, and no webhook is dispatched, so
the check is side-effect free even if the environment carries live database
credentials. Never run the boot check without `RELAYHALL_BOOT_CHECK=1`.

```bash
(cd backend && RELAYHALL_BOOT_CHECK=1 JWT_SECRET="$(openssl rand -hex 64)" PORT=3999 ./node_modules/.bin/tsx src/server.ts)
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Documentation index](docs/README.md)
- [Getting started](docs/getting-started.md)
- [Deployment guide](DEPLOYMENT.md)
- [Architecture overview](docs/PROJECT-OVERVIEW.md)
- [API usage](docs/api.md)
- [Task orchestration and review](docs/task-orchestration.md)
- [Personalities](docs/personalities.md)
- [Principals](docs/principals.md)
- [MCP server](docs/mcp.md)
- [Harness support tiers](docs/harness-support.md)
- [Mount points](docs/mount-points.md)
- [Database operations](database/README.md)
- [Publication and repository model](docs/publishing.md)

## Security notes

- Never commit `.env`, `relayhall.keys.env`, credentials, private overlays,
  database dumps, or runtime data.
- Give each Connector and each Agent its own credential, and grant only the
  scopes it needs.
- Keep host bindings on loopback unless an intentional ingress protects them.
- Treat board text, reports, plugin output, and imported skills as untrusted
  content when placing them in an LLM context.
- Review plugin images and mounts before enabling them.

Security defects should be reported privately according to
[SECURITY.md](SECURITY.md), rather than opened with exploit details.

## Contributing

Issues and pull requests are welcome; start with
[CONTRIBUTING.md](CONTRIBUTING.md), which covers the gate chain a change has to
pass and the vocabulary the documentation is held to.

## License

[MIT](LICENSE)
