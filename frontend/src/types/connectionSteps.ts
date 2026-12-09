/**
 * The last step of "Connect your agent": where each block runs, in what, and
 * what it changes (card 008d6ef1, design "Connect your agent, last step",
 * slice A; Verifier conditions K1, K3 and K6).
 *
 * ONE MODULE FOR THE COPY. The wizard, the token pane, the pairing pane and
 * the "Pair a computer" panel on My connections all say where a step runs, so
 * the words live here and the components only place them. A sentence that two
 * surfaces need is written once.
 *
 * WHAT THIS MODULE DOES NOT DO. It composes no prompt the agent executes (the
 * pairing prompt stays in `types/connections.ts`), and it never names a
 * credential value.
 */
import {
  ClientBundlePlatform, ClientDistributionStatus, ConnectionTemplate, HARNESS_CONNECTOR_SCOPES,
  PairingComputerOs, isHarnessTemplate,
} from './connections';

/** The three fields of one "where" strip. */
export interface StepWhereInfo {
  /** Which machine the step happens on. */
  runsOn: string;
  /** In what: a terminal, the agent's chat, this page, a secret store. */
  in: string;
  /** What the step changes, in one line. */
  changes: string;
}

/* ── Which path the last step takes, and why ──────────────────────────── */

/**
 * Why the last step is the manual path. Every value has its own sentence, so
 * the header can always say WHICH condition sent the person there.
 */
export type ManualReason =
  | 'by-hand'
  | 'no-installer'
  | 'no-signing-key'
  | 'no-bundle'
  | 'no-custody'
  | 'no-instance-key'
  | 'confirmation-unknown'
  | 'confirmation-off'
  | 'confirmation-switched-off';

export const OS_LABEL: Record<PairingComputerOs, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

/**
 * THE AGENT-FIRST GATE (design D-5, Verifier K3, owner-decision line D-48).
 *
 * The agent-first path is offered only when all of these hold:
 *  - a signed client is served for the chosen operating system (and the board
 *    has its instance key),
 *  - that system is Windows: the installer keeps tokens only in Windows
 *    protected storage in this version and refuses on macOS and Linux before
 *    it reads the code (Verifier V-218 N1), so the path is not offered there
 *    even when a client is served, and
 *  - "Confirm each new device" is ON. With it off, the pairing code alone
 *    would release a token, and the code sits in the agent's chat.
 *
 * `confirmNewDevice` is `null` while unread or when the read failed; that is
 * treated as OFF (fail closed): no path is offered on a guess.
 *
 * Returns null when the agent-first path may be offered, else the reason.
 */
export function pairingUnavailableReason(input: {
  harness: boolean;
  manualSetup: boolean;
  clientStatus: ClientDistributionStatus | null;
  platformServable: boolean;
  confirmNewDevice: boolean | null;
  os: PairingComputerOs;
}): ManualReason | null {
  if (!input.harness) return 'no-installer';
  if (input.manualSetup) return 'by-hand';
  if (!input.clientStatus?.configured) return 'no-signing-key';
  if (!input.platformServable) return 'no-bundle';
  if (input.os !== 'windows') return 'no-custody';
  if (!input.clientStatus.instanceKeyFingerprint) return 'no-instance-key';
  if (input.confirmNewDevice === null) return 'confirmation-unknown';
  if (input.confirmNewDevice !== true) return 'confirmation-off';
  return null;
}

/** The step-3 header on the agent-first path. */
export const AGENT_FIRST_HEADER = 'Agent-first setup: your agent installs the connector; you approve it here.';

function manualBecause(reason: ManualReason, os: PairingComputerOs): string {
  switch (reason) {
    case 'by-hand': return 'you chose to set it up by hand';
    case 'no-installer': return 'this kind of connection has no installer';
    case 'no-signing-key': return 'no client signing key is configured on this board';
    case 'no-bundle': return `no signed client is served for ${OS_LABEL[os]} on this board`;
    case 'no-custody': return `the connector installer cannot keep a token on ${OS_LABEL[os]} yet`;
    case 'no-instance-key': return 'this board has no instance key for its signed client';
    case 'confirmation-unknown': return 'the device-confirmation setting could not be read';
    case 'confirmation-off': return 'device confirmation is off on this board';
    case 'confirmation-switched-off': return 'device confirmation was switched off while you set this up';
    default: return 'the agent-first path is not available';
  }
}

/** The step-3 header on the manual path, with the reason it was taken. */
export function manualSetupHeader(reason: ManualReason, os: PairingComputerOs): string {
  return `Manual setup, because ${manualBecause(reason, os)}.`;
}

