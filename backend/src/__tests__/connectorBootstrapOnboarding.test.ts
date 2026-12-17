/**
 * Card 94e8bb0b items 1 and 2: the one copyable bootstrap prompt, the secure
 * configuration guidance beside it, and the reviewed source of the registry
 * Skill the prompt sends a fresh session to.
 *
 * What is pinned, and how:
 *
 *  1. NO CREDENTIAL IN THE PROMPT, BY CONSTRUCTION. The composers take the MCP
 *     endpoint and nothing else, and the pack renders the same prompt whatever
 *     secret it carries. A control proves the same pack DOES carry the secret
 *     elsewhere and that the token pattern fires on it, so "absent" is a
 *     measurement, not a pattern that could never match.
 *  2. THE TOOLS THE TEXT NAMES ARE THE TOOLS THE BOARD SERVES. Every
 *     `relayhall_*` identifier in the prompt, the guidance and the Skill source
 *     is resolved through the production registry (`toolByName`), with a
 *     control showing an unregistered name is refused.
 *  3. THE SKILL SOURCE IS A DOCUMENT THE REGISTRY WILL ACCEPT under the name
 *     the prompt uses: it goes through the production SKILL.md parser with the
 *     catalog name as the expected name.
 *  4. THE INSTALLER THE SKILL TELLS A SESSION TO RUN EXISTS: the subcommand
 *     and both harness names are read out of the CLI module that registers them.
 */
import fs from 'fs';
import path from 'path';

import { toolByName } from '../mcp/registry';
import { MAX_SKILL_MD_BYTES, parseSkillDocument } from '../utils/skillDocument';
import {
  CONNECTOR_BOOTSTRAP_SKILL, CONNECTOR_READ_BOUNDARY, MCP_SERVER_ALIAS, TOKEN_ENV_VAR,
  NO_WARNING_DOES_NOT_MEAN_SAFE,
  type ComposePairingBootstrapPromptInput,
  composeBootstrapPrompt, composeBrowserDownloadGuide, composeConfigurationGuidance,
  composeOnboardingPack, composePairingBootstrapPrompt, composePairingTechnicalDetails,
} from '../utils/onboardingPack';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SKILL_SOURCE = path.join(REPO_ROOT, 'skills', CONNECTOR_BOOTSTRAP_SKILL, 'SKILL.md');
const INSTALLER = path.join(REPO_ROOT, 'cli', 'relayhall_connection_skill.py');
const ENDPOINT = 'https://board.example/api';
const MCP_ENDPOINT = `${ENDPOINT}/mcp`;
const SECRET = 'rh_dev_ab12cd34ef56.SECRETVALUE0000000000';
/** The minted grammar with the environment segment open (rh_live_, rh_dev_, ...). */
const TOKEN = /rh_[a-z]+_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}/;

const packWith = (secretOnce: string) => composeOnboardingPack({
  endpoint: ENDPOINT,
  credential: { credentialId: 'c1', keyId: 'k1', secretOnce, expiresAt: null, transport: 'mcp' },
  scopes: ['tasks:read'],
  rules: [],
});

const namedTools = (text: string): string[] =>
  Array.from(new Set(text.match(/\brelayhall_[a-z_]+\b/g) ?? []));

