// onboardingPack.ts — one-time onboarding packs (RH-P3.AZ-S5, card
// bb4a5f79; AUTHZ design 4d961e37 §7.4, AZ-13, review m11; strategy §2.10).
//
// A pack is RENDERED ONCE into the response that mints its credential and
// is NEVER stored server-side: board endpoint, the credential (secretOnce),
// per-harness MCP config snippets (Claude Code / Codex / generic JSON),
// the §2.10 bootstrap line, CLI env setup, a granted-authority summary and
// the self-preview link. AGENT packs additionally carry the COMPILED
// BRIEF for the bound task; CONNECTOR packs ride the credential-issuance /
// registration response (§7.4: "collect" is an Agent-flow term only).
//
// The board endpoint comes from RELAYHALL_PUBLIC_API_URL when the
// deployment declares one, else from the request's own origin — the pack
// must name the endpoint its credential actually authenticates against.
//
// Card 94e8bb0b items 1-3: the pack also carries ONE short bootstrap prompt
// and a few lines of secure configuration guidance. Both are composed from
// the MCP endpoint alone — the composer is never handed the credential — so
// no arm of this file can put a token into text a person pastes into a chat.
import type { Request } from 'express';
import { stripTrailingSlashes } from './pathNormalization';
import type { ProfileRule } from '../services/AccessProfileService';

/**
 * The registry Skill a fresh session is sent to. Its reviewed source is
 * `skills/relayhall-connector-bootstrap/SKILL.md`; publication is the normal
 * Skill lifecycle (docs/connector-onboarding.md), never this file.
 */
export const CONNECTOR_BOOTSTRAP_SKILL = 'relayhall-connector-bootstrap';

/** The MCP server name every configuration block in the pack registers. */
export const MCP_SERVER_ALIAS = 'relayhall';

/** The environment variable the Codex block and the CLI lines name. */
export const TOKEN_ENV_VAR = 'RELAYHALL_TOKEN';

/**
 * What a new connector may read (owner ruling E475 (3)): the board, through
 * MCP, and the connector's own folders, nothing else. The sentence itself says
 * which folders those are, so a harness opened inside some other folder cannot
 * count that folder as its own before the Skill loads. One sentence, said in the
 * bootstrap prompt AND, verbatim, in the registry Skill's ground rules
 * (`skills/relayhall-connector-bootstrap/SKILL.md`), so the two cannot drift.
 */
export const CONNECTOR_READ_BOUNDARY = "Read only the board, through this MCP server, and this connector's own folders (its MCP entry, its local connection skill and its state folder); never the owner's private working set, other sessions' scratchpads or other hosts.";

/**
 * Card 008d6ef1 slice C (Verifier V-196 K2): the pairing prompt never tells the
 * agent to approve its own device. The person approves it on the RelayHall page,
 * after checking the three words the installer prints.
 */
export const PAIRING_PERSON_APPROVES =
  'The installer then prints three words and waits for approval. Show me the three words. I approve this device myself on the RelayHall page; never approve it yourself.';

/**
 * The copyable bootstrap prompt. It names the configured MCP origin, what the
 * session may read, and the steps, and nothing else: the signature takes no
 * credential, so the prompt is identical before and after a token is minted
 * and is safe to re-show. The read boundary comes second, before any step that
 * reads.
 */
export function composeBootstrapPrompt(mcpEndpoint: string): string {
  return [
    `Connect to the RelayHall MCP server "${MCP_SERVER_ALIAS}" at ${mcpEndpoint} with the credential from your secure store; never paste the credential into this chat.`,
    CONNECTOR_READ_BOUNDARY,
    'Call relayhall_brief_compile with {"session": true} to get your session brief.',
    `Find the published Skill ${CONNECTOR_BOOTSTRAP_SKILL} with relayhall_skill_list, load it with relayhall_skill_get (fullContent: true) and run the onboarding it describes, using only what this harness supports.`,
    'Finish with a readiness matrix: measured results with real ids, then the remaining gaps. Do not arm or claim unrelated work.',
  ].join('\n');
}

/** Secure configuration guidance shown beside the prompt; credential-free by the same construction. */
export function composeConfigurationGuidance(mcpEndpoint: string): string[] {
  return [
    `Register the MCP server as "${MCP_SERVER_ALIAS}" at ${mcpEndpoint} using the block for your client.`,
    `Keep the credential in your client's secret store or the ${TOKEN_ENV_VAR} environment variable. Never put it in a prompt, a Skill, a Report or a repository; Claude Code reads \${${TOKEN_ENV_VAR}} inside .mcp.json headers.`,
    'Then paste the bootstrap prompt into a fresh session. It carries no credential, so it is safe to keep and to re-run.',
    'For a local pointer to this connection, run relayhall connection-skill install --harness claude-code (or --harness codex). It records the origin, the Skill version and digest, and where the credential is kept, never the credential.',
  ];
}

