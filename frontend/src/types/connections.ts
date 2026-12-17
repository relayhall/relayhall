/**
 * The day-one connection flow — types and the ONE template table
 * (card 653be44f; owner design record 99d6b0ad §3.1 and decision 1).
 *
 * VOCABULARY. The ratified object is a **Connector** (vocabulary `b94dd86e`
 * A17.2): the registry row and its principal, created together. "Connection"
 * appears here only in product-facing COPY, and only where the owner record
 * uses it — "Connect your agent", "My connections". Every identifier, path and
 * stored value says Connector.
 *
 * WHY A TEMPLATE TABLE AND NOT A COLUMN. A template is what the first wizard
 * step chooses: it fixes the transport class, the bootstrap tab a person lands
 * on, and the registration text. There is no column on `services` to store
 * which template made a Connector, and this lane reserves no migration — so the
 * wizard writes the template's `registrationText` into the registry row's
 * `description` (a field the self-service registration route already accepts)
 * and the list maps it BACK through this same table by EXACT match. One table,
 * both directions, no regex: an unrecognised description is `null` and renders
 * as the plain object word, never as a guess. The honest first-class shape is a
 * column, and that is the bounded question this lane hands the owner.
 */

/** Transport class a template pins on the credential it mints (AUTHZ §7.5). */
export type ConnectionTransport = 'any' | 'mcp' | 'api';

/** Which copy block the bootstrap pane shows first, and which tabs apply. */
export type BootstrapTab = 'claudeCode' | 'codex' | 'generic' | 'cli';

/**
 * What a working agent needs, as the ratified GUI mint panel already defines it
 * (AZ-S5, `AccessManagerPage`). Declared ONCE here and imported there, so the
 * wizard's recommended set and the Access manager's mint dialog can never drift
 * into disagreeing about what an Agent's working set is.
 *
 * Every entry is a MINTABLE scope (`scopeMap.MINTABLE_SCOPES`); none is `root`
 * or an `:admin` family, so no role-derived Member session is ever asked for
 * something it cannot hold.
 */
export const AGENT_WORKING_SCOPES: string[] = [
  'tasks:read', 'tasks:write', 'reports:read', 'reports:write',
  'projects:read', 'phases:read', 'skills:read', 'skills:use',
];

/** A script driving the REST API works tasks and reports; it fetches no skills. */
export const API_SCRIPT_SCOPES: string[] = [
  'tasks:read', 'tasks:write', 'reports:read', 'reports:write',
  'projects:read', 'phases:read',
];

/**
 * THE ONE TOKEN OF A HARNESS CONNECTOR (E462 slice S1; universal harness
 * connector design v1.5 section 3.1).
 *
 * A harness (Claude Code, Codex, VS Code, Antigravity) holds ONE token, and
 * that one token does four jobs: it serves the board's MCP tools, reports
 * telemetry and usage quotas, opens the wake socket and mints task-bounded
 * implementer Agents. So it is the Agent working set PLUS the three scopes the
 * extra jobs need — `telemetry:write` (presence, quotas), `services:read` (the
 * connector reads its own descriptor) and `principals:read` (the Agent mint and
 * the session brief both read the caller's principal).
 *
 * Built from `AGENT_WORKING_SCOPES` rather than restated, so the Agent mint
 * panel and this set cannot drift into disagreeing about the working half.
 *
 * Owner ruling E475 (1) adds three, each the narrowest verb of its family:
 * `knowledge-contents:read` (research through the board's knowledge sources),
 * `personalities:read` (read the Personalities a Task names) and
 * `blueprints:use`. `blueprints:use` is NOT read-only: it lets the connector
 * preview AND instantiate a published Blueprint, and instantiating creates
 * Tasks (which `tasks:write` already allows). It is not `blueprints:read`, so
 * the connector sees the use-only projection of a Blueprint, never its version
 * history or ledger.
 *
 * Owner ruling E480 adds two more, so that the connector can instantiate a
 * Blueprint and not only preview it: `projects:write` (every instantiation
 * writes into, or creates, its target Project) and `phases:write` (a Blueprint
 * that has Phases creates them). They are the ordinary write verbs of those
 * objects, not Blueprint-only; object grants still decide which Projects and
 * Phases. Sixteen in all; see docs/connector-onboarding.md. A credential
 * minted before E480 keeps the scopes it has.
 *
 * This is the ONE definition: the wizard's harness templates mint it, and the
 * local connector's `HARNESS_SCOPES` (cli/relayhall_connector.py) is read back
 * out of this source by a drift test.
 *
 * NEVER `root`, never an `:admin` scope, never `services:write` (design B5): a
 * connector reads its descriptor, it does not rewrite it. A test pins all three
 * absences, the full set written out, and reads every member back out of the
 * board's mintable catalogue.
 */
export const HARNESS_CONNECTOR_SCOPES: string[] = [
  ...AGENT_WORKING_SCOPES, 'telemetry:write', 'services:read', 'principals:read',
  'knowledge-contents:read', 'personalities:read', 'blueprints:use',
  'projects:write', 'phases:write',
];

export type HarnessKey = 'claude-code' | 'codex' | 'vscode' | 'antigravity';

/**
 * What a harness connector declares about itself in its first published
 * descriptor: how much telemetry it sends and the one product it reports
 * under. Quota posts need the declared `sourceProduct`, and session telemetry
 * needs a declared tier (both deny by default on the board).
 *
 * `full` for the two harnesses that report quotas and run work; `presence` for
 * the two editor clients, which are human-driven and report presence and
 * MCP-derived sessions only (design section 7). Both cap at the same policy tier
 * on the board today; the difference is what each connector says it SENDS.
 */
export interface HarnessDeclaration {
  /** Names the harness in the install line (`--harness <key>`). */
  key: HarnessKey;
  telemetryTier: 'presence' | 'full';
  telemetryProduct: string;
}

