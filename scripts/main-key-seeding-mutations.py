#!/usr/bin/env python3
"""Mutation drill for the seed of an appointed Main's keys (RF-4 slice B,
card 93b9683b; owner rulings E697, E703, E717) and for the F2-MAIN design
mutants that the files of that slice carry.

Each control edits ONE literal anchor in a disposable copy of the tree, runs
its suite and requires the suite to go red at EXACTLY the predeclared set of
tests, for an assertion (not a compile error, a timeout or a crashed fixture).
No two controls of a suite share a set. The source tree is never edited: its
bytes are fingerprinted before and after.

  --suite seeding (the default)  backend/src/__tests__/mainKeySeedingLive.test.ts
      against a REAL disposable PostgreSQL through the production router. The
      controls withdraw, one at a time: the E717 seed on every appointment door
      (the owner-control core the approval runs too, m29; the OAuth Main
      transition), the keys in rotation grace, the seeded stamp (its E697 skip,
      the edit's stamp, rotation's copy, the seed's own stamp), the fail-closed
      narrowing of a new key and the fail-closed seed, the resolver's OAuth
      facts on My connections, the audit source of a disposition and of an
      appointment, the one source of an OAuth Main transition (resolver,
      disclosure, editor), the withdrawn receipt (m16), the stale review (m18),
      the boot read of the switch, the apply's decider reach (m27), and E755:
      a promotion skipping each kind of live credential (stamped, narrowed before
      the stamp, an OAuth-issued token), the receipt narrowed with no live token
      left, and the new key's stamp. Restoring the promotion's api-key-only
      credential filter has no observable mutant: an OAuth token is an api_key
      row. E776: a promotion skipping an mcp-pinned key (U1) and an unstamped key
      with an empty narrowing (U2), the E697 interaction both ways, rotation
      dropping the promotion's record, the narrowing of a holds:write key, and
      the reach to a key whose grace has lapsed. Round 2: the record dropping an
      earlier promotion's scopes or the credential's other metadata, a mixed
      holds:write key left un-narrowed, and E773: an edit taking a Main key off
      holds:write writing no narrowing.
  --suite resolver  backend/src/__tests__/mainAuthorityOpensCensus.test.ts (no
      database): the design mutants of DelegationService.scopesInForce (m3,
      m4, m5, m7, m22) and the request-path read of the switch. m2 (root in the
      base) has no single-anchor mutant: delegableScopes leaves root out of the
      base and effectiveScopes deletes it again, so removing either one alone
      changes nothing a test can see.
  --suite narrowing  backend/src/__tests__/s3MainNarrowingLive.test.ts: the
      design mutants of PrincipalService and the owner-control route (m9, m24,
      m25).

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/main-key-seeding-mutations.py [--suite resolver|narrowing] --output-dir /tmp/main-key-seeding-drill
  python3 scripts/main-key-seeding-mutations.py [--suite ...] --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SEEDING_SUITE = 'src/__tests__/mainKeySeedingLive.test.ts'
RESOLVER_SUITE = 'src/__tests__/mainAuthorityOpensCensus.test.ts'
NARROWING_SUITE = 'src/__tests__/s3MainNarrowingLive.test.ts'
EXECUTOR = 'backend/src/services/AuthorityEditExecutor.ts'
DELEGATION = 'backend/src/services/DelegationService.ts'
SWITCH = 'backend/src/utils/mainDerivationSwitch.ts'
PRINCIPAL = 'backend/src/services/PrincipalService.ts'
PRINCIPALS_ROUTE = 'backend/src/routes/principals.ts'
OWN_CONNECTORS = 'backend/src/services/OwnConnectorsService.ts'
ACCOUNT_CONTROL = 'backend/src/services/AccountControlService.ts'
AUTH = 'backend/src/middleware/auth.ts'
SERVER = 'backend/src/server.ts'
MAIN_KEY_SEED = 'backend/src/utils/mainKeySeed.ts'

# The seeding suite's tests, by title (assertionResults[].title).
APPROVAL = ('4.1 approval + 4.2: an identity.main_appointment decided by the owning admin Account seeds the api key, its graced '
            'predecessor and an any key to their stored lists, leaves the mcp key unseeded, and with the switch on none of them '
            'holds a *:admin scope')
OAUTH = ("4.1 OAuth transition: the transition seeds the OAuth Connector's any key to its stored list (shown by the review first), "
         'keeps the seed out of the receipt, and with the switch on the any key holds only its stored list while the OAuth token '
         'derives')
ROUTE = 'm29 / 4.1 route: the owner-control route seeds a live api key to its stored list and stamps it'
GRACE = ('4.2 + E755 leftover: the owner-control route seeds a key in rotation grace; after a user to operator promotion with the '
         'switch on, the graced and the live key still hold only their stored list')
LIFT = ('4.3 lift: a lift on a seeded key survives two E697 runs, an unstamped key with a narrowing is left alone, and an untouched '
        'unstamped key on an appointed Main is still seeded and stamped')
EDIT_STAMP = '4.3 edit stamp: an edit of an appointed Main key stamps it seeded'
EMPTIED = '4.3 emptied: a key the owner narrowed and then lifted back to an empty narrowing is not re-narrowed by E697'
ROTATION = '4.3 rotation: the successor of a stamped key carries the stamp, so E697 leaves its empty narrowing alone'
ISSUE = '4.5 issue: a new key on an appointed Main whose narrowing cannot be computed is refused and nothing is stored'
SEED_FAIL = ('4.5 seed: a seed whose chain cannot be resolved fails - the appointment is refused and nothing is appointed, and the '
             'E697 seed stops rather than skipping a Main')
MY_CONNECTIONS = ('4.6: with the switch on, My connections reports the same source and scopes as the request path for the keys of a '
                  'transitioned and of an untransitioned appointed Connector of OAuth origin')
DISPOSITION = ('4.7 disposition: with the switch on, the key of an untransitioned appointed Connector of OAuth origin records '
               'scopeSource credential on its Task disposition')
APPOINT_AUDIT = ('4.7 appointment: principal.owner_control records the source of the keys - credential with the switch off, '
                 'account-role with it on, and credential with it on for a Connector holding no live key')
FLAG_RESOLVER = ('4.8 resolver: with the switch on and no live receipt, a token flagged transitioned in its metadata stays at its '
                 'consent on the request path')
FLAG_DISCLOSURE = '4.8 disclosure: the same token is not disclosed as transitioned'
FLAG_EDITOR = '4.8 edit view: the editor reads the same token as its stored list, not as an account-role key'
M16 = ('m16: a withdrawn receipt is not honoured - after Remove Main and a plain re-appointment, with the switch on the token is '
       'back at its consent')
M18 = 'm18: a stale reviewToken is refused OAUTH_MAIN_TRANSITION_STALE and nothing is appointed, seeded or receipted'
BOOT = ('4.9: the server validates the switch at boot - conflicting env names stop the process before it binds; a consistent '
        'switch prints one line naming its mode')
M27 = ('m27 (identity.main_appointment): the apply refuses a decider who is not the owning Account of the Connector, and nothing '
       'is appointed or seeded')
P1 = ('E755 P1: a key seeded at appointment to the whole user role (empty narrowing, stamped), with the switch on, gains no '
      'scope through user to operator, to admin, a demotion and a re-promotion; an explicit widening with step-up still applies')
P2 = ('E755 P2: a new key on an appointed Main that asked for the whole user role (stamped by the new-key narrowing), with the '
      'switch on, gains no scope through the same promotions; an explicit widening with step-up still applies')
P3 = ('E755 P3: a key the owner lifted to the whole user role (stored tasks:read, empty narrowing, stamped), with the switch on, '
      'gains no scope through the same promotions; an explicit widening with step-up still applies')
P_OAUTH = ('E755 OAuth token: the live token of a transitioned OAuth Main (empty narrowing), with the switch on, gains no scope '
           'through the same promotions, and its receipt gains what the new role adds; an explicit widening with step-up still '
           'applies')
P_RECEIPT = ('E755 receipt: a live receipt with no live token left gains what the new role adds, so a fresh code exchange after '
             'user to admin holds no added scope and no *:admin')
P_OFF = 'E755 switch off: through the same promotions the P1, P2 and P3 keys and the OAuth token each hold exactly what they held before'
P_LEGACY = 'E755 legacy: a key narrowed before the stamp existed (unstamped, non-empty narrowing) gains what the new role adds'

E776_SEED = 'E776 + E697: U2 promoted and then seeded by E697 ends at its stored list and stamped, and a later E697 run leaves a lift alone'
E776_DECIDED = 'E776 + E697: a key narrowed before the stamp existed stays decided after a promotion, and a key edited between the promotion and the seed stays as edited'
E776_ROTATE = 'E776 + E697: the successor of a promoted unseeded key is still seeded by E697'
E776_REAPPOINT = 'E776 + E717: after a promotion a re-appointment seeds U2 to its stored list and leaves the mcp-pinned key at what the promotion left'
E776_U1 = 'E776 U1: an mcp-pinned key issued before the appointment, with the switch on, stays at the user role through user to operator, to admin, a demotion and a re-promotion, the act behind tasks:admin is refused, and an explicit widening with step-up still applies'
E776_U2 = 'E776 U2: an old api key with no stamp and an empty narrowing, with the switch on, stays at the user role through the same promotions, the act behind tasks:admin is refused, and an explicit widening with step-up still applies'
E776_DOOR = 'E776 decision door: an approved identity.role change narrows U1 and U2 in its own transaction, as the direct route does'
E776_HOLDS = 'E776 holds:write: a key that holds only holds:write never derives, so a promotion writes it no narrowing and it keeps what it holds'
E773_EXIT = 'E773 holds:write exit: a key issued holds:write on an appointed admin Main, after admin to user to admin or no role change, edited with step-up to tasks:read holds exactly tasks:read with the switch on and off, narrowed to the rest of the role and stamped'
E776_RECORD_UNION = 'E776 record: an unstamped key promoted viewer to user to admin records what both promotions added, so E697 still seeds it and stamps it'
E776_RECORD_METADATA = "E776 record: a promotion's record on an OAuth-issued token keeps every other metadata field"
E776_MIXED = 'E776 holds:write mixed: a key that stores holds:write beside other scopes gets the promoted scopes it stores in its narrowing and holds what it held, switch on and off'
E776_REACH = 'E776 reach: a promotion narrows a key in rotation grace and leaves a revoked key, an expired key and a key whose grace has lapsed untouched'
E776_OFF = 'E776 switch off: through the same promotions U1, U2 and an unseeded key that stores a scope only the new role allows each hold exactly what they held before'


SEEDING_CONTROLS = [
    ('m29 / 4.1: the appointment core (owner-control route and approval) writes no seed', EXECUTOR,
     "      ? await this.seedMainConnectorCredentials(client, connector.id, { seed: 'E717', actor: input.actor })",
     "      ? await this.seedMainConnectorCredentials(client, connector.id, { seed: 'E717', actor: input.actor, dryRun: true })"),
    ('4.1: the OAuth Main transition writes no seed', PRINCIPALS_ROUTE,
     "      seed: 'E717', actor: auditActorFromRequest(req),\n    });",
     "      seed: 'E717', actor: auditActorFromRequest(req), dryRun: true,\n    });"),
    ('4.2: the seed skips keys in rotation grace', EXECUTOR,
     "          AND (grace_until IS NULL OR grace_until > clock_timestamp())\n          AND (expires_at IS NULL OR expires_at > clock_timestamp())\n        ORDER BY created_at ASC, id ASC${options.dryRun",
     "          AND grace_until IS NULL\n          AND (expires_at IS NULL OR expires_at > clock_timestamp())\n        ORDER BY created_at ASC, id ASC${options.dryRun"),
    ('4.3: E697 overwrites every decided key', EXECUTOR,
     "      if (options.seed === 'E697' && narrowingDecided(row)) {",
     "      if (options.seed === 'E697' && narrowingDecided(row) && false) {"),
    ('4.3: E697 ignores the seeded stamp', MAIN_KEY_SEED,
     "  if (metadata[SEEDED_STAMP_KEY] !== undefined) return true;\n  const fromPromotion",
     "  const fromPromotion"),
    ("4.3: an edit of a Main key does not stamp it", EXECUTOR,
     "            `UPDATE principal_credentials SET narrowed_scopes = $2::jsonb, transport = $3, metadata = ${SEEDED_STAMP_SQL} WHERE id = $1`,",
     "            `UPDATE principal_credentials SET narrowed_scopes = $2::jsonb, transport = $3, metadata = metadata WHERE id = $1`,"),
    ("4.3: rotation drops the source's stamp", PRINCIPAL,
     "          ...(row.credential_metadata && typeof row.credential_metadata === 'object'",
     "          ...(false && row.credential_metadata && typeof row.credential_metadata === 'object'"),
    ('4.3: the seed writes no stamp', EXECUTOR,
     "          `UPDATE principal_credentials SET narrowed_scopes = $2::jsonb, metadata = ${SEEDED_STAMP_SQL} WHERE id = $1`,",
     "          `UPDATE principal_credentials SET narrowed_scopes = $2::jsonb, metadata = metadata WHERE id = $1`,"),
    ('4.5: an unresolvable chain issues the key un-narrowed', PRINCIPAL,
     "          throw new CredentialPolicyError(503, 'MAIN_NARROWING_UNRESOLVED',\n            'The credential was not issued: the delegation chain needed to narrow a key on an appointed Main could not be evaluated');",
     "          resolvedChain = { links: [], alive: false, deadReason: null };"),
    ('4.5: the seed reads an unresolvable chain as nothing to seed', EXECUTOR,
     "    const chain = await delegationService.resolveChain(connectorId, client);\n    if (!chain.alive || !isAppointedMainConnector(chain)) return [];",
     "    const chain = await delegationService.resolveChain(connectorId, client).catch(() => null);\n    if (!chain || !chain.alive || !isAppointedMainConnector(chain)) return [];"),
    ("4.6: My connections builds its chain without the resolver's OAuth facts", OWN_CONNECTORS,
     "        ...(row.has_oauth_credential ? { hasOauthCredential: true } : {}),\n        ...(row.has_live_oauth_main_transition ? { hasLiveOauthMainTransition: true } : {}),\n      };\n      connectorLinksById",
     "      };\n      connectorLinksById"),
    ('4.7: a disposition takes its source from the switch', ACCOUNT_CONTROL,
     "      ? delegationService.scopesInForce(chain, credential.rows[0], chain.links[chain.links.length - 1].role).source",
     "      ? (process.env.RELAYHALL_MAIN_DERIVATION === 'on' && chain ? 'account-role' as const : 'credential' as const)"),
    ('4.7: an appointment takes its source from the switch', EXECUTOR,
     "        scopeSource: Object.values(keySources).includes('account-role') ? 'account-role' : 'credential',",
     "        scopeSource: input.enabled && isMainDerivationEnabled() ? 'account-role' : 'credential',"),
    ('4.8: the resolver honours a credential-metadata transition flag', DELEGATION,
     "    const hasLiveTransition = acting?.hasLiveOauthMainTransition === true;",
     "    const hasLiveTransition = acting?.hasLiveOauthMainTransition === true || metadata.oauth_main_transitioned === true;"),
    ('4.8: disclosure honours a credential-metadata transition flag', AUTH,
     "      oauthMainTransition: chain.links[0]?.hasLiveOauthMainTransition === true,",
     "      oauthMainTransition: chain.links[0]?.hasLiveOauthMainTransition === true || authenticated.credential.metadata?.oauth_main_transitioned === true,"),
    ('4.8: the editor honours a credential-metadata transition flag', EXECUTOR,
     "  const hasLiveTransition = acting?.hasLiveOauthMainTransition === true;",
     "  const hasLiveTransition = acting?.hasLiveOauthMainTransition === true || metadata.mainDerivation === 'v1';"),
    ('m16: a withdrawn receipt is honoured', DELEGATION,
     "              AND omt.withdrawn_at IS NULL\n         )",
     "              AND TRUE\n         )"),
    ('m18: a stale reviewToken is accepted', PRINCIPALS_ROUTE,
     "    if (req.body.reviewToken.trim() !== review.reviewToken) {",
     "    if (false) {"),
    ('4.9: the server does not read the switch at boot', SERVER,
     "try {\n  console.log(readMainDerivationSwitchAtBoot().line);\n} catch (err) {\n  logCaughtFailure('❌ BOOT REFUSED: the Main derivation switch is inconsistent', err);\n  process.exit(1);\n}",
     "void readMainDerivationSwitchAtBoot;"),
    ("m27: the apply skips the decider's reach over the Connector", EXECUTOR,
     "      || connector.parent_principal_id !== human.id || connector.legacy_identity || connector.bound_task_id\n      || requireActiveConnector && connector.status !== 'active') {\n      throw new MainAppointmentError(403,",
     "      || connector.legacy_identity || connector.bound_task_id\n      || requireActiveConnector && connector.status !== 'active') {\n      throw new MainAppointmentError(403,"),
    ('E755: a promotion skips a stamped credential whose narrowing is empty', EXECUTOR,
     "        const addedNarrowing = promotionNarrowing(row, gained);\n",
     "        if (parseJson<Record<string, unknown>>(row.metadata, {})[SEEDED_STAMP_KEY] !== undefined) continue;\n        const addedNarrowing = promotionNarrowing(row, gained);\n"),
    ('E755: a promotion skips a key narrowed before the stamp existed', EXECUTOR,
     "        const addedNarrowing = promotionNarrowing(row, gained);\n",
     "        if (parseJson<Record<string, unknown>>(row.metadata, {})[SEEDED_STAMP_KEY] === undefined && parseJson<Record<string, unknown>>(row.metadata, {}).promotion_narrowed_scopes === undefined && parseJson<string[]>(row.narrowed_scopes, []).length > 0) continue;\n        const addedNarrowing = promotionNarrowing(row, gained);\n"),
    ('E755: a promotion skips an OAuth-issued token', EXECUTOR,
     "        const addedNarrowing = promotionNarrowing(row, gained);\n",
     "        if (parseJson<Record<string, unknown>>(row.metadata, {}).issued_by === 'oauth') continue;\n        const addedNarrowing = promotionNarrowing(row, gained);\n"),
    ('E776 U1: a promotion skips an mcp-pinned key', EXECUTOR,
     "        const addedNarrowing = promotionNarrowing(row, gained);\n",
     "        if (String(row.transport ?? 'any') === 'mcp' && parseJson<Record<string, unknown>>(row.metadata, {}).issued_by !== 'oauth') continue;\n        const addedNarrowing = promotionNarrowing(row, gained);\n"),
    ('E776 U2: a promotion skips an unstamped key with an empty narrowing', EXECUTOR,
     "        const addedNarrowing = promotionNarrowing(row, gained);\n",
     "        if (String(row.transport ?? 'any') !== 'mcp' && parseJson<Record<string, unknown>>(row.metadata, {}).issued_by !== 'oauth' && parseJson<Record<string, unknown>>(row.metadata, {})[SEEDED_STAMP_KEY] === undefined && parseJson<Record<string, unknown>>(row.metadata, {}).promotion_narrowed_scopes === undefined && parseJson<string[]>(row.narrowed_scopes, []).length === 0) continue;\n        const addedNarrowing = promotionNarrowing(row, gained);\n"),
    ("E776 E697: a promotion's narrowing counts as decided", MAIN_KEY_SEED,
     "  const fromPromotion = parseJson<string[]>(metadata[PROMOTION_NARROWED_KEY], []);",
     "  const fromPromotion: string[] = [];"),
    ('E776 E697: a key a promotion touched is never decided by its narrowing', MAIN_KEY_SEED,
     "  return parseJson<string[]>(row.narrowed_scopes, []).some((scope) => !fromPromotion.includes(scope));",
     "  return fromPromotion.length === 0 && parseJson<string[]>(row.narrowed_scopes, []).length > 0;"),
    ("E776: rotation drops a promotion's record", PRINCIPAL,
     "          ...carriedPromotionRecord(row.credential_metadata),",
     "          ...(false ? carriedPromotionRecord(row.credential_metadata) : {}),"),
    ('E776: a promotion writes a narrowing on a holds:write key', MAIN_KEY_SEED,
     "  const reachable = stored.includes('holds:write') ? gained.filter((scope) => stored.includes(scope)) : gained;",
     "  const reachable = stored.includes('holds:write') ? gained : gained;"),
    ("E776 M1: the promotion's record drops what an earlier promotion added", MAIN_KEY_SEED,
     "  return { ...metadata, [PROMOTION_NARROWED_KEY]: [...new Set([...earlier, ...added])] };",
     "  return { ...metadata, [PROMOTION_NARROWED_KEY]: [...new Set([...earlier.filter(() => false), ...added])] };"),
    ("E776 M2: the promotion's record write drops the credential's other metadata", MAIN_KEY_SEED,
     "  return { ...metadata, [PROMOTION_NARROWED_KEY]: [...new Set([...earlier, ...added])] };",
     "  return { [PROMOTION_NARROWED_KEY]: [...new Set([...earlier, ...added])] };"),
    ('E776 M9: a mixed holds:write key gets no narrowing on the promoted scopes it stores', MAIN_KEY_SEED,
     "  const reachable = stored.includes('holds:write') ? gained.filter((scope) => stored.includes(scope)) : gained;",
     "  const reachable = stored.includes('holds:write') ? gained.filter(() => false) : gained;"),
    ('E773: an edit taking a Main key off holds:write writes no narrowing', EXECUTOR,
     "        const leavingHolds = await this.narrowingLeavingHoldsWrite(client, object, target.scopes);",
     "        const leavingHolds = false ? await this.narrowingLeavingHoldsWrite(client, object, target.scopes) : null;"),
    ('E776: a promotion reaches a key whose grace has lapsed', EXECUTOR,
     "            AND (grace_until IS NULL OR grace_until > clock_timestamp())\n            AND (expires_at IS NULL OR expires_at > NOW())",
     "            AND (expires_at IS NULL OR expires_at > NOW())"),
    ('E755: a promotion narrows the receipt only in step with a live credential', EXECUTOR,
     "        const adds = gained;",
     "        const adds = receiptNarrowed.length > 0 || out.some((k) => k.connectorId === connectorId) ? gained : [];"),
    ('E703: a new key on an appointed Main is not stamped', PRINCIPAL,
     "          metadata = { ...metadata, [SEEDED_STAMP_KEY]: new Date().toISOString() };",
     "          metadata = { ...metadata };"),
]

RESOLVER_CONTROLS = [
    ('m3: every two-link Connector derives', DELEGATION,
     "    const appointed = isAppointedMainConnector(chain);\n    const acting = chain.links[0];",
     "    const appointed = chain.links.length === 2;\n    const acting = chain.links[0];"),
    ('m4: an Agent derives', DELEGATION,
     "    const deriving =\n      appointed &&",
     "    const deriving =\n      (appointed || acting?.kind === 'agent') &&"),
    ('m5: a holds:write key derives', DELEGATION,
     "    const holdsWrite = stored.includes('holds:write');",
     "    const holdsWrite = false;"),
    ('m7: the switch is ignored', DELEGATION,
     "      appointed &&\n      isMainDerivationEnabled() &&",
     "      appointed &&\n      true &&"),
    ('m22: the stored fallback ignores the narrowing', DELEGATION,
     "    const storedMinusNarrowed = stored.filter((s) => !narrowedSet.has(s));",
     "    const storedMinusNarrowed = stored;"),
    ('4.9: a request-path read throws on conflicting env names', SWITCH,
     "  try {\n    return readMainDerivationSwitch(env).enabled;\n  } catch {\n    return false;\n  }",
     "  return readMainDerivationSwitch(env).enabled;"),
]

NARROWING_CONTROLS = [
    ('m9: rotation omits the narrowing', PRINCIPAL,
     "        narrowedScopes: parseScopes(row.narrowed_scopes),\n        label: (row.label as string | null) ?? null,",
     "        narrowedScopes: [],\n        label: (row.label as string | null) ?? null,"),
    ('m24: a new key on an appointed Main skips E703', PRINCIPAL,
     "          narrowedScopes = mainRoleBase(account?.role ?? null).filter((s) => !input.scopes.includes(s)).sort();",
     "          narrowedScopes = mainRoleBase(account?.role ?? null).filter(() => false);"),
    ('m25: appointment without a step-up', PRINCIPALS_ROUTE,
     "    const stepUp = req.body.enabled\n      ? await stepUpService.consume(client, {\n          token: typeof req.body?.stepUpToken === 'string' ? req.body.stepUpToken : '',\n          principalId: human.id,\n          action: 'principal.owner_control',",
     "    const stepUp = false\n      ? await stepUpService.consume(client, {\n          token: typeof req.body?.stepUpToken === 'string' ? req.body.stepUpToken : '',\n          principalId: human.id,\n          action: 'principal.owner_control',"),
]

# Each control's must-fail set, from a --discover run on the slice head, then checked by hand against
# what the control withdraws (a set that names a test the control cannot reach is a finding, not a declaration).
# The resolver and narrowing suites' tests, by title (they live in suites this drill does not own).
R_RF_4_DRILL_M3_WITH_THE_S = 'RF-4 drill m3: with the switch on, a two-link Connector that is not an appointed Main keeps its stored scopes'
R_D3_D4_M22_NARROWED_SCOPE = 'd3 & d4 & m22: narrowed_scopes subtracts from derived set when deriving AND from stored set when switch is off or Main is removed'
R_M3_SCOPESINFORCE_NEVER_L = 'm3: scopesInForce NEVER leaves *:admin on an Agent under an admin Account Main'
R_D5_M4_M5_NON_MAIN_CONNEC = 'd5 & m4 & m5: non-Main Connectors, holds:write keys, and untransitioned OAuth keys keep stored scopes'
R_RF_4_DRILL_M7_WITH_THE_S = 'RF-4 drill m7: with the switch off, an appointed Main keeps its stored scopes'
R_RF_4_DRILL_M22_WITH_THE = 'RF-4 drill m22: with the switch off, a narrowed scope is subtracted from the stored scopes of a Connector that is not a Main'
R_REVIEW_4_9_A_REQUEST_PAT = 'review 4.9: a request-path read never throws on conflicting env names and falls closed to off; the boot read refuses them and names the mode in one line'
N_D8_M9_M11_ROTATION_PRESE = 'd8 & m9 & m11: rotation preserves narrowed_scopes on both new and graced keys; old record without scopeSource reverts scopes only; E697 seed script seeds api/any keys, leaves mcp key untouched, is idempotent, and admits future scopes'
N_D15_M24_E703_PINNED_MAIN = 'd15 & m24 (E703): pinned Main files api credential request for one scope; decider view states real resulting scope set and pin; collected key and direct-issued key bind narrowed_scopes = base minus asked'
N_D19_M25_M29_E705_E717_AP = 'd19 & m25 & m29 (E705, E717): appointing Main requires step-up bound to principal.owner_control; removal needs none; appointment seeds existing non-MCP keys while MCP key derives in full; re-appointment seeds again and drops an earlier lift'

DECLARED = {
    'seeding': {
        'm29 / 4.1: the appointment core (owner-control route and approval) writes no seed': [APPROVAL, E776_REAPPOINT, GRACE, P1, P3, P_OFF, ROUTE],
        '4.1: the OAuth Main transition writes no seed': [MY_CONNECTIONS, OAUTH],
        '4.2: the seed skips keys in rotation grace': [APPROVAL, E776_ROTATE, GRACE],
        '4.3: E697 overwrites every decided key': [E776_DECIDED, E776_SEED, EMPTIED, LIFT, ROTATION],
        '4.3: E697 ignores the seeded stamp': [EMPTIED, ROTATION],
        '4.3: an edit of a Main key does not stamp it': [EDIT_STAMP, EMPTIED, ROTATION],
        "4.3: rotation drops the source's stamp": [ROTATION],
        '4.3: the seed writes no stamp': [APPROVAL, E776_REAPPOINT, E776_RECORD_UNION, E776_ROTATE, E776_SEED, LIFT, OAUTH, P1, P_OFF, ROUTE],
        '4.5: an unresolvable chain issues the key un-narrowed': [ISSUE],
        '4.5: the seed reads an unresolvable chain as nothing to seed': [SEED_FAIL],
        "4.6: My connections builds its chain without the resolver's OAuth facts": [MY_CONNECTIONS],
        '4.7: a disposition takes its source from the switch': [DISPOSITION],
        '4.7: an appointment takes its source from the switch': [APPOINT_AUDIT],
        '4.8: the resolver honours a credential-metadata transition flag': [FLAG_RESOLVER],
        '4.8: disclosure honours a credential-metadata transition flag': [FLAG_DISCLOSURE],
        '4.8: the editor honours a credential-metadata transition flag': [FLAG_EDITOR],
        'm16: a withdrawn receipt is honoured': [M16],
        'm18: a stale reviewToken is accepted': [M18],
        '4.9: the server does not read the switch at boot': [BOOT],
        "m27: the apply skips the decider's reach over the Connector": [M27],
        'E755: a promotion skips a stamped credential whose narrowing is empty': [GRACE, P1, P2, P3],
        'E755: a promotion skips a key narrowed before the stamp existed': [E776_DECIDED, P_LEGACY],
        'E755: a promotion skips an OAuth-issued token': [E776_RECORD_METADATA, P_OAUTH],
        'E776 U1: a promotion skips an mcp-pinned key': [E776_DOOR, E776_REAPPOINT, E776_U1],
        'E776 U2: a promotion skips an unstamped key with an empty narrowing': [E776_DOOR, E776_MIXED, E776_OFF, E776_REACH, E776_RECORD_UNION, E776_ROTATE, E776_SEED, E776_U2],
        "E776 E697: a promotion's narrowing counts as decided": [E776_RECORD_UNION, E776_ROTATE, E776_SEED],
        'E776 E697: a key a promotion touched is never decided by its narrowing': [E776_DECIDED],
        "E776: rotation drops a promotion's record": [E776_ROTATE],
        'E776: a promotion writes a narrowing on a holds:write key': [E776_HOLDS, E776_MIXED],
        "E776 M1: the promotion's record drops what an earlier promotion added": [E776_RECORD_UNION],
        "E776 M2: the promotion's record write drops the credential's other metadata": [E776_RECORD_METADATA],
        'E776 M9: a mixed holds:write key gets no narrowing on the promoted scopes it stores': [E776_MIXED],
        'E773: an edit taking a Main key off holds:write writes no narrowing': [E773_EXIT],
        'E776: a promotion reaches a key whose grace has lapsed': [E776_REACH],
        'E755: a promotion narrows the receipt only in step with a live credential': [P_RECEIPT],
        'E703: a new key on an appointed Main is not stamped': [P2, P_OFF],
    },
    'resolver': {
        'm3: every two-link Connector derives': [R_RF_4_DRILL_M3_WITH_THE_S, R_D3_D4_M22_NARROWED_SCOPE],
        'm4: an Agent derives': [R_M3_SCOPESINFORCE_NEVER_L],
        'm5: a holds:write key derives': [R_D5_M4_M5_NON_MAIN_CONNEC],
        'm7: the switch is ignored': [R_RF_4_DRILL_M7_WITH_THE_S, R_D3_D4_M22_NARROWED_SCOPE],
        'm22: the stored fallback ignores the narrowing': [R_RF_4_DRILL_M22_WITH_THE, R_D3_D4_M22_NARROWED_SCOPE],
        '4.9: a request-path read throws on conflicting env names': [R_REVIEW_4_9_A_REQUEST_PAT],
    },
    'narrowing': {
        'm9: rotation omits the narrowing': [N_D8_M9_M11_ROTATION_PRESE],
        'm24: a new key on an appointed Main skips E703': [N_D15_M24_E703_PINNED_MAIN],
        'm25: appointment without a step-up': [N_D19_M25_M29_E705_E717_AP],
    },
}

SUITES = {
    'seeding': (SEEDING_SUITE, SEEDING_CONTROLS, True),
    'resolver': (RESOLVER_SUITE, RESOLVER_CONTROLS, False),
    'narrowing': (NARROWING_SUITE, NARROWING_CONTROLS, True),
}

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')


def once(text, anchor, replacement):
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def fingerprints(tree):
    found = {}
    for path in tree.rglob('*'):
        relative = path.relative_to(tree)
        if path.is_file() and not any(part in IGNORED for part in relative.parts) and not path.name.endswith('.log'):
            found[str(relative)] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def require_disposable_database():
    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search('test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable local test database')


def run_suite(copy, out, label, suite, needs_db):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--runTestsByPath', suite, '--json', f'--outputFile={report}']
    if needs_db:
        command.insert(3, '--testPathIgnorePatterns=/node_modules/')
    env = dict(os.environ)
    if not needs_db:
        env.pop('RELAYHALL_TEST_DB_URL', None)
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=1500, env=env).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])
             if a.get('status') != 'pending']
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--discover', action='store_true',
                        help="record each control's red set instead of checking it (writes discovered.json in --output-dir)")
    parser.add_argument('--suite', choices=sorted(SUITES), default='seeding')
    parser.add_argument('--control', action='append', help='with --discover: only the controls whose name starts with this')
    args = parser.parse_args()
    suite, controls, needs_db = SUITES[args.suite]
    if args.control:
        if not args.discover:
            raise SystemExit('--control selects controls for --discover only; a strict run runs every control')
        controls = [c for c in controls if any(c[0].startswith(prefix) for prefix in args.control)]
    declared = DECLARED[args.suite]

    for _, path, anchor, replacement in controls:
        once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    if not args.discover:
        sets = [frozenset(declared.get(c[0], [])) for c in controls]
        if any(not s for s in sets) or len(set(sets)) != len(sets):
            raise SystemExit('every control must declare a non-empty must-fail set that no other control shares')
    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'mustFail': sorted(declared.get(c[0], []))} for c in controls], indent=2))
        return

    if needs_db:
        require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='main-key-seeding-drill-'))
    receipts = []
    discovered = {}
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        modules_link = copy / 'backend/node_modules'
        modules_target = (ROOT / 'backend/node_modules').resolve()
        if os.name == 'nt':
            subprocess.run(['cmd', '/c', 'mklink', '/J', str(modules_link), str(modules_target)],
                           check=True, stdout=subprocess.DEVNULL)
        else:
            modules_link.symlink_to(modules_target, target_is_directory=True)

        code, tests, suite_messages = run_suite(copy, out, 'baseline', suite, needs_db)
        titles = [t['title'] for t in tests]
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            for t in tests:
                if t['status'] != 'passed':
                    message = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(t.get('failureMessages', [])))
                    message = re.sub(r'rh_[A-Za-z0-9_.-]+', 'rh_<redacted>', message)
                    print(f"baseline {t['status']}: {t['title']}\n  " + '\n  '.join(message.splitlines()[:12]), flush=True)
            if not tests:
                print('baseline ran no tests (exit ' + str(code) + '): '
                      + re.sub(r'rh_[A-Za-z0-9_.-]+', 'rh_<redacted>', suite_messages)[:1500], flush=True)
            raise SystemExit('baseline is not green')
        if len(set(titles)) != len(titles):
            raise SystemExit('two tests share a title, so a declared title would not name one test')
        if not args.discover:
            for name, _, _, _ in controls:
                if not set(declared[name]) <= set(titles):
                    raise SystemExit(f'a declared test is absent from the suite: {sorted(set(declared[name]) - set(titles))}')

        for index, (name, path, anchor, replacement) in enumerate(controls, start=1):
            target = copy / path
            original = target.read_text(encoding='utf-8')
            target.write_text(once(original, anchor, replacement), encoding='utf-8')
            try:
                code, tests, suite_messages = run_suite(copy, out, f'control-{index}', suite, needs_db)
            finally:
                target.write_text(original, encoding='utf-8')
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            clean = code != 0 and [t['title'] for t in tests] == titles \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) or 'Expected' in '\n'.join(t.get('failureMessages', []))
                        for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            if args.discover:
                discovered[name] = sorted(failed)
                (out / 'discovered.json').write_text(json.dumps(discovered, indent=2))
                print(f"{'RED ' if clean and failed else 'MISS'} {name} -> {len(failed)}: {sorted(failed)}", flush=True)
                continue
            must_fail = set(declared[name])
            semantic = clean and failed == must_fail
            receipts.append({'control': name, 'file': path, 'mustFail': sorted(must_fail), 'failed': sorted(failed), 'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}", flush=True)
            if not semantic:
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        if os.name == 'nt' and (copy / 'backend/node_modules').exists():
            os.rmdir(copy / 'backend/node_modules')
        shutil.rmtree(copy, ignore_errors=True)
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(),
            'controls': len(receipts) if not args.discover else len(discovered),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    if args.discover:
        print(f'discovered {len(discovered)} controls; review discovered.json before declaring it')
        return
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
