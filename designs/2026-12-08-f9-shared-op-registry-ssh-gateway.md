# F9 Design: MCP-Backed CLI & Restricted SSH Gateway over Shared Operation Registry

**Status:** Draft for Owner Sign-Off (`0` runtime code changes in this commit)  
**Scope / Tracking:** `2bc7b303` / `4828b797` (`F9`), owner `E110` planning  
**Baseline:** `origin/main` (`86ab6321`)

---

## 1. Problem Statement & Current Code Bindings

RelayHall currently maintains two largely separate command surfaces over the same board REST endpoints, plus no restricted SSH transport for non-HTTP remote automation:

| Surface / File | Current Binding | Observed Gap / Drift Risk |
|---|---|---|
| MCP Registry (`175` tools) | `backend/src/mcp/registry.ts` (`MCP_TOOLS`, `ToolPlane` `'bootstrap' \| 'introspection' \| 'work'`), `backend/src/mcp/toolHumanMetadata.ts` | Single in-process schema + description table pinned by `MODEL_FACING_TEXT_DIGEST` in `backend/src/__tests__/c4McpPostureGate.test.ts`; no exported manifest for external generators or CLI dispatch |
| MCP Transports & Stamping | `backend/src/mcp/httpRoute.ts` (`/api/mcp`), `backend/src/mcp/stdio.ts` (`main`, `claimStdoutForTransport`), `backend/src/mcp/inProcess.ts` (`dispatchInProcess`), `backend/src/mcp/rest.ts` (`callBoard` / `board`) | Both Streamable HTTP and stdio compile `buildMcpServer` (`backend/src/mcp/server.ts`) and stamp transport `mcp` after transport termination; `stdio` requires local host execution (`RELAYHALL_TOKEN=rh_... node dist/mcp/stdio.js`) |
| Gateway OBO / Control Bridges | `backend/src/mcp/server.ts:87-126` (`GATEWAY_OBO_MCP_TOOLS` `29` tools, `GATEWAY_CONTROL_MCP_TOOLS` `6` tools), `backend/src/mcp/gatewayExecute.ts:12-43` (`executeGatewayMcpTool`) | Strict allowlisted execution already exists for Messaging Gateway (`rhob_` OBO), proving allowlist-gated `dispatchMcpToolCall` works in-process |
| Python CLI (`15,183` lines) | `cli/relayhall` (`api` at `:446`, `api_raw` at `:5061`, `argparse` subparsers + `cmd_*` handlers) | Hand-wires REST paths, query params, bodies, and `Idempotency-Key` headers separately from `MCP_TOOLS`; stamps transport `api` and relies on `cli/test_contract_parity.py` to catch drift |
| Restricted SSH Access | *(none)* | Remote operators/harnesses without direct HTTPS `/api/mcp` reachability fall back to interactive SSH shells instead of a zero-shell, forced-command gateway |

---

## 2. Architecture & Design Specification

### 2.1 Pillar 1 — Shared Operation Registry Manifest (`backend/src/mcp/contract/`)

Introduce a declarative, deterministic operation manifest generated from `MCP_TOOLS` (`backend/src/mcp/registry.ts`) and REST route metadata without changing model-facing tool prose unless explicitly reviewed:

1. **Non-Breaking Extraction:** Keep `MCP_TOOLS[].description` and `MCP_TOOLS[].inputSchema` verbatim so `MODEL_FACING_TEXT_DIGEST` (`c4McpPostureGate.test.ts`) and `MCP_PROTOCOL_REVISION` (`backend/src/mcp/contract/protocolRevision.ts`) do not churn implicitly.
2. **Operation Metadata Record (`OperationSpec`):** Per operation:
   - `operationId` / `mcpTool` (e.g. `relayhall_task_list`), `plane` (`bootstrap | introspection | work`), `readOnly`, `scope`, `idempotencyRequired` (`boolean`), `restMethod`, `restPathTemplate`, `cliCommand` (optional alias), and `sshPolicy` (`allowed: boolean`, `mode: 'stdio' | 'op' | 'both'`).
3. **Contract Parity Pin:** Commit a generated JSON manifest under `backend/src/mcp/contract/` (alongside `protocolRevision.ts`) and assert exact equality in CI (both Jest and `cli/test_contract_parity.py`) so adding or renaming a tool cannot silently diverge across REST, MCP, CLI, and SSH.

### 2.2 Pillar 2 — MCP-Backed CLI Dispatcher (`cli/relayhall`)

Evolve `cli/relayhall` so standard coordination verbs execute against `/api/mcp` (JSON-RPC `tools/call`) or the restricted SSH bridge using the shared operation manifest, while preserving admin-only REST verbs outside MCP (`AUTHZ §9.3`):

1. **Plane Split Respected (`registry.ts:14-39`):**
   - Coordination/board verbs (`MCP_TOOLS`, `175` tools) route through an `_mcp_call(tool_name, args, idempotency_key=...)` JSON-RPC helper targeting `/api/mcp` (or `ssh` / local `stdio` transport when `--transport mcp-stdio|ssh` is selected).
   - Identity, personality, grant, and webhook administration (`relayhall principal create/update`, `personality`, `warrant`, `doctor`, service administration) remain REST-only over `api()`/`:446`, because `AUTHZ §9.3` intentionally excludes privilege-escalation mutations from the `mcp` plane.