export interface ConnectionTemplate {
  key: string;
  /** Present on a harness template: the install line and the descriptor come from it. */
  harness?: HarnessDeclaration;
  /** The product-facing label in wizard step 1. */
  label: string;
  /** One line under the label: what this choice is for. */
  blurb: string;
  /**
   * Written verbatim into the registry row's `description` at registration and
   * matched back EXACTLY when the list renders. Never parsed, never matched by
   * pattern.
   */
  registrationText: string;
  transport: ConnectionTransport;
  /** The tab the bootstrap pane opens on. */
  defaultTab: BootstrapTab;
  /**
   * The RECOMMENDED authority for this kind of connection — a code-level scope
   * set, because no Access profile exists to point at: nothing seeds
   * `access_profiles`, and profile creation and assignment are root-only, so a
   * Member's wizard could never attach one. (Dispatcher-accepted deviation from
   * packet §1B's "template = an existing Access profile".)
   *
   * IT IS A SUGGESTION AND NEVER A DEFAULT, on EVERY session arm. Decision 1
   * rules that a new connection's default authority is everything the person
   * may delegate, so this set is offered inside the *narrow it* disclosure and
   * is always INTERSECTED with what the session actually holds: a template can
   * only ever narrow.
   *
   * It WAS the default on the root-session arm, by declared amendment UX-A1 to
   * owner design record `99d6b0ad`. The owner ruling of 2026-09-07 (card
   * `07d09eaf`) withdraws that arm, because a working set chosen from this
   * table cannot BOOTSTRAP: `relayhall_brief_compile {session: true}` — the one
   * call every MCP harness must make before the work plane opens to it — needs
   * `principals:read`, and no entry below names it. The scope of the ruling is
   * stated at `defaultScopesFor`; this stays the hint it always was for a
   * Member, now on every arm.
   */
  suggestedScopes: string[];
  /** Present only on a template that cannot be created yet. */
  unavailableReason?: string;
}

/**
 * A19.1 declares Gateway as an extension of the Service kind enum, and
 * migration 076 still constrains `services.kind` to `('service', 'connector')`
 * — so no gateway surface exists to register against. The wizard shows the
 * choice (people ask for it, and hiding it invites a support question) and
 * refuses it with the reason, in ONE place: when the gateway phase lands, this
 * constant flips and the option becomes ordinary.
 */
export const GATEWAY_SURFACE_AVAILABLE = false;

/**
 * The choices of the owner record §3.1, in the record's own order, plus
 * Antigravity (E462 slice S1, design v1.5 section 3.1), which sits with the
 * other three harnesses.
 *
 * THE FOUR HARNESS TEMPLATES (Claude Code, Codex, VS Code, Antigravity) are the
 * exception to the transport rule below: each makes ONE `any`-pinned token with
 * the harness scope set, because that one token serves MCP, reports telemetry,
 * opens the wake socket and mints Agents. See `HARNESS_CONNECTOR_SCOPES`. They
 * are the templates that carry a `harness` declaration; Generic MCP, API script
 * and the gateway are unchanged.
 *
 * Transport, per template, is the record's "the choice sets kind, transport and
 * a default scope template". MCP clients are pinned `mcp`, which is the tighter
 * of the two real options and is exactly what §7.5 pins are for: such a
 * credential succeeds through the board's MCP endpoint and is refused on every
 * REST route. A script that drives the REST API is pinned `api` for the mirror
 * reason. `any` is chosen only where a connection legitimately does both.
 *
 * AUTHORITY is NOT set here. Decision 1 rules that a new connection's default
 * authority is everything the person can do; the wizard reads that from the
 * session (`GET /principals/me`), and the Advanced tab is where it narrows.
 */
export const CONNECTION_TEMPLATES: ConnectionTemplate[] = [
  {
    key: 'claude-code',
    harness: { key: 'claude-code', telemetryTier: 'full', telemetryProduct: 'claude-code' },
    label: 'Claude Code',
    blurb: 'The Claude Code CLI, working tasks from the board.',
    registrationText: 'Claude Code, connected from the Connect your agent flow.',
    transport: 'any',
    defaultTab: 'claudeCode',
    suggestedScopes: HARNESS_CONNECTOR_SCOPES,
  },
  {
    key: 'codex',
    harness: { key: 'codex', telemetryTier: 'full', telemetryProduct: 'openai-codex' },
    label: 'Codex',
    blurb: 'The Codex CLI, working tasks from the board.',
    registrationText: 'Codex, connected from the Connect your agent flow.',
    transport: 'any',
    defaultTab: 'codex',
    suggestedScopes: HARNESS_CONNECTOR_SCOPES,
  },
  {
    key: 'vscode',
    harness: { key: 'vscode', telemetryTier: 'presence', telemetryProduct: 'vscode' },
    label: 'VS Code',
    blurb: 'An editor session that reaches the board over MCP.',
    registrationText: 'VS Code, connected from the Connect your agent flow.',
    transport: 'any',
    defaultTab: 'generic',
    suggestedScopes: HARNESS_CONNECTOR_SCOPES,
  },
  {
    key: 'antigravity',
    harness: { key: 'antigravity', telemetryTier: 'presence', telemetryProduct: 'antigravity' },
    label: 'Antigravity',
    blurb: 'Google Antigravity, an editor session that reaches the board over MCP.',
    registrationText: 'Antigravity, connected from the Connect your agent flow.',
    transport: 'any',
    defaultTab: 'generic',
    suggestedScopes: HARNESS_CONNECTOR_SCOPES,
  },
  {
    key: 'generic-mcp',
    label: 'Generic MCP client',
    blurb: 'Any other client that speaks the MCP protocol.',
    registrationText: 'A generic MCP client, connected from the Connect your agent flow.',
    transport: 'mcp',
    defaultTab: 'generic',
    suggestedScopes: AGENT_WORKING_SCOPES,
  },
  {
    key: 'api-script',
    label: 'API script',
    blurb: 'A script or job of your own that calls the REST API.',
    registrationText: 'An API script, connected from the Connect your agent flow.',
    transport: 'api',
    defaultTab: 'cli',
    suggestedScopes: API_SCRIPT_SCOPES,
  },
  {
    key: 'messaging-gateway',
    label: 'Messaging gateway',
    blurb: 'A gateway that speaks for people in a chat venue.',
    registrationText: 'A messaging gateway, connected from the Connect your agent flow.',
    transport: 'any',
    defaultTab: 'generic',
    suggestedScopes: AGENT_WORKING_SCOPES,
    ...(GATEWAY_SURFACE_AVAILABLE ? {} : { unavailableReason: 'Coming with the gateway phase' }),
  },
];

/**
 * The recommended set for a template, bounded by what the session holds.
 *
 * The intersection is the whole point: `POST /services` refuses any scope
 * outside the caller's own effective set, so an unintersected recommendation
 * would offer a person a button that produces a 403.
 */
export function recommendedScopesFor(
  template: ConnectionTemplate,
  available: string[],
): string[] {
  return template.suggestedScopes.filter((scope) => available.includes(scope));
}

/** Is this a harness template — one that makes the one-token harness connector? */
export function isHarnessTemplate(
  template: ConnectionTemplate | null | undefined,
): template is ConnectionTemplate & { harness: HarnessDeclaration } {
  return Boolean(template?.harness);
}