describe('the bootstrap prompt (card 94e8bb0b item 1)', () => {
  const pack = packWith(SECRET);

  it('names the configured MCP origin, the session brief, the published Skill, the onboarding and the measured result', () => {
    const prompt = pack.bootstrapPrompt;
    expect(prompt).toContain(`"${MCP_SERVER_ALIAS}" at ${MCP_ENDPOINT}`);
    expect(prompt).toContain('relayhall_brief_compile with {"session": true}');
    expect(prompt).toContain(`published Skill ${CONNECTOR_BOOTSTRAP_SKILL}`);
    expect(prompt).toContain('relayhall_skill_list');
    expect(prompt).toContain('relayhall_skill_get (fullContent: true)');
    expect(prompt).toContain('run the onboarding it describes');
    expect(prompt).toContain('readiness matrix: measured results with real ids, then the remaining gaps');
    expect(prompt).toContain('Do not arm or claim unrelated work.');
    expect(prompt).toContain('never paste the credential');
  });

  it('is short: five lines, well under one screen', () => {
    expect(pack.bootstrapPrompt.split('\n')).toHaveLength(5);
    expect(pack.bootstrapPrompt.length).toBeLessThan(900);
  });

  // Owner ruling E475 (3): a new connector reads the board through MCP and its
  // own folders only. The boundary is its own line, second, before any read the
  // prompt asks for, and it is the SAME sentence the registry Skill carries.
  it('bounds what a new connector may read: the board through MCP and its own folders, nothing else (E475 (3))', () => {
    const lines = pack.bootstrapPrompt.split('\n');
    expect(lines[1]).toBe(CONNECTOR_READ_BOUNDARY);
    expect(CONNECTOR_READ_BOUNDARY).toBe(
      "Read only the board, through this MCP server, and this connector's own folders (its MCP entry, its local connection skill and its state folder); never the owner's private working set, other sessions' scratchpads or other hosts.",
    );
  });

  it('CONTROL: a prompt without the boundary line fails the same comparison', () => {
    const lines = pack.bootstrapPrompt.split('\n').filter((line) => line !== CONNECTOR_READ_BOUNDARY);
    expect(lines).toHaveLength(4);
    expect(lines[1]).not.toBe(CONNECTOR_READ_BOUNDARY);
  });

  it('never carries the credential: identical whatever secret the pack holds', () => {
    const other = packWith('${RELAYHALL_TOKEN}');
    expect(other.bootstrapPrompt).toBe(pack.bootstrapPrompt);
    expect(other.configurationGuidance).toEqual(pack.configurationGuidance);
    for (const text of [pack.bootstrapPrompt, ...pack.configurationGuidance]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(TOKEN);
      expect(text).not.toMatch(/\bBearer\b/);
    }
    // The composers cannot be handed a credential: their only input is the endpoint.
    expect(composeBootstrapPrompt.length).toBe(1);
    expect(composeConfigurationGuidance.length).toBe(1);
    expect(pack.bootstrapPrompt).toBe(composeBootstrapPrompt(MCP_ENDPOINT));
    expect(pack.configurationGuidance).toEqual(composeConfigurationGuidance(MCP_ENDPOINT));
  });

  it('CONTROL: the same pack does carry the secret elsewhere, and the pattern fires on it', () => {
    expect(JSON.stringify(pack.mcpConfig)).toContain(SECRET);
    expect(pack.cliEnv.join('\n')).toContain(SECRET);
    expect(TOKEN.test(SECRET)).toBe(true);
    expect(TOKEN.test('rh_live_k3y1d0.0123456789abcdefghijKLMN')).toBe(true);
  });

  it('gives secure configuration guidance: the server entry, where the credential lives and the local installer', () => {
    const guidance = pack.configurationGuidance.join('\n');
    expect(guidance).toContain(`"${MCP_SERVER_ALIAS}" at ${MCP_ENDPOINT}`);
    expect(guidance).toContain(`the ${TOKEN_ENV_VAR} environment variable`);
    expect(guidance).toContain('Never put it in a prompt, a Skill, a Report or a repository');
    expect(guidance).toContain('${RELAYHALL_TOKEN}');
    expect(guidance).toContain('relayhall connection-skill install --harness claude-code (or --harness codex)');
    expect(pack.configurationGuidance.length).toBeLessThanOrEqual(4);
  });

  it('every tool the prompt and the guidance name is one the board registers', () => {
    const names = namedTools([pack.bootstrapPrompt, ...pack.configurationGuidance].join('\n'));
    expect(names.sort()).toEqual(['relayhall_brief_compile', 'relayhall_skill_get', 'relayhall_skill_list']);
    expect(names.filter((name) => !toolByName(name))).toEqual([]);
  });

  it('CONTROL: an unregistered tool name is refused by the same lookup', () => {
    expect(toolByName('relayhall_task_teleport')).toBeUndefined();
  });

  it('the copy docs/connector-onboarding.md publishes is the renderer\'s own text for the placeholder board', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'connector-onboarding.md'), 'utf8');
    const rendered = composeBootstrapPrompt('https://<your-board>/api/mcp');
    expect(doc).toContain('```text\n' + rendered + '\n```');
    // CONTROL: a one-word drift in the published copy is caught by the same comparison.
    expect(doc).not.toContain('```text\n' + rendered.replace('readiness matrix', 'status table') + '\n```');
  });
});