2. **CLI UX & Safety Parity:**
   - Auto-handle `mcp` bootstrap continuity (`relayhall brief` / `session-brief`), extract unwrapped JSON payloads from `structuredContent` / untrusted-data fences cleanly for `--json` and tabular formatters, preserve `Idempotency-Key` behavior, and retain interactive `TASK_SHEPHERDED` recovery (`cli/relayhall:498-530`) where supported.
   - Surface honest provenance differences: CLI calls over `/api/mcp` or `stdio`/`ssh` carry transport `mcp` (subject to fail-closed `bootstrapGate` and `McpSessionTelemetry` / `McpActionLog`), while admin REST calls carry `api`.
3. **Incremental Migration:** Migrate noun groups behind unit parity tests in `cli/test_contract_parity.py` and `cli/test_relayhall_mcp.py`, removing duplicate hand-built request mappers only as each noun family passes contract parity.

### 2.3 Pillar 3 — Restricted SSH Gateway (`ForceCommand`, Zero Shell)

Provide a dedicated forced-command SSH entrypoint (e.g. `backend/src/mcp/sshGateway.ts` compiled to `dist/mcp/sshGateway.js`, invoked by `sshd` `ForceCommand`) so SSH access grants only allowlisted MCP/operation dispatch and **never** a login shell or arbitrary command execution:

1. **`sshd` Key & Session Lockdown:**
   - Bind SSH keys via `AuthorizedKeysCommand` (or `authorized_keys` options): `restrict,command="/usr/local/bin/relayhall-ssh-gateway"` (disabling PTY, port/agent/X11 forwarding, and arbitrary commands).
   - Map each authorized key fingerprint 1:1 to a registered RelayHall Connector / Principal identity (plus per-key allowlisted transport mode and scope ceiling). Never share a privileged OS shell user.
2. **Closed-Set `SSH_ORIGINAL_COMMAND` Parser:**
   - Accept **only** two strict command forms (reject everything else with exit `64`/`77` before importing heavy backend modules):
     - `mcp-stdio`: spawns or binds `mcp/stdio.ts` (`claimStdoutForTransport()` at `stdio.ts:41` guarantees pure JSON-RPC frames on stdout and diagnostics on stderr) using the key-bound credential (`rh_...`).
     - `op <operationName>` with JSON arguments read strictly from `stdin` (bounded by `jsonBodyOptions` size limits — never interpolated through `/bin/sh` or command-line flags). Checks `sshPolicy.allowed === true` in the shared operation registry, runs `bootstrapGate` + `sharedAuthorizationMiddleware` in-process, and prints the structured response.
3. **Audit & Fail-Closed Boundaries:**
   - Every SSH gateway invocation logs SSH key fingerprint + principal + correlation id (`errorId`) into `McpActionLog` / security audit logs; secrets and caught exceptions are never echoed (`logCaughtFailure`).
   - Unknown operations, shell metacharacters in `SSH_ORIGINAL_COMMAND`, oversized stdin payloads, or disabled/revoked principals fail closed prior to database or route dispatch.

---

## 3. Verification & Test Plan

- **Shared Registry Contract Tests (Jest + pytest):**
  - Assert `backend/src/mcp/contract/` manifest matches `MCP_TOOLS` 1:1 and `c4McpPostureGate.test.ts` `MODEL_FACING_TEXT_DIGEST` passes unchanged.
  - Extend `cli/test_contract_parity.py` and `cli/test_relayhall_mcp.py` proving migrated CLI commands emit identical payloads/errors across REST and `/api/mcp` transports.
- **SSH Gateway Security & Stdout Purity Tests:**
  - Extend `backend/src/__tests__/mcpStdioStdoutPurity.test.ts` and add `sshGatewaySecurity.test.ts`: shell injection strings in `SSH_ORIGINAL_COMMAND` (`;`, `|`, `$()`, `--`, PTY requests), non-allowlisted operations, revoked SSH keys, and oversized JSON stdin payloads all fail closed without executing shell code or leaking stdout diagnostics.
- **Static Gates:** `python3 scripts/check-doc-terminology.py`, `python3 scripts/check-public-allowlist.py`.

---

## 4. Open Questions for Owner Sign-Off (`E110`)

1. **CLI Default Transport:** Should `cli/relayhall` keep REST (`/api/...`) as the default for human/scripted workflows and opt into MCP via `--transport mcp` (or config) during rollout, or switch all `MCP_TOOLS`-backed verbs onto `/api/mcp` by default once parity passes?
2. **Bootstrap Requirement for CLI `op` Mode:** Since `/api/mcp` enforces fail-closed `bootstrapGate` (`server.ts:31-36`, requiring `relayhall_brief_compile({"session": true})` first), should CLI `--transport mcp` / SSH `op <operation>` require an active bootstrap record for that principal or auto-attach session brief initialization when explicitly invoked by a Connector?
3. **SSH Key Mapping Source of Truth:** Should SSH public keys and key-fingerprint-to-Principal bindings live in a new Connector credential table/column on RelayHall (Core migration) or in a deployment-managed `AuthorizedKeysCommand` map exported from Connector registration?