/**
 * THE CEILING A TEMPLATE PUTS ON ITS TOKEN.
 *
 * A harness template cuts the delegable set down to the harness set, in the
 * order the session's own catalogue lists it, so the menu cannot offer
 * `services:write`, an `:admin` scope or anything else outside what the design
 * names — however much the session could delegate. It can only narrow: a scope
 * the session may not delegate is absent, so the wizard never offers a button
 * that produces a 403 — and `harnessScopesMissing` names what was cut, so the
 * wizard warns about it by name instead of issuing a smaller token silently.
 *
 * Every other template, and no template yet, leaves the whole delegable set:
 * decision 1 (owner ruling of 2026-09-07) still governs those.
 */
export function scopeCeilingFor(
  template: ConnectionTemplate | null | undefined,
  connectable: string[],
): string[] {
  if (!isHarnessTemplate(template)) return connectable;
  return connectable.filter((scope) => HARNESS_CONNECTOR_SCOPES.includes(scope));
}

/**
 * THE PART OF THE HARNESS SET THIS SESSION CANNOT PASS ON (E462 S2, carried
 * from the S1 review).
 *
 * `scopeCeilingFor` cuts the harness set down to what the session may
 * delegate, which is right (the wizard never offers a scope the board would
 * refuse), but on its own it was SILENT: a Member who cannot delegate, say,
 * `telemetry:write` got a token without it and a sentence counting against the
 * cut-down ceiling, as if nothing were missing. This names what was cut, in the
 * order the harness set lists it, so the wizard can say so by name.
 */
export function harnessScopesMissing(connectable: string[]): string[] {
  return HARNESS_CONNECTOR_SCOPES.filter((scope) => !connectable.includes(scope));
}

/**
 * The sentence for a harness token, in place of "everything you can do", which
 * would be false here: the harness set is a deliberate subset, and a screen
 * promising more than it issues is the defect class this file keeps being
 * repaired for.
 *
 * It counts against the WHOLE harness set (`HARNESS_CONNECTOR_SCOPES`), never
 * against what this session happened to be able to delegate, so "16 of the 16"
 * is only ever said of a token that really has the full set.
 */
export function harnessAuthoritySentence(chosen: number): string {
  return `This connection gets one token for the board's tools, reporting and wake: ${chosen} of the ${HARNESS_CONNECTOR_SCOPES.length} things a harness connection can be given. It is never given administrator rights or the right to change services.`;
}

/**
 * The warning, by name, when the session cannot delegate part of the harness
 * set. Null when nothing is missing. `relayhall connector check` fails on the
 * same condition, so the sentence says what the person will meet next.
 */
export function harnessDelegationWarning(missing: string[]): string | null {
  if (missing.length === 0) return null;
  const names = missing.length === 1
    ? missing[0]
    : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
  const verb = missing.length === 1 ? 'it' : 'them';
  return `You cannot pass on ${names}, so this token will not have ${verb}. The connector needs the whole harness set: relayhall connector check will fail until someone who can delegate ${verb} widens the token on the Credentials page.`;
}

/**
 * What the installer does for this harness that the generic install sentence
 * does not say, shown under the install line. For Antigravity (owner ruling
 * E475 (2)) the installer writes one entry into Antigravity's own MCP config
 * file and keeps a backup of that file beside it first. Null for every other
 * harness.
 */
export function installNoteFor(template: ConnectionTemplate | null | undefined): string | null {
  if (!isHarnessTemplate(template) || template.harness.key !== 'antigravity') return null;
  return "For Antigravity the installer adds one entry, relayhall, to ~/.gemini/config/mcp_config.json. Before it changes that file it keeps a timestamped backup beside it, unless the file holds another server's credential, which is never copied. The entry starts the local proxy and holds no token; restart Antigravity afterwards.";
}

/**
 * The first capability descriptor a harness connector registers with: no
 * execution options, one declared telemetry tier and one declared product.
 * Null for a template that is not a harness.
 */
export function connectorDescriptorFor(
  template: ConnectionTemplate | null | undefined,
): { options: never[]; telemetry: { tier: 'presence' | 'full'; products: string[] } } | null {
  if (!isHarnessTemplate(template)) return null;
  return {
    options: [],
    telemetry: { tier: template.harness.telemetryTier, products: [template.harness.telemetryProduct] },
  };
}

/**
 * The one line a person runs on the machine where the harness lives, instead
 * of a configuration snippet:
 * `relayhall connector install --harness <h> --board <origin>`.
 *
 * It names the harness and the board's ORIGIN and nothing else. The token is
 * never on it: the installer asks for the token at a hidden prompt, so it never
 * reaches a command line, a shell history or a process listing. The origin is
 * taken from the pack's board endpoint (`<origin>/api`), and an endpoint that
 * is not a URL yields no line rather than a guess.
 */
export function installLineFor(
  template: ConnectionTemplate | null | undefined,
  boardEndpoint: string | null | undefined,
): string | null {
  if (!isHarnessTemplate(template) || !boardEndpoint) return null;
  let origin: string;
  try {
    const parsed = new URL(boardEndpoint);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    origin = parsed.origin;
  } catch {
    return null;
  }
  return `relayhall connector install --harness ${template.harness.key} --board ${origin}`;
}

/* ── WHAT A NEW CONNECTION MAY BE GIVEN (card 6e25ae48) ──────────────── */

/**
 * The global authority sentinel. Named here because three functions below have
 * to say "not that one", and a bare string literal repeated three times is a
 * typo away from a menu that offers it.
 */
export const ROOT_SCOPE_NAME = 'root';

/** Does this session hold the sentinel? Its own authority, not what it may pass on. */
export function holdsRoot(scopes: string[] | null | undefined): boolean {
  return Array.isArray(scopes) && scopes.includes(ROOT_SCOPE_NAME);
}

/**
 * THE MENU, THE CEILING AND THE SOURCE OF THE DEFAULT.
 *
 * Until card `6e25ae48` this was simply the session's own effective scopes, and
 * for the two roles a fresh deployment can be administered by — `admin` and
 * `orchestrator` — that set is exactly `['root']`
 * (`backend/src/utils/identityScopes.ts`). `root` is the one scope credential
 * issuance refuses outright (AUTHZ §5.2 rule 2 / AZ-18), so the wizard offered
 * a first-time administrator one choice and the board refused it: HTTP 500, no
 * credential, and an orphan Connector left behind.
 *
 * The delegable set is now the SERVER'S answer (`GET /principals/me` ->
 * `delegableScopes`), not a rule restated here. That matters more than it looks:
 * the honest menu for a root session is "every mintable scope except `root`",
 * and mirroring the mintable catalogue into the frontend would be a list that
 * silently rots every time a scope family lands — the failure the reserved-slug
 * mirror needs a drift control to survive. There is nothing to drift here.
 *
 * The `root` filter on both arms is belt AND braces: the server already omits
 * it, and this function must never be able to put it on screen if a future
 * board answers differently.
 */