describe('the registry Skill source (card 94e8bb0b item 2)', () => {
  const source = fs.readFileSync(SKILL_SOURCE, 'utf8');
  const body = source.slice(source.indexOf('\n---\n', 4) + 5);

  it('is a SKILL.md the production parser accepts under the catalog name the prompt uses', () => {
    expect(parseSkillDocument(source, CONNECTOR_BOOTSTRAP_SKILL).name).toBe(CONNECTOR_BOOTSTRAP_SKILL);
    expect(Buffer.byteLength(source, 'utf8')).toBeLessThan(MAX_SKILL_MD_BYTES);
    // LF only: the registry digests the exact bytes it stores.
    expect(source).not.toContain('\r');
  });

  it('CONTROL: the same parser refuses the document under any other catalog name', () => {
    expect(() => parseSkillDocument(source, 'relayhall-connection')).toThrow(/must match catalog name/);
  });

  it('discovers identity, transport, scopes, expiry and object permissions through tools the board registers', () => {
    const names = namedTools(source);
    for (const required of [
      'relayhall_brief_compile', 'relayhall_principal_whoami', 'relayhall_access_preview',
      'relayhall_skill_list', 'relayhall_skill_get', 'relayhall_service_list', 'relayhall_charter_get',
    ]) {
      expect(names).toContain(required);
    }
    expect(names.filter((name) => !toolByName(name))).toEqual([]);
    for (const fact of ['transport', 'expiry', 'scopes', 'object-authority', 'input schemas']) {
      expect(body).toContain(fact);
    }
  });

  it('distinguishes listed, granted, configured and tested capability as four rows of one table', () => {
    for (const level of ['listed', 'granted', 'configured', 'tested']) {
      expect(body).toMatch(new RegExp(`^\\| ${level} \\|`, 'm'));
    }
    expect(body).toContain('Listed is not granted, granted is not configured, configured is not tested.');
  });

  it('loads role guidance progressively and ends with a compact readiness matrix with real ids', () => {
    expect(body).toContain('Load full text only when the next step needs it');
    expect(body).toContain('ifNoneMatch');
    for (const role of ['implementer', 'Verifier', 'orchestrator']) expect(body).toContain(`- ${role}:`);
    expect(body).toContain('| Capability | Level | Evidence (real ids) | Limit or gap | Next action |');
    expect(body.trimEnd().endsWith('genuinely missing.')).toBe(true);
  });

  it('bounds what a new connector may read with the prompt\'s own sentence, as a ground rule (E475 (3))', () => {
    const rules = body.slice(body.indexOf('## Ground rules'), body.indexOf('## 1.'));
    expect(rules).toContain(`- ${CONNECTOR_READ_BOUNDARY}`);
    // It also says what to do when an answer lies outside the boundary.
    expect(rules).toContain('a gap to report, not a reason to look further');
    // CONTROL: the comparison is against the ground rules, not anywhere in the file.
    expect(rules.replace(CONNECTOR_READ_BOUNDARY, '')).not.toContain(CONNECTOR_READ_BOUNDARY);
  });

  it('names its own folders in the sentence itself, so no other folder can pass for one (E475 (3))', () => {
    expect(CONNECTOR_READ_BOUNDARY).toContain(
      "this connector's own folders (its MCP entry, its local connection skill and its state folder);",
    );
    expect(body).toContain('The folder the harness was opened in is not one of them');
  });

  it('sends a new connector to no checkout: a present local pointer means nothing to do, a missing one is a gap', () => {
    const pointer = body.slice(body.indexOf('## 4. Local connection pointer'), body.indexOf('## 5.'));
    expect(pointer).toContain('If it is already present');
    expect(pointer).toContain('do nothing');
    expect(pointer).toContain('ask the\nperson to run');
    expect(pointer).toContain('report the missing pointer as a gap');
    expect(pointer).not.toMatch(/RelayHall checkout|cli\/relayhall/);
    // CONTROL: the section was found, so the negative match is over real text.
    expect(pointer).toContain('relayhall connection-skill install --harness claude-code');
  });

  it('never arms unrelated work and never handles the credential', () => {
    expect(body).toContain('Never arm, claim, move or finish existing Tasks while onboarding.');
    expect(body).toContain('Never');
    expect(source).not.toMatch(TOKEN);
    expect(source).not.toMatch(/\bBearer\b/);
  });

  it('points at the installer the CLI actually registers, for the three harnesses it supports', () => {
    const installer = fs.readFileSync(INSTALLER, 'utf8');
    expect(body).toContain('relayhall connection-skill install --harness claude-code');
    expect(body).toContain('--harness codex');
    expect(body).toContain('--harness antigravity');
    expect(installer).toContain('"connection-skill"');
    expect(installer).toMatch(/"claude-code": \("Claude Code"/);
    expect(installer).toMatch(/"codex": \("Codex"/);
    expect(installer).toMatch(/"antigravity": \("Antigravity"/);
    expect(installer).toContain(`REGISTRY_SKILL = "${CONNECTOR_BOOTSTRAP_SKILL}"`);
    expect(body).toContain('`relayhall-connection/SKILL.md`');
    expect(installer).toContain('LOCAL_SKILL = "relayhall-connection"');
  });

  it('defines the session continuity and MOC note conventions through registered knowledge tools (notes design v1.2 ?5, D-5)', () => {
    const section = body.slice(body.indexOf('### Session continuity and MOC notes'), body.indexOf('## 6.'));
    expect(section.length).toBeGreaterThan(200);
    const names = namedTools(section);
    for (const required of [
      'relayhall_knowledge_source_search',
      'relayhall_knowledge_source_get',
      'relayhall_knowledge_note_links',
      'relayhall_knowledge_note_propose',
      'relayhall_knowledge_note_preview',
      'relayhall_knowledge_note_commit',
    ]) {
      expect(names).toContain(required);
      expect(toolByName(required)).toBeDefined();
    }
    // Note types and categories (?2.3, ?6).
    for (const category of [
      'relaybrain:note-moc', 'relaybrain:note-session', 'relaybrain:note-decision',
      'relaybrain:note-architecture', 'relaybrain:note-howto', 'relaybrain:note-note',
    ]) {
      expect(section).toContain(category);
    }
    // Explicit link grammars (C4: [[wikilinks]] and bare titles stay plain text).
    expect(section).toContain('rh-handle:<sealed-handle>');
    expect(section).toContain('`[[wikilinks]]` and bare\n  titles stay plain text and are never resolved');
    expect(section).not.toContain('[[note-id]]');
    expect(section).toContain('rb:link/<32-hex>');
    expect(section).toContain('relayhall:report/<id>@<content-hash>');
    expect(section).toContain('relayhall:task/<id>@stream:<stream-entry-id>');
    expect(section).toContain('sha256:<64-hex>');
    // Session continuity key convention and parallel-lane collision avoidance (?5 C11, N1, N-R2-7).
    expect(section).toContain('One `session` note per `(account, project, bound Task or connector)`');
    expect(section).toContain('what I did, what is open, next steps, links');
    expect(section).toContain('an agent convention, not a store key');
    expect(section).toContain('revision_conflict');
    // MOC intersection rule and end-of-session update (?5 C11, N2).
    expect(section).toContain('INTERSECTION');
    expect(section).toContain('audience_exceeds_basis');
    expect(section).toContain("only at a session's end");
    // Shared Account ceilings (?5 Budget N1).
    expect(section).toContain('20 open proposals and 100 commits');
    expect(section).toContain('40 open globally');
    expect(section).toContain('400/day');
    // CONTROL: removing the section turns the slice check empty.
    expect(body.replace(section, '')).not.toContain('One `session` note per `(account, project, bound Task or connector)`');
  });
});

describe('E1324 §3.4 pairing bootstrap prompt and E1317 browser guide (LC-L4)', () => {
  const SHA = '1234abcd'.repeat(8);
  const FP = 'abcd1234'.repeat(8);

  it('builds Windows and POSIX pairing prompts with SHA-256 verification, --pair-stdin, --instance-key, and zero secret token', () => {
    const win = composePairingBootstrapPrompt({
      origin: 'https://board.example',
      harness: 'claude-code',
      harnessLabel: 'Claude Code',
      platform: 'windows-x64',
      archiveFilename: 'relayhall-connector-1.9.0-windows-x64.zip',
      archiveSha256: SHA,
      sourceDigest: SHA,
      instanceKeyFingerprint: FP,
      pairingCode: 'RH-AB12-CD34-EF56',
      connectorName: 'my-laptop',
    });
    expect(win).toContain(CONNECTOR_READ_BOUNDARY);
    expect(win).toContain(`https://board.example/connectors/client/windows-x64/relayhall-connector-1.9.0-windows-x64.zip`);
    expect(win).toContain(`Get-FileHash -Algorithm SHA256 equals ${SHA}`);
    expect(win).toContain('Expand-Archive');
    expect(win).toContain(`'RH-AB12-CD34-EF56' | & '<folder>\\relayhall.cmd' connector install --harness claude-code --board https://board.example --pair-stdin --instance-key ${FP} --name "my-laptop"`);
    expect(win).toContain('relayhall connector check');
    expect(win).toContain('relayhall_brief_compile with {"session": true}');
    expect(win).not.toMatch(TOKEN);

    const mac = composePairingBootstrapPrompt({
      origin: 'https://board.example',
      harness: 'codex',
      harnessLabel: 'Codex',
      platform: 'darwin-arm64',
      archiveFilename: 'relayhall-connector-1.9.0-darwin-arm64.tar.gz',
      archiveSha256: SHA,
      sourceDigest: SHA,
      instanceKeyFingerprint: FP,
      pairingCode: 'RH-1122-3344-5566',
    });
    expect(mac).toContain(`shasum -a 256 equals ${SHA}`);
    expect(mac).toContain("printf '%s\\n' 'RH-1122-3344-5566' | <folder>/relayhall connector install --harness codex");

    const guide = composeBrowserDownloadGuide({
      origin: 'https://board.example',
      platform: 'windows-x64',
      archiveFilename: 'relayhall-connector-1.9.0-windows-x64.zip',
      archiveSha256: SHA,
    });
    expect(guide.steps[0]).toContain('Get-FileHash -Algorithm SHA256');
    expect(guide.steps[1]).toContain(SHA);
    expect(guide.noWarningStatement).toContain(NO_WARNING_DOES_NOT_MEAN_SAFE);

    const details = composePairingTechnicalDetails({
      origin: 'https://board.example',
      harness: 'claude-code',
      platform: 'windows-x64',
      archiveFilename: 'relayhall-connector-1.9.0-windows-x64.zip',
      archiveSha256: SHA,
      sourceDigest: SHA,
      instanceKeyFingerprint: FP,
      reservationId: 'res-1',
      connectorPrincipalId: 'conn-1',
    });
    expect(JSON.stringify(details)).not.toMatch(TOKEN);
    expect(details.instanceKeyFingerprint).toBe(FP);
  });

  it('builds VS Code pairing prompt with /connectors/client download, Ed25519 served-set verification, CLI install, and safe loopback telemetry (B2/B4)', () => {
    const prompt = composePairingBootstrapPrompt({
      origin: 'https://board.example',
      harness: 'vscode',
      harnessLabel: 'VS Code',
      platform: 'windows-x64',
      archiveFilename: 'relayhall-connector-1.9.0-windows-x64.zip',
      archiveSha256: SHA,
      sourceDigest: SHA,
      instanceKeyFingerprint: FP,
      pairingCode: 'RH-AB12-CD34-EF56',
      connectorName: 'work-vscode',
    });
    expect(prompt).toContain('https://board.example/connectors/client/windows-x64/relayhall-connector-1.9.0-windows-x64.zip');
    expect(prompt).toContain('https://board.example/connectors/client/served-set');
    expect(prompt).toContain('Verify the Ed25519 signature (signature.signatureBase64)');
    expect(prompt).toContain('connector install --harness vscode --board https://board.example --pair-stdin');
    expect(prompt).toContain('GET https://board.example/api/connectors/setup');
    expect(prompt).toContain('Never put a bearer in OTEL_EXPORTER_OTLP_HEADERS');
    expect(prompt).toContain('OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta');
    expect(prompt).not.toMatch(TOKEN);
  });

  it('frontend prompt/guide builders stay in lockstep with backend outputs (anti-drift pin)', () => {
    const feConnectionsPath = path.join(REPO_ROOT, 'frontend', 'src', 'types', 'connections.ts');
    const feSource = fs.readFileSync(feConnectionsPath, 'utf8');
    expect(feSource).toContain(`export const NO_WARNING_DOES_NOT_MEAN_SAFE = '${NO_WARNING_DOES_NOT_MEAN_SAFE}';`);
    expect(feSource).toContain(`export const CONNECTOR_READ_BOUNDARY =\n  "${CONNECTOR_READ_BOUNDARY}";`);
    expect(feSource).toContain('export function composePairingBootstrapPrompt(');
    expect(feSource).toContain('export function composeBrowserDownloadGuide(');
    expect(feSource).toContain('--pair-stdin --instance-key ${input.instanceKeyFingerprint}');
    expect(feSource).toContain('relayhall_brief_compile with {"session": true}');
  });
});

/**
 * Card 008d6ef1 slice B (design CONNECT-AGENT-WIZARD §2 "step 0", §8 T5-T6).
 *
 * T5 (byte equality of the backend, frontend and CLI copies against the shared
 * fixture) lives in pairingPromptPersonApproves.test.ts, pairingPromptFixture.test.ts
 * and cli/test_pairing_verbs.py; this block adds T5's negative control and T6:
 * the `connector status` stop comes after the download and before `install`, and
 * the pairing code travels only on stdin (between quotes, then a pipe), never
 * after `install`.
 */
describe('card 008d6ef1 slice B: pairing prompt step 0 (T5 control, T6)', () => {
  const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'pairing-bootstrap-prompt');
  type Case = Omit<ComposePairingBootstrapPromptInput, 'sourceDigest'>;
  const cases = Object.entries((JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'inputs.json'), 'utf8')) as {
    cases: Record<string, Case>;
  }).cases);
  const render = (input: Case) => composePairingBootstrapPrompt({ ...input, sourceDigest: input.archiveSha256 });

  it('T5 control: a one-byte drift of the fixture text fails the same byte comparison', () => {
    const [name, input] = cases[0];
    const expected = fs.readFileSync(path.join(FIXTURE_DIR, `${name}.txt`), 'utf8');
    expect(render(input)).toBe(expected);
    const drifted = expected.replace('stop here,', 'stop here ,');
    expect(drifted).not.toBe(expected);
    expect(render(input)).not.toBe(drifted);
  });

  it.each(cases)('T6 %s: step 0 runs `connector status` from the downloaded client before `install`, and stops on an existing connector', (_name, input) => {
    const prompt = render(input);
    const origin = input.origin.replace(/\/+$/, '');
    const lines = prompt.split('\n');
    const download = lines.findIndex((l) => l.startsWith('1. Download the RelayHall client'));
    const status = lines.findIndex((l) => l.startsWith('2. Before installing, run: '));
    const install = lines.findIndex((l) => l.includes('connector install'));
    expect(download).toBeGreaterThan(-1);
    expect(status).toBe(download + 1);
    expect(install).toBe(status + (input.trustRoot ? 2 : 1));
    if (input.trustRoot) {
      expect(prompt).toContain("Confirm".toLowerCase());
      expect(lines[install]).toContain("--trust-root instance");
      expect(lines[install]).not.toContain("--yes");
    }
    expect(prompt.indexOf('connector status')).toBeLessThan(prompt.indexOf('connector install'));
    expect(lines[status]).toContain(input.platform.startsWith('windows')
      ? `& '<folder>\\relayhall.cmd' connector status`
      : '<folder>/relayhall connector status');
    expect(lines[status]).toContain(`harness ${input.harness} and board ${origin}`);
    expect(lines[status]).toContain('stop here, change nothing, and ask me what to do');
    expect(lines[status]).not.toContain(input.pairingCode);
  });

  it.each(cases)('T6 %s: the pairing code appears once, quoted, before the pipe, and never after `install`', (_name, input) => {
    const prompt = render(input);
    const code = input.pairingCode;
    expect(prompt.split(code).length - 1).toBe(1);
    const at = prompt.indexOf(code);
    expect(prompt[at - 1]).toBe("'");
    expect(prompt.slice(at + code.length)).toMatch(/^' \| /);
    expect(at).toBeLessThan(prompt.indexOf('connector install'));
    expect(prompt.slice(prompt.indexOf('connector install'))).not.toContain(code);
    expect(prompt).not.toMatch(TOKEN);
  });
});