/**
 * The note under step 1's computer picker when the agent-first path will not
 * be offered. The first two sentences are the shipped ones, kept word for word.
 */
export function pairingFallbackNote(reason: ManualReason, os: PairingComputerOs): string | null {
  switch (reason) {
    case 'no-signing-key':
      return 'No client signing key is configured on this board yet — downloadable pairing is off, so setup will use a one-time token.';
    case 'no-bundle':
      return `No downloadable client bundle is served for ${OS_LABEL[os]} yet — setup will use a one-time token.`;
    case 'no-custody':
      return `The connector installer keeps tokens only in Windows protected storage in this version, so on ${OS_LABEL[os]} setup uses a one-time token.`;
    case 'no-instance-key':
      return 'This board has no instance key for its signed client yet, so setup will use a one-time token.';
    case 'confirmation-off':
      return 'Device confirmation is off on this board, so setup uses a one-time token.';
    case 'confirmation-unknown':
      return 'The device-confirmation setting could not be read, so setup uses a one-time token.';
    default:
      return null;
  }
}

/**
 * Said beside the pairing prompt (K3). Confirmation is read again when the
 * computer asks, so an administrator who switches it off inside the code's
 * lifetime would let the code alone release the token; switching it off takes
 * that administrator's step-up.
 */
export const CONFIRMATION_WINDOW_NOTE =
  'This board asks you to confirm each new device. Only an administrator can switch that off, and only with a step-up check; if that happened before your computer asks, the code alone would release the token, so paste the prompt only into this agent’s chat.';

/** The page's one line about an existing connector on that computer (design §2, item 3). */
export const EXISTING_CONNECTOR_NOTE =
  'If that computer already has a RelayHall connector for this agent on this board, setup stops and changes nothing. relayhall connector status on that computer lists what is installed.';

/** Who approves, said where the approval happens (Verifier K2: never the agent). */
export const PERSON_APPROVES_NOTE =
  'You approve on this page. The agent never approves its own device.';

/* ── Step 1: the Verifier seat ─────────────────────────────────────────── */

/**
 * Item 4 of the card: a harness connection does not get `tasks:verify`, so a
 * Verifier seat has to ask for it after it is connected. This reuses the
 * credential-kind access request (filed by the connection for itself) and
 * the step-up approval; no new route.
 */
export const VERIFIER_SEAT_HINT =
  'Verifying work needs tasks:verify, which this connection does not get. Connect it first, then have the agent ask for it (an access request for its own credential) and approve that request with step-up.';

/* ── The blocks of the last step ───────────────────────────────────────── */

/** Where the manual blocks are used: decides the "In" of the snippets. */
export type SetupPlace = 'harness-windows' | 'harness-other-os' | 'client' | 'script';

/**
 * The place a token-arm pane is for. A harness on Windows leads with the
 * installer. A harness on macOS or Linux cannot run the installer yet, so its
 * client is set up in the client's settings. An API script is set up in a CI
 * or server secret store. Every other template is a client set up by hand.
 */
export function setupPlaceFor(
  template: ConnectionTemplate | null | undefined,
  os: PairingComputerOs | undefined,
): SetupPlace {
  if (isHarnessTemplate(template)) return os === 'macos' || os === 'linux' ? 'harness-other-os' : 'harness-windows';
  if (template?.transport === 'api') return 'script';
  return 'client';
}

/** Where the token lands on the pairing path, for the platform being served. */
function custodyFor(platform: ClientBundlePlatform): string {
  return platform.startsWith('windows') ? 'Windows protected storage' : 'this system’s protected store';
}