export function connectableScopes(
  scopes: string[] | null | undefined,
  delegable: string[] | null | undefined,
): string[] {
  const source = Array.isArray(delegable) ? delegable : (Array.isArray(scopes) ? scopes : []);
  return source.filter((scope) => scope !== ROOT_SCOPE_NAME);
}

/**
 * THE DEFAULT SELECTION for a new connection
 * (owner design record `99d6b0ad` decision 1; owner ruling 2026-09-07, card
 * `07d09eaf`, which WITHDRAWS declared amendment UX-A1's root-session arm).
 *
 * ONE ARM, FOR EVERY SESSION AND EVERY TEMPLATE: a new connection starts with
 * everything the caller may delegate — the catalogue the board itself answers
 * on `GET /principals/me` -> `delegableScopes`, with `root` filtered out by
 * `connectableScopes`. Narrowing is a later act: under *Narrow it* here, or in
 * My connections.
 *
 * WHY THE ROOT ARM WENT. UX-A1 made the step-1 TEMPLATE's working set the
 * administrator default, on the reading that a silent widening matters most for
 * the one role that can do everything. Card `07d09eaf` is what that cost. Every
 * work-plane MCP tool is closed to a credential until it calls
 * `relayhall_brief_compile {session: true}`; that call reads the caller's own
 * principal and so requires `principals:read`; and no template working set in
 * this file names that scope. So the headline day-one flow handed a first-time
 * administrator a credential that answered 403 to the ONLY call that opens the
 * board to it — a dead end for the exact person the flow exists for. The owner
 * ruled the DEFAULT, not the check: `brief_compile` still requires what it
 * requires, and the wizard now starts from the full delegable catalogue.
 *
 * WHAT THE RATIFIED SENTENCE STILL MEANS. "An administrator's own authority is
 * never given to a connection" is unchanged in its original sense: `root` is
 * not delegable (§5.2 rule 2 / AZ-18), `connectableScopes` never offers it, and
 * `PrincipalService.issueCredential` refuses it. What changed is the default
 * SELECTION inside the delegable catalogue, which is a different sentence.
 *
 * THERE IS NO MAIN-HARNESS NOTION TO KEY THE RULING ON. The ruling names the
 * main harness; this table types a template by TRANSPORT and BOOTSTRAP TAB and
 * by nothing else, and adding a `mainHarness` column would be a third thing to
 * keep true with no writer behind it and no surface reading it. The ruling is
 * therefore applied to EVERY template — which is what decision 1 already did
 * for every non-root session, so the change removes an arm rather than adding
 * one, and the two session kinds can no longer disagree about the default.
 */
export function defaultScopesFor(connectable: string[]): string[] {
  return [...connectable];
}

/**
 * The one-sentence summary shown before the person opens the chooser.
 *
 * Both arms say the same thing about the DEFAULT, because since the 2026-09-07
 * ruling it IS the same default: everything the caller may delegate, narrowable
 * here or later. They differ only in how they name the ceiling — a Member's
 * ceiling is what they can do, an administrator's is not, because `root` is
 * theirs and is never delegable. Telling an administrator the connection "can
 * do everything you can do" would be false, and a screen promising more than it
 * issues is the defect class this file keeps being repaired for.
 */
export function defaultAuthoritySentence(sessionHoldsRoot: boolean): string {
  return sessionHoldsRoot
    ? "An administrator's own authority is never given to a connection, so this one starts with everything you may delegate — narrow it here, or later in My connections."
    : 'By default this connection can do everything you can do — narrow it here, or later in My connections.';
}

/** The same sentence once a selection exists, counted against the real ceiling. */
export function chosenAuthoritySentence(
  chosen: number,
  connectable: number,
  sessionHoldsRoot: boolean,
): string {
  return sessionHoldsRoot
    ? `This connection will be able to do ${chosen} of the ${connectable} things a connection can be given.`
    : `This connection will be able to do ${chosen} of the ${connectable} things you can do.`;
}

/**
 * What the disclosure control does. The default is the ceiling on every arm
 * now, so the control can only ever narrow — which is what it says.
 *
 * It was "Choose what it can do" for a root session for as long as UX-A1 made
 * that arm's default a template working set the control could WIDEN. The
 * 2026-09-07 ruling withdrew that arm, and a label describing a widening the
 * control no longer offers would be the same lie in the other direction, so the
 * per-arm function goes with it: one label, because there is one behaviour.
 */
export const SCOPE_DISCLOSURE_LABEL = 'Narrow it';

/**
 * MAY THIS SESSION REGENERATE a connection's credential?
 *
 * ONE predicate with two callers, and that is the whole point of it existing.
 * My connections enables or disables its *Regenerate credential* control from
 * this; the wizard's lost-credential recovery sentence is built from this. When
 * they were independent, the wizard told a Member to "regenerate it" while the
 * next screen refused them exactly that (round-2 finding P3-R2) — a screen
 * contradicting the screen it sends you to.
 *
 * The rule it encodes is the substrate's, not a preference:
 * `POST /credentials/:id/rotate` sits behind `principals:admin` in `scopeMap.ts`
 * plus `requireManageAuthority`, so only a root session can rotate. Whether that
 * SHOULD be so is a standing owner question (self-service rotation, AUTHZ §9.2);
 * until it is answered, this is what the board actually does, and both surfaces
 * now say the same thing about it because they cannot say different things.
 */
export function mayRegenerateCredential(scopes: string[] | null | undefined): boolean {
  return Array.isArray(scopes) && scopes.includes('root');
}

/** The reason shown wherever regeneration is refused. */
export const REGENERATE_ADMIN_ONLY = 'Regeneration is an administrator act in this release';

/**
 * What to tell someone whose credential may be lost — phrased as an action the
 * session can actually take, derived from the same predicate as the control.
 */
export function lostCredentialRecovery(scopes: string[] | null | undefined): string {
  return mayRegenerateCredential(scopes)
    ? 'regenerate its credential from My connections'
    : 'connect a replacement agent from My connections and disable this one';
}

/** The template a Connector was created from, or null when nothing matches. */
export function templateForDescription(description: string | null | undefined): ConnectionTemplate | null {
  if (!description) return null;
  return CONNECTION_TEMPLATES.find((template) => template.registrationText === description) ?? null;
}

/**
 * What "kind" a connection is called in a list. Falls back to the ratified
 * object word rather than inventing a label for a row this table does not know.
 */
export function kindLabelForDescription(description: string | null | undefined): string {
  return templateForDescription(description)?.label ?? 'Connector';
}

export function isOauthConnection(connection: Pick<Connection, 'connectorOrigin' | 'service'>): boolean {
  return connection.connectorOrigin === 'oauth' || connection.service?.runtimeMode === 'oauth';
}

