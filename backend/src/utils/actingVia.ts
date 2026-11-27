/**
 * The `via` claim: which door a request came through, as the ratified texts
 * that gate on it read it (CLI step-up design §7.3 "`via` mapping", B5;
 * slice CS-2).
 *
 * NOTES-MOC §4.4 admits `human-authored` only for `via = session`, and
 * DOCUMENT-DOOR §7.5 rests on "`via = session` + step-up is what stops an
 * agent". Both premises hold only if a CLI act session NEVER derives
 * `session`. It derives the REQUESTER's kind: the program that asked, which
 * on v1 is always a Connector (§4.2: Agent credentials cannot request). An act
 * session carries the approver's stored login session, and the login-session
 * classification admits it (ruling R5), so this is the one place that keeps
 * the two apart; anything that derives `via` must call it.
 */

export type ActingVia = 'session' | 'connector' | 'agent' | 'machine';

export interface ActingViaInput {
  /** The server-derived `req.authMethod`. */
  authMethod: string | undefined;
  /** The authenticated principal's kind (a bearer's own kind). */
  principalKind?: string | null;
  /** For a CLI act session: the requester principal's kind. */
  requesterKind?: string | null;
}

export function actingVia(input: ActingViaInput): ActingVia {
  switch (input.authMethod) {
    case 'session':
    case 'dashboard_jwt':
      return 'session';
    case 'cli_session':
      // The requester's kind, never `session` (B5). A requester that is not a
      // Connector cannot exist on v1; it still never maps to `session`.
      return input.requesterKind === 'agent' ? 'agent' : 'connector';
    case 'principal_api_key':
      return input.principalKind === 'agent' ? 'agent' : 'connector';
    default:
      return 'machine';
  }
}