export interface PackCredential {
  credentialId: string;
  keyId: string;
  /** The full token — shown exactly once, never stored server-side. */
  secretOnce: string;
  expiresAt: string | null;
  transport: string;
}

export interface OnboardingPack {
  boardEndpoint: string;
  /** Strategy §2.10: the only instruction a harness keeps locally. */
  bootstrapLine: string;
  /** Card 94e8bb0b: the one copyable prompt for a fresh session. Never carries a credential. */
  bootstrapPrompt: string;
  /** Card 94e8bb0b: secure configuration guidance, one sentence per line. */
  configurationGuidance: string[];
  credential: PackCredential;
  /** Per-harness MCP config for the board's own `/mcp` endpoint (§7.4). */
  mcpConfig: {
    claudeCode: Record<string, unknown>;
    codex: string;
    generic: Record<string, unknown>;
  };
  cliEnv: string[];
  authoritySummary: {
    scopes: string[];
    rules: ProfileRule[];
    boundTaskId?: string | null;
  };
  previewPath: string;
  /** Agent packs only: the compiled Brief for the bound task. */
  brief?: string;
  briefUnavailableReason?: string;
}

export function boardEndpointFor(req: Request): string {
  const declared = process.env.RELAYHALL_PUBLIC_API_URL;
  if (declared) return stripTrailingSlashes(declared);
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0] || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0] || req.get('host') || 'localhost';
  return `${proto}://${host}/api`;
}

export function composeOnboardingPack(input: {
  endpoint: string;
  credential: PackCredential;
  scopes: string[];
  rules: ProfileRule[];
  boundTaskId?: string | null;
  brief?: string | null;
  briefUnavailableReason?: string | null;
}): OnboardingPack {
  const { endpoint, credential } = input;
  // The CLI still uses RELAYHALL_API_URL/RELAYHALL_TOKEN (cliEnv below); the
  // MCP snippets carry the credential in the Authorization header instead,
  // because the surface is now the board's own HTTP endpoint.
  const mcpEndpoint = `${endpoint}/mcp`;
  return {
    boardEndpoint: endpoint,
    bootstrapLine: `You have a RelayHall board at ${endpoint}. Authenticate with your credential and fetch everything else from it.`,
    bootstrapPrompt: composeBootstrapPrompt(mcpEndpoint),
    configurationGuidance: composeConfigurationGuidance(mcpEndpoint),
    credential,
    // RH-P3.C4: the MCP surface is IN-PROCESS now (owner decision D1). The
    // packs name the board's own `/mcp` Streamable HTTP endpoint — no local
    // checkout, no second process, no Python — and the out-of-process adapter
    // they used to name is retired with this candidate.
    mcpConfig: {
      // Claude Code `.mcp.json` server entry (strategy §2.10 pack shape).
      claudeCode: {
        mcpServers: {
          relayhall: {
            type: 'http',
            url: mcpEndpoint,
            headers: { Authorization: `Bearer ${credential.secretOnce}` },
          },
        },
      },
      // Codex config.toml snippet.
      codex: [
        '[mcp_servers.relayhall]',
        `url = "${mcpEndpoint}"`,
        'bearer_token_env_var = "RELAYHALL_TOKEN"',
      ].join('\n'),
      generic: {
        transport: 'streamable-http',
        url: mcpEndpoint,
        headers: { Authorization: `Bearer ${credential.secretOnce}` },
      },
    },
    cliEnv: [
      `export RELAYHALL_API_URL=${endpoint}`,
      `export RELAYHALL_TOKEN=${credential.secretOnce}`,
    ],
    authoritySummary: {
      scopes: input.scopes,
      rules: input.rules,
      ...(input.boundTaskId !== undefined ? { boundTaskId: input.boundTaskId } : {}),
    },
    previewPath: '/principals/me/effective-access',
    ...(input.brief ? { brief: input.brief } : {}),
    ...(input.briefUnavailableReason ? { briefUnavailableReason: input.briefUnavailableReason } : {}),
  };
}

export type PairingComputerOs = 'windows' | 'macos' | 'linux';
export type ClientBundlePlatform = 'windows-x64' | 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64';

