# Harness support tiers

RelayHall is not harness-agnostic in the sense of parity. It is harness-agnostic
in the sense that every client speaks the same authenticated MCP surface, and
what a client can then do depends on what that client is: whether it has a
shell, whether anything wakes it, whether a human is sitting in front of it.

That difference is published as three tiers rather than implied away.

## The ratified definitions

Quoted verbatim from the governing strategy, so this page cannot soften them:

> **Tier A** full loop (Claude Code, Codex CLI, Gemini CLI: bootstrap,
> claim/lease, report, runner-wakeable); **Tier B** interactive board clients
> (ChatGPT developer mode, Antigravity: real MCP read/write behind OAuth,
> human-driven, no shell or scheduler); **Tier C** webhook automations (n8n and
> kin — ironically the most solid trigger mechanism in the whole design).

## The matrix

| | Tier A — full loop | Tier B — interactive board clients | Tier C — webhook automations |
|---|---|---|---|
| Named clients | Claude Code, Codex CLI, Gemini CLI | ChatGPT developer mode, Antigravity | n8n and kin |
| How it authenticates | a principal credential in a Bearer header | OAuth 2.1 | a principal credential in a Bearer header |
| Bootstrap | yes — `relayhall_brief_compile` with `session: true` | yes — the same call, once the token is in hand | yes |
| Claim and Lease | yes | yes, human-driven | yes |
| Return a Report | yes | yes | yes |
| Woken by the board | yes — work delivery to a registered Connector | no — a human drives it | yes — work delivery to a registered Connector |
| Shell of its own | yes | no | the automation's own runtime |
| **Available today** | **yes — board surfaces & packs ship; local connector/ring supports Claude Code, Codex CLI, and Hermes CLI across Windows, macOS, and Linux** | **yes — the OAuth 2.1 authorization server is released: authorization_code + urn:ietf:params:oauth:grant-type:token-exchange grant, S256 PKCE required, client identity by Client ID Metadata Document** | **yes — signed webhook/poll delivery + contract + Python reference example** |

## What makes each row true

**Tier A.** All four board-side capabilities ship today:
`relayhall_brief_compile` with `session: true` bootstraps and is refused-until-called
for everything that changes state; `relayhall_task_claim` (`POST /tasks/:id/claim`)
carries the claim half (while `POST /tasks/orchestration/:id/claim` lease verbs remain scoped to `hermes` and `openclaw`); `relayhall_report_create` and
`POST /tasks/:id/finish` carry the return half; and "runner-wakeable" is
per-assignee work delivery, dispatched from the assignee's own registry entry
in `webhook` or `poll` mode (plus the wake socket for connected harnesses).
In this version, the bundled local `relayhall connector` installer, token custody,
service registration, and ring launcher support **Claude Code, Codex CLI, and
Hermes CLI across Windows, macOS (`darwin-arm64`, `darwin-x64`), and Linux
(`linux-x64`, `linux-arm64`)** (and interactive notifications/telemetry for VS
Code and Antigravity). Gemini CLI has no local installer or ring daemon and
connects via manual settings or an external runner built against
[workflow-runner-contract.md](workflow-runner-contract.md).
Core ships a worked stdlib reference runner in
[`examples/semaphore-runner/`](../examples/semaphore-runner/README.md), while
production satellite runners live in their own repositories.

The bootstrap pack for each of the three named clients ships in this repository:
[CLAUDE.md](../CLAUDE.md), [AGENTS.md](../AGENTS.md) and
[GEMINI.md](../GEMINI.md). Claude Code additionally gets `.claude/settings.json`
with a session hook, because it is the one of the three that runs a command at a
defined point in the session lifecycle.

What is **not** claimed: RelayHall does not run third-party harnesses in its own
CI. What is verified here is the board's half — the tools, the refusal, the
delivery — plus the exact configuration each client needs, which is asserted
against the board's own renderer so a pack cannot drift from the product.

**Tier B is available.** These clients cannot carry a static bearer
credential, so they need an OAuth 2.1 authorization server — and RelayHall now
releases one. The MCP endpoint advertises RFC 9728 protected-resource metadata
in its `WWW-Authenticate` challenge, which is the discovery step a Tier-B
client begins with; the release that added that advertisement is the release
that flipped this row, exactly as the previous version of this page promised.