export function kindLabelForConnection(connection: Pick<Connection, 'connectorOrigin' | 'service'>): string {
  return isOauthConnection(connection) ? 'OAuth client' : kindLabelForDescription(connection.service.description);
}

/** Which bootstrap tabs a transport class admits, and why the others do not. */
export const MCP_TABS: BootstrapTab[] = ['claudeCode', 'codex', 'generic'];

export function tabAppliesToTransport(tab: BootstrapTab, transport: ConnectionTransport): boolean {
  if (transport === 'any') return true;
  if (transport === 'mcp') return MCP_TABS.includes(tab);
  return tab === 'cli';
}

export const TAB_LABELS: Record<BootstrapTab, string> = {
  claudeCode: 'Claude Code',
  codex: 'Codex',
  generic: 'Generic MCP client',
  cli: 'CLI and scripts',
};

/**
 * The credential token grammar, mirrored from the server so a test that claims
 * "no secret is on this screen" can actually FAIL.
 *
 * The board mints `rh_<env>_<keyId>.<secret>` — `PrincipalService.parsePrincipalKey`
 * is the authority: `/^rh_(live|dev)_([A-Za-z0-9]{6,64})\.([A-Za-z0-9_-]{20,128})$/`.
 * The separator between the key id and the secret is a DOT, and getting that
 * wrong is not academic: a live QA probe written with an underscore there
 * matched nothing, so its "no credential leaked" answer was true by
 * construction and worth nothing. A negative control that cannot fire is not a
 * control.
 *
 * The PUBLIC key id (`rh_dev_abc123def456`) is shown freely — it names a
 * credential without being one — and deliberately does NOT match this pattern.
 */
/**
 * Ways a surface can tell someone to replace a credential — the act a Member
 * cannot perform. ONE pattern, used by the census control and the parity
 * control, because two matchers drift exactly as two sentences did.
 *
 * Round 3 defeated a single-phrase matcher by appending "or regenerate it";
 * round 4 defeated the word-stem matcher with "issue a new credential". Each
 * form below is there because a review got past the previous version, and each
 * has its own red control.
 */
export const RECOVERY_INTENT_PATTERN =
  /\b(?:re-?generat\w*|regen|rotat\w*|roll(?:ing)?\s+(?:a|the)\s+credential|issu(?:e|es|ing)\s+(?:a|the)\s+new\s+credential)\b/i;

export const CREDENTIAL_TOKEN_PATTERN = /rh_(live|dev)_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}/;

/* ── The read model of GET /principals/me/connectors ──────────────────── */

export interface ConnectionCredential {
  id: string;
  keyId: string | null;
  label: string | null;
  scopes: string[];
  narrowedScopes?: string[];
  effectiveScopes?: string[];
  scopeSource?: 'account-role' | 'credential';
  transport: string;
  createdAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  graceUntil: string | null;
  revealCount: number;
  revealable: boolean;
  state: 'live' | 'graced' | 'replaced' | 'expired' | 'revoked';
  /** CLI step-up design C15: when this Connector credential was enabled as a CLI hand-off requester, else null. */
  cliHandoffRequesterAt?: string | null;
}

export interface ConnectionAgent {
  id: string;
  handle: string;
  displayName: string | null;
  status: string;
  lastSeenAt: string | null;
  boundTaskId: string | null;
  mintedUnderWarrantId: string | null;
  terminatedAt: string | null;
  credentials: ConnectionCredential[];
}

export interface ConnectionObjectCap {
  mode: 'parent' | 'none' | 'projects' | 'custom';
  rules: Array<{
    resourceType: string;
    selectorForm: string;
    selectorIds: string[];
    verbs: string[];
  }>;
  projectIds: string[];
}

export interface VerifiedDeviceBindingSummary {
  serviceId: string | null;
  connectorPrincipalId: string;
  slug: string;
  providerName: string;
  serviceStatus: string;
  principalStatus: string;
  held: boolean;
  ownerAccountId: string;
  ownerHandle: string | null;
  organizationKey: string;
  bindingId: string | null;
  deviceId: string | null;
  bindingState: 'confirmed' | 'pending_confirmation' | 'unknown' | 'stale' | 'conflicting' | 'revoked' | 'lost' | 'retired';
  bindingGeneration: number | null;
  displayAlias: string | null;
  visibleDeviceLabel: string | null;
  deviceFingerprintShort: string | null;
  workingLocation: string | null;
  advisoryDeviceName: string | null;
  reportedHostnames: string[];
  platform: string | null;
  clientVersion: string | null;
  installEpoch: number | null;
  enabledCapabilities: string[];
  adapterQualification: 'qualified' | 'manual_only' | 'notification_only' | 'unsupported';
  wakeRingState?: 'on' | 'off' | 'not_supported' | null;
  availability: 'online' | 'offline' | 'unknown';
  reportingFreshness: 'fresh' | 'stale' | 'never_contacted';
  launchReadiness: 'ready' | 'not_ready' | 'manual_only' | 'disabled';
  launchBlockers: string[];
  lastContactAt: string | null;
  lastReportAt: string | null;
  confirmedAt: string | null;
  conflictReason: string | null;
  staleReason: string | null;
  revokedReason: string | null;
  isUnboundLiveRegistration: boolean;
  isApiOnly?: boolean;
  isViewerOwner: boolean;
}

export interface Connection {
  connectorOrigin?: 'registry' | 'oauth';
  objectCap?: ConnectionObjectCap;
  ownerControl?: boolean;
  principalId: string;
  handle: string;
  displayName: string | null;
  status: string;
  lastSeenAt: string | null;
  purpose: string | null;
  deviceName?: string | null;
  shareOsHostname?: boolean;
  effectiveDevice?: string | null;
  deviceSource?: 'manual' | 'reported' | null;
  reportedHostnames?: string[];
  multipleHostnamesDetected?: boolean;
  verifiedDevice?: VerifiedDeviceBindingSummary;
  staleAlertMuted?: boolean;
  telemetryTier?: string | null;
  staleTelemetry?: { lastSuccessAt: string; since: string; state: 'stale' } | null;
  service: {
    id: string;
    slug: string;
    name: string;
    description: string;
    status: string;
    runtimeMode: string;
    createdAt: string | null;
    revision?: string | null;
    decisionWakeEnabled?: boolean;
    selectability?: 'personal' | 'on_approval' | 'shared';
    automationMarked?: boolean;
    automationMarkStored?: boolean;
    automationMarkDerived?: boolean;
    automationMarkedByPrincipalId?: string | null;
    automationMarkedAt?: string | null;
  };
  credentials: ConnectionCredential[];
  agents: ConnectionAgent[];
}