export interface ComposePairingBootstrapPromptInput {
  origin: string;
  harness: 'claude-code' | 'codex' | 'vscode' | 'antigravity';
  harnessLabel: string;
  platform: ClientBundlePlatform;
  archiveFilename: string;
  archiveSha256: string;
  sourceDigest: string;
  instanceKeyFingerprint: string;
  pairingCode: string;
  connectorName?: string;
  trustRoot?: 'publisher' | 'instance';
}

export interface BrowserDownloadGuideSection {
  title: string;
  summary: string;
  steps: string[];
  noWarningStatement: string;
}

export const NO_WARNING_DOES_NOT_MEAN_SAFE = 'No warning does not mean safe.';

export function composeBrowserDownloadGuide(input: {
  origin: string;
  platform: ClientBundlePlatform;
  archiveFilename: string;
  archiveSha256: string;
}): BrowserDownloadGuideSection {
  const origin = stripTrailingSlashes(input.origin);
  const downloadUrl = `${origin}/connectors/client/${input.platform}/${input.archiveFilename}`;
  const isWindows = input.platform.startsWith('windows');
  const isMac = input.platform.startsWith('darwin');
  const hashCmd = isWindows
    ? `Get-FileHash -Algorithm SHA256 "$HOME\\Downloads\\${input.archiveFilename}"`
    : isMac
      ? `shasum -a 256 ~/Downloads/${input.archiveFilename}`
      : `sha256sum ~/Downloads/${input.archiveFilename}`;
  const clickThrough = isWindows
    ? 'If Windows SmartScreen shows "Windows protected your PC" after the SHA-256 hash matches, choose "More info" and then "Run anyway".'
    : isMac
      ? 'If macOS Gatekeeper warns on first launch after the SHA-256 hash matches, open System Settings -> Privacy & Security and allow the verified RelayHall launcher.'
      : 'After the SHA-256 hash matches, mark the launcher executable if required (`chmod +x relayhall`).';
  return {
    title: 'Browser download & OS warning guide',
    summary: `If you downloaded ${input.archiveFilename} in a browser (${downloadUrl}), verify its SHA-256 checksum BEFORE extracting or clicking through any OS warning.`,
    steps: [
      `1. Check the SHA-256 hash FIRST in a terminal: ${hashCmd}`,
      `2. Confirm it equals ${input.archiveSha256} (stop and delete the file if it differs).`,
      `3. ${clickThrough}`,
    ],
    noWarningStatement: `${NO_WARNING_DOES_NOT_MEAN_SAFE} A missing OS warning does not replace verifying the SHA-256 checksum and the board's signed manifest.`,
  };
}

/**
 * E1324 §3.4 single-copyable bootstrap prompt for downloadable client + pairing code setup.
 * Never carries a bearer token (`rh_*`); pipes only the short-lived pairing code on stdin.
 * Card 008d6ef1 slice B (design step 0): before installing, the agent runs `connector status`
 * from the downloaded client and stops if this computer already has a connector for this
 * harness on this board. Byte-bound with the frontend and CLI copies by the shared fixture
 * backend/src/__tests__/fixtures/pairing-bootstrap-prompt/.
 */
const VALID_BOARD_HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const VALID_IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function assertValidBoardOrigin(origin: string): string {
  const trimmed = stripTrailingSlashes(String(origin || '').trim());
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Board origin must be a valid http(s) origin URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== ''
    || parsed.password !== ''
    || (parsed.pathname !== '' && parsed.pathname !== '/')
    || parsed.search !== ''
    || parsed.hash !== ''
    || !parsed.hostname
  ) {
    throw new Error('Board origin must be an http(s) origin only without path, query, fragment, or userinfo');
  }
  const host = parsed.hostname;
  const isIpv6 = host.startsWith('[') && host.endsWith(']') && /^[0-9a-fA-F:]+$/.test(host.slice(1, -1));
  if (!isIpv6 && !VALID_IPV4_RE.test(host) && !VALID_BOARD_HOSTNAME_RE.test(host)) {
    throw new Error('Board origin host is not a valid hostname or IP address');
  }
  if (parsed.origin !== trimmed) {
    throw new Error('Board origin contains disallowed or unnormalized characters');
  }
  return parsed.origin;
}