The flow is the OAuth 2.1 floor and nothing beyond it: the authorization-code
grant with **PKCE S256 required**, an exact-string redirect-URI match, one-time
authorization codes, and no client secrets — a client identifies itself with a
**Client ID Metadata Document**, an https URL it controls that serves its own
metadata. There is no Dynamic Client Registration endpoint and there is no
refresh-token grant in this release: a human is present by definition in this
tier, and re-authorizing is a click.

What a Tier-B client receives is an ordinary RelayHall reference credential:
the access token is looked up on the board on **every single call**, so
revoking it refuses the very next one, and it is pinned to the MCP transport,
so it is refused on every REST route. Its authority is intersected with the
authority of the person who consented, on every call — a token can never
outrank, or outlive, the human behind it.

See [oauth.md](oauth.md) for the endpoints, the client metadata document shape
and the outbound-fetch policy.

**Tier C.** A webhook or poll workflow runner (Semaphore, Ansible, Temporal,
n8n, Windmill, or custom automation) registers as a Connector like any other
Assignee. Deliveries are ID-only and signed (HMAC-SHA256 over the exact
transmitted bytes), at-least-once and in cursor order; the receiver treats the
cursor as its idempotency key and reconciles a dropped delivery by pulling the
feed from that cursor (`GET /events?cursor=...`). The doorbell is a hint; the
feed is the truth. RelayHall does not bundle or execute third-party workflow
engines directly — operators run their own adapter against
[workflow-runner-contract.md](workflow-runner-contract.md) (worked example:
[`examples/semaphore-runner/`](../examples/semaphore-runner/README.md)). See
[services.md](services.md) for registration and [mcp.md](mcp.md) for the tool
surface.

## One connector per harness

The tiers say what a client can do. How a client is connected is separate: the
Connect your agent wizard has a template for each of Claude Code, Codex,
VS Code and Antigravity, and each makes one connector with one `any`-pinned
token, registered and published with its telemetry tier and product. Antigravity
has a template so that a connection made for it is registered and labelled as
Antigravity; it stays a **Tier B** client (human-driven, no shell or scheduler
of its own), whichever way it reaches the board. It has two:

| Antigravity path | How | Token held by |
| --- | --- | --- |
| OAuth (above) | its remote MCP sign-in | Antigravity (an MCP-pinned OAuth token) |
| The local connector (Windows) | `relayhall connector install --harness antigravity` writes one stdio server entry, `relayhall`, into `~/.gemini/config/mcp_config.json` (the file Antigravity reads its MCP servers from), and `relayhall connection-skill install --harness antigravity` writes the connection skill into `~/.gemini/antigravity/skills` | the connector's OS custody; Antigravity holds none |