export interface BootstrapInstructions {
  boardEndpoint: string;
  bootstrapLine: string;
  /** Card 94e8bb0b: the copyable bootstrap prompt; never carries a credential. */
  bootstrapPrompt?: string;
  /** Card 94e8bb0b: secure configuration guidance, one sentence per entry. */
  configurationGuidance?: string[];
  mcpConfig: { claudeCode: unknown; codex: string; generic: unknown };
  cliEnv: string[];
  previewPath: string;
  credentialPlaceholder: string;
}

/**
 * The one-time onboarding pack, as the Connector-creation response returns it
 * (AUTHZ §7.4). It is never stored server-side and never re-fetchable: what the
 * wizard shows in step 3 is this object, held only in the open page.
 */
export interface OnboardingPack extends BootstrapInstructions {
  credential: {
    credentialId: string;
    keyId: string;
    secretOnce: string;
    expiresAt: string | null;
    transport: string;
  };
  authoritySummary: { scopes: string[]; rules: unknown[] };
}

/**
 * Slugs the board reserves and will not let any write surface claim.
 *
 * A DECLARED MIRROR of `RESERVED_SERVICE_SLUGS` in
 * `backend/src/services/KnowledgeSourcePolicy.ts`, which `validateSlug` — and
 * therefore `ServiceRegistry.register()` — enforces with a 422.
 *
 * WHY A MIRROR AND NOT AN IMPORT. That module pulls in Node's `net`, so it can
 * never be bundled for a browser, and the frontend image is built from
 * `frontend/` alone, so a cross-package import would not even resolve. The
 * estate's existing answer to exactly this is a declared mirror — see
 * `utils/discordLinks.ts`, "frontend mirror of backend/src/utils/discordLinks.ts".
 *
 * WHAT STOPS IT ROTTING. `connectionReservedSlugDrift.test.ts` reads the backend
 * module and FAILS when these two sets disagree in either direction. That is the
 * whole point: the previous version of this file had no idea the board reserved
 * anything, so the wizard told a person the name "Board" was usable and the
 * board then refused it (round-4 finding P-R4-REBASE).
 */
export const RESERVED_CONNECTION_SLUGS: ReadonlySet<string> = new Set(['board']);

/** Why a slug cannot be used, or null when it can. */
export type SlugRefusal = 'shape' | 'reserved';

/**
 * The single place a slug is judged. Both reasons are the board's own rules —
 * the shape comes from migration 076, the reservation from the policy module —
 * and both are refused in the form rather than by a surprise from the server.
 */
export function slugRefusal(slug: string): SlugRefusal | null {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return 'shape';
  if (RESERVED_CONNECTION_SLUGS.has(slug)) return 'reserved';
  return null;
}

/**
 * The board slug for a connection name. Registration constrains slugs to
 * `^[a-z0-9][a-z0-9-]{0,63}$` (migration 076), so this is a contract, not a
 * nicety: a name that cannot produce a legal slug must be refused in the form
 * rather than by a 400 from the server.
 */
export function slugForName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return base;
}

export function slugIsLegal(slug: string): boolean {
  return slugRefusal(slug) === null;
}

/**
 * The refusals `POST /services` actually emits, each said in the person's words.
 *
 * It lives here rather than beside the wizard because the Create identity flow
 * reaches the same route for a Service's Connector (card `5592baf6`), and two
 * surfaces reading one route must not keep two tables of its refusals.
 * An enumerated set — never a pattern over the message — so a server-side
 * rewording cannot silently turn a named refusal into a generic one.
 */
export function connectionRefusalMessage(
  status: number,
  data: { code?: string; message?: string },
  attemptedName?: string,
): string {
  switch (data?.code) {
    case 'RESERVED_SERVICE_SLUG':
      // The form refuses reserved names before this can fire; if the board's
      // reserved set has grown past the mirror, the person still gets a named
      // reason rather than a raw server sentence — and the drift control fails
      // the build that let the two disagree.
      return 'That name is one the board keeps for itself. Pick another.';
    case 'SERVICE_SLUG_TAKEN':
      // `services.slug` is GLOBALLY unique (migration 076), not per-Account, so
      // the clash may be with somebody else's connection entirely. Saying "you
      // already have one" would be false in exactly that case. Card 008d6ef1
      // (Verifier K1): if it IS hers, Pair a computer adds this computer to it;
      // a connection of its own stays one new name away, and is said as such.
      return `That name is already taken on this board. If it is your connection and this computer should share it, open My connections > ${attemptedName?.trim() || 'that connection'} > Pair a computer. To give this computer a connection of its own, pick another name.`;
    case 'ROOT_NOT_MINTABLE':
      // The wizard cannot ask for this any more (`connectableScopes` never
      // offers it), so reaching this arm means a hand-made request or a board
      // whose delegable answer disagrees with its issuance rule. Named anyway:
      // an enumerated refusal that is only written for reachable codes is a
      // generic 500 waiting for the day one becomes reachable again.
      return 'Your own authority is never given to a connection. Choose the concrete things this connection needs and try again.';
    case 'ISSUE_EXCEEDS_SESSION':
      return 'That is more authority than you hold yourself, so the board refused it. Narrow the selection and try again.';
    case 'SESSION_ONLY':
      return 'Connections are created from a signed-in browser session. Sign in and try again.';
    case 'OWNER_OUT_OF_SUBTREE':
      return 'A connection can only be created under your own account.';
    case 'CONNECTOR_NEEDS_ACCOUNT':
      return 'Your identity cannot own a connection. An administrator has to look at this.';
    case 'CONNECTOR_UNPAIRED':
      // Card 3f145fa3. This used to say the connection HAD been registered and
      // sent the person off to recover a credential, because that was true:
      // registration committed before issuance was attempted. Registration and
      // its first credential are now one transaction, so the honest sentence is
      // the short one, and leaving the old words would send somebody hunting a
      // connection the rollback removed.
      return 'The board could not give the connection an identity, so nothing was created. Try again — if it happens twice, an administrator has to look at this.';
    case 'CREDENTIAL_KEYS_NOT_CONFIGURED':
      // A server-side configuration state (no credential key set), not
      // something the person can change in this form. Name who fixes it and how.
      return 'This server has no credential key set yet, so it cannot give the connection a credential, and nothing was created. Whoever runs this server can fix it: run ./setup.sh on the server, answer "no" to keep the existing configuration, then restart the backend. Then try again.';
    default:
      break;
  }
  if (status === 401 || status === 403) return 'You are not permitted to create a connection with this session.';
  return data?.message || 'The board refused the request. Nothing was created.';
}

export type PairingComputerOs = 'windows' | 'macos' | 'linux';
export type ClientBundlePlatform = 'windows-x64' | 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64';