/**
 * Card 008d6ef1 slice D (design CONNECT-AGENT-WIZARD §8 T11): the agent-first
 * section of docs/connector-onboarding.md publishes the pairing setup prompt,
 * and that block is the shared fixture's Windows case, which the backend
 * composer renders byte for byte. Same mechanism as the token-path prompt
 * above (the doc must contain the fenced rendering), plus the lines the doc
 * quotes from the page and the installer, read from their sources.
 */
describe('card 008d6ef1 slice D: the agent-first doc section (T11)', () => {
  const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'pairing-bootstrap-prompt');
  type Case = Omit<ComposePairingBootstrapPromptInput, 'sourceDigest'>;
  const inputs = (JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'inputs.json'), 'utf8')) as {
    cases: Record<string, Case>;
  }).cases;
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'connector-onboarding.md'), 'utf8');
  const start = doc.indexOf('\n## Agent-first setup (pairing)\n');
  const end = doc.indexOf('\n## ', start + 1);
  const section = doc.slice(start, end);
  /** The section as running text: line breaks inside a sentence are not the contract. */
  const prose = section.replace(/\s+/g, ' ');
  const fixture = fs.readFileSync(path.join(FIXTURE_DIR, 'windows-x64.txt'), 'utf8');
  const rendered = composePairingBootstrapPrompt({ ...inputs['windows-x64'], sourceDigest: inputs['windows-x64'].archiveSha256 });

  it('the section exists, once, before the local connector section', () => {
    expect(start).toBeGreaterThan(-1);
    expect(doc.indexOf('\n## Agent-first setup (pairing)\n', start + 1)).toBe(-1);
    expect(end).toBe(doc.indexOf('\n## The local connector\n'));
  });

  it('publishes the fixture\'s Windows prompt as one fenced block, and the backend composer renders exactly that text', () => {
    expect(rendered).toBe(fixture);
    expect(section).toContain('```text\n' + rendered + '\n```');
    // CONTROL: a one-word drift in the published copy is caught by the same comparison.
    const drifted = rendered.replace('never approve it yourself', 'approve it yourself');
    expect(drifted).not.toBe(rendered);
    expect(section).not.toContain('```text\n' + drifted + '\n```');
  });

  it('the block is in this section, not only somewhere in the file', () => {
    expect(doc.split('```text\n' + rendered + '\n```').length).toBe(2);
    expect(doc.indexOf('```text\n' + rendered)).toBeGreaterThan(start);
    expect(doc.indexOf('```text\n' + rendered)).toBeLessThan(end);
  });

  it('quotes the page\'s path line and its existing-connector line from the frontend copy module', () => {
    const steps = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'src', 'types', 'connectionSteps.ts'), 'utf8');
    const constant = (name: string): string => {
      const match = steps.match(new RegExp(`export const ${name} =\\s*'([^']+)';`));
      expect(match).not.toBeNull();
      return match![1];
    };
    const header = constant('AGENT_FIRST_HEADER');
    const existing = constant('EXISTING_CONNECTOR_NOTE');
    expect(prose).toContain(`"${header}"`);
    expect(prose).toContain(`"${existing}"`);
    // CONTROL: the comparison reads the section, so a changed page line fails it.
    expect(prose).not.toContain(`"${existing.replace('changes nothing', 'continues')}"`);
  });

  it('quotes the installer\'s waiting line from the installer itself', () => {
    const installer = fs.readFileSync(path.join(REPO_ROOT, 'cli', 'relayhall_connector.py'), 'utf8');
    const waiting = 'Confirm on your RelayHall page that the words match:';
    expect(installer).toContain(`say(rt, f"${waiting} {phrase}")`);
    expect(prose).toContain(`"${waiting}"`);
  });

  it('says the person approves, that a connector credential cannot, and names no agent-run approval', () => {
    expect(prose).toContain('a connector credential cannot do either');
    expect(prose).toContain('never to approve the device itself');
    // The only approve command named is the person's own terminal verb.
    const commands = prose.match(/relayhall connectors pairing approve/g) ?? [];
    expect(commands.length).toBe(1);
    expect(prose).toContain('`relayhall connectors pairing approve` in your own terminal');
    expect(section).not.toMatch(TOKEN);
  });
});