export const WHERE = {
  pairingPrompt: (platform: ClientBundlePlatform): StepWhereInfo => ({
    runsOn: 'The computer where the agent runs',
    in: 'The agent’s chat',
    changes: `Downloads the client into a folder, adds the connector, the agent’s MCP entry, a sign-in task and telemetry; the token goes to ${custodyFor(platform)}`,
  }),
  pairingConfirm: {
    runsOn: 'This computer',
    in: 'This page',
    changes: 'Lets the token go to that computer',
  } as StepWhereInfo,
  pairingDone: {
    runsOn: 'This computer',
    in: 'This page',
    changes: 'Nothing: it shows which computer connected',
  } as StepWhereInfo,
  installLine: {
    runsOn: 'The computer where the agent runs',
    in: 'A terminal on that computer, not the agent’s chat',
    changes: 'Installs the connector: the token goes to Windows protected storage, plus the agent’s MCP entry, a sign-in task and telemetry',
  } as StepWhereInfo,
  installerToken: {
    runsOn: 'The computer where the agent runs',
    in: 'The installer’s hidden prompt, when step 1 asks for it',
    changes: 'Nothing until the installer stores it',
  } as StepWhereInfo,
  bootstrapAfterInstall: {
    runsOn: 'The computer where the agent runs',
    in: 'The agent’s chat, after step 1 finishes',
    changes: 'Nothing on the computer: the agent opens its board session',
  } as StepWhereInfo,
  manualClient: {
    runsOn: 'The computer where the client runs',
    in: 'The client’s settings',
    changes: 'Adds the board to the client; the token is kept in the client’s settings or environment',
  } as StepWhereInfo,
  manualScript: {
    runsOn: 'Your CI job or server',
    in: 'Your CI or server secret store',
    changes: 'Stores the token as a secret for the job; nothing is installed',
  } as StepWhereInfo,
  makeToken: (name: string): StepWhereInfo => ({
    runsOn: 'This computer',
    in: `This board: My connections > ${name} > Advanced > Create credential`,
    changes: 'Makes the connection’s token, shown once',
  }),
  bootstrapAfterManual: {
    runsOn: 'The computer where the client runs',
    in: 'The agent’s chat, once the client is set up',
    changes: 'Nothing on the computer: the agent opens its board session',
  } as StepWhereInfo,
};

/** The one sentence beside the installer's token (design §2). */
export const INSTALLER_TOKEN_RULE = 'Paste it only at the installer’s hidden prompt, never in the agent’s chat.';

/** macOS and Linux (Verifier K6): a fact about the installer, never a ruling. */
export const INSTALLER_OTHER_OS_NOTE =
  'The installer does not run on macOS or Linux yet, so set the client up in its settings.';

/* ── Pair a computer (Verifier K1, owner-decision line D-47) ─────────── */

/**
 * Scopes that are given only through a step-up widening and are never carried
 * to a new device without one. `tasks:verify` is the Verifier seat's scope
 * (E1205); the harness set never names it, and this list is the second,
 * independent reason it cannot travel.
 */
export const STEP_UP_ONLY_SCOPES: readonly string[] = ['tasks:verify'];

/**
 * WHAT "PAIR A COMPUTER" RESERVES. The connection's current credential scopes,
 * cut to the harness set and to what the Account may delegate now, and never
 * a step-up-only scope. In the harness set's order, so the reservation is the
 * same whatever order the credential listed them in.
 *
 * It can only narrow: a scope the current credential lacks is not added back
 * (a connection the person narrowed stays narrow on the second computer), and
 * the board intersects again at reservation and at exchange.
 */
export function pairComputerScopes(
  credentialScopes: readonly string[],
  delegable: readonly string[],
): string[] {
  return HARNESS_CONNECTOR_SCOPES.filter((scope) => credentialScopes.includes(scope)
    && delegable.includes(scope)
    && !STEP_UP_ONLY_SCOPES.includes(scope));
}

export const PAIR_COMPUTER_LABEL = 'Pair a computer';

/** The two-token sentence the page must say (K1). */
export function pairComputerIntro(name: string): string {
  return `Connect another computer to ${name}. The first computer stays connected. Once this one pairs, ${name} has two tokens, one for each computer; you can revoke either under Advanced.`;
}

/** What the reservation carries, said before the code is made. */
export function pairComputerScopeSentence(count: number): string {
  return `The new computer's token gets ${count} scope${count === 1 ? '' : 's'}: this connection's current ones, limited to what a harness connection can be given and to what you may pass on now. A scope added with a step-up check, such as tasks:verify, is not copied; ask for it again from that computer.`;
}

/** Why a separate connection may be the better choice (K1: never steer to sharing). */
export const SEPARATE_CONNECTION_NOTE =
  'To give that computer a connection of its own instead, use Connect an agent with a new name.';

/**
 * K3: the reservation answer (or a later one) said device confirmation is
 * off. The code is cancelled and never shown; the manual path is a token made
 * on My connections and given to the installer at its hidden prompt.
 */
export function confirmationSwitchedOffNote(name: string, cancelled: boolean): string {
  const cancel = cancelled
    ? 'so the pairing code was cancelled and is not shown.'
    : `and the pairing code could not be cancelled, so it is not shown; cancel it under My connections > ${name} > Pair a computer > Revoke.`;
  return `Device confirmation was switched off on this board while you set this up, ${cancel} Set the computer up by hand instead: make a one-time token under My connections > ${name} > Advanced > Create credential.`;
}