export function composePairingBootstrapPrompt(input: ComposePairingBootstrapPromptInput): string {
  const origin = assertValidBoardOrigin(input.origin);
  const downloadUrl = `${origin}/connectors/client/${input.platform}/${input.archiveFilename}`;
  const nameFlag = input.connectorName ? ` --name "${input.connectorName}"` : '';
  const trustFlags = input.trustRoot === 'instance'
    ? " --trust-root instance --instance-public-key '<verified-instance-key>'"
    : input.trustRoot === 'publisher' ? ' --trust-root publisher' : '';
  const installArgs = `connector install --harness ${input.harness} --board ${origin} --pair-stdin --instance-key ${input.instanceKeyFingerprint}${trustFlags}${nameFlag}`;
  const isWindows = input.platform.startsWith('windows');
  const isMac = input.platform.startsWith('darwin');

  const hashTool = isWindows ? 'Get-FileHash -Algorithm SHA256' : isMac ? 'shasum -a 256' : 'sha256sum';
  const verification = input.harness === 'vscode' || input.trustRoot
    ? `. Before extraction or execution, fetch ${origin}/connectors/client/served-set without redirects. Require this board, a current validity window and the exact ${input.platform} archive name and SHA-256 above. Verify the Ed25519 signature (signature.signatureBase64) with instancePublicKeyBase64 (DER SPKI), pinning SHA-256 of its raw 32-byte key to ${input.instanceKeyFingerprint}. Signable bytes are UTF-8 relayhall-served-set/v1 followed by LF and compact recursively key-sorted JSON without the top-level signature. Stop on any mismatch or failed check. Then extract`
    : ', and extract';
  const downloadStep = `Download the RelayHall client from ${downloadUrl}, verify its SHA-256 checksum with ${hashTool} equals ${input.archiveSha256}${verification}`
    + (isWindows ? ' it with Expand-Archive into a folder.' : ' the archive into a folder.');

  const runCmd = isWindows
    ? `'${input.pairingCode}' | & '<folder>\\relayhall.cmd' ${installArgs}`
    : `printf '%s\\n' '${input.pairingCode}' | <folder>/relayhall ${installArgs}`;

  const statusCmd = isWindows
    ? `& '<folder>\\relayhall.cmd' connector status`
    : `<folder>/relayhall connector status`;

  return [
    `Set up my RelayHall ${input.harnessLabel} connection to ${origin} and verify it is working:`,
    CONNECTOR_READ_BOUNDARY,
    `1. ${downloadStep}`,
    `2. Before installing, run: ${statusCmd}. If it lists a connector with harness ${input.harness} and board ${origin}, stop here, change nothing, and ask me what to do.`,
    ...(input.trustRoot ? [`Review and confirm the verified signing trust root in an interactive terminal before exchange. If this terminal cannot prompt, stop and ask me to run the command in my terminal. Replace <verified-instance-key> with the verified served-set public key for an instance-signed client.`] : []),
    `3. Run (piping the pairing code via stdin only, never as a command argument): ${runCmd}`,
    `4. ${PAIRING_PERSON_APPROVES}`,
    `5. Confirm setup with: relayhall connector check`,
    ...(input.harness === 'vscode' ? [`For VS Code, read GET ${origin}/api/connectors/setup locally with the connector credential. Never put a bearer in OTEL_EXPORTER_OTLP_HEADERS. Only if reporting.allowed and telemetrySetup permit the loopback relay, ask me before enabling metrics. For the Copilot extension in the default Windows VS Code profile, with consent and the verified client, run relayhall connector telemetry on --name <installed-name>, restart VS Code with OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta and check relayhall connector telemetry status --name <installed-name> after a Copilot interaction. On other profiles or without this client, use only a trusted local relay with protected credential storage or leave export off and report the missing relay. Distinguish presence from confirmed metrics.`] : []),
    `6. Open the "${MCP_SERVER_ALIAS}" MCP server, call relayhall_brief_compile with {"session": true}, and give me a compact readiness matrix with real ids and any remaining gaps.`,
    `Do not arm or claim unrelated work.`,
  ].join('\n');
}

export function composePairingTechnicalDetails(input: {
  origin: string;
  harness: string;
  platform: ClientBundlePlatform;
  archiveFilename: string;
  archiveSha256: string;
  sourceDigest: string;
  instanceKeyFingerprint: string;
  reservationId: string;
  connectorPrincipalId: string;
}): Record<string, string> {
  const origin = assertValidBoardOrigin(input.origin);
  return {
    boardOrigin: origin,
    harness: input.harness,
    platform: input.platform,
    downloadUrl: `${origin}/connectors/client/${input.platform}/${input.archiveFilename}`,
    archiveFilename: input.archiveFilename,
    archiveSha256: input.archiveSha256,
    sourceDigest: input.sourceDigest,
    instanceKeyFingerprint: input.instanceKeyFingerprint,
    connectorPrincipalId: input.connectorPrincipalId,
    reservationId: input.reservationId,
  };
}