export interface ClientDistributionPlatformStatus {
  platform: ClientBundlePlatform;
  version: string;
  sourceDigest: string;
  archiveFilename: string;
  archiveSha256: string;
  archiveSize: number;
  manifestSha256: string;
  pyzFilename: string;
  pyzSha256: string;
  signerKind: 'publisher' | 'instance' | 'unsigned';
  verified: boolean;
  servable: boolean;
  verificationNote: string;
}

export interface ClientDistributionStatus {
  configured: boolean;
  reason?: string;
  message?: string;
  trustMode?: 'publisher' | 'instance';
  instanceKeyFingerprint: string | null;
  platforms: ClientDistributionPlatformStatus[];
}

export interface PairingReservationStatus {
  id: string;
  connectorPrincipalId: string;
  state: 'pending' | 'awaiting_approval' | 'approved' | 'used' | 'cancelled';
  scopes: string[];
  transport: ConnectionTransport;
  createdAt: string;
  expiresAt: string;
  claimedAt: string | null;
  deviceName: string | null;
  deviceOs: string | null;
  clientVersion: string | null;
  phrase: string | null;
  approvedAt: string | null;
  usedAt: string | null;
  usedByDevice: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  statusMessage: string | null;
}

export const NO_WARNING_DOES_NOT_MEAN_SAFE = 'No warning does not mean safe.';
export const ONE_TIME_TOKEN_CLOSE_WARNING =
  'Did you save the token before exiting? It is shown only this once. If you lose it, the only way back is a new token, and you will then need to update it in your client.';
export const UNPAIRED_CLOSE_REMINDER =
  'Your computer has not connected yet. The pairing code expires in a few minutes — you can finish setup now or start a fresh pairing from My connections later.';

/**
 * Card 008d6ef1 slice C (Verifier V-196 K2): the pairing prompt never tells the
 * agent to approve its own device. The person approves it on the RelayHall page,
 * after checking the three words the installer prints.
 */
export const PAIRING_PERSON_APPROVES =
  'The installer then prints three words and waits for approval. Show me the three words. I approve this device myself on the RelayHall page; never approve it yourself.';

export const CONNECTOR_READ_BOUNDARY =
  "Read only the board, through this MCP server, and this connector's own folders (its MCP entry, its local connection skill and its state folder); never the owner's private working set, other sessions' scratchpads or other hosts.";

export function detectDefaultComputerOs(): PairingComputerOs {
  if (typeof navigator === 'undefined') return 'windows';
  const ua = (navigator.userAgent || '').toLowerCase();
  if (ua.includes('jsdom')) return 'windows';
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'macos';
  if (ua.includes('linux') && !ua.includes('android')) return 'linux';
  return 'windows';
}

export function servablePlatformForOs(
  os: PairingComputerOs,
  platforms: ClientDistributionPlatformStatus[],
): ClientDistributionPlatformStatus | null {
  const order: Record<PairingComputerOs, ClientBundlePlatform[]> = {
    windows: ['windows-x64'],
    macos: ['darwin-arm64', 'darwin-x64'],
    linux: ['linux-x64', 'linux-arm64'],
  };
  for (const key of order[os]) {
    const match = platforms.find((item) => item.platform === key && item.servable);
    if (match) return match;
  }
  return null;
}

const VALID_BOARD_HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const VALID_IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function validateBoardOrigin(origin: string): string | null {
  const trimmed = String(origin || '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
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
    return null;
  }
  const host = parsed.hostname;
  const isIpv6 = host.startsWith('[') && host.endsWith(']') && /^[0-9a-fA-F:]+$/.test(host.slice(1, -1));
  if (!isIpv6 && !VALID_IPV4_RE.test(host) && !VALID_BOARD_HOSTNAME_RE.test(host)) {
    return null;
  }
  return parsed.origin === trimmed ? parsed.origin : null;
}

export function assertValidBoardOrigin(origin: string): string {
  const validated = validateBoardOrigin(origin);
  if (!validated) {
    throw new Error('Board origin must be a well-formed http(s) origin URL');
  }
  return validated;
}

/**
 * Resolves the active board origin from the live browser window when present,
 * falling back only to an explicit runtime-configured origin (never a hardcoded host).
 */
export function resolveActiveBoardOrigin(configuredOrigin?: string | null): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    const browserOrigin = validateBoardOrigin(window.location.origin);
    if (browserOrigin) return browserOrigin;
  }
  return validateBoardOrigin(configuredOrigin ?? '') ?? '';
}

export function composeBrowserDownloadGuide(input: {
  origin: string;
  platform: ClientBundlePlatform;
  archiveFilename: string;
  archiveSha256: string;
}): {
  title: string;
  summary: string;
  steps: string[];
  noWarningStatement: string;
} {
  const origin = assertValidBoardOrigin(input.origin);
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

function vscodeTelemetrySteps(harness: HarnessKey, origin: string): string[] {
  return harness === 'vscode' ? [`For VS Code, read GET ${origin}/api/connectors/setup locally with the connector credential. Never put a bearer in OTEL_EXPORTER_OTLP_HEADERS. Only if reporting.allowed and telemetrySetup permit the loopback relay, ask me before enabling metrics. For the Copilot extension in the default Windows VS Code profile, with consent and the verified client, run relayhall connector telemetry on --name <installed-name>, restart VS Code with OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta and check relayhall connector telemetry status --name <installed-name> after a Copilot interaction. On other profiles or without this client, use only a trusted local relay with protected credential storage or leave export off and report the missing relay. Distinguish presence from confirmed metrics.`] : [];
}

function vscodeFallbackTelemetrySteps(harness: HarnessKey, origin: string): string[] {
  if (harness !== 'vscode') return [];
  return [
    `For VS Code metrics telemetry: inspect telemetrySetup from the POST ${origin}/api/connectors/pairing/exchange response and confirm with GET ${origin}/api/connectors/setup using the connector credential from local secure storage. Only if reporting.allowed is true and telemetrySetup permits loopback metrics export (signal "metrics", temporality "delta", transport "loopback"), ask me explicitly for consent before enabling metrics; if I decline or policy/hints disallow reporting, leave telemetry export off.`,
    `Never put the paired connector credential or any broad bearer token in OTEL_EXPORTER_OTLP_HEADERS or VS Code settings.json. With consent granted: if the verified relayhall CLI is present (per telemetrySetup.command), run relayhall connector telemetry on --name <installed-name>. Otherwise, on the no-CLI fallback path, bind a trusted local loopback OTLP relay (http://127.0.0.1:<port>/<secret>) that reads the credential from protected local storage (keep broad credentials out of exporter settings), write only the safe VS Code settings (github.copilot.chat.otel.enabled = true, github.copilot.chat.otel.exporterType = "otlp-http", github.copilot.chat.otel.otlpEndpoint = "http://127.0.0.1:<port>/<secret>", github.copilot.chat.otel.captureContent = false, github.copilot.chat.otel.captureIdentity = false, and settingsSync.ignoredSettings listing all five keys), restart VS Code with OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta, and verify delta metrics reach ${origin}/api/telemetry/otlp/v1/metrics after a Copilot interaction (or leave export off and report the missing relay if no trusted local relay exists). Distinguish presence from confirmed metrics.`,
  ];
}

export function composePairingBootstrapPrompt(input: {
  origin: string;
  harness: HarnessKey;
  harnessLabel: string;
  platform: ClientBundlePlatform;
  archiveFilename: string;
  archiveSha256: string;
  instanceKeyFingerprint: string;
  pairingCode: string;
  connectorName?: string;
  trustRoot?: 'publisher' | 'instance';
}): string {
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
    ...vscodeTelemetrySteps(input.harness, origin),
    `6. Open the "relayhall" MCP server, call relayhall_brief_compile with {"session": true}, and give me a compact readiness matrix with real ids and any remaining gaps.`,
    `Do not arm or claim unrelated work.`,
  ].join('\n');
}