Antigravity starting a local stdio MCP server from that file has been seen on a
working install; Gemini CLI and unsupported OSes stay unverified.
The token, the scopes, the descriptor and the install line are
described in [connector-onboarding.md](connector-onboarding.md#one-connector-per-harness),
and the local `relayhall connector` (token custody, the client's stdio MCP
entry, the background service/sign-in registration, and the usage-quota /
session collector for Claude Code, Codex, Antigravity, and Hermes, which runs
a harness binary only after it passes publisher trust) in
[connector-onboarding.md](connector-onboarding.md#the-local-connector).

## Where to run each setup step

The last step of Connect your agent labels every block with where it runs, in
what, and what it changes, and its first line names the path it took and why.
Which blocks you get depends on the client and the computer:

| Client and computer | Path | You do | The agent or the installer does |
| --- | --- | --- | --- |
| Claude Code, Codex, VS Code, Antigravity, or Hermes on Windows, macOS, or Linux, when the board serves a signed client for that platform and **Confirm each new device** is on | Agent-first (pairing) | Paste the setup prompt into the agent's chat on that computer. When the page shows **Confirm this device**, check that its three words match the ones the installer printed, then click **Approve** | Downloads and checks the client, stops and asks if that computer already has a connector for this harness and board, installs the connector (OS custody: Windows protected storage, macOS Keychain, or Linux Secret Service / `$XDG_DATA_HOME/relayhall/connector` fail-closed `0600` file; MCP entry; background service: `schtasks`, `launchd`, or `systemd --user` under `~/.config/systemd/user/`; telemetry), then runs `relayhall connector check` |
| The same harnesses on Windows, macOS, or Linux, otherwise | Manual: the installer, in a terminal | Run the install line in a terminal on that computer, not in the agent's chat. Paste the token, shown once, only at the installer's hidden prompt. Then paste the bootstrap prompt into the agent's chat | The same install; the token passes through your clipboard once |
| Gemini CLI, or any other MCP client (the Generic MCP client template) | Manual: the client's settings | Put the token in the client's settings or environment with the block for that client, then paste the bootstrap prompt into the agent's chat | Nothing is installed: there is no installer for it |
| A script, a CI job or a server (the API script template) | Manual: your CI or server secret store | Store the token as a secret for the job, never in a repository | Nothing is installed; the connection is pinned to the REST API, so the MCP bootstrap prompt does not apply |

Agent-first pairing is offered across `windows-x64`, `darwin-arm64`, `darwin-x64`,
`linux-x64`, and `linux-arm64` whenever the board serves a signed client for that
platform (unsupported platforms still exit 3 cleanly). To add a computer to a
harness connection you already have, use My
connections > *connection* > **Pair a computer**, or
`relayhall connectors pair` in your own terminal. Tier B clients that sign in
with OAuth (above) get their token from that sign-in and need none of these
steps. Details:
[Agent-first setup (pairing)](connector-onboarding.md#agent-first-setup-pairing).

## Being woken: the connector's ring

For Claude Code, Codex CLI, and Hermes CLI the local connector is also what wakes the
harness. With its ring enabled it holds the board's wake socket, catches up
on every reconnect and every five minutes, and decides locally what to do with
each wake: an `implement` wake (and a `verify` wake when the connector is the
Task's service Verifier) becomes an unattended run under a freshly minted,
task-bounded Agent that is revoked when the run ends; a `stuck` wake only
notifies. Each run's model, token counts, estimated cost (Claude Code only) and
run time reach the board as telemetry posted by that Agent, read from the
harness's own JSON output (numbers and ids only). Details in
[connector-onboarding.md](connector-onboarding.md#the-ring-wake-catch-up-and-runs).

| Harness | Unattended run | Isolation of the run's MCP configuration | Notify a person | Live-session injection |
|---|---|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose` | `--strict-mcp-config --mcp-config <run file>` (checked against the real CLI: without the flag the user's own entries start too) | Windows toast / macOS Notification Center / Linux `notify-send` + the board's Action Center | not supported |
| Codex CLI | `codex exec --json` | `--ignore-user-config` plus one `-c mcp_servers.relayhall=...` entry; a build that does not document the flag is refused (`HARNESS_CONFIG_NOT_ISOLATED`). A `-c` override alone is merged with the user's own entries, so it is not used alone | Windows toast / macOS Notification Center / Linux `notify-send` | not supported |
| Hermes CLI | `hermes chat -q <prompt> --source tool-task-<taskId>` | Private per-run `HERMES_HOME` directory holding only the run's stdio `relayhall` `config.yaml` (plus closed stdin and scrubbed env) | Windows toast / macOS Notification Center / Linux `notify-send` | not supported |
| VS Code, Antigravity | none (no supported way to start one) | — | Windows toast / macOS Notification Center / Linux `notify-send` | — |

The Codex desktop app itself is never driven. No harness documents a way for an
outside process to add a turn to an open interactive session, so a person who
works interactively is notified instead.

## Telemetry reporting: ChatGPT desktop and web

ChatGPT desktop and web cannot report telemetry (model, tokens, effort, cost,
or session lifecycle) to RelayHall. What would be needed:

1. An OpenTelemetry (or equivalent structured usage) export surface from the ChatGPT client pointing at a local RelayHall Connector relay or board ingress.
2. A client-exposed local transcript, hook, or API carrying per-turn model, token, and session identifiers without scraping private UI state.
3. Explicit per-session attribution (a RelayHall Connector credential or OAuth session correlation) linking exported telemetry to the signed-in Principal.

## The rule under all three rows

Authority travels in the pull, never in the push. The board announces with an
identifier and nothing else; substance flows when the satellite authenticates
and asks with its own credential. A tier says how a client is reached and what
it can do once it arrives — never how much authority it holds. That is settled
by its grants, evaluated centrally, identically for all three tiers.