export function composeAgentExchangeBootstrapPrompt(input: {
  origin: string;
  harness: HarnessKey;
  harnessLabel: string;
  os: PairingComputerOs;
  pairingCode: string;
  connectorName?: string;
}): string {
  const origin = assertValidBoardOrigin(input.origin);
  const exchangeUrl = `${origin}/api/connectors/pairing/exchange`;
  const configTarget = input.harness === 'claude-code'
    ? '.mcp.json (using headers Authorization: "Bearer ${RELAYHALL_TOKEN}" and setting RELAYHALL_TOKEN in your local credential store/env)'
    : input.harness === 'codex'
      ? '~/.codex/config.toml (bearer_token_env_var = "RELAYHALL_TOKEN" and setting RELAYHALL_TOKEN in your local credential store/env)'
      : input.harness === 'antigravity'
        ? '~/.gemini/config/mcp_config.json (through local secure storage or MCP header config)'
        : 'your VS Code MCP settings (through local secure storage)';
  const nameFlag = input.connectorName ? ` --name "${input.connectorName}"` : '';
  const cliLine = input.os === 'windows'
    ? `'${input.pairingCode}' | relayhall connector install --harness ${input.harness} --board ${origin} --pair-stdin${nameFlag}`
    : `printf '%s\\n' '${input.pairingCode}' | relayhall connector install --harness ${input.harness} --board ${origin} --pair-stdin${nameFlag}`;

  return [
    `Set up my RelayHall ${input.harnessLabel} connection to ${origin}. Never print or log a token, exchange code or claimSecret.`,
    CONNECTOR_READ_BOUNDARY,
    `1. If the RelayHall CLI is missing, check ${origin}/connectors/client/served-set for this OS and CPU. If offered, switch to the dashboard's signed download prompt with its pinned fingerprint to verify the Ed25519 signature and archive SHA-256 before extracting and installing. Follow that prompt only and stop here. If distribution is explicitly unavailable, continue below. Stop on network errors or failed verification. Never run an unverified download.`,
    `2. Use exactly one path. With a trusted CLI, run relayhall connector status first. If a connector for harness ${input.harness} and board ${origin} exists, stop and ask me. Otherwise run with the code on stdin only: ${cliLine}`,
    `3. Only when no CLI and no supported distribution are available, use the same code locally from stdin in a shell script. POST ${exchangeUrl} without redirects with {"code":"<code from stdin>","deviceOs":"${input.os}"}. On HTTP 202 show only the three words, keep claimSecret in memory and poll the same request with claimSecret until confirmed or expired. Respect Retry-After. On HTTP 200 issued, store the token directly in ${configTarget}. Never put it in chat or command arguments.`,
    `4. ${PAIRING_PERSON_APPROVES}`,
    ...vscodeFallbackTelemetrySteps(input.harness, origin),
    `5. Open the "relayhall" MCP server at ${origin}/api/mcp, call relayhall_brief_compile with {"session": true}, and give me a compact readiness matrix with real ids and any remaining gaps.`,
    `Do not arm or claim unrelated work.`,
  ].join('\n');
}

export function composeManualPackFromToken(input: {
  boardEndpoint: string;
  secretOnce: string;
  scopes: string[];
}): {
  boardEndpoint: string;
  bootstrapLine: string;
  bootstrapPrompt: string;
  configurationGuidance: string[];
  mcpConfig: { claudeCode: Record<string, unknown>; codex: string; generic: Record<string, unknown> };
  cliEnv: string[];
} {
  const endpoint = input.boardEndpoint.replace(/\/+$/, '');
  const mcpEndpoint = `${endpoint}/mcp`;
  return {
    boardEndpoint: endpoint,
    bootstrapLine: `You have a RelayHall board at ${endpoint}. Authenticate with your credential and fetch everything else from it.`,
    bootstrapPrompt: [
      `Connect to the RelayHall MCP server "relayhall" at ${mcpEndpoint} with the credential from your secure store; never paste the credential into this chat.`,
      CONNECTOR_READ_BOUNDARY,
      'Call relayhall_brief_compile with {"session": true} to get your session brief.',
      'Find the published Skill relayhall-connector-bootstrap with relayhall_skill_list, load it with relayhall_skill_get (fullContent: true) and run the onboarding it describes, using only what this harness supports.',
      'Finish with a readiness matrix: measured results with real ids, then the remaining gaps. Do not arm or claim unrelated work.',
    ].join('\n'),
    configurationGuidance: [
      `Register the MCP server as "relayhall" at ${mcpEndpoint} using the block for your client.`,
      'Keep the credential in your client’s secret store or the RELAYHALL_TOKEN environment variable. Never put it in a prompt, a Skill, a Report or a repository.',
      'Then paste the bootstrap prompt into a fresh session. It carries no credential, so it is safe to keep and to re-run.',
    ],
    mcpConfig: {
      claudeCode: {
        mcpServers: {
          relayhall: {
            type: 'http',
            url: mcpEndpoint,
            headers: { Authorization: `Bearer ${input.secretOnce}` },
          },
        },
      },
      codex: [
        '[mcp_servers.relayhall]',
        `url = "${mcpEndpoint}"`,
        'bearer_token_env_var = "RELAYHALL_TOKEN"',
      ].join('\n'),
      generic: {
        transport: 'streamable-http',
        url: mcpEndpoint,
        headers: { Authorization: `Bearer ${input.secretOnce}` },
      },
    },
    cliEnv: [
      `export RELAYHALL_API_URL=${endpoint}`,
      `export RELAYHALL_TOKEN=${input.secretOnce}`,
    ],
  };
}
