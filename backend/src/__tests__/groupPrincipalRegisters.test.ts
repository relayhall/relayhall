/**
 * Card 20f40e40 — AZ-A12 build 1, control C-3: the two REGISTERS that keep a
 * Group principal from being admitted by negation.
 *
 * Clause 1 adds a fourth principal kind. Every place the code compares a kind
 * was written when there were three, and a test such as `kind === 'agent'`
 * that refuses one kind ADMITS every other one, a Group included. Such a
 * reader on a caller-supplied target is a defect until a named refusal stands
 * in front of it (or a migration 146 backstop makes the Group unreachable
 * there). Two registers make that a property the tree cannot drift from:
 *
 *   (1) THE KIND-READER REGISTER. A census of every kind comparison in
 *       backend/src (tests and migrations excluded), VALUE-SCOPED: each entry
 *       is the exact trimmed source line, with its classification and the
 *       reason it is safe. A new kind comparison, an edited one, or a removed
 *       one turns its file's case red until it is classified here.
 *   (2) THE PATH-ID ROUTE REGISTER. Every route declared in routes/principals.ts
 *       and routes/groups.ts, classified. Every /principals/:id MUTATION must
 *       run the Group guard as its FIRST statement, naming its own route; the
 *       ownership-status act must canonicalize the Group id before it spends a
 *       step-up (the step-up store compares ids as text).
 *
 * The census command (the regular expression below) is printed by the first
 * test so a reviewer can rerun it: it matches `kind` followed by a comparison
 * against a principal kind literal, or `kind IN (`.
 */
import fs from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..');
export const KIND_COMPARISON = /\bkind\s*(===|!==|==|!=|=|<>)\s*'(human|agent|service|group)'|\bkind\s+(NOT\s+)?IN\s*\(/;

type KindReaderClass =
  | 'REFUSES_GROUP'       // a named refusal of a Group principal (clause 3)
  | 'GUARDED_NEGATION'    // a negation on a target that a named Group refusal precedes
  | 'ALLOWLIST'           // admits only the kinds it names; a Group is never one of them
  | 'ACTING_CHAIN'        // reads the ACTING identity or its chain; a Group never authenticates (clause 3a)
  | 'NOT_A_GROUP_ROW'     // reads a row the schema keeps from naming a Group (migration 146)
  | 'GROUP_SELF'          // a Group statement about its OWN principal row
  | 'BACKSTOPPED_FLAGGED' // admits a Group by negation; the migration 146 backstop refuses the write, not by name
  | 'PROSE'               // a comment
  | 'OTHER_VOCABULARY';   // a `kind` that is not a principal kind

/** [file under backend/src, exact trimmed line, class, why it is safe] */
export const KIND_READER_REGISTER: Array<[string, string, KindReaderClass, string]> = [
  ["services/gateway/GatewayInstallationService.ts", "|| row.kind !== 'human'", 'ALLOWLIST', "F8 E743: only an active human Account holding root may bind installations or raise room clearances"],
  ["services/gateway/GatewayVerificationService.ts", "if (!subj || subj.kind !== 'human' || subj.status !== 'active' || subj.terminated_at !== null", 'ALLOWLIST', "F8 E743: only active non-legacy human Accounts may link chat identities"],
  ["services/gateway/GatewayVerificationService.ts", "if (!subj || subj.kind !== 'human' || subj.status !== 'active' || subj.terminated_at !== null", 'ALLOWLIST', "F8 E743: only active non-legacy human Accounts may link chat identities"],
  ["services/gateway/GatewayVerificationService.ts", "if (!subj || subj.kind !== 'human' || subj.status !== 'active' || subj.terminated_at !== null", 'ALLOWLIST', "F8 E743: only active non-legacy human Accounts may link chat identities"],
  ["services/KnowledgeArmEvaluator.ts", "&& links[1]?.kind === 'human'", 'ACTING_CHAIN', "F8 E944: gateway_obo 2-link delegation chain ends at an active human Account"],
  ["routes/identityLinks.ts", "if (req.principal.kind === 'human' && !req.principal.parentPrincipalId && !req.principal.legacyIdentity) {", 'ACTING_CHAIN', "F8: authenticated human Account reading own platform links"],
  ["routes/identityLinks.ts", "} else if (req.principal.kind === 'service' && req.principal.parentPrincipalId) {", 'ACTING_CHAIN', "F8: appointed Main Connector resolving controller account for own platform links"],
  ["routes/identityLinks.ts", "if (req.principal.kind !== 'human' || req.principal.parentPrincipalId || req.principal.legacyIdentity) {", 'ACTING_CHAIN', "F8: unlinking own platform identity requires an active human Account"],
  ["services/KnowledgeRepositoryChangeTargets.ts", "`SELECT id FROM principals WHERE id = $1 AND kind = 'human' AND parent_principal_id IS NULL AND NOT legacy_identity`, [viewer.principalId])).rows[0]?.id ?? null);", 'ALLOWLIST', "repository map RM-1: a repository decider is a human Account acting as itself"],
  ["services/KnowledgeRepositoryService.ts", "FROM principals me WHERE me.id = $1::uuid AND me.kind = 'human' AND me.status = 'active' AND me.parent_principal_id IS NULL`,", 'ALLOWLIST', "repository map RM-1: a Group owner row confers target authority only on a human Account"],
  ["middleware/sharedAuthorization.ts", "if ((required === 'tasks:write' || required === 'tasks:verify') && actingLink?.kind === 'agent'", 'ACTING_CHAIN', "AZ-A10 / E1113 checks the bound verifier Agent's acting chain before route dispatch"],
  ["services/AccessProfileService.ts", "if (row.kind === 'group') {", 'REFUSES_GROUP', "clause 3(e): GROUP_PRINCIPAL_NOT_A_GRANTEE for a principal assignee"],
  ["services/AccessProfileService.ts", "if (row.kind === 'agent' && !row.parent_principal_id && !row.legacy_identity) {", 'GUARDED_NEGATION', "the Group refusal above runs first"],
  ["services/AccessProfileService.ts", "if (row.kind === 'agent') {", 'GUARDED_NEGATION', "the Group refusal above runs first"],
  ["services/AccessVehicleService.ts", "WHERE c.principal_id = $1 AND p.kind = 'agent' AND p.status = 'active'", 'ALLOWLIST', "only active Agent credentials drive expiry synchronization"],
  ["services/AccessVehicleService.ts", "const agentCredential = principal.kind === 'agent' && !input.credentialExpiresAt", 'ALLOWLIST', "role grant creation first admits only agent, human or service principals"],
  ["services/AccessVehicleService.ts", "const expiry = principal.kind === 'agent'", 'ALLOWLIST', "role grant creation first admits only agent, human or service principals"],
  ["services/AccessVehicleService.ts", "if (holder?.kind === 'agent') {", 'NOT_A_GROUP_ROW', "redateRole is reached from validated Task role assignments; Group role columns are schema-refused"],
  ["services/AccessVehicleService.ts", "if (principal.kind === 'agent' && expiry === undefined) {", 'ALLOWLIST', "role grant creation first admits only agent, human or service principals"],
  ["services/AccessVehicleService.ts", "if (principal.kind === 'agent' && input.roleGrantExpiry !== undefined) {", 'ALLOWLIST', "role grant creation first admits only agent, human or service principals"],
  ["services/AccessVehicleService.ts", "if (principal.kind === 'human' && ADMINISTRATOR_ROLES.has(String(principal.role || '').toLowerCase())) {", 'ALLOWLIST', "role grant creation first admits only agent, human or service principals"],
  ["services/AccountControlService.ts", "if (links.length === 1 && acting.kind === 'human' && !acting.parentPrincipalId) return acting.principalId;", 'ACTING_CHAIN', "the acting chain"],
  ["services/AccountControlService.ts", "if (links.length !== 2 || acting.kind !== 'service' || acting.boundTaskId", 'ACTING_CHAIN', "the acting chain"],
  ["services/ProductMetricsService.ts", "if (!chain.alive || chain.links.length !== 2 || acting.kind !== 'service'", 'ACTING_CHAIN', "the metrics collector must be a direct Connector in the live Account chain"],
  ["services/AccountControlService.ts", "|| parent.kind !== 'human' || parent.parentPrincipalId", 'ACTING_CHAIN', "the acting chain"],
  ["services/AccountControlService.ts", "if (chain.links[0].kind === 'human') {", 'ACTING_CHAIN', "the acting chain"],
  ["services/AccountPasswordService.ts", "if (target.kind !== 'human') {", 'ALLOWLIST', "humans only; the /principals/:id password routes refuse a Group first"],
  ["services/AccountPasswordService.ts", "if (!principal || principal.kind !== 'human' || principal.status !== 'active') {", 'ALLOWLIST', "humans only"],
  ["services/AgentLifecycleService.ts", "if (!row || row.kind !== 'agent' || row.legacy_identity) return { extended: false, blockedReason: null };", 'ALLOWLIST', "Agents only"],
  ["services/AgentLifecycleService.ts", "AND p.kind = 'agent' AND NOT p.legacy_identity", 'ALLOWLIST', "Agents only"],
  ["services/AgentMintService.ts", "// The minted Agent (\u00a78.1): kind='agent', FIXED minimal role (NULL \u2014 never", 'PROSE', "comment"],
  ["services/AgentMintService.ts", "WHERE p.kind = 'agent' AND p.bound_task_id = $1 AND p.status = 'active'", 'ALLOWLIST', "Agents only"],
  ["services/KnowledgeNoteEraseChangeTargets.ts", "return (await q.query(`SELECT 1 FROM principals WHERE id = $1 AND kind = 'agent'`, [principalId])).rows.length > 0;", 'ALLOWLIST', "Agents only: an Agent never files a note erasure on the administrator arm (note erase design section 2.1)"],
  ["services/ApprovalService.ts", "if (requester.kind === 'agent') {", 'ACTING_CHAIN', "the acting requester"],
  ["services/ApprovalService.ts", "if (account.kind !== 'human' || account.parentPrincipalId) {", 'ALLOWLIST', "the chain-root Account: humans only (clause 3g)"],
  ["services/ApprovalService.ts", "if (kind === 'credential' && requester.kind !== 'service') {", 'ALLOWLIST', "the acting requester: Connectors only"],
  ["services/ApprovalService.ts", "if (objects !== 'parent' && Array.isArray(objects) && objects.length === 0 && row.kind === 'agent'", 'NOT_A_GROUP_ROW', "a minted Agent row carrying own_expression; a Group carries none (principals_group_shape)"],
  ["services/ApprovalService.ts", "clauses.push(`a.requester_principal_id <> $1 AND rp.kind = 'service'`);", 'ACTING_CHAIN', "My requests (aa3f2a58) filedBy: narrows the viewer's own requester chain to its Connectors or its Agents; a Group never files a request"],
  ["services/ApprovalService.ts", "clauses.push(`a.requester_principal_id <> $1 AND rp.kind = 'agent'`);", 'ACTING_CHAIN', "My requests (aa3f2a58) filedBy: narrows the viewer's own requester chain to its Connectors or its Agents; a Group never files a request"],
  ["services/AssignedClaimAuthority.ts", "return Boolean(links && links.length > 1 && links[0].kind === 'service' && !links[0].legacyIdentity", 'ACTING_CHAIN', "the acting chain"],
  ["services/AssignedClaimAuthority.ts", "AND claim_descriptor.retired_at IS NULL AND claim_principal.kind='service'", 'ALLOWLIST', "services only"],
  ["services/AuthorizationRepository.ts", "WHERE rc.parent_principal_id IS NULL AND rc.kind='human' AND rc.alive", 'ALLOWLIST', "humans only"],
  ["services/AccessMapService.ts", "WHERE parent_principal_id IS NULL AND kind = 'human' AND alive AND $2::uuid IN (role_id, id)", 'ALLOWLIST', "humans only (access-map why mirror of the evidence audience, card a82bd9df)"],
  ["services/AuthorityEditExecutor.ts", "WHERE p.parent_principal_id = $1 AND p.kind = 'agent' AND p.status = 'active'", 'ALLOWLIST', "the narrow-all act (AZ-A13 clause 9h): the Connector's live Agents only"],
  ["services/AuthorityEditExecutor.ts", "accountRole = top && !top.parentPrincipalId && top.kind === 'human' ? (top.role ?? null) : null;", 'ALLOWLIST', "F2-MAIN S3 (E691): the owning Account of a Main Connector chain is a parentless human Account"],
  ["services/AuthorityEditExecutor.ts", "const accountRole = top && !top.parentPrincipalId && top.kind === 'human' ? (top.role ?? null) : null;", 'ALLOWLIST', "E773: the owning Account whose role an edit taking a Main key off holds:write narrows against is a parentless human Account"],
  ["services/AuthorityEditExecutor.ts", "if (!account || account.kind !== 'human' || account.parentPrincipalId || !account.role) return [];", 'ALLOWLIST', "F2-MAIN S3 (E697/E717): Main Connector narrowing seeds only under a parentless human Account"],
  ["services/AuthorityEditExecutor.ts", "WHERE p.kind = 'service'", 'ALLOWLIST', "F2-MAIN S3 (E697): pre-switch seed selects appointed Main service Connectors only"],
  ["services/AuthorityEditExecutor.ts", "WHERE kind = 'service' AND parent_principal_id = $1 AND owner_control_account_id = $1", 'ALLOWLIST', "E755: a role promotion narrows the keys of the Account's appointed Main service Connectors only"],
  // RF-1 (section 8.3): the Main appointment core shared by owner-control and identity.main_appointment.
  ["services/AuthorityEditExecutor.ts", "if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id", 'ACTING_CHAIN', "owner-control core: the acting human"],
  ["services/AuthorityEditExecutor.ts", "|| human.legacy_identity || !connector || connector.kind !== 'service'", 'ALLOWLIST', "owner-control core: a direct service Connector only (R60)"],
  ["services/AuthorityEditExecutor.ts", "AND acct.kind = 'human'", 'ALLOWLIST', "F2-MAIN S3 (E697): pre-switch seed joins only parentless human Accounts"],
  ["services/AuthorizationService.ts", ": (objects.length === 0 && link.kind === 'agent' && link.boundTaskId && !link.legacyIdentity", 'ACTING_CHAIN', "AZ-A10 reads the acting Agent link's live role-row cap"],
  ["services/AuthorizationService.ts", "return chain[0].kind === 'agent' ? 2 : 3;", 'ACTING_CHAIN', "the acting chain"],
  // Owner ruling E462 S4b (design section 6.8): the `verifier-agent` arm on the acting Agent.
  ["services/AuthorizationService.ts", "&& actor.delegation?.links?.[0]?.kind === 'agent' && !actor.delegation.links[0].legacyIdentity", 'ACTING_CHAIN', "the verifier-agent arm reads the acting Agent link (E462 S4b)"],
  ["services/AuthorizationService.ts", "if (resource.verificationNone && acting?.kind === 'agent' && !acting.legacyIdentity) {", 'ACTING_CHAIN', "the verifier-agent arm reads the acting Agent link (E462 S4b)"],
  // TRM Shepherd execution delta v2 (E1190/E1194): the `shepherd-agent` arm, the Shepherd run act cap, the mint
  // conditions, the stream author role and the sessions read model read the acting Agent or allow one kind.
  ["services/AuthorizationService.ts", "&& actor.delegation?.links?.[0]?.kind === 'agent' && !actor.delegation.links[0].legacyIdentity", 'ACTING_CHAIN', "the shepherd-agent arm reads the acting Agent link (delta v2 section 3.3)"],
  ["services/AuthorizationService.ts", "if (action !== 'release' && resource.shepherd && actingAgent?.kind === 'agent'", 'ACTING_CHAIN', "the shepherd-agent SQL arm is added only for an acting shepherd-bound Agent (delta v2 section 3.3)"],
  ["services/AuthorizationService.ts", "if (chain[0].kind === 'agent' && !chain[0].legacyIdentity && !boundTaskRoleAllows(chain[0].boundTaskRole, 'write')) {", 'ACTING_CHAIN', "E1375 reportRestoreCondition enforces bound Task write role on an acting Agent"],
  ["services/ReportManager.ts", "WHERE p.kind IN ('human', 'service', 'agent')", 'ALLOWLIST', "E1375 listReportReadersAfterRestore enumerates only active human, service, and agent principals"],
  ["services/ReportManager.ts", "if (row.kind === 'human') {", 'ALLOWLIST', "E1375 listReportReadersAfterRestore derives human Account scopes from resolved role"],
  ["services/ExplicitTaskActionCaps.ts", "return acting?.kind === 'agent' && acting.boundTaskRole === 'shepherd';", 'ACTING_CHAIN', "the Shepherd run act cap reads the acting Agent link (delta v2 section 3.4)"],
  ["services/SessionTaskLinkService.ts", "(SELECT ag.bound_task_role FROM principals ag WHERE ag.id = r.agent_id AND ag.kind = 'agent') AS agent_role", 'ALLOWLIST', "the sessions read model names the role of a linked Agent only (delta v2 section 6)"],
  ["services/TaskElementService.ts", "WHERE id = $1 AND kind = 'agent' AND NOT legacy_identity AND status = 'active'", 'ALLOWLIST', "a stream row is labelled shepherd only for a live shepherd-bound Agent (delta v2 section 3.5)"],
  ["services/TaskRoleProfileService.ts", "WHERE t.id = $1 AND sp.kind = 'service' AND rp.service_id IS NOT NULL`,", 'ALLOWLIST', "the profile Connector match applies to a Connector Shepherd only (delta v2 section 3.1)"],
  ["services/WarrantService.ts", "`SELECT 1 FROM principals WHERE id = $1 AND kind = 'service' AND status = 'active'`, [input.actingPrincipalId]);", 'ALLOWLIST', "a shepherd Agent is minted by a live Connector only (delta v2 section 3.2 condition 4)"],
  ["utils/verificationGuardSql.ts", "AND sa_a.kind = 'agent' AND NOT sa_a.legacy_identity AND sa_a.status = 'active'", 'ACTING_CHAIN', "the shepherd-agent arm's acting principal must be an active Agent (delta v2 section 3.3)"],
  ["utils/verificationGuardSql.ts", "AND sa_s.kind = 'service' AND sa_s.status = 'active'", 'ALLOWLIST', "the shepherd-agent arm admits only a live Connector Shepherd (delta v2 section 3.3)"],
  ["services/BlueprintResolutionService.ts", "if (link?.kind === 'agent') return false;", 'ACTING_CHAIN', "a Blueprint caller that is an Agent never sets verification none (E462 S4b)"],
  ["services/VerificationModes.ts", "if (!chain.alive || chain.links[0]?.kind === 'agent') {", 'ACTING_CHAIN', "an Agent never sets verification none: the acting chain (E462 S4b)"],
  ["utils/verificationGuardSql.ts", "AND va_a.kind = 'agent' AND NOT va_a.legacy_identity AND va_a.status = 'active'", 'ACTING_CHAIN', "the verifier-agent arm's acting principal must be an active Agent (E462 S4b)"],
  ["utils/verificationGuardSql.ts", "AND va_s.kind = 'service' AND va_s.status = 'active'", 'ALLOWLIST', "the verifier-agent arm admits only a service Verifier (E462 S4b)"],
  ["utils/verificationGuardSql.ts", "WHERE g_a.kind = 'agent' AND g_a.bound_task_id = ${taskId} AND g_a.bound_task_role = 'implementer'", 'ALLOWLIST', "G(Task) seeds every implementer Agent ever bound to the Task (E462 S4b)"],
  ["utils/verificationGuardSql.ts", "WHERE g_m.kind <> 'human')`;", 'NOT_A_GROUP_ROW', "G(Task) members come from claimants, finish authors, the execution connector, implementer Agents and their parent chains, none of which a Group can be (clause 3c, migration 146); a member only ever narrows who may verify (E462 S4b)"],
  ["utils/verificationGuardSql.ts", "AND ((gv_p.kind <> 'human' AND gv_p.id IN ${guardedPrincipalsSql(taskId)})", 'NOT_A_GROUP_ROW', "the exact Verifier guard rejects guarded non-human principals (E462 S4b / E1113)"],
  ["utils/verificationGuardSql.ts", "AND va_cla.kind = 'agent' AND NOT va_cla.legacy_identity", 'ALLOWLIST', "E1086 current-round claimant actor kind allowlist"],
  ["utils/verificationGuardSql.ts", "AND va_cur.kind = 'agent' AND NOT va_cur.legacy_identity", 'ALLOWLIST', "E1086 current actor kind allowlist"],
  ["utils/verificationGuardSql.ts", "AND va_fea.kind = 'agent' AND NOT va_fea.legacy_identity", 'ALLOWLIST', "E1086 finish entry actor kind allowlist"],
  ["utils/verificationGuardSql.ts", "AND va_fna.kind = 'agent' AND NOT va_fna.legacy_identity", 'ALLOWLIST', "E1086 handover finish actor kind allowlist"],
  ["utils/verificationGuardSql.ts", "WHERE NOT (g_c.kind = 'agent' AND g_c.bound_task_id = ${taskId} AND g_c.bound_task_role = 'verifier')", 'NOT_A_GROUP_ROW', "G(Task) mover seed excludes bound verifier agents; Group never moves into review"],
  ["utils/verificationGuardSql.ts", "WHERE va_fn_cura.kind = 'agent' AND NOT va_fn_cura.legacy_identity", 'ALLOWLIST', "E1086 current-round finish author kind allowlist"],
  // TRM v1.4 additions: defaultRoleDefaultsRoute, NotificationActionsService fallback, VerificationModes owner check, TaskManagerDB role/owner/assignee checks.
  ["routes/defaultRoleDefaultsRoute.ts", "(p.kind = 'human' AND p.parent_principal_id IS NULL)", 'ALLOWLIST', "candidate picker allows top-level active humans"],
  ["routes/defaultRoleDefaultsRoute.ts", "(p.kind = 'human' AND p.parent_principal_id IS NULL)", 'ALLOWLIST', "Wave 8 572888df: default-worker candidate picker allows top-level active humans"],
  ["routes/defaultRoleDefaultsRoute.ts", "OR p.kind = 'group'", 'GROUP_SELF', "Wave 8 572888df: default-worker candidate picker explicitly allows active Groups"],
  ["routes/defaultRoleDefaultsRoute.ts", "OR p.kind = 'group'", 'GROUP_SELF', "Wave 19 572888df: default-shepherd candidate picker explicitly allows active Groups"],
  ["routes/defaultRoleDefaultsRoute.ts", "OR (p.kind = 'service' AND EXISTS (", 'ALLOWLIST', "candidate picker allows active Connectors with units"],
  ["routes/defaultRoleDefaultsRoute.ts", "OR (p.kind = 'service' AND EXISTS (", 'ALLOWLIST', "Wave 8 572888df: default-worker candidate picker allows published Connectors"],
  ["routes/defaultRoleDefaultsRoute.ts", "|| (p.kind !== 'human' && p.kind !== 'service' && p.kind !== 'group')", 'ALLOWLIST', "Wave 19 572888df: setDefaultShepherd admits active human Account, Connector service, or active Group"],
  ["routes/defaultRoleDefaultsRoute.ts", "&& ((p.kind === 'human' && !p.parent_principal_id) || p.kind === 'group' || p.kind === 'service'),", 'ALLOWLIST', "Wave 8 572888df: setDefaultWorker strictly allowlists top-level human, active Group, or published Connector service"],
  ["routes/defaultRoleDefaultsRoute.ts", "if (p.kind === 'service' && !scopesSatisfy(authReq.scopes, 'services:invoke')) {", 'ALLOWLIST', "service default requires services:invoke on caller credential"],
  ["routes/defaultRoleDefaultsRoute.ts", "if (prevWorker.rows[0]?.kind === 'service') {", 'ALLOWLIST', "Wave 8 572888df: setDefaultWorker audits Connector principalId -> serviceId lookup when previous default worker was a service"],
  ["services/NotificationActionsService.ts", "WHERE adm.kind = 'human' AND adm.status = 'active' AND adm.role IN ('admin', 'operator')", 'ALLOWLIST', "Q6 B notice fallback routes only to active admin/operator human accounts"],
  ["services/VerificationModes.ts", "if (!isRoot && !isAdminSession && chain.links[0]?.kind === 'human' && !chain.links[0]?.parentPrincipalId) {", 'ACTING_CHAIN', "E977 Owner/Admin gate checks direct human Account owner"],
  ["services/TaskManagerDB.ts", "(SELECT CASE WHEN p.kind = 'agent' AND NOT p.legacy_identity THEN COALESCE(p.bound_task_role, 'unassigned') ELSE NULL END", 'ALLOWLIST', "decideClaim checks non-legacy Agent bound_task_role ceiling"],
  ["services/TaskManagerDB.ts", "const mainForProjectOwner = Boolean(mainController && projectOwnerId && mainController === projectOwnerId && targetOwnerRow.kind !== 'group');", 'GROUP_SELF', "Q10 B Main Connector accountOwner selection stays human-only"],
  ["services/TaskManagerDB.ts", "&& ((iaRow.kind === 'human' && !iaRow.parent_principal_id) || iaRow.kind === 'group'),", 'ALLOWLIST', "Wave 8 572888df: updateTask intendedAssigneePrincipalId explicitly allowlists active parentless human or active Group"],
  ["services/TaskManagerDB.ts", "|| !((iaRow.kind === 'human' && !iaRow.parent_principal_id) || iaRow.kind === 'group')) {", 'ALLOWLIST', "Wave 8 572888df: createTask intendedAssigneePrincipalId explicitly allowlists active parentless human or active Group"],
  ["services/TaskManagerDB.ts", "'SELECT current_descriptor_version FROM services WHERE id = $1 AND kind IN (\\'connector\\', \\'gateway\\') AND status = \\'published\\'',", 'ALLOWLIST', "Wave 8 572888df: createTask default-worker Connector lookup restricts to published connector/gateway"],
  ["services/TaskManagerDB.ts", "WHERE (id::text = $1 OR slug = $1) AND kind IN ('connector', 'gateway')", 'ALLOWLIST', "Wave 8 572888df: createTask resolves implementer serviceId from connector/gateway id or slug"],
  ["services/TaskManagerDB.ts", "WHERE ia_g.id = t.intended_assignee_principal_id AND ia_g.kind = 'group' AND ia_g.status = 'active'", 'GROUP_SELF', "Wave 8 572888df: claimTask checks active Group principal membership when claiming Group-intended Task"],
  ["services/TaskManagerDB.ts", "|| !((pRow.kind === 'human' && !pRow.parent_principal_id) || pRow.kind === 'group' || pRow.kind === 'service')", 'ALLOWLIST', "Wave 8 572888df: assignTaskRoles Worker edit explicitly allowlists active top-level human, active Group, or published Connector service"],
  ["services/TaskManagerDB.ts", "} else if ((wPrincipal.kind === 'human' && !wPrincipal.parent_principal_id) || wPrincipal.kind === 'group') {", 'ALLOWLIST', "Wave 8 572888df: createTask default-worker inheritance handles active human or Group explicitly"],
  ["services/TaskManagerDB.ts", "} else if (wPrincipal.kind === 'service') {", 'ALLOWLIST', "Wave 8 572888df: createTask default-worker inheritance handles Connector service explicitly"],
  ["services/TaskManagerDB.ts", "&& actor?.authorization?.delegation?.links?.[0]?.kind === 'agent'", 'ACTING_CHAIN', "CC-5: verifier-bound acting agent feedback outside review"],
  ["services/TaskManagerDB.ts", "if (!sRow || sRow.status !== 'active' || (sRow.kind !== 'human' && sRow.kind !== 'service' && sRow.kind !== 'group') || sRow.bound_task_id || sRow.legacy_identity) {", 'ALLOWLIST', "Wave 19 572888df: createTask shepherd admits active human, active Group, or service"],
  ["services/TaskManagerDB.ts", "if (sRow.kind === 'service' && transaction?.source !== 'blueprint'", 'ALLOWLIST', "createTask service shepherd requires services:invoke"],
  ["services/TaskManagerDB.ts", "|| !((targetOwnerRow.kind === 'human' && !targetOwnerRow.parent_principal_id) || targetOwnerRow.kind === 'group')) {", 'ALLOWLIST', "createTask accountOwner requires active parentless human or active Group"],
  ["services/AuthorizationService.ts", "if (actingChain[0].kind === 'agent' && action !== 'read' && resource.type === 'task') {", 'ACTING_CHAIN', "the acting chain"],
  ["services/AuthorizationService.ts", "if (action === 'read' && actingLink?.kind === 'agent'", 'ACTING_CHAIN', "the acting chain"],
  ["services/AuthorizationService.ts", "&& resource.assignedClaimPrincipal && chain[0].kind === 'service'", 'ACTING_CHAIN', "the acting chain"],
  ["services/AuthorizationService.ts", "if (chain[0].kind === 'agent' && action !== 'read' && resource.type === 'task') {", 'ACTING_CHAIN', "the acting chain"],
  // Card ee81ee0f (AZ-A12 build 2, clauses 6-8): the Group-owner arm.
  ["services/AuthorizationService.ts", "* fragment matches only a `kind = 'group'` principal. Absent, the path is", 'PROSE', "comment"],
  ["services/AuthorizationService.ts", "if (!link.kind || link.kind === 'human') {", 'ALLOWLIST', "Wave 10 fce79f19: skip objectRoleArms for non-human delegation links"],
  ["services/AuthorizationService.ts", "const objRoleOk = (!link.kind || link.kind === 'human') && isObjectRoleSharingEnabled();", 'ALLOWLIST', "CTE-backed Task list read: skip object-role sharing for non-human delegation links"],
  ["services/AuthorizationService.ts", "if (actingLink?.kind === 'agent' && !actingLink.legacyIdentity && actingLink.boundTaskRole === 'shepherd') {", 'ACTING_CHAIN', "the acting chain"],
  ["services/AuthorizationService.ts", "if (actingLink?.kind === 'agent' && actingLink.boundTaskId && !actingLink.legacyIdentity) {", 'ACTING_CHAIN', "the acting chain"],
  ["services/AuthorizationService.ts", "if (resource.verificationNone && actingLink?.kind === 'agent' && !actingLink.legacyIdentity) {", 'ACTING_CHAIN', "the acting chain"],
  ["services/AuthorizationService.ts", "} else if (objects.length === 0 && link.kind === 'agent' && link.boundTaskId && !link.legacyIdentity) {", 'ACTING_CHAIN', "the acting chain"],
  ["utils/groupOwnerCondition.ts", "AND owning_group.kind = 'group'", 'GROUP_SELF', "the owner value must name an ACTIVE Group principal (clause 6): a person owner never matches this arm, and the person arm stays equality"],
  ["services/FeedEventService.ts", "WHERE owner_group.kind = 'group'", 'GROUP_SELF', "the feed's SQL Group-owner basis: the candidate set of Group principals the clause-6 use-tier fragment then tests (card bb88d00b round 2)"],
  ["services/BlueprintCaptureService.ts", "if (kind==='service' && descriptorVersion !== undefined) {", 'OTHER_VOCABULARY', "a capture kind, not a principal kind"],
  ["services/BlueprintRegistryService.ts", "return caller.actor.role === 'agent' || caller.actor.delegation?.links[0]?.kind === 'agent';", 'ACTING_CHAIN', "the acting chain; a Group never authenticates (clause 3a)"],
  ["services/BlueprintRegistryService.ts", "if (admin && (caller.actor.delegation?.links[0]?.kind === 'agent' || caller.actor.role === 'agent')) throw new BlueprintError(403, 'BLUEPRINT_AGENT_ADMIN_REFUSED', 'Agent-layer principals cannot administer Blueprint publication');", 'ACTING_CHAIN', "the acting chain"],
  ["services/BlueprintResolutionService.ts", "if (link?.kind === 'agent' && !link.legacyIdentity) return authorizationService.authorizeResource(caller.actor,'write',resource,[]).allowed;", 'ACTING_CHAIN', "the acting chain"],
  ["services/BlueprintResolutionService.ts", "if (!principal || principal.kind === 'agent' && !principal.legacy_identity && principal.bound_task_id) return false;", 'BACKSTOPPED_FLAGGED', "a Blueprint role requirement naming a Group passes this resolution check; the write is refused by the migration 146 backstop, not by name. Flagged for the dispatcher (outside the build-1 change list)"],
  ["services/BlueprintResolutionService.ts", "if (id === requirement.shepherdPrincipalId && principal.kind === 'service' && !route('services:invoke')) return false;", 'BACKSTOPPED_FLAGGED', "same requirement as the line above"],
  ["services/CharterService.ts", "if (!current || current.kind !== 'human' || current.status !== 'active' || current.parent_principal_id", 'ALLOWLIST', "only an active parentless human"],
  ["services/CharterService.ts", "if (owner?.kind !== 'group') return base;", 'GROUP_SELF', "LENSES-c gate (i) round 2 (card b5c83682; C.5): only a refusal on a Group-owned Project carries the arm's audit fields; any other owner keeps today's denied row"],
  ["services/CharterService.ts", "if (!owner || owner.kind !== 'group' || owner.status !== 'active') throw refuse();", 'GROUP_SELF', "LENSES-c gate (i) (card b5c83682): the Group-owner Charter arm applies only to a Project owned by an ACTIVE Group principal; every other owner is CHARTER_APPROVAL_FORBIDDEN"],
  ["services/GroupOwnerStewardTransfer.ts", "if (!person || person.kind !== 'human' || person.status !== 'active' || person.parent_principal_id || person.legacy_identity) {", 'ALLOWLIST', "LENSES-c c1-B (card b5c83682; C.6) steward transfer, step 2: only an active, parentless, non-legacy human acting as itself"],
  ["services/GroupOwnerStewardTransfer.ts", "if (input.targetOwnerId !== null && current?.kind === 'group' && target?.kind !== 'group') {", 'GROUP_SELF', "LENSES-c gate (ii): the OUT shape is an owner value naming a Group principal moving to a non-Group target, which must then be an active member of that Group and an active human"],
  ["services/GroupOwnerStewardTransfer.ts", "if (target?.kind === 'group' && current?.kind !== 'group') {", 'GROUP_SELF', "LENSES-c DD-5: the IN shape is a person-owned object moving into a Group principal the caller live-owns; every other shape is STEWARD_TRANSFER_SHAPE_REFUSED"],
  ["services/DelegationService.ts", "if (acting.kind !== 'service' || acting.boundTaskId", 'ACTING_CHAIN', "the acting chain"],
  ["services/DelegationService.ts", "|| parent.kind !== 'human' || parent.parentPrincipalId", 'ACTING_CHAIN', "the acting chain"],
  ["services/DelegationService.ts", "if (acting.kind === 'agent') {", 'ACTING_CHAIN', "the acting chain"],
  // F2-MAIN S6 (card a51a7bd0): /principals/me session authority fallback reads the acting caller's principal kind.
  ["routes/principals.ts", "source: (isLoginSessionKind(req.authMethod) || req.principal.kind === 'human' ? 'account-role' : 'credential') as 'account-role' | 'credential',", 'ACTING_CHAIN', "the acting chain"],
  // LC-L5 (94840bad, E1324 §4/§7.1): connector setup & client-state admit only service Connector principals.
  ["services/ConnectorClientStateService.ts", "if (principal.kind !== 'service') {", 'ACTING_CHAIN', "LC-L5 E1324: /connectors/setup and /connectors/client-state require an acting service Connector principal"],
  ["services/ConnectorClientStateService.ts", "if (principal.kind !== 'service') {", 'ACTING_CHAIN', "LC-L5 E1324: GET /connectors/setup requires an acting service Connector principal"],
  ["services/ConnectorClientStateService.ts", "if (principalRes.rowCount === 0 || principalRes.rows[0].kind !== 'service') {", 'ALLOWLIST', "LC-L5 E1324: reportClientState writes only for a service Connector principal row"],
  ["services/ConnectorClientStateService.ts", "if (!target || target.kind !== 'service') {", 'ALLOWLIST', "LC-L5 E1324: GET /connectors/:id/client-state targets only a service Connector principal"],
  ["routes/principals.ts", "accountPrincipalId: req.principal.kind === 'human' ? req.principal.id : (req.principal.parentPrincipalId ?? null),", 'ACTING_CHAIN', "the acting chain"],
  ["routes/principals.ts", "ownerControl: req.principal.kind === 'human',", 'ACTING_CHAIN', "the acting chain"],
  // F2-MAIN T3a (card 1fd0327e): IdentityAndConnectorChangeTargets.ts classifies principals and refuses Groups/Agents explicitly.
  ["services/IdentityAndConnectorChangeTargets.ts", "WHERE c.id = ANY($1::uuid[]) AND c.kind = 'service' AND a.parent_principal_id IS NULL AND a.kind = 'human'", 'ALLOWLIST', "F2-MAIN T3a: connector.hold_enrolment and connector.owner_control match only service Connectors under parentless human Accounts"],
  ["services/IdentityAndConnectorChangeTargets.ts", "WHERE c.id = ANY($1::uuid[]) AND c.kind = 'service' AND a.parent_principal_id IS NULL AND a.kind = 'human'", 'ALLOWLIST', "F2-MAIN T3a: connector.hold_enrolment and connector.owner_control match only service Connectors under parentless human Accounts"],
  ["services/IdentityAndConnectorChangeTargets.ts", "account.kind !== 'human' ||", 'ALLOWLIST', "F2-MAIN T3a: connector.create admits only a parentless human Account as the owning Account"],
  ["services/IdentityAndConnectorChangeTargets.ts", "connector.kind !== 'service' ||", 'ALLOWLIST', "F2-MAIN T3a: connector.hold_enrolment and connector.owner_control admit only a service Connector"],
  ["services/IdentityAndConnectorChangeTargets.ts", "`SELECT parent_principal_id::text AS account FROM principals WHERE id = $1 AND kind = 'service'`,", 'ALLOWLIST', "RF-1: the deciding Account of a Main appointment is the parent of a service Connector"],
  ["services/IdentityAndConnectorChangeTargets.ts", "connector.kind === 'human' &&", 'ALLOWLIST', "F2-MAIN T3a: connector.owner_control checks parent human Account"],
  ["services/IdentityAndConnectorChangeTargets.ts", "owner.kind !== 'human' ||", 'ALLOWLIST', "F2-MAIN T3a: connector.owner_control admits only a parentless human Account owner"],
  ["services/IdentityAndConnectorChangeTargets.ts", "owner.kind === 'agent' ||", 'ALLOWLIST', "F2-MAIN T3a: connector.owner_control admits only a parentless human Account owner"],
  ["services/IdentityAndConnectorChangeTargets.ts", "owner.kind === 'group' ||", 'ALLOWLIST', "F2-MAIN T3a: connector.owner_control admits only a parentless human Account owner"],
  ["services/IdentityAndConnectorChangeTargets.ts", "p.kind === 'agent' ||", 'ALLOWLIST', "F2-MAIN T3a: identity.create_or_invite / terminate admits only human and service principals"],
  ["services/IdentityAndConnectorChangeTargets.ts", "p.kind === 'group' ||", 'ALLOWLIST', "F2-MAIN T3a: identity.create_or_invite / terminate admits only human and service principals"],
  // F2-MAIN T3c (card 58966fa8): project.create_group_owned validates that ownerPrincipalId names an active Group principal.
  ["services/RestChangeTargets.ts", "if (!groupRow || groupRow.kind !== 'group' || groupRow.status !== 'active') {", 'GROUP_SELF', "F2-MAIN T3c: project.create_group_owned requires an active Group principal"],
  ["services/RestChangeTargets.ts", "if (groupRow.kind !== 'group' || !groupRow.group_name) {", 'GROUP_SELF', "F2-MAIN T3c: project.create_group_owned verifies Group principal row"],
  // F2-MAIN T2b (card 2994beef): SkillManager.changeOwnerWithin checks human target owner kind.
  ["services/SkillManager.ts", "if (principal.rows[0]?.kind !== 'human') {", 'GUARDED_NEGATION', "F2-MAIN T2b: Group target owners are handled in the preceding Group branch; this branch checks non-Group target owners"],
  // F2-MAIN T3d (card 4c2defde): IdentityProviderService transactional helper checks root service principal.
  ["services/identity/IdentityProviderService.ts", "if (row.kind !== 'service' || row.parent_principal_id !== null) {", 'ALLOWLIST', "F2-MAIN T3d: SSO provider default service check admits only top-level service principals"],
  // P2-D (card 80892045): shared by credential acceptance (the acting link) and the
  // current-authority preview (the previewed link, a projection that grants nothing).
  // A non-Agent has no bound-Task context or Verifier act cap to apply; a Group never
  // authenticates (clause 3a), so the negation admits it to no act.
  ["services/DelegationService.ts", "if (acting.kind !== 'agent' || !acting.boundTaskId) return true;", 'ACTING_CHAIN', "the acting (or previewed, grant-free) link: only a bound Agent has a Task context to check"],
  ["services/ExplicitTaskActionCaps.ts", "if (acting?.kind !== 'agent' || acting.boundTaskRole !== 'verifier') return true;", 'ACTING_CHAIN', "the acting (or previewed, grant-free) link: only a bound Verifier Agent carries the AZ-A10 11c act cap"],
  ["services/ExplicitTaskActionCaps.ts", "if (links[0].kind === 'agent' && links[0].boundTaskId !== task.id) return false;", 'ACTING_CHAIN', "the acting chain"],
  ["services/ExplicitTaskActionCaps.ts", "if (objects.length === 0 && link.kind === 'agent' && link.boundTaskId === task.id) {", 'ACTING_CHAIN', "AZ-A10 bounds the acting Agent's empty own() cap to its Task and role"],
  ["services/FirstRunService.ts", "WHERE kind = 'human'", 'ALLOWLIST', "humans only"],
  ["services/GrantService.ts", "const CREATION_ACCOUNT_SQL = \"SELECT id FROM principals WHERE id=$1 AND kind='human' AND status='active' AND parent_principal_id IS NULL AND NOT legacy_identity\";", 'ALLOWLIST', "creation Account: humans only"],
  ["services/GrantService.ts", "const accountId = links && links.length >= 2 && links[links.length - 1].kind === 'human'", 'ALLOWLIST', "the Blueprint preview's prospective creation Account: the chain root only when it is a human, as creationSponsor decides; a Group is never a chain root"],
  ["services/GrantService.ts", "if (!trusted || trusted.length < 2 || trusted[trusted.length - 1].kind !== 'human') return null;", 'ACTING_CHAIN', "the trusted acting chain"],
  ["services/GrantService.ts", "if (principal.kind === 'group') {", 'REFUSES_GROUP', "clause 3(e): GROUP_PRINCIPAL_NOT_A_GRANTEE"],
  ["services/GrantEffectService.ts", "if (row.kind === 'group') throw new GrantNotEvaluable('a Group principal is never a principal grantee');", 'REFUSES_GROUP', "E407/E413: a Group principal is refused as a grantee to evaluate (clause 3(e)); its grants are group-grantee rows, never evaluated as redundant"],
  ["services/GrantEffectService.ts", "if (row.kind !== 'agent') {", 'GUARDED_NEGATION', "the Group refusal above runs first: only a Connector-capable grantee (an Account or a Connector) gets the descendant probe"],
  // RF-1 (section 8.3): identity.terminate never terminates the last active root Account; root roles are humans only.
  ["services/E716ChangeTargets.ts", "WHERE kind = 'human' AND parent_principal_id IS NULL AND status = 'active' AND NOT legacy_identity", 'ALLOWLIST', "RF-1: the active root Accounts are parentless humans"],
  ["services/GroupService.ts", "(SELECT gp.status FROM principals gp WHERE gp.id = gr.id AND gp.kind = 'group') AS ownership_status", 'GROUP_SELF', "the Group's own principal row (read model)"],
  ["services/GroupService.ts", "(SELECT gp.status FROM principals gp WHERE gp.id = groups.id AND gp.kind = 'group') AS ownership_status`,", 'GROUP_SELF', "the Group's own principal row (read model)"],
  ["services/GroupService.ts", "WHERE id = $1 AND kind = 'group' RETURNING id`,", 'GROUP_SELF', "the Group's own principal row (rename, terminate)"],
  ["services/GroupService.ts", "WHERE id = $1 AND kind = 'group' RETURNING id`,", 'GROUP_SELF', "the Group's own principal row (rename, terminate)"],
  ["services/GroupService.ts", "if (row.kind === 'agent') {", 'GUARDED_NEGATION', "the Group refusal below runs before any write; the member trigger backstops it"],
  ["services/GroupService.ts", "if (row.kind === 'group') {", 'REFUSES_GROUP', "clause 3(d): MEMBER_NOT_ACCOUNT, no nested Groups"],
  ["services/GroupService.ts", "FROM principals gp WHERE gp.id = $1 AND gp.kind = 'group'`,", 'GROUP_SELF', "GROUP_OWNS_OBJECTS counts"],
  ["services/GroupService.ts", "JOIN principals gp ON gp.id = gr.id AND gp.kind = 'group' AND gp.status <> 'terminated'", 'GROUP_SELF', "the ownership-status act"],
  ["services/GroupService.ts", "`UPDATE principals SET status = $2, updated_at = NOW() WHERE id = $1 AND kind = 'group'`,", 'GROUP_SELF', "the ownership-status act"],
  ["services/GroupService.ts", "LEFT JOIN principals gp ON gp.id = g.id AND gp.kind = 'group'", 'GROUP_SELF', "AM2-4 (§5): listForPrincipal joins each Group's own principal row for active ownership status"],
  ["services/KnowledgeWriteExecutor.ts", "const boundTaskId = req.principal?.kind === 'agent' && acting?.kind === 'agent' && acting.principalId === req.principal.id", 'ACTING_CHAIN', "the acting principal and its chain: an Agent's bound Task is its write context (RB-11 Governor v0, C.3); a Group never authenticates (clause 3a)"],
  ["services/KnowledgeWriteExecutor.ts", "if (req.principal?.kind !== 'human' || (req.principal?.parentPrincipalId ?? null) !== null) return false;", 'ALLOWLIST', "DD-5 §7.5 (card c69cf981): knowledge.document.review-release admits only a parentless human Account in a login session"],
  ["services/GroupStewardService.ts", "if (!person || person.kind !== 'human' || person.status !== 'active' || person.parent_principal_id", 'ALLOWLIST', "LENSES-c gate (iii) standing, step 2: only an active, parentless, non-legacy human acting as itself (CharterService's test)"],
  ["services/StewardGrantService.ts", "if (!person || person.kind !== 'human' || person.status !== 'active' || person.parent_principal_id", 'ALLOWLIST', "LENSES-c c2 (AZ-A8, E483): the steward grant arm's standing admits only an active, parentless, non-legacy human acting as itself (gate (iii)'s test)"],
  ["services/ChangeRequestService.ts", "`SELECT id::text AS id FROM principals WHERE id = ANY($1::uuid[]) AND kind = 'group' ORDER BY id`, [ownerIds])).rows.map((r) => String(r.id));", 'GROUP_SELF', "card 502fb19e: which owner values are Group principals, for the scope_group_ids display coordinate; it grants nothing"],
  ["services/GroupChangeTargets.ts", "FROM groups gr JOIN principals gp ON gp.id = gr.id AND gp.kind = 'group' AND gp.status <> 'terminated'", 'GROUP_SELF', "card a09cc8e7 (E325 T3 S7): a Group target's own principal row, read for its status"],
  ["services/GroupChangeTargets.ts", "if (account.kind === 'agent' || account.kind === 'group' || account.parent_principal_id) {", 'REFUSES_GROUP', "card a09cc8e7 (E325 T3 S7): a Group or an Agent named as a new member is refused MEMBER_NOT_ACCOUNT, as the direct act refuses it (AZ-A12 clause 3(d))"],
  ["services/ChangeRequestService.ts", "if (!group || !row || row.kind !== 'group') throw absentGroup();", 'GROUP_SELF', "card 502fb19e: a Group grantee of a change request must be a Group and its own principal row (one id, migration 146)"],
  ["services/ChangeRequestService.ts", "if (!row || row.kind !== 'service' || !row.parent_principal_id || !(await this.principalReadable(ctx.filer, ctx.accountId, String(row.id), ctx.tier))) {", 'ALLOWLIST', "card 502fb19e: a credential.issue target is an existing Connector only (a parented service principal); every other kind, a Group included, is TARGET_NOT_FOUND"],
  ["services/ChangeRequestService.ts", "if ((targetType === 'knowledge.shared_writer' || targetType === 'knowledge.compartment') && row.kind !== 'human') {", 'GUARDED_NEGATION', "the Group refusal (if (row.kind === 'group')) runs first on the same row"],
  ["services/ChangeRequestService.ts", "if (row.kind === 'group') {", 'REFUSES_GROUP', "card 502fb19e: a Group named as a principal grantee is refused GRANTEE_NOT_ADMISSIBLE; a Group is named with granteeType group"],
  ["services/ChangeRequestService.ts", "if (row.kind === 'group') {", 'REFUSES_GROUP', "card 9ce0b0b0 S4: a Group named as the principal of an identity target is refused GROUP_PRINCIPAL_MANAGED_BY_GROUPS"],
  ["services/ChangeRequestService.ts", "if (change.kind === 'agent') {", 'ALLOWLIST', "card 9ce0b0b0 S4: identity.create's validated input kind (an Agent is AGENT_MINT_ONLY)"],
  ["services/ChangeRequestService.ts", "if (change.kind !== 'human' && change.kind !== 'service') {", 'ALLOWLIST', "card 9ce0b0b0 S4: identity.create creates a human or a service Account only; a Group is never one of them"],
  ["services/ChangeRequestService.ts", "if (change.kind === 'service' && !purpose) {", 'ALLOWLIST', "card 9ce0b0b0 S4: identity.create's validated input kind"],
  ["services/ChangeRequestService.ts", "if (ELEVATED_ROLES.has(role) && change.kind !== 'human') {", 'ALLOWLIST', "card 9ce0b0b0 S4: identity.create's validated input kind, human or service only"],
  ["services/ChangeRequestService.ts", "&& (await pool.query(\"SELECT 1 FROM principals WHERE id = $1 AND kind = 'group'\", [value])).rows.length > 0;", "GROUP_SELF", "card 9ce0b0b0 S5 (E325, section 3): whether a named role holder is a Group, so an unreadable Group answers as an absent principal; the Group refusal follows (TASK_ROLE_GROUP_PRINCIPAL)"],
  ["services/ChangeRequestService.ts", "const groupRow = (await pool.query(\"SELECT 1 FROM principals WHERE id = $1 AND kind = 'group'\", [next])).rows.length > 0;", "GROUP_SELF", "card 9ce0b0b0 S5 (E325, section 3): whether a named default Verifier is a Group, so an unreadable Group answers as an absent principal; the seam's validator then refuses it DEFAULT_VERIFIER_GROUP_PRINCIPAL"],
  ["services/ChangeRequestService.ts", "if (current === owner.id) throw held(`that ${owner.kind === 'group' ? 'Group' : 'Account'} already owns the ${type}`);", "GROUP_SELF", "card 9ce0b0b0 S5 (E325, section 3): the refusal text names a Group owner as a Group"],
  ["services/ChangeRequestService.ts", "if (row.kind !== 'human' || row.status !== 'active' || row.legacy_identity || row.parent_principal_id) throw invalid();", "GUARDED_NEGATION", "card 9ce0b0b0 S5 (E325, section 3): the Group branch above answers a Group owner first (admitted for project.owner and task.account_owner, INVALID_OWNER otherwise)"],
  ["services/ChangeRequestService.ts", "if (row.kind === 'agent' && !row.legacy_identity && row.bound_task_id && lower(String(row.bound_task_id)) !== lower(taskId)) {", "GUARDED_NEGATION", "card 9ce0b0b0 S5 (E325, section 3): CROSS_BOUND_ROLE, after the Group refusal on the same row"],
  ["services/ChangeRequestService.ts", "if (row.kind === 'group') {", "GROUP_SELF", "card 9ce0b0b0 S5 (E325, section 3): a Group named as an owner is admitted only where the target admits a Group owner (an active Group the filer reads), INVALID_OWNER otherwise"],
  // Wave 19 572888df: ChangeRequestService taskRoleProblem now admits active Groups on Shepherd/Verifier.
  ["services/ReportAccountOwnershipService.ts", "if (!row || row.kind !== 'human' || row.status !== 'active' || row.parent_principal_id || row.legacy_identity) {", "ALLOWLIST", "card 9ce0b0b0 S5 (E325, section 3): a Report is owned by an active human Account only; a Group is never one"],
  ["services/ChangeRequestService.ts", "AND owning_group.kind = 'group' AND owning_group.status = 'active')", 'GROUP_SELF', "card 502fb19e S2 (section 5.2): the Group a live steward row names is an active Group principal, for the decider arm's Group tier; it grants nothing"],
  ["services/ChangeRequestService.ts", "`WITH me AS (SELECT id FROM principals WHERE id = $2 AND kind = 'human' AND status = 'active'", 'ALLOWLIST', "card 502fb19e S2 (section 5.2): the owner-tier decider is a human Account acting as itself; a service Account's steward row is inert as a decider (LENSES-C)"],
  ["services/KnowledgeSharedWriterService.ts", "if (target.kind !== 'human' || target.parent_principal_id) {", 'ALLOWLIST', "card 502fb19e: the approved-change seam admits the same parentless human Account only (SHARED_WRITER_NOT_AN_ACCOUNT), under migration 157's trigger"],
  ["services/KnowledgeSharedWriterService.ts", "if (row.kind !== 'human' || row.parent_principal_id) {", 'ALLOWLIST', "card 549cc51f: a shared-area writer is a parentless human Account only; every other kind, a Group included, is refused SHARED_WRITER_NOT_AN_ACCOUNT (migration 157's trigger backstops it)"],
  ["services/KnowledgeLifecycleExporter.ts", "const accounts=rows.accounts.filter(a=>(c.accountSelection==='all-human'||accountIds.has(a.id))&&a.kind==='human').map(a=>({id:a.id,assertion_sub:s.knowledge_subject_mode==='direct'?a.id:pairwiseSubject(a.id,s.id),label:a.display_name??a.handle,active:a.status==='active'}));", 'ALLOWLIST', "humans only"],
  ["services/KnowledgeLifecycleExporter.ts", "? \"SELECT id,display_name,handle,status,kind,role,parent_principal_id FROM principals WHERE kind='human' ORDER BY id LIMIT 10001\"", 'ALLOWLIST', "humans only"],
  // F14-3b: the Access tab's "delivered" mark restates the exporter's humans-only
  // filter above, so a Group (or any non-human) subject is marked not delivered.
  ["services/KnowledgeSourceAccess.ts", "if (input.account.kind !== 'human') return { delivered: false, reason: 'subject-not-human' };", 'ALLOWLIST', "humans only, as the exporter emits"],
  ["services/KnowledgeSourceAccess.ts", "WHERE kind = 'human' AND role = ANY($1::text[]) AND status = 'active' AND parent_principal_id IS NULL", 'ALLOWLIST', "CORE-ACCESS-P6: active parentless human administrators only"],
  ["services/KnowledgeSourceAccess.ts", "(a) => a.kind === 'human' && a.status === 'active' && !a.parent_principal_id && typeof a.role === 'string' && ROLE_ACT_ISSUER_ROLES.includes(a.role),", 'ALLOWLIST', "CORE-ACCESS-P6: active parentless human administrators only"],
  ["services/KnowledgeSourceAccess.ts", "if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id) return;", 'ALLOWLIST', "CORE-ACCESS-P6: implicit project grants admit active parentless human Accounts only"],
  ["services/OwnConnectorsService.ts", "AND p.kind = 'service'", 'ALLOWLIST', "Connectors only"],
  ["services/OwnConnectorsService.ts", "WHERE parent_principal_id = ANY($1::uuid[]) AND kind = 'agent'", 'ALLOWLIST', "Agents only"],
  ["services/PrincipalService.ts", "const EXCLUDE_GROUP_PRINCIPALS = \"kind <> 'group'\";", 'GROUP_SELF', "the directory's default exclusion (clause 3h)"],
  ["services/PrincipalService.ts", "* out unless the caller asks for `kind = 'group'`, so no person picker fed", 'PROSE', "comment"],
  ["services/PrincipalService.ts", "if (target.kind === 'agent' && input.scopes.some((scope) => scope.endsWith(':admin'))) {", 'NOT_A_GROUP_ROW', "issueCredential: a Group is refused ACCOUNTS_ARE_KEYLESS (parentless) and by the credential trigger"],
  ["services/PrincipalService.ts", "if (input.kind === 'group') {", 'REFUSES_GROUP', "only the Group writers create a Group principal (GROUP_PRINCIPAL_WRITER_ONLY)"],
  ["services/PrincipalService.ts", "if (row.kind === 'agent' && !row.legacy_identity) {", 'NOT_A_GROUP_ROW', "credential rotation: a credential row never names a Group (migration 146)"],
  ["services/ProjectOwnershipService.ts", "return !!row && row.kind === 'human' && row.status === 'active' && !row.parent_principal_id;", 'ALLOWLIST', "only an active parentless human; a Group target takes the clause 9(a) branch below, behind the standing test (card 311229fd)"],
  ["services/ProjectOwnershipService.ts", "WHERE kind = 'human' AND status = 'active' AND parent_principal_id IS NULL", 'ALLOWLIST', "owner candidates: humans only"],
  // Card a9b1e69c (AZ-A12 build 5, clauses 12-13): the owner fields and the owner-change fan-out.
  ["services/ProjectOwnershipService.ts", "JOIN principals owning_group ON owning_group.id = membership.group_id AND owning_group.kind = 'group'", 'GROUP_SELF', "clause 13: the owner-change hint fans out to the members of an owner value that is a Group's own principal row"],
  ["services/ApprovalHubService.ts", "LEFT JOIN groups og ON og.id = op.id AND op.kind = 'group'", 'GROUP_SELF', "clause 12: the owning Group's name, joined only for an owner that is a Group's own principal row"],
  ["utils/ownerFacts.ts", "LEFT JOIN groups ${group} ON ${group}.id = ${alias}.id AND ${alias}.kind = 'group'`,", 'GROUP_SELF', "clause 12: the owning Group's name, joined only for an owner that is a Group's own principal row"],
  ["utils/ownerFacts.ts", "if (kind === 'group') return 'group';", 'ALLOWLIST', "clause 12: ownerKind names human or group and nothing else (null)"],
  ["utils/ownerFacts.ts", "if (kind === 'human') return 'human';", 'ALLOWLIST', "clause 12: ownerKind names human or group and nothing else (null)"],
  ["utils/ownerFacts.ts", "* (clause 3(h): `GET /principals` leaves `kind='group'` out).", 'PROSE', "a comment"],
  ["services/ProjectOwnershipService.ts", "FROM groups g JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "AZ-A12 clause 12: the Group owner candidates are the Groups' own enabled principals, listed only to root and administrator sessions"],
  ["services/ProjectOwnershipService.ts", "if (creation && targetRow?.kind !== 'group') {", 'ALLOWLIST', "AZ-A12 clause 10(b): the create form selects a Group only; every other kind is refused OWNER_AT_CREATE_GROUP_ONLY"],
  ["services/ProjectOwnershipService.ts", "if (normalizedOwnerId !== null && targetRow?.kind === 'group') {", 'ALLOWLIST', "AZ-A12 clause 9(a): a Group target must be active and admitted by the standing test, else INVALID_OWNER"],
  ["services/ServiceRegistry.ts", "if (!owner || owner.parent_principal_id || owner.kind === 'agent' || owner.status !== 'active' || owner.legacy_identity) {", 'GUARDED_NEGATION', "the Group refusal below names CONNECTOR_NEEDS_ACCOUNT; the chain trigger backstops it"],
  ["services/ServiceRegistry.ts", "if (owner.kind === 'group') {", 'REFUSES_GROUP', "clause 3(b): no Connector under a Group (CONNECTOR_NEEDS_ACCOUNT)"],
  ["services/ServiceRegistry.ts", "connectorOwnerAccountId = owner.kind === 'human' ? String(owner.id) : null;", 'ALLOWLIST', "tool owner on connector_tool_settings is set only for active human Account; service Accounts leave owner_principal_id null"],
  ["services/ServiceRegistry.ts", "WHEN sp.kind = 'human' THEN sp.id", 'ALLOWLIST', "27070841: Connector tree picker resolves owner_principal_id from parent_principal_id or direct kind = 'human' parent"],
  ["services/ServiceRegistry.ts", "LEFT JOIN services s ON s.principal_id = sp.id AND s.kind IN ('connector', 'gateway')", 'ALLOWLIST', "X3 (§2.1): live automation mark check matches Connector/Gateway rows only"],
  ["services/ServiceRegistry.ts", "if (owner.kind !== 'human') {", 'ALLOWLIST', "X3 (§2.1, §10 row 24): non-person-owned Connectors are always treated as Automation Connectors without storing automation_marked"],
  ["services/SkillManager.ts", "if (principal.rows[0]?.kind !== 'human') {", 'ALLOWLIST', "humans only"],
  ["services/SkillManager.ts", "? await client.query(`SELECT id FROM principals WHERE id = $1 AND kind = 'group' AND status = 'active' FOR SHARE`, [targetId])", 'ALLOWLIST', "AZ-A12 clause 9(a): an active Group target, read only after the standing test admitted the caller (card d67e6990)"],
  ["services/SkillManager.ts", "VALUES ($1, $2, FALSE, (SELECT id FROM principals WHERE id = $3::uuid AND kind = 'human'", 'ALLOWLIST', "only an active parentless human Account owns a Skill as a person (card d67e6990)"],
  ["services/SkillManager.ts", "`SELECT id FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active'", 'ALLOWLIST', "only an active parentless human Account owns a Skill as a person (card d67e6990)"],
  ["services/SubscriberActorService.ts", "if (row.kind === 'agent') return { ok: false, refusal: 'SUBSCRIBER_LAYER_INELIGIBLE' };", 'ACTING_CHAIN', "the subscriber is the acting credential holder; a Group holds no credential (migration 146)"],
  ["services/TaskAccountOwnershipService.ts", "WHERE p.id=$1 AND p.kind='human' AND p.status='active' AND p.parent_principal_id IS NULL", 'ALLOWLIST', "only an active parentless human"],
  ["services/TaskAccountOwnershipService.ts", "const target = await client.query(`SELECT id FROM principals WHERE id=$1 AND kind='human' AND status='active'", 'ALLOWLIST', "only an active human target; a Group target takes the clause 9(a) query below (card 311229fd)"],
  ["services/TaskAccountOwnershipService.ts", "const target = await client.query(`SELECT id FROM principals WHERE id=$1 AND kind='human' AND status='active'", 'ALLOWLIST', "LENSES-c gate (ii) (card b5c83682): the OUT target is an active human Account (and, by the gate, an active member of the Group)"],
  ["services/TaskAccountOwnershipService.ts", "const group = groupInvolved ? await client.query(`SELECT id FROM principals WHERE id=$1 AND kind='group' AND status='active' FOR SHARE`, [targetId]) : { rows: [] };", 'ALLOWLIST', "AZ-A12 clause 9(a): an active Group target, read only after the standing test admitted the caller"],
  ["services/TaskArchiveAuthority.ts", "if (!principal || principal.kind !== 'human' || principal.status !== 'active' || principal.parent_principal_id !== null) return refuse();", 'ALLOWLIST', "humans only"],
  ["services/TaskAuthoritySnapshot.ts", "if (acting.kind === 'agent' && !acting.legacyIdentity && acting.boundTaskId !== taskId) return null;", 'ACTING_CHAIN', "the acting chain"],
  ["services/TaskLifecycleAccess.ts", "if (claim.allowed && actor.delegation?.links[0]?.kind === 'service') {", 'ACTING_CHAIN', "the acting chain"],
  ["services/TaskManagerDB.ts", "if (row.kind === 'agent' && !row.legacy_identity && row.bound_task_id && String(row.bound_task_id) !== taskId) {", 'GUARDED_NEGATION', "assignTaskRoles: role ids from PATCH /tasks/:id/roles, which refuses a Group first (TASK_ROLE_GROUP_PRINCIPAL); migration 146 backstops the columns"],
  ["services/UsageQuotaService.ts", "AND c.kind = 'service'", 'ALLOWLIST', "5ea8215a: readAuthorizedConnectors strictly allowlists active service Connectors owned by the Account"],
  ["services/WarrantService.ts", "if (holder.kind !== 'service') {", 'ALLOWLIST', "clause 3(f): service holders only, unchanged"],
  ["services/WarrantService.ts", "AND acct.kind = 'service' AND acct.parent_principal_id IS NULL)))", 'ALLOWLIST', "service Accounts only"],
  ["services/WarrantService.ts", "AND cp_acct.kind = 'service'", 'ALLOWLIST', "Wave 8 572888df: GET /warrants implementer filter matches Connector-parent service Account warrants"],
  ["services/WarrantService.ts", "WHERE (id::text = $1 OR slug = $1) AND kind IN ('connector', 'gateway')", 'ALLOWLIST', "Wave 8 572888df: GET /warrants resolves connectorPrincipalId from connector/gateway serviceId or slug"],
  ["services/RolePermissionService.ts", "AND acct.kind = 'service'", 'ALLOWLIST', "Wave 8 572888df: validateRoleWarrantSelection admits parent service Account Warrant for implementer role only"],
  ["services/TaskLifecycleAccess.ts", "WHERE g.id = $1::uuid AND g.kind = 'group' AND g.status = 'active'", 'GROUP_SELF', "Wave 8 572888df: isIntendedWorker checks active Group principal membership for Group-intended Tasks"],
  ["utils/groupOwnerCondition.ts", "return `EXISTS (SELECT 1 FROM principals ia_g JOIN group_members ia_gm ON ia_gm.group_id = ia_g.id WHERE ia_g.id = ${groupExpr} AND ia_g.kind = 'group' AND ia_g.status = 'active' AND ia_gm.account_principal_id = ${account})`;", 'GROUP_SELF', "Wave 8 572888df: intended-assignee SQL arm admits active Group members for Group-intended unclaimed Tasks"],
  ["services/identity/IdentityProviderService.ts", "if (row.kind !== 'service' || row.parent_principal_id !== null) {", 'ALLOWLIST', "parentless service Accounts only"],
  ["services/identity/SsoAuthenticationService.ts", "WHERE kind = 'human' AND status = 'active'", 'ALLOWLIST', "humans only"],
  ["config/deploymentIdentity.ts", "if (row.kind !== 'human' || row.parent_principal_id !== null) {", 'ALLOWLIST', "humans only"],
  ["utils/bearerLayers.ts", "* `rh_\u2026` credential on the working plane: `kind = 'agent'` is a task-bound", 'PROSE', "comment"],
  ["routes/delegation.ts", "if (req.principal.kind === 'agent') {", 'ACTING_CHAIN', "the acting principal"],
  ["routes/delegation.ts", "AND acct.kind = 'service' AND acct.parent_principal_id IS NULL))", 'ALLOWLIST', "service Accounts only"],
  ["routes/principals.ts", "if (kind !== 'group') return false;", 'REFUSES_GROUP', "the GROUP_PRINCIPAL_MANAGED_BY_GROUPS guard"],
  ["routes/principals.ts", "|| req.principal.kind !== 'human' || req.principal.parentPrincipalId) {", 'ACTING_CHAIN', "owner-control: the acting human"],
  ["routes/principals.ts", "if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id", 'ACTING_CHAIN', "owner-control: the acting human"],
  ["routes/principals.ts", "|| human.legacy_identity || !connector || connector.kind !== 'service'", 'ALLOWLIST', "owner-control: a direct service Connector only (R60)"],
  ["routes/principals.ts", "OR (p.parent_principal_id IS NULL AND p.kind = 'service'", 'ALLOWLIST', "remediation queue: service Accounts only"],
  ["routes/principals.ts", "if (kind !== 'human' && kind !== 'service' && kind !== 'agent') {", 'ALLOWLIST', "POST /principals keeps refusing kind group (clause 1)"],
  ["routes/principals.ts", "if (kind === 'agent') {", 'ALLOWLIST', "POST /principals: the validated input kind"],
  ["routes/principals.ts", "if (kind === 'service' && !purpose) {", 'ALLOWLIST', "POST /principals: the validated input kind"],
  // Card 9ce0b0b0 (S4): the role act's checks moved into the one role-change seam both doors call.
  ["services/PrincipalRoleService.ts", "if (target.kind === 'group') {", 'REFUSES_GROUP', "card 9ce0b0b0: the role-change seam refuses a Group principal by name (GROUP_PRINCIPAL_MANAGED_BY_GROUPS) before every other check, on both doors"],
  ["services/PrincipalRoleService.ts", "if (ELEVATED_ROLES.has(role) && (target.kind !== 'human' || target.parentPrincipalId !== null)) {", 'GUARDED_NEGATION', "the seam's own Group refusal runs first on the same target"],
  ["routes/principals.ts", "const isConnector = target.kind === 'service' && Boolean(target.parentPrincipalId);", 'GUARDED_NEGATION', "the credentials route runs the Group guard first"],
  ["routes/scim.ts", "* WITHDRAWN \u2014 `kind === 'service'`: the registry predicate refuses an Agent", 'PROSE', "comment"],
  ["routes/skills.ts", "if (body.provenance === undefined) body.provenance = req.principal?.kind === 'human' ? 'human-authored' : 'agent-drafted';", 'ACTING_CHAIN', "the acting principal"],
  ["routes/skills.ts", "if (body.provenance === undefined) body.provenance = req.principal?.kind === 'human' ? 'human-authored' : 'agent-drafted';", 'ACTING_CHAIN', "the acting principal"],
  ["routes/tasks.ts", "if (acting?.kind === 'agent') {", 'ACTING_CHAIN', "the acting chain"],
  ["routes/tasks.ts", "isHuman: actor.kind === 'human',", 'ACTING_CHAIN', "1083e8af: recoveryActorOf passes authenticated human standing from the acting chain (a Group never authenticates)"],
  // Card 41e24358: the default Verifier write and the usable-Verifier predicate.
  ["routes/defaultVerifierRoute.ts", "if (row?.kind === 'agent' && !row.legacy_identity) {", 'GUARDED_NEGATION', "Wave 19 572888df: non-legacy bound Agent default Verifier refusal (Groups admitted)"],
  ["routes/defaultVerifierRoute.ts", "if (owner.kind === 'human' && owner.id && facts.principalId && owner.id === facts.principalId && roleCeiling(actorRole) >= 2) {", 'ALLOWLIST', "admits only a person owner within actor role ceiling (e7bd0e40); a Group-owned Project gets no owner arm (Q3 (a)); the acting session's facts (the request's, or a change decider's: card 9ce0b0b0 S5)"],
  ["routes/defaultVerifierRoute.ts", "WHERE status = 'active' AND (kind = 'human' OR kind = 'service' OR kind = 'group' OR (kind = 'agent' AND legacy_identity))", 'ALLOWLIST', "Wave 19 572888df: default Verifier candidates admit active humans, Connectors, active Groups, and legacy Agents"],
  ["services/VerifierUsability.ts", "if (row.kind === 'group') {", 'GROUP_SELF', "Wave 19 572888df: arm 1 admits active Group principals as Verifier"],
  ["routes/tasks.ts", "WHERE (id::text = $1 OR slug = $1) AND kind IN ('connector', 'gateway')", 'ALLOWLIST', "Wave 8 572888df: POST /tasks and PATCH /tasks/:id/roles resolve Connector service principal from connector/gateway id or slug"],
  ["routes/tasks.ts", "if (implP.kind === 'human' && implP.parentPrincipalId) {", 'ALLOWLIST', "Wave 8 572888df: Worker role allows only top-level humans"],
  ["routes/tasks.ts", "if (implP.kind === 'service') {", 'ALLOWLIST', "Wave 8 572888df: Worker service branch maps Connector principal to executionServiceId"],
  ["routes/tasks.ts", "if (implP?.kind === 'agent') {", 'ALLOWLIST', "Wave 8 572888df: Worker rejects bound Agent principals explicitly"],
  ["routes/tasks.ts", "if (implementer?.kind === 'service' && !scopesSatisfy(scopes, 'services:invoke')) {", 'ALLOWLIST', "Wave 8 572888df: assigning a Connector Worker requires services:invoke scope"],
  ["routes/tasks.ts", "} else if (implP.kind === 'human' || implP.kind === 'group') {", 'ALLOWLIST', "Wave 8 572888df: Worker human or active Group branch sets intendedAssigneePrincipalId"],
  ["routes/tasks.ts", "principal && principal.kind === 'agent' && !principal.legacyIdentity", 'GUARDED_NEGATION', "the Group refusal above runs first"],
  ["routes/tasks.ts", "if (shepherd?.kind === 'service' && !scopesSatisfy(scopes, 'services:invoke')) {", 'GUARDED_NEGATION', "the Group refusal above runs first"],
  ["routes/tasks.ts", "LEFT JOIN services s_exec ON s_exec.id = t.execution_service_id AND s_exec.kind IN ('connector', 'gateway')", 'ALLOWLIST', "X3 (§2.1): resolve Connector/Gateway automation mark for task roleNamings"],
  ["routes/tasks.ts", "LEFT JOIN services s_trp ON s_trp.id = trp.service_id AND s_trp.kind IN ('connector', 'gateway')", 'ALLOWLIST', "X3 (§2.1): resolve Connector/Gateway automation mark for task role profile namings"],
  ["routes/tasks.ts", "AND s_role.kind IN ('connector', 'gateway')", 'ALLOWLIST', "X4 (§6.3): resolve Connector/Gateway service id when role profile changes unitRef/unitInputs without re-sending serviceId"],
  ["routes/tasks.ts", "const callerIsAgent = (req as AuthRequest).delegationLinks?.[0]?.kind === 'agent';", 'ACTING_CHAIN', "X3 (§5.4/§5.5/§5.6): distinguish an Agent-kind caller from a marked Connector credential"],
  ["routes/tasks.ts", "if (acting?.kind !== 'agent') {", 'ACTING_CHAIN', "X3 (§2.1): automation mark lookup checks only non-agent delegated acting principals"],
  ["routes/tasks.ts", "if (req.principal?.kind === 'service' && !req.principal.legacyIdentity && req.principal.id) {", 'ACTING_CHAIN', "X3 (§2.1): direct non-legacy Connector credential also triggers live automation mark check"],
  ["routes/notifications.ts", "if (top.kind !== 'human' || top.parentPrincipalId) return null;", 'ACTING_CHAIN', "E467: the live delegation chain's root must be a human Account; a service Account's Connector is not a person's and gets its own list"],
  ["routes/notifications.ts", "if (!account || account.status !== 'active' || account.kind !== 'human' || account.parentPrincipalId) return null;", 'ALLOWLIST', "E467: the owning Account is an active, parentless human; nothing else is read as a person's queue"],
  ["routes/webhooks.ts", "if (row.kind === 'agent') {", 'ACTING_CHAIN', "the subscriber is the acting credential holder"],
  // CLI step-up (E560, CS-2): the hand-off requester, approver and act-session approver.
  ["middleware/auth.ts", "if (!approver || approver.status !== 'active' || approver.kind !== 'human' || approver.legacyIdentity) return unauthenticated;", 'ALLOWLIST', "CLI act session: the approver is an active, non-legacy human; a Group never"],
  ["routes/cliHandoffs.ts", "if (principal.kind === 'agent') {", 'ACTING_CHAIN', "the requester credential's own principal: an Agent is refused by name"],
  ["routes/cliHandoffs.ts", "const isConnector = principal.kind === 'service' && Boolean(principal.parentPrincipalId) && account !== null", 'ALLOWLIST', "the requester is a Connector (service with a parent) only"],
  ["routes/cliHandoffs.ts", "&& links[0].principalId === principal.id && account.kind === 'human' && account.principalId === principal.parentPrincipalId;", 'ACTING_CHAIN', "the live delegation chain's root is a human Account"],
  ["routes/cliHandoffs.ts", "if (!owner || owner.kind !== 'human' || owner.status !== 'active' || owner.legacyIdentity) {", 'ALLOWLIST', "the requester's Account is an active, non-legacy human"],
  ["routes/cliHandoffs.ts", "if (!row || row.requester_account_id !== p.id || p.kind !== 'human' || p.status !== 'active' || p.legacyIdentity || p.parentPrincipalId) {", 'ALLOWLIST', "the approver is the requester's own active, parentless human Account; a Group never"],
  ["routes/credentials.ts", "AND p.kind = 'service' AND p.status = 'active' AND p.parent_principal_id = $2`,", 'ALLOWLIST', "the requester flag: the caller's own direct service Connector only"],
  ["middleware/auth.ts", "if (principal && principal.kind === 'group') {", 'REFUSES_GROUP', "clause 3(a): 401 on the JWT id and handle paths"],
  ["middleware/auth.ts", "if (principal && principal.kind === 'group') {", 'REFUSES_GROUP', "clause 3(a): 401 on the JWT id and handle paths"],
  ["middleware/auth.ts", "if (acting.kind === 'agent' && acting.boundTaskId) {", 'ACTING_CHAIN', "the acting chain"],
  // Card 1e56dbef (AZ-A12 build 6, clause 12): the Access Explorer read model.
  ["services/AccessExplorerService.ts", "if (!row || row.kind === 'group') return null;", "REFUSES_GROUP", "clause 3(a): the read model builds no actor for a Group principal, so it is never evaluated or listed as a holder (card 1e56dbef)"],
  ["services/AccessExplorerService.ts", "const ownerGroups = [owner, projectOwner].filter((entry) => entry?.kind === 'group').map((entry) => entry!.principalId);", "GROUP_SELF", "clause 12: an owner value whose ownerKind is group is shown as the owning Group (directory data)"],
  ["services/AccessExplorerService.ts", "if (summary.kind !== 'group') continue;", "GROUP_SELF", "clause 12: a shape coordinate naming a Group's own principal row moves to the Groups list as owner, never stays a holder"],
  ["services/AccessExplorerService.ts", "if (!summary || summary.kind === 'group') continue;", "REFUSES_GROUP", "clause 3(c): a Group is never listed as a holder; it never acts"],
  ["services/AccessExplorerService.ts", "if (found.kind === 'group') {", "REFUSES_GROUP", "the principal hop refuses a Group principal by name (GROUP_PRINCIPAL_USE_GROUP_VIEW); a Group is explored through its Group hop"],
  ["services/AccessExplorerService.ts", "if (child.kind === 'group') continue;", "NOT_A_GROUP_ROW", "a child row has a parent, and principals_group_shape keeps a Group parentless (migration 146)"],
  // Stats & Analytics v2 S1 (card 529a9c61, design v0.2 section 2.3): the estate's readable stats subjects.
  ["services/StatsAudience.ts", "return `${alias}.parent_principal_id IS NULL AND ${alias}.kind IN ('human', 'service') `", 'ALLOWLIST', "the readable Accounts of the stats estate are parentless person or service Accounts; a Group principal is listed as a Group, never as an Account"],
  // Owner rulings E563, E574, E577: an Account's own chain in the knowledge figure reads.
  ["services/KnowledgeOwnAudience.ts", "AND c.kind IN (${ACCOUNT_CHAIN_KINDS.map((kind) => `'${kind}'`).join(', ')})", 'ALLOWLIST', "an Account's own chain walks only its Connector (service) and Agent children (E577); a Group or a person under it is never counted"],
  // Owner ruling E492 (Budgets design 3.1, C1): who is held.
  ["utils/roleProfileEditGuard.ts", "if (!acting || acting.kind !== 'agent') return null;", 'ACTING_CHAIN', "E1190 S5: only the ACTING link of an Agent is limited (to its own bound role's profile; none without a role); a Group never acts, and every other caller keeps the ordinary write path"],
  ["services/VerifierProfileConnector.ts", "return acting && acting.kind === 'agent' ? 'agent' : 'person';", 'ACTING_CHAIN', "card 3402be18 (E1255): only the ACTING link of an Agent is refused a Verifier change while the profile names a Connector (the S5 classification); a Group never acts, and every other caller is a person whose change the profile follows"],
  ["utils/connectorHoldClassifier.ts", "return Boolean(links && links.length > 0 && links[0].kind === 'agent');", 'ACTING_CHAIN', "the agents-only option reads the ACTING link of the live chain; a Group never acts"],
  ["routes/connectorHolds.ts", "const parentless = Boolean(req.principal?.id) && req.principal?.parentPrincipalId === null && req.principal?.kind === 'human';", 'ACTING_CHAIN', "the hold reader is the authenticated Account itself (a session or its own bearer); a Group never authenticates"],
  ["services/ConnectorHoldService.ts", "WHERE c.id = ANY($1::uuid[]) AND c.kind = 'service' AND a.parent_principal_id IS NULL AND a.kind = 'human'", 'ALLOWLIST', "only a Connector of a person's Account is held; a Group is never a Connector or its Account"],
  // Owner ruling E492 (Budgets design 3.2, C4; slice H2): the hold Connector and its Account.
  ["routes/connectorHolds.ts", "if (!humanSession(req) || req.principal?.kind !== 'human') {", 'ACTING_CHAIN', "enrolment: the acting principal is the person's own Account in its login session; a Group never authenticates"],
  ["services/ConnectorHoldEnrolmentService.ts", "if (acting.kind !== 'service' || acting.legacyIdentity || acting.boundTaskId || acting.parentPrincipalId !== account.principalId) return null;", 'ACTING_CHAIN', "the holder check reads the ACTING link of the live chain: a Connector directly under its Account; a Group never acts"],
  ["services/ConnectorHoldEnrolmentService.ts", "if (account.kind !== 'human' || account.parentPrincipalId !== null || account.legacyIdentity) return null;", 'ACTING_CHAIN', "the head of the live chain must be a person's Account; a Group is never a chain head"],
  ["services/ConnectorHoldEnrolmentService.ts", "WHERE c.parent_principal_id = $1::uuid AND c.kind = 'service'", 'ALLOWLIST', "the Account's connectors are its service children; a Group is parentless (migration 146) and never a child"],
  // Card 6f981219 (design C3, K-B): the plugin bridge counts the Account's OWN held Connectors.
  ["services/ConnectorHoldService.ts", "WHERE c.kind = 'service' AND c.parent_principal_id = $1::uuid", 'ALLOWLIST', "the Account's own Connectors are its service children; a Group is parentless (migration 146) and never a child"],
  ["services/PrincipalService.ts", "if (target.kind === 'agent' && holdsWrite) {", 'ALLOWLIST', "holds:write is refused on an Agent target only; a Group holds no credential (refused earlier as an Account)"],
  ["utils/connectorHoldClassifier.ts", "const connector = links.find((link) => link.kind === 'service' && link.parentPrincipalId !== null && link.parentPrincipalId !== undefined);", 'ACTING_CHAIN', "the live delegation chain's Connector link; a Group never acts, so it is never in a chain"],
  // Owner ruling E612 (slice KA-1): the administrator bearer reads the authenticated principal and its live chain.
  ["utils/administratorSession.ts", "const accountCredential = principal!.kind === 'human' && !principal!.parentPrincipalId;", 'ACTING_CHAIN', "the administrator bearer: the authenticated rh_ principal is the person's own Account; a Group holds no credential and never authenticates"],
  ["utils/administratorSession.ts", "if (account.kind !== 'human' || account.parentPrincipalId || !isAdministratorRole(account.role)) {", 'ACTING_CHAIN', "the head of the live chain must be a person's Account; a Group is never a chain head"],
  ["utils/administratorSession.ts", "if (link.kind !== 'service' || link.boundTaskId || link.parentPrincipalId !== links[i + 1].principalId) {", 'ACTING_CHAIN', "every link below the Account is a Connector bound to no Task; a Group never acts, so it is never in a chain"],
  // Group & Public Knowledge Saves (K0 / K3 / K4):
  ["services/KnowledgeLifecycleExporter.ts", "WHERE gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K0 group_spaces: active Group principal filter"],
  ["services/KnowledgeLifecycleExporter.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K0 group_spaces: active Group principal filter on member read grants"],
  ["services/KnowledgeLifecycleExporter.ts", "WHERE ap.kind = 'human' AND ap.status = 'active' AND ap.parent_principal_id IS NULL", 'ALLOWLIST', "K0 group_spaces: active human Account filter on member read grants"],
  ["services/KnowledgeLifecycleExporter.ts", "ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K0 group_spaces: active Group principal filter on steward write grants"],
  ["services/KnowledgeLifecycleExporter.ts", "WHERE ap.kind = 'human'", 'ALLOWLIST', "K0 group_spaces: active human Account filter on steward write grants"],
  ["services/KnowledgeLifecycleExporter.ts", "ON gp.id = gkw.group_id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K0 group_spaces: active Group principal filter on delegated writer grants"],
  ["services/KnowledgeLifecycleExporter.ts", "WHERE ap.kind = 'human'", 'ALLOWLIST', "K0 group_spaces: active human Account filter on delegated writer grants"],
  ["services/KnowledgeLifecycleExporter.ts", "JOIN principals gp ON gp.id = gw.group_id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K0 shared_writers: active Group principal filter on public group writers"],
  ["services/KnowledgeLifecycleExporter.ts", "AND ap.kind = 'human'", 'ALLOWLIST', "K0 shared_writers: active human Account filter on public group writers"],
  ["services/KnowledgeArmEvaluator.ts", "AND ap.kind = 'human'", 'ALLOWLIST', "K3 hasLiveProjectKnowledgeWriteTier: active human Account check"],
  ["services/KnowledgeArmEvaluator.ts", "AND gp.kind = 'group'", 'GROUP_SELF', "K3 hasLiveProjectKnowledgeWriteTier: active Group owner check"],
  ["services/KnowledgeArmEvaluator.ts", "AND gp.kind = 'group'", 'GROUP_SELF', "K3 hasLiveProjectKnowledgeWriteTier: active Group grantee check"],
  ["services/KnowledgeArmEvaluator.ts", "AND gp.kind = 'group'", 'GROUP_SELF', "K3 hasLiveProjectKnowledgeWriteTier: active Group legacy grant check"],
  ["services/KnowledgeArmEvaluator.ts", "AND gp.kind = 'group'", 'GROUP_SELF', "K4 hasLiveGroupKnowledgeWriteTier: active Group check"],
  ["services/KnowledgeArmEvaluator.ts", "AND ap.kind = 'human'", 'ALLOWLIST', "K4 hasLiveGroupKnowledgeWriteTier: active human Account check"],
  ["services/KnowledgeArmEvaluator.ts", "AND ap.kind = 'human'", 'ALLOWLIST', "K4 hasLivePublicKnowledgeWriteTier: active human Account check"],
  ["services/KnowledgeArmEvaluator.ts", "AND gp.kind = 'group'", 'GROUP_SELF', "K4 hasLivePublicKnowledgeWriteTier: active Group check"],
  ["services/KnowledgeWriteExecutor.ts", "if (kind === 'group' || kind === 'project') {", 'OTHER_VOCABULARY', "K4 extractResolvedTarget: resolved_target.kind is a knowledge compartment kind, not a principal kind"],
  ["services/KnowledgeWriteExecutor.ts", "if (target.kind === 'group') return resolved.kind === 'group' && resolved.stableId === target.id;", 'OTHER_VOCABULARY', "K4 matchesRequestedTarget: target.kind and resolved.kind are knowledge compartment kinds"],
  ["services/KnowledgeWriteExecutor.ts", "if (target.kind === 'group') return resolved.kind === 'group' && resolved.stableId === target.id;", 'OTHER_VOCABULARY', "K4 matchesRequestedDocumentTarget: target.kind and resolved.kind are knowledge compartment kinds"],
  ["services/KnowledgeWriteExecutor.ts", "if (resolved.kind === 'group') {", 'OTHER_VOCABULARY', "K4 enforceLiveTargetWriteTier: resolved.kind is a knowledge compartment kind"],
  ["services/KnowledgeWriteExecutor.ts", "if (request.target?.kind === 'group') {", 'OTHER_VOCABULARY', "K4 executeKnowledgeWriteInner: request.target.kind is a knowledge target kind"],
  ["services/KnowledgeWriteExecutor.ts", "|| request.target.kind === 'group');", 'OTHER_VOCABULARY', "K4 executeKnowledgeWriteInner namedTarget: request.target.kind is a knowledge target kind"],
  ["services/KnowledgeWriteExecutor.ts", "} else if (isPlainObject(rawTarget) && (rawTarget.kind === 'project' || rawTarget.kind === 'group' || rawTarget.kind === 'compartment') && Object.keys(rawTarget).length === 2", 'OTHER_VOCABULARY', "K4 parseKnowledgeDocumentProposeHeaders: rawTarget.kind is a knowledge target kind"],
  ["services/KnowledgeWriteExecutor.ts", "if (parsed.target?.kind === 'group') {", 'OTHER_VOCABULARY', "K4 executeKnowledgeDocumentProposeStreamInner: parsed.target.kind is a knowledge target kind"],
  ["routes/groups.ts", "JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K4 GET /groups/:id/knowledge-writers: active Group principal check"],
  ["routes/groups.ts", "AND p.kind = 'human' AND p.status = 'active' AND p.parent_principal_id IS NULL", 'ALLOWLIST', "K4 GET /groups/:id/knowledge-writers: active human steward filter"],
  ["routes/groups.ts", "AND p.kind = 'human' AND p.status = 'active' AND p.parent_principal_id IS NULL", 'ALLOWLIST', "K4 GET /groups/:id/knowledge-writers: active human writer filter"],
  ["routes/groups.ts", "WHERE g.id = $1::uuid AND gp.kind = 'group' AND gp.status = 'active'`,", 'GROUP_SELF', "K4 POST /groups/:id/knowledge-writers: active Group principal check"],
  ["routes/groups.ts", "AND p.kind = 'human'", 'ALLOWLIST', "K4 POST /groups/:id/knowledge-writers: active human member check"],
  ["routes/groups.ts", "WHERE g.id = $1::uuid AND gp.kind = 'group' AND gp.status = 'active'`,", 'GROUP_SELF', "K4 DELETE /groups/:id/knowledge-writers/:accountId: active Group principal check"],
  ["services/KnowledgeSharedWriterService.ts", "AND mp.kind = 'human'", 'ALLOWLIST', "K4 KnowledgeSharedWriterService.list: active human member count"],
  ["services/KnowledgeSharedWriterService.ts", "JOIN principals gp ON gp.id = gw.group_id AND gp.kind = 'group' AND gp.status = 'active'", 'GROUP_SELF', "K4 KnowledgeSharedWriterService.list: active Group check for youCanWrite"],
  ["services/KnowledgeSharedWriterService.ts", "AND ap.kind = 'human' AND ap.status = 'active' AND ap.parent_principal_id IS NULL", 'ALLOWLIST', "K4 KnowledgeSharedWriterService.list: active human Account check for youCanWrite"],
  ["services/KnowledgeSharedWriterService.ts", "if (!row || row.kind !== 'group') {", 'GROUP_SELF', "K4 KnowledgeSharedWriterService.change(add, groupId): groupId must name a Group principal"],
  ["services/KnowledgeSharedWriterService.ts", "if (!row || row.kind !== 'group') {", 'GROUP_SELF', "K4 KnowledgeSharedWriterService.change(remove, groupId): groupId must name a Group principal"],
  ["services/websocket.ts", "AND kind IN ('human', 'service', 'agent')", 'ALLOWLIST', "cross-pod pre-delete reader lookup admits active human, service and agent principals only, never groups"],
  // Wave 10 fce79f19: ObjectRoleService, objectRoleCondition, Blueprint owner & Knowledge S2
  ["services/BlueprintRegistryService.ts", "? await client.query(`SELECT id FROM principals WHERE id = $1 AND kind = 'group' AND status = 'active' FOR SHARE`, [targetId])", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/BlueprintRegistryService.ts", "if (row && row.kind === 'human' && row.parent_principal_id === null && !row.legacy_identity) {", "ALLOWLIST", "BP-FIX: server-stamped human-authored provenance restricted to parentless non-legacy human Accounts"],
  ["services/BlueprintRegistryService.ts", ") SELECT id FROM up WHERE kind='human' AND parent_principal_id IS NULL AND NOT legacy_identity ORDER BY depth DESC LIMIT 1))", "ALLOWLIST", "BP-FIX: delegated-created Blueprint owner resolves to parentless non-legacy human Account"],
  ["services/BlueprintRegistryService.ts", "`SELECT id FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/BlueprintRegistryService.ts", "if (caller.actor.role === 'agent' || caller.actor.delegation?.links[0]?.kind === 'agent') {", "ACTING_CHAIN", "Wave 10 fce79f19: checks acting delegation chain for agent layer refusal"],
  ["services/BlueprintRegistryService.ts", "const BLUEPRINT_OWNER_JOIN = `LEFT JOIN principals bp_owner ON bp_owner.id = b.owner_principal_id LEFT JOIN groups bp_owner_group ON bp_owner_group.id = bp_owner.id AND bp_owner.kind = 'group'`;", "GROUP_SELF", "RELAYHAL-56: resolves active owning Group's display name for authorized blueprints:read viewers without granting"],
  ["services/BlueprintRegistryService.ts", "LEFT JOIN groups bp_owner_group ON bp_owner_group.id = bp_owner.id AND bp_owner.kind = 'group'", "GROUP_SELF", "RELAYHAL-56: resolves active owning Group's display name in Blueprint get() for blueprints:read viewers without granting"],
  ["services/KnowledgeLifecycleExporter.ts", "AND ap.kind = 'human' AND ap.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/KnowledgeLifecycleExporter.ts", "AND ap.kind = 'human' AND ap.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/KnowledgeLifecycleExporter.ts", "AND ap.kind = 'human' AND ap.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/KnowledgeLifecycleExporter.ts", "AND ap.kind = 'human' AND ap.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/KnowledgeLifecycleExporter.ts", "AND ap.kind = 'human' AND ap.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/KnowledgeLifecycleExporter.ts", "JOIN principals gp ON gp.id = gr.grantee_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/KnowledgeLifecycleExporter.ts", "JOIN principals gp ON gp.id = org.subject_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/KnowledgeLifecycleExporter.ts", "JOIN principals gp ON gp.id = pr.owner_principal_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/KnowledgeSourceAccess.ts", "if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id) continue;", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/KnowledgeSourceAccess.ts", "if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id) continue;", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "AND (g.grantee_type = 'principal' OR (gp.kind = 'group' AND gp.status = 'active'))`,", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/ObjectRoleService.ts", "AND (org.subject_type = 'account' OR (gp.kind = 'group' AND gp.status = 'active'))`,", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/ObjectRoleService.ts", "AND gp.kind = 'group'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/ObjectRoleService.ts", "AND mp.kind = 'human' AND mp.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "AND mp.kind = 'human' AND mp.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/ObjectRoleService.ts", "JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/ObjectRoleService.ts", "JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["services/ObjectRoleService.ts", "JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "WHERE gm.group_id = $1::uuid AND mp.kind = 'human' AND mp.status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "WHERE id = ANY($1::uuid[]) AND kind = 'human' AND status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "WHERE p.kind = 'human'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "`SELECT id::text AS id FROM principals WHERE kind = 'human' AND status = 'active'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "if (!row || row.kind !== 'group') throw new ObjectRoleError(404, 'SHARE_SUBJECT_NOT_FOUND', 'Target Group not found', 'subjectId');", "GROUP_SELF", "Wave 10 fce79f19: explicit named refusal on invalid Group subject lookup"],
  ["services/ObjectRoleService.ts", "if (!row || row.kind !== 'human' || row.status !== 'active' || row.parent_principal_id !== null || row.legacy_identity === true) {", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "if (kind === 'human') {", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "if (row.kind !== 'human' || row.parent_principal_id !== null || row.legacy_identity === true) {", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["services/ObjectRoleService.ts", "} else if (kind === 'group') {", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  ["utils/objectRoleCondition.ts", "AND mp.kind = 'human'", "ALLOWLIST", "Wave 10 fce79f19: parentless active non-legacy human Account allowlist"],
  ["utils/objectRoleCondition.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Wave 10 fce79f19: active Group principal predicate via gp.kind = group"],
  // Card 33329326 (D1 Option A2): Connector object-cap route, service, and change target guards.
  ["routes/principals.ts", "|| req.principal.kind !== 'human' || req.principal.parentPrincipalId) {", 'ACTING_CHAIN', "PATCH /principals/me/connectors/:id: acting human Account only"],
  ["routes/principals.ts", "|| req.principal.kind !== 'human' || req.principal.parentPrincipalId) {", 'ACTING_CHAIN', "PATCH /principals/me/connectors/:id/device: acting human Account only"],
  ["routes/principals.ts", "|| req.principal.kind !== 'human' || req.principal.parentPrincipalId) {", 'ACTING_CHAIN', "PATCH /principals/me/connectors/:id/alerts: acting human Account only"],
  ["routes/principals.ts", "|| req.principal.kind !== 'human' || Boolean(req.principal.parentPrincipalId)) {", 'ACTING_CHAIN', "POST /principals/me/connectors/:id/credentials: acting human Account only"],
  ["routes/principals.ts", "|| req.principal.kind !== 'human' || Boolean(req.principal.parentPrincipalId)) {", 'ACTING_CHAIN', "POST /principals/me/connectors/:id/retire: acting human Account only"],
  ["routes/principals.ts", "AND p.kind = 'service'", 'ALLOWLIST', "POST /principals/me/connectors/:id/credentials: direct service Connector owned by caller only"],
  ["routes/principals.ts", "AND p.kind = 'service'", 'ALLOWLIST', "POST /principals/me/connectors/:id/retire: direct registry service Connector owned by caller only"],
  // F7-QUOTA S2 (card 5908f92c): limits and overrides.
  // F7-QUOTA S3: the quota viewer moved to one util, shared by the quota, warrant and Blueprint setup routes.
  ["utils/quotaViewer.ts", "&& Boolean(req.principal?.id) && req.principal?.parentPrincipalId === null && req.principal?.kind === 'human';", 'ACTING_CHAIN', "quota routes: the acting human Account's login session"],
  ["services/QuotaResolver.ts", "WHERE p.id = $1::uuid AND p.kind = 'agent'`, [principalId])).rows[0];", 'ALLOWLIST', "the Warrant rung applies to an Agent only"],
  ["services/QuotaResolver.ts", "WHERE parent_principal_id = $1::uuid AND kind = 'agent' AND created_at > NOW() - INTERVAL '24 hours'`;", 'ALLOWLIST', "run_daily counts the Agents a minting principal parented (design 3.2)"],
  ["services/QuotaOverrideService.ts", "if (!row || row.kind === 'group' || !row.account_id) return null;", 'REFUSES_GROUP', "a Group principal has no limits: answered as not found"],
  ["services/QuotaChangeTargets.ts", "WHERE t.id = $1::uuid AND t.kind <> 'group'", 'REFUSES_GROUP', "principal.quota never targets a Group principal"],
  // Runner identity S1 (card 7ad3f3f0): invoker provenance and the per-Connector disclosure list.
  ["services/InvokerDisclosureChangeTargets.ts", "WHERE p.id = ANY($1::uuid[]) AND p.kind = 'group' AND p.status = 'active'`, [groupIds])).rows.map((r: any) => lower(String(r.id))));", 'GROUP_SELF', "the disclosure list names ACTIVE Group principals only, by their own rows; a person never matches"],
  ["services/InvokerProvenance.ts", "AND EXISTS (SELECT 1 FROM principals s WHERE s.id = $2::uuid AND s.kind IN ('service', 'agent')) AS shepherds`,", 'ALLOWLIST', "a retry keeps the person only for a Shepherd that is a Connector or an Agent; a Group is never one"],
  ["services/InvokerProvenance.ts", "actorIsAutomatedShepherd: actor && actor.kind !== 'human'", 'ACTING_CHAIN', "the acting principal of the arm act; a Group never authenticates"],
  ["services/InvokerProvenance.ts", "if (actor.kind === 'human') {", 'ACTING_CHAIN', "the acting principal of the arm act: a person invokes in its own name"],
  ["services/IdentityAndConnectorChangeTargets.ts", "connector.kind !== 'service'", 'ALLOWLIST', "D1 Option A2 connector.object_cap: target must be a service Connector"],
  ["services/IdentityAndConnectorChangeTargets.ts", "if (!c || c.kind !== 'service' || c.status !== 'active' || c.legacy_identity || c.bound_task_id", 'ALLOWLIST', "D1 Option A2 connectorObjectCapStaleReason: active service Connector check"],
  ["services/OwnConnectorsService.ts", "if (!connector || connector.kind !== 'service' || connector.legacy_identity || connector.bound_task_id", 'ALLOWLIST', "D1 Option A2 loadLockedOwnerAndConnectorForObjectCap: service Connector check"],
  ["services/OwnConnectorsService.ts", "if (!connector || connector.kind !== 'service' || connector.legacy_identity || connector.bound_task_id", 'ALLOWLIST', "D1 Option A2 updateConnectorObjectCapWithin: service Connector check"],
  ["services/OwnConnectorsService.ts", "if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id || human.legacy_identity) {", 'ACTING_CHAIN', "D1 Option A2 loadLockedOwnerAndConnectorForObjectCap: active human Account owner check"],
  ["services/OwnConnectorsService.ts", "if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id || human.legacy_identity) {", 'ACTING_CHAIN', "D1 Option A2 updateConnectorObjectCapWithin: active human Account owner check"],
  ["services/OwnConnectorsService.ts", "connector.kind !== 'service' ||", 'ALLOWLIST', "Device names 4.4: updateConnectorDevice admits only a service Connector"],
  ["services/OwnConnectorsService.ts", "connector.kind !== 'service' ||", 'ALLOWLIST', "F6 Alerts 125fbef7: updateAlertSettings admits only a service Connector"],
  ["services/KnowledgeRepositoryService.ts", "JOIN principals grp ON grp.id = gmr.group_id AND grp.kind = 'group' AND grp.status = 'active'", 'ALLOWLIST', "CodeMap v2 RM-1b (E961(b), section 4.2): admits only an active Group principal as the subject whose members read; nothing else is named"],
  ["services/KnowledgeRepositoryService.ts", "AND gpp.kind = 'group' AND gpp.status = 'active' WHERE gmp.group_id = ${groupExpr} AND gmp.account_principal_id = ${accountParam}::uuid)`;", 'ALLOWLIST', "CodeMap v2 RM-1b (E961(b), section 4.2): admits only an active Group principal as the subject whose members read; nothing else is named"],
  ["services/KnowledgeRepositoryService.ts", "`SELECT 1 FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active' AND parent_principal_id IS NULL AND NOT legacy_identity`,", 'ALLOWLIST', "CodeMap v2 RM-1b (E961(b), section 4.1, R2-N2): only an active top-level non-legacy human Account owns a repository or reads as a Project person owner"],
  ["services/KnowledgeRepositoryExport.ts", "JOIN principals ap ON ap.id = pr.owner_principal_id AND ap.kind = 'human' AND ap.status = 'active'", 'ALLOWLIST', "CodeMap v2 RM-1b (E961(b), section 4.1, R2-N2): only an active top-level non-legacy human Account owns a repository or reads as a Project person owner"],
  ["services/AccessProfileService.ts", "? ` UNION ALL SELECT ${p4}::uuid WHERE EXISTS (SELECT 1 FROM principals gp_assumed WHERE gp_assumed.id = ${p4}::uuid AND gp_assumed.kind = 'group' AND gp_assumed.status = 'active')`", "GROUP_SELF", "Permission Map v1.4 (E1084): transient assumeMembership branch admits active Group principal only"],
  ["services/GrantService.ts", "? ` UNION ALL SELECT ${p4}::uuid WHERE EXISTS (SELECT 1 FROM principals gp_assumed WHERE gp_assumed.id = ${p4}::uuid AND gp_assumed.kind = 'group' AND gp_assumed.status = 'active')`", "GROUP_SELF", "Permission Map v1.4 (E1084): transient assumeMembership branch admits active Group principal only"],
  ["utils/groupOwnerCondition.ts", "AND owning_group.kind = 'group'", "GROUP_SELF", "Permission Map v1.4 (E1084): assumed Group owner steward tier checks active Group principal"],
  ["utils/objectRoleCondition.ts", "AND gp_assumed.kind = 'group'", "GROUP_SELF", "Permission Map v1.4 (E1084): transient assumeMembership branch admits active Group principal only"],
  ["services/AccessMapService.ts", ": ((seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent')", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind projection classification, never PrincipalKind"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = ahg.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate for home-group edges"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate for group seed admission"],
  ["services/AccessMapService.ts", "`groups g JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'`,", "GROUP_SELF", "E1233 seed search: Group candidates are only active Group principals; each is still admitted by loadAdmittedNode"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = gkw.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate for group_knowledge_writers"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate for group_members edges"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate for group_members disclosure"],
  ["services/AccessMapService.ts", "WHERE gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Access Map v2 (AM2-1b E1264): co-member and live-steward visibility within active Groups"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = s.group_id AND gp.kind = 'group' AND gp.status = 'active'`,", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate for liveStewardRows edges"],
  ["services/AccessMapService.ts", "JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active' AND mp.parent_principal_id IS NULL", "ALLOWLIST", "Permission Map v1.4: active human Account allowlist on group member expansion"],
  ["services/AccessMapService.ts", "JOIN principals p ON p.id = gkw.account_id AND p.kind = 'human' AND p.status = 'active' AND p.parent_principal_id IS NULL", "ALLOWLIST", "Permission Map v1.4: active human Account allowlist on group_knowledge_writers"],
  ["services/AccessMapService.ts", "WHERE kind = 'agent' AND status = 'active' AND legacy_identity = FALSE AND bound_task_id = $1::uuid`,", "ALLOWLIST", "Permission Map v1.4: active non-legacy bound Agent allowlist"],
  ["services/AccessMapService.ts", "`SELECT g.id::text AS id, g.name FROM groups g JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active' WHERE g.id = $1::uuid LIMIT 1`,", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate in simulate"],
  ["services/AccessMapService.ts", "const isGroupMem = (await pool.query(`SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid`, [ownerRow.owner_id, pId])).rows.length > 0;", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate in visibleNominatingEdges owner check"],
  ["services/AccessMapService.ts", "const isProjMem = (await pool.query(`SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid`, [ownerRow.project_owner_id, pId])).rows.length > 0;", "GROUP_SELF", "Permission Map v1.4: active Group principal predicate in visibleNominatingEdges project owner check"],
  ["services/AccessMapService.ts", "if (cRow.kind !== 'human' || cRow.status !== 'active' || cRow.parent_principal_id !== null || cRow.legacy_identity === true) {", "ALLOWLIST", "Permission Map v1.4: /simulate candidateId restricted to active parentless non-legacy human Account"],
  ["services/AccessMapService.ts", "if (kind === 'account' || kind === 'connector' || kind === 'agent') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", "const isAgentBoundTask = seed.kind === 'agent' && edge.kind === 'inherits';", "OTHER_VOCABULARY", "W13A: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", "if (seed.kind === 'agent') return true;", "OTHER_VOCABULARY", "W13A-v2: MapNodeKind branch in wantForExpand, never PrincipalKind"],
  ["services/AccessMapService.ts", "if (kind === 'group') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", "const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);", "OTHER_VOCABULARY", "AM2-2: MapNodeKind edge-endpoint check in confirmCachedNeighboursHit"],
  ["services/AccessMapService.ts", "const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);", "OTHER_VOCABULARY", "AM2-2: MapNodeKind edge-endpoint check in confirmCachedNeighboursHit"],
  ["services/AccessMapService.ts", "const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);", "OTHER_VOCABULARY", "AM2-2: MapNodeKind edge-endpoint check in confirmCachedNeighboursHit"],
  ["services/AccessMapService.ts", "const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);", "OTHER_VOCABULARY", "AM2-2: MapNodeKind edge-endpoint check in confirmCachedNeighboursHit"],
  ["services/AccessMapService.ts", "if (f.kind === 'group') return this.canSeeGroupAuthority(viewer, f.rawId);", "OTHER_VOCABULARY", "AM2-2: MapNodeKind edge-endpoint check for owns in confirmCachedNeighboursHit"],
  ["services/AccessMapService.ts", "if (side.kind === 'group' && !(await this.canSeeGroupGrantRoleProfile(viewer, side.rawId))) return false;", "OTHER_VOCABULARY", "AM2-2: MapNodeKind edge-endpoint check for grant/role/profile in confirmCachedNeighboursHit"],
  ["services/AccessMapService.ts", "if (principalNode.kind === 'agent' && typeof principalNode.attrs.boundTaskId === 'string') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeDTO kind check in visibleNominatingEdges"],
  ["services/AccessMapService.ts", "if (seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", "if (seed.kind === 'agent' && typeof seedNode.attrs.mintedUnderWarrantId === 'string') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", "if (seed.kind === 'agent' && want('inherits') && typeof seedNode.attrs.boundTaskId === 'string') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", "if (seed.kind === 'group') {", "OTHER_VOCABULARY", "Permission Map v1.4: MapNodeKind branch, never PrincipalKind"],
  ["services/AccessMapService.ts", ": ((seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent')", "OTHER_VOCABULARY", "AM2-1: MapNodeKind projection classification in categories()"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = ahg.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-1: active Group principal predicate for home-group count in categories()"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = s.group_id AND gp.kind = 'group' AND gp.status = 'active'`,", "GROUP_SELF", "AM2-1: active Group principal predicate for liveStewardRows count in categories()"],
  ["services/AccessMapService.ts", "SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-1: active Group principal predicate for tool-area membership count in categories()"],
  ["services/AccessMapService.ts", "SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-1: active Group principal predicate for tool-owner membership count in categories()"],
  ["services/AccessMapService.ts", "WHERE kind = 'agent' AND status = 'active' AND legacy_identity = FALSE AND bound_task_id = $1::uuid`,", "ALLOWLIST", "AM2-1: active non-legacy bound Agent count in categories()"],
  ["services/AccessMapService.ts", "const isOwnerExpr = `(cts.owner_principal_id = $2::uuid OR (cts.owner_principal_id IS NOT NULL AND EXISTS (SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = cts.owner_principal_id AND gm.account_principal_id = $2::uuid)))`;", "GROUP_SELF", "AM2-1: active Group principal predicate in SQL group-owned tool audience branch"],
  ["services/AccessMapService.ts", "const isShareExpr = `EXISTS (SELECT 1 FROM connector_tool_shares s WHERE s.service_id = se.id AND ((s.subject_type = 'account' AND s.subject_id = $2::uuid) OR (s.subject_type = 'group' AND EXISTS (SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = s.subject_id AND gm.account_principal_id = $2::uuid))))`;", "GROUP_SELF", "AM2-1: active Group principal predicate in SQL shared tool audience branch"],
  ["services/AccessMapService.ts", "if (seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent') {", "OTHER_VOCABULARY", "AM2-1: MapNodeKind branch in categories()"],
  ["services/AccessMapService.ts", "if (seed.kind === 'agent' && hasObjectPageReadScope(actor, 'task')) {", "OTHER_VOCABULARY", "AM2-1: MapNodeKind branch for task-bound agents in categories()"],
  ["services/AccessMapService.ts", "} else if (seed.kind === 'group') {", "OTHER_VOCABULARY", "AM2-1: MapNodeKind branch in categories()"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-4 (E1266): active Group principal predicate in personCard sharedGroups intersection"],
  ["services/AccessMapService.ts", "if (seed.kind !== 'account' && seed.kind !== 'connector' && seed.kind !== 'agent') {", "OTHER_VOCABULARY", "AM2-4 (E1266): MapNodeKind branch in personCard()"],
  ["services/AccessMapService.ts", "WHERE gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-9: active Group principal predicate in collectVisibleGroupRequirements()"],
  ["services/AccessMapService.ts", "if (parsed.kind !== 'account' && parsed.kind !== 'connector' && parsed.kind !== 'agent') {", "OTHER_VOCABULARY", "AM2-9: MapNodeKind branch in parseRequirementsPrincipalParam()"],
  // F9 Tool Registry Slice 1 (E1053): active local Group Tool Managers Group standing & active local/human checks.
  ["utils/approvalSelfScope.ts", "AND EXISTS (SELECT 1 FROM principals vp WHERE vp.id = ${viewerParam}::uuid AND vp.kind = 'human' AND vp.status = 'active' AND NOT vp.legacy_identity AND vp.parent_principal_id IS NULL)", 'ACTING_CHAIN', "F9 Tool Registry v1.5 (E1053): active top-level non-legacy human Account standing check for Tool Managers Group approval visibility"],
  ["utils/approvalSelfScope.ts", "JOIN principals gp ON gp.id = trs.manager_group_principal_id AND gp.kind = 'group' AND gp.status = 'active'", 'ALLOWLIST', "F9 Tool Registry v1.5 (E1053): admits only active local Group configured as Tool Managers Group"],
  ["services/ChangeRequestService.ts", "AND EXISTS (SELECT 1 FROM principals vp WHERE vp.id = $1::uuid AND vp.kind = 'human' AND vp.status = 'active' AND NOT vp.legacy_identity AND vp.parent_principal_id IS NULL)", 'ACTING_CHAIN', "F9 Tool Registry v1.5 (E1053): active top-level non-legacy human Account standing check for Tool Managers Group decider reach"],
  ["services/ChangeRequestService.ts", "JOIN principals gp ON gp.id = trs.manager_group_principal_id AND gp.kind = 'group' AND gp.status = 'active'", 'ALLOWLIST', "F9 Tool Registry v1.5 (E1053): admits only active local Group configured as Tool Managers Group"],
  ["services/ToolRegistryService.ts", "&& ((row.kind === 'human' && !row.parent_principal_id && !row.legacy_identity)", 'ALLOWLIST', "F9 Tool Registry v1.5 (E1053): validates Connector tool owner is active top-level human or active local Group"],
  ["services/ToolRegistryService.ts", "JOIN principals gp ON gp.id = trs.manager_group_principal_id AND gp.kind = 'group' AND gp.status = 'active'", 'ALLOWLIST', "F9 Tool Registry v1.5 (E1053): admits only active local Group configured as Tool Managers Group"],
  ["services/ToolRegistryService.ts", "WHERE vp.id = $1::uuid AND vp.kind = 'human' AND vp.status = 'active'", 'ACTING_CHAIN', "F9 Tool Registry v1.5 (E1053): isToolManagerMember requires active top-level non-legacy human Account"],
  ["services/ToolRegistryService.ts", "if (!row || row.kind !== 'group') {", 'ALLOWLIST', "F9 Tool Registry v1.5 (E1053): Tool Managers Group must be an active local Group principal"],
  ["services/ToolRegistryService.ts", "|| (row.kind === 'group' && row.has_group === true));", 'ALLOWLIST', "F9 Tool Registry v1.5 (E1053): admits active local Group as Connector tool owner"],
  ["services/BulkChangeApplyService.ts", "if (!p || p.kind !== 'human' || p.status !== 'active' || p.legacy_identity || p.parent_principal_id) {", 'ALLOWLIST', "E1083 Bulk Change Requests (C2): decider verification admits only an active, parentless, non-legacy human Account"],
  ["services/BulkChangeRequestService.ts", "const isGroup = (await q.query(\"SELECT 1 FROM principals WHERE id = $1 AND kind = 'group'\", [value])).rows.length > 0;", 'GROUP_SELF', "E1083 Bulk Change Requests: directory readability check for Group target role principals"],
  ["services/ConnectorWakeService.ts", "AND conn.kind = 'service'", 'ALLOWLIST', "Decision Wake E1058/E1085: flagged decision-wake recipient must be an active service Connector"],
  ["services/ConnectorWakeService.ts", "AND acc.kind = 'human'", 'ALLOWLIST', "Decision Wake E1058/E1085: decision-wake deciding Account must be an active parentless non-legacy human Account"],
  // F9 Tool Registry & Area-Audience Amendment v1.6 (E1127-E1134):
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Tools v1.6 (E1131/E1133): active Group principal predicate for tool-audience member lookup"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Tools v1.6 (E1131/E1133): active Group principal predicate for tool-area account expansion"],
  ["services/AccessMapService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "Tools v1.6 (E1131/E1133): active Group principal predicate for tool owner concealment check"],
  ["services/ShepherdAcknowledgeService.ts", "AND kind <> 'group') AS visible_in_directory", "GROUP_SELF", "SD-A1: Groups never surface as directory Shepherd descriptor kind (E1281)"],
  ["services/ShepherdAcknowledgeService.ts", "firstLink?.kind === 'agent'", "ACTING_CHAIN", "SD-A1: exemption check for shepherd-bound Agent of Shepherd"],
  ["services/ShepherdAcknowledgeService.ts", "firstLink?.kind === 'agent'", "ACTING_CHAIN", "SD-A1: exemption check for implementer-bound Agent of Task"],
  ["services/ShepherdAcknowledgeService.ts", "firstLink?.kind === 'agent'", "ACTING_CHAIN", "SD-A1: exemption check for assigned Connector minted Agent"],
  ["services/ShepherdAcknowledgeService.ts", "firstLink?.kind === 'agent'", "ACTING_CHAIN", "SD-A1: exemption check for verifier-bound Agent of Verifier"],
  ["services/ToolRegistryService.ts", "&& ((subjectType === 'account' && row.kind === 'human' && !row.parent_principal_id && !row.legacy_identity)", "ALLOWLIST", "Tools v1.6 (E1131): allowlist validation for include-only audience member / share subject type account"],
  ["services/ToolRegistryService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "ALLOWLIST", "Tools v1.6 (E1131): active Group predicate for area audience membership check"],
  ["services/ToolRegistryService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "ALLOWLIST", "Tools v1.6 (E1131): active Group predicate for connector tool share membership check"],
  ["services/ToolRegistryService.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "ALLOWLIST", "Tools v1.6 (E1131): active Group predicate for Tool Managers Group membership in share management"],
  ["services/ToolRegistryService.ts", "if (ownerRow && ownerRow.kind === 'human' && !ownerRow.parent_principal_id && !ownerRow.legacy_identity && ownerRow.status === 'active') {", "ACTING_CHAIN", "Tools v1.6 (E1131 #394 note 2): resolve effectivePersonId from active human owner_principal_id"],
  ["services/ToolRegistryService.ts", "if (row.kind === 'human' && !row.parent_principal_id && !row.legacy_identity) {", "ACTING_CHAIN", "Tools v1.6 (E1131 #394 note 2): resolve effectivePersonId for active top-level human actor"],
  ["services/ToolRegistryService.ts", "if (row.kind === 'service' && !row.parent_principal_id) {", "ACTING_CHAIN", "Tools v1.6 (E1131 #394 note 2): resolve effectivePersonId for standalone Connector service actor via connector owner"],
  ["services/ToolRegistryService.ts", "|| (subjectType === 'group' && row.kind === 'group' && row.has_group === true));", "ALLOWLIST", "Tools v1.6 (E1131): allowlist validation for include-only audience member / share subject type group"],
  ["services/gateway/GatewayConfirmationService.ts", "WHERE id = $1 AND kind = 'human' AND status = 'active'", "ALLOWLIST", "F8 v1.1 (E1116, Q9): gateway_confirmed_operations subject_account_id allowlists active human Account principals only"],
  // PAK v3 K2 (E1155): Project-derived source coverage for active human Accounts and their active Group memberships.
  ["services/KnowledgeProjectAccess.ts", "AND ap.kind = 'human'", "ALLOWLIST", "PAK v3 K2 (E1155): readAccessibleKnowledgeProjects admits only active parentless non-legacy human Accounts for Project-derived coverage"],
  // Access Map v2 AM2-7 (E1299/E1270/E1300): closed simulation seams and S1b bearer root Account decider resolution.
  ["services/AccessMapService.ts", "const rootLink = [...links].reverse().find((l) => !l.parentPrincipalId && l.kind === 'human');", "ACTING_CHAIN", "AM2-7 (E1270): S1b bearer decider resolves the parentless human Account at the top of the delegation chain"],
  ["services/AccessMapService.ts", "if (!acctRow || acctRow.kind !== 'human' || acctRow.status !== 'active' || acctRow.parent_principal_id !== null || acctRow.legacy_identity === true) {", "ALLOWLIST", "AM2-7 (E1270): S1b bearer decider requires active parentless non-legacy human root Account"],
  ["services/GrantService.ts", "? ` UNION ALL SELECT ${agGranteeId}::uuid WHERE ${agType} = 'group' AND EXISTS (SELECT 1 FROM principals gp_assumed WHERE gp_assumed.id = ${agGranteeId}::uuid AND gp_assumed.kind = 'group' AND gp_assumed.status = 'active')`", "GROUP_SELF", "AM2-7 (E1299): transient assumeGrant branch for active Group grantee under synthetic blank template"],
  ["utils/objectRoleCondition.ts", "AND gp_assumed.kind = 'group'", "GROUP_SELF", "AM2-7 (E1299): transient assumeObjectRole/assumePhaseRole branch admits active Group principal only"],
  ["utils/toolAudienceCondition.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-7 (E1299): active Group predicate for simulated tool-area audience membership"],
  ["utils/toolAudienceCondition.ts", "JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-7 (E1299): active Group predicate for existing tool-area audience membership"],
  ["utils/toolAudienceCondition.ts", "JOIN principals gp ON gp.id = m.subject_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-7 (E1299): active Group predicate for assumed membership tool-area check (synthetic)"],
  ["utils/toolAudienceCondition.ts", "JOIN principals gp ON gp.id = m.subject_id AND gp.kind = 'group' AND gp.status = 'active'", "GROUP_SELF", "AM2-7 (E1299): active Group predicate for assumed membership tool-area check (account)"],
  ["services/KnowledgeProjectAccess.ts", "AND gp.kind = 'group'", "GROUP_SELF", "PAK v3 K2 (E1155): readAccessibleKnowledgeProjects checks active Group principal owning the Project"],
  ["services/KnowledgeProjectAccess.ts", "AND gp.kind = 'group'", "GROUP_SELF", "PAK v3 K2 (E1155): readAccessibleKnowledgeProjects checks active Group principal holding a Project grant"],
  ["services/KnowledgeProjectAccess.ts", "AND gp.kind = 'group'", "GROUP_SELF", "PAK v3 K2 (E1155): readAccessibleKnowledgeProjects checks active Group principal holding an object_role_grants share"],
  // LC-L3 (E1324 §3.2): Connector pairing only operates for an active top-level non-legacy human Account owning a service Connector.
  ["routes/connectors.ts", "|| req.principal.kind !== 'human'", "ALLOWLIST", "LC-L3 (E1324 §3.2): Connector pairing management requires an owning human Account session"],
  ["services/BoardPublicationEligibility.ts", "AND tr.kind IN ('task', 'report', 'phase')", "ALLOWLIST", "Task 778bb8e5: Board publication eligibility limits task_references to task, report, or phase targets"],
  ["routes/connectors.ts", "`SELECT id::text AS id FROM services WHERE principal_id = $1::uuid AND kind IN ('connector', 'gateway') LIMIT 1`,", "ALLOWLIST", "X3 (§2.1): lookup Connector/Gateway service row during pairing creation; ad038133 round 2 B1: by the owned Connector principal only, inside the reservation transaction"],
  // Task e40a192e: Connector device binding & inventory routes/service allowlists.
  ["routes/connectors.ts", "const targetPrincipalId = req.principal.kind === 'service'", "ALLOWLIST", "e40a192e: service connector reports heartbeat for itself; human owner path validates session + ownership"],
  ["routes/connectors.ts", "if (req.principal.kind !== 'service') {", "ALLOWLIST", "e40a192e: non-service caller on /device-bindings/contact requires owning human Account session and ownership check"],
  ["routes/connectors.ts", "if (req.principal.kind === 'human' && !req.principal.parentPrincipalId) return req.principal.id;", "ALLOWLIST", "e40a192e: derive owning human Account viewer id from top-level human principal"],
  // Task 1f50a257: Connector health notice dismissal routes/service allowlists.
  ["routes/connectors.ts", "if (!req.principal?.id || req.principal.kind !== 'human' || req.principal.parentPrincipalId) {", "ALLOWLIST", "1f50a257: connector health notice dismissal routes require a top-level human Account login session"],
  ["services/ConnectorHealthNoticeService.ts", "AND p.kind = 'service'", "ALLOWLIST", "1f50a257: validate owned service connector principal when saving health notice dismissals"],
  ["services/ConnectorHealthNoticeService.ts", "OR s.kind IN ('connector', 'gateway')", "ALLOWLIST", "1f50a257: admit connector/gateway services when validating health notice dismissal targets"],
  ["routes/services.ts", "const viewerAccountId = authReq.principal?.kind === 'human' && !authReq.principal.parentPrincipalId", "ALLOWLIST", "e40a192e: derive owning human Account viewer id for registry verifiedDevice metadata"],
  ["services/ConnectorDeviceBindingService.ts", "AND p.kind = 'service'", "ALLOWLIST", "e40a192e: device binding inventory joins active service Connector principals"],
  ["services/ConnectorDeviceBindingService.ts", "WHERE (p.id = $1 OR s.id = $1) AND p.kind = 'service'", "ALLOWLIST", "e40a192e: resolve target service Connector principal for binding/routing"],
  ["services/ConnectorDeviceBindingService.ts", "clauses.push(`(s.kind IN ('connector', 'gateway') OR (s.id IS NULL AND p.source_tag LIKE 'oauth:%'))`);", "ALLOWLIST", "e40a192e: restrict inventory rows to connector/gateway services or unbound live oauth connectors"],
  ["services/ConnectorDeviceBindingService.ts", "const clauses: string[] = [`p.kind = 'service'`, `p.parent_principal_id IS NOT NULL`];", "ALLOWLIST", "e40a192e: restrict device inventory to service principals owned by an Account"],
  ["services/ConnectorPairingService.ts", "if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id || account.legacy_identity) {", "ALLOWLIST", "LC-L3 (E1324 §3.2): exchange requires active top-level non-legacy human Account owner"],
  ["services/ConnectorPairingService.ts", "if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id || human.legacy_identity) {", "ALLOWLIST", "LC-L3 (E1324 §3.2): pairing reservation requires active top-level non-legacy human Account owner"],
  ["services/ConnectorPairingService.ts", "|| conn.kind !== 'service'", "ALLOWLIST", "LC-L3 (E1324 §3.2): pairing reservation target must be an active owned service Connector"],
  ["services/ConnectorPairingService.ts", "|| connector.kind !== 'service'", "ALLOWLIST", "LC-L3 (E1324 §3.2): pairing exchange target must be an active owned service Connector"],
  // SD-C2 (E1292/E1295): Connector/Gateway service-table kind allowlists & verification/default guards.
  ["routes/defaultRoleDefaultsRoute.ts", "const svcId = p.kind === 'service' ? await serviceIdForPrincipal(client, next) : null;", "ALLOWLIST", "SD-C2 (E1292): lookup linked service id only when default candidate principal.kind === 'service'"],
  ["services/ConnectorSelectabilityService.ts", ": `SELECT s.id::text AS sid FROM phases o LEFT JOIN services s ON s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`);", "ALLOWLIST", "SD-C2 (E1292): read selectability of connector/gateway service named as phase default verifier"],
  ["services/ConnectorSelectabilityService.ts", ": `SELECT s.id::text AS sid FROM projects o LEFT JOIN services s ON s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`)", "ALLOWLIST", "SD-C2 (E1292): read selectability of connector/gateway service named as project default verifier"],
  ["services/ConnectorSelectabilityService.ts", ": `SELECT s.id::text AS sid FROM tasks t LEFT JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway') WHERE t.id = $1::uuid`,", "ALLOWLIST", "SD-C2 (E1292): read selectability of connector/gateway service named as task verifier"],
  ["services/ConnectorSelectabilityService.ts", "? `SELECT s.id::text AS sid FROM phases o LEFT JOIN services s ON s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`", "ALLOWLIST", "SD-C2 (E1292): read selectability of connector/gateway service named as phase default shepherd"],
  ["services/ConnectorSelectabilityService.ts", "? `SELECT s.id::text AS sid FROM projects o LEFT JOIN services s ON s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`", "ALLOWLIST", "SD-C2 (E1292): read selectability of connector/gateway service named as project default shepherd"],
  ["services/ConnectorSelectabilityService.ts", "? `SELECT s.id::text AS sid FROM tasks t LEFT JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway') WHERE t.id = $1::uuid`", "ALLOWLIST", "SD-C2 (E1292): read selectability of connector/gateway service named as task shepherd"],
  ["services/ConnectorSelectabilityService.ts", "JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292): inspect selectability of connector/gateway services referenced by task_role_profiles"],
  ["services/ConnectorSelectabilityService.ts", "LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292): inspect selectability of connector/gateway execution service on task"],
  ["services/ConnectorSelectabilityService.ts", "LEFT JOIN services s_shep ON s_shep.principal_id = t.shepherd_principal_id AND s_shep.kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292): inspect selectability of connector/gateway shepherd service on task"],
  ["services/ConnectorSelectabilityService.ts", "LEFT JOIN services s_ver ON s_ver.principal_id = t.verifier_principal_id AND s_ver.kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292): inspect selectability of connector/gateway verifier service on task"],
  ["services/ConnectorSelectabilityService.ts", "WHERE id = $1::uuid AND kind IN ('connector', 'gateway')`,", "ALLOWLIST", "SD-C2 (E1292): resolve connector/gateway service row by id"],
  ["services/ConnectorSelectabilityService.ts", "WHERE principal_id = $1::uuid AND kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292): resolve connector/gateway service row by principal_id"],
  ["services/ConnectorSelectabilityService.ts", "`SELECT id::text AS id FROM services WHERE principal_id = $1::uuid AND kind IN ('connector', 'gateway') LIMIT 1`,", "ALLOWLIST", "SD-C2 (E1292): map connector/gateway service principal_id to service id"],
  ["services/ConnectorSelectabilityService.ts", "WHEN sp.kind = 'human' THEN sp.id", "ALLOWLIST", "X3 (§2.1): compute derived automation mark when Connector owner principal is not human"],
  // CC-2 (card 82ac79c4): human-owned Connector standing check (non-person owners including groups fall through to admin session).
  ["services/TaskContentConsentService.ts", "JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-3: inspect selectability of connector/gateway services referenced by task_role_profiles"],
  ["services/TaskContentConsentService.ts", "LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-3: inspect selectability of connector/gateway execution service on task"],
  ["services/TaskContentConsentService.ts", "LEFT JOIN services s_shep ON s_shep.principal_id = t.shepherd_principal_id AND s_shep.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-3: inspect selectability of connector/gateway shepherd service on task"],
  ["services/TaskContentConsentService.ts", "LEFT JOIN services s_ver ON s_ver.principal_id = t.verifier_principal_id AND s_ver.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-3: inspect selectability of connector/gateway verifier service on task"],
  ["services/TaskContentConsentService.ts", "JOIN services s ON s.principal_id = c.id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-4: resolve active claimed connector/gateway ancestor of claimant principal"],
  ["services/TaskContentConsentService.ts", "LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-4: resolve connector/gateway execution service when claimant has no direct service ancestor"],
  ["services/TaskContentConsentService.ts", "JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", "CC-4: resolve connector/gateway implementer role profile service for active claim lock"],
  ["services/TaskContentConsentService.ts", "if (entry.connectorRoot && entry.connectorRoot.kind === 'human') {", "ALLOWLIST", "CC-2: human-owned Connectors require owning Account login session or root; non-person owners (e.g. group) admit admin session"],
  ["services/TaskManagerDB.ts", "const shepherdSvcId = sRow.kind === 'service' ? await serviceIdForPrincipal(client, candidateId) : null;", "ALLOWLIST", "SD-C2 (E1292): lookup linked service id only when shepherd candidate principal.kind === 'service'"],
  ["utils/verificationGuardSql.ts", "AND cu.kind = 'human'", "ALLOWLIST", "SD-C2 (E1292 §4): selection arm owner chain compares root principal against active human owner"],
  ["utils/verificationGuardSql.ts", "AND su.kind = 'human'", "ALLOWLIST", "SD-C2 (E1292 §4): selection arm checks personal service owner chain resolves to active human owner"],
  ["utils/verificationGuardSql.ts", "AND sv_chk.kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292 §4): selection arm restricts service selectability lookup to connector/gateway kinds"],
  ["utils/verificationGuardSql.ts", "AND sv_named.kind IN ('connector', 'gateway')", "ALLOWLIST", "SD-C2 (E1292 §4): selection arm confirms named service exists as connector/gateway"],
  ["utils/verificationGuardSql.ts", "SELECT 1 FROM svc_up WHERE parent_principal_id IS NULL AND kind = 'human'", "ALLOWLIST", "SD-C2 (E1292 §4): selection arm allows admin-approved basis on non-human-owned connector/gateway"],
  ["services/ConnectorSelectabilityClearingService.ts", "AND cp.kind = 'agent'", "ALLOWLIST", 'SD-C2b: active child Agent principals bound to a Task block cross-owner clearing'],
  ["services/ConnectorSelectabilityClearingService.ts", "AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: clear Connector/Gateway naming rows only (1)'],
  ["services/ConnectorSelectabilityClearingService.ts", "AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: clear Connector/Gateway naming rows only (2)'],
  ["services/ConnectorSelectabilityClearingService.ts", "AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: clear Connector/Gateway naming rows only (3)'],
  ["services/ConnectorSelectabilityClearingService.ts", "AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: clear Connector/Gateway naming rows only (4)'],
  ["services/ConnectorSelectabilityClearingService.ts", "EXISTS (SELECT 1 FROM services s WHERE s.id = trp.service_id AND s.kind IN ('connector', 'gateway'))", "ALLOWLIST", 'SD-C2b: identify Connector/Gateway task_role_profiles rows to clear'],
  ["services/ConnectorSelectabilityClearingService.ts", "EXISTS (SELECT 1 FROM services ss WHERE ss.principal_id = t.shepherd_principal_id AND ss.kind IN ('connector', 'gateway')) AS shep_is_conn,", "ALLOWLIST", 'SD-C2b: inspect whether task shepherd is Connector/Gateway'],
  ["services/ConnectorSelectabilityClearingService.ts", "EXISTS (SELECT 1 FROM services vs WHERE vs.principal_id = t.verifier_principal_id AND vs.kind IN ('connector', 'gateway')) AS ver_is_conn,", "ALLOWLIST", 'SD-C2b: inspect whether task verifier is Connector/Gateway'],
  ["services/ConnectorSelectabilityClearingService.ts", "EXISTS (SELECT 1 FROM services ws WHERE ws.id = t.execution_service_id AND ws.kind IN ('connector', 'gateway'))", "ALLOWLIST", 'SD-C2b: identify Connector/Gateway worker execution_service_id to clear'],
  ["services/ConnectorSelectabilityClearingService.ts", "EXISTS (SELECT 1 FROM services ws WHERE ws.id = t.execution_service_id AND ws.kind IN ('connector', 'gateway')) AS impl_is_conn,", "ALLOWLIST", 'SD-C2b: inspect whether task execution_service_id is Connector/Gateway'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.id = sdp.service_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C2b: join Connector/Gateway services on scope_default_role_profiles'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.id = t.execution_service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway worker on tasks (1)'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.id = t.execution_service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway worker on tasks (2)'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway services on task_role_profiles'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = p.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C2b: join Connector/Gateway default shepherd on projects'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = p.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C2b: join Connector/Gateway default verifier on projects'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = ph.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C2b: join Connector/Gateway default shepherd on phases'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = ph.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C2b: join Connector/Gateway default verifier on phases'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway shepherd on tasks (1)'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway shepherd on tasks (2)'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway verifier on tasks (1)'],
  ["services/ConnectorSelectabilityClearingService.ts", "JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: join Connector/Gateway verifier on tasks (2)'],
  ["services/ConnectorSelectabilityClearingService.ts", "OR EXISTS (SELECT 1 FROM services ss WHERE ss.principal_id = t.shepherd_principal_id AND ss.kind IN ('connector', 'gateway'))", "ALLOWLIST", 'SD-C2b: filter tasks with Connector/Gateway shepherd'],
  ["services/ConnectorSelectabilityClearingService.ts", "OR EXISTS (SELECT 1 FROM services vs WHERE vs.principal_id = t.verifier_principal_id AND vs.kind IN ('connector', 'gateway'))", "ALLOWLIST", 'SD-C2b: filter tasks with Connector/Gateway verifier'],
  ["services/ConnectorSelectabilityClearingService.ts", "'phase:shepherd': `UPDATE phases o SET default_shepherd_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C3: clear Connector/Gateway default shepherd on phase'],
  ["services/ConnectorSelectabilityClearingService.ts", "'phase:verifier': `UPDATE phases o SET default_verifier_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C3: clear Connector/Gateway default verifier on phase'],
  ["services/ConnectorSelectabilityClearingService.ts", "'project:shepherd': `UPDATE projects o SET default_shepherd_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C3: clear Connector/Gateway default shepherd on project'],
  ["services/ConnectorSelectabilityClearingService.ts", "'project:verifier': `UPDATE projects o SET default_verifier_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,", "ALLOWLIST", 'SD-C3: clear Connector/Gateway default verifier on project'],
  ["services/ConnectorSelectabilityClearingService.ts", "EXISTS (SELECT 1 FROM services s WHERE s.id = sdp.service_id AND s.kind IN ('connector', 'gateway'))", "ALLOWLIST", 'SD-C3: clear Connector/Gateway scope_default_role_profiles row on failing default'],
  ["services/ConnectorSelectabilityClearingService.ts", "WHERE EXISTS (SELECT 1 FROM services s WHERE s.id = sdp.service_id AND s.kind IN ('connector', 'gateway'))", "ALLOWLIST", 'SD-C2b: clear Connector/Gateway scope_default_role_profiles'],
  ["services/ConnectorSelectabilityClearingService.ts", "WHERE trp.task_id = t.id AND rps.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C2b: check tasks with Connector/Gateway role_profiles'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.id = sdp.service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway defaults on scope_default_role_profiles'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.id = t.execution_service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway worker on tasks'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway role profiles on tasks'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.principal_id = p.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway default shepherd on projects'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.principal_id = p.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway default verifier on projects'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.principal_id = ph.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway default shepherd on phases'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.principal_id = ph.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway default verifier on phases'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway shepherd on tasks'],
  ["services/ConnectorSelectabilitySettingsService.ts", "JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway')", "ALLOWLIST", 'SD-C3: preflight joins Connector/Gateway verifier on tasks'],
  ["services/ConnectorSelectabilitySettingsService.ts", "WHERE kind = 'human'", "ALLOWLIST", 'SD-C3: Q6 B admin fallback looks up an active human admin/operator'],
  // Execution Options v3.8 X1 / X4 / X6:
  ["routes/tasks.ts", "const agentRole = allPrincipals.find((principal) => principal && principal.kind === 'agent');", 'GUARDED_NEGATION', "X1 §5.3: groupRole check already refused any Group before agentRole runs; implementer Worker refuses Agent explicitly"],
  ["routes/tasks.ts", "const createCallerIsAgent = authReq.delegationLinks?.[0]?.kind === 'agent';", "ACTING_CHAIN", "X4 (§6.3): identify Agent caller during POST /tasks naming checks"],
  ["routes/tasks.ts", "const patchCallerIsAgent = patchAuthReq.delegationLinks?.[0]?.kind === 'agent';", "ACTING_CHAIN", "X4 (§6.3): identify Agent caller during PATCH /tasks/:id naming checks"],
  ["routes/tasks.ts", "if (verifierPrincipal?.kind === 'agent') {", 'GUARDED_NEGATION', "X1 §5.3: Group principals are still refused by name via groupRole before write"],
  ["services/BlueprintPlanService.ts", "if (reference.kind === 'service' && value.descriptor) {", 'OTHER_VOCABULARY', "X6: Blueprint unit input parameter ref kind ('service' vs literal) is not a principal kind"],
  ["services/TaskManagerDB.ts", "if (row.kind === 'agent') {", 'ALLOWLIST', "X1 §5.3: assignTaskRoles refuses naming any Agent principal in Shepherd or Verifier"],
  ["services/TaskManagerDB.ts", "if (sRow?.kind === 'agent') {", 'ALLOWLIST', "X1 §5.3: createTask refuses naming any Agent principal in shepherdPrincipalId"],
  ["utils/executionOptionsPolicy.ts", "*   - Connector (`kind === 'service'`) whose owner root is NOT `human` -> treated as", 'PROSE', "X1: JSDoc comment explaining non-human-owned Connector classification"],
  ["utils/executionOptionsPolicy.ts", "*   - Minted Agent (`kind === 'agent'`) -> agent (`isMintedAgent = true`).", 'PROSE', "X1: JSDoc comment explaining minted Agent classification"],
  ["utils/executionOptionsPolicy.ts", "if (kind === 'agent') {", 'ACTING_CHAIN', "X1: classifies acting delegation chain link kind === 'agent'"],
  ["utils/executionOptionsPolicy.ts", "if (kind === 'service') {", 'ACTING_CHAIN', "X1: classifies acting delegation chain link kind === 'service'"],
  // Execution Options v3.8 RB2 + RB3 (§8.3):
  ["routes/tasks.ts", "if ((req as AuthRequest).principal?.kind === 'agent') {", 'ACTING_CHAIN', "RB3 §8.3: authenticated Agent caller cannot pick or clear roleProfiles.verifier.warrantId (a Group never authenticates)"],
  ["services/RolePermissionService.ts", "CASE WHEN NOT t.verification_none AND p_ver.kind = 'service' THEN p_ver.id::text ELSE NULL END AS ver_principal_id,", 'ALLOWLIST', "RB3: resolves active Connector verifier principal_id only when p_ver.kind = 'service' (1)"],
  ["services/RolePermissionService.ts", "CASE WHEN NOT t.verification_none AND p_ver.kind = 'service' THEN p_ver.id::text ELSE NULL END AS ver_principal_id,", 'ALLOWLIST', "RB3: resolves active Connector verifier principal_id only when p_ver.kind = 'service' (2)"],
  ["services/RolePermissionService.ts", "CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END", 'ALLOWLIST', "RB3: resolves claim-level Connector implementer principal_id only when p_claim.kind = 'service' (1)"],
  ["services/RolePermissionService.ts", "CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END", 'ALLOWLIST', "RB3: resolves claim-level Connector implementer principal_id only when p_claim.kind = 'service' (2)"],
  ["services/RolePermissionService.ts", "CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END", 'ALLOWLIST', "RB3: resolves claim-level Connector implementer principal_id only when p_claim.kind = 'service' (3)"],
  ["services/RolePermissionService.ts", "CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END", 'ALLOWLIST', "RB3: resolves claim-level Connector implementer principal_id only when p_claim.kind = 'service' (4)"],
  ["services/RolePermissionService.ts", "CASE WHEN p_shep.kind = 'service' THEN p_shep.id::text ELSE NULL END AS shep_principal_id,", 'ALLOWLIST', "RB3: resolves active Connector shepherd principal_id only when p_shep.kind = 'service' (1)"],
  ["services/RolePermissionService.ts", "CASE WHEN p_shep.kind = 'service' THEN p_shep.id::text ELSE NULL END AS shep_principal_id,", 'ALLOWLIST', "RB3: resolves active Connector shepherd principal_id only when p_shep.kind = 'service' (2)"],
  ["services/RolePermissionService.ts", "LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')", 'ALLOWLIST', "RB3: joins Connector/Gateway service for tasks.execution_service_id (1)"],
  ["services/RolePermissionService.ts", "LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')", 'ALLOWLIST', "RB3: joins Connector/Gateway service for tasks.execution_service_id (2)"],
  ["services/RolePermissionService.ts", "LEFT JOIN services s_trp_impl ON s_trp_impl.id = trp_impl.service_id AND s_trp_impl.kind IN ('connector', 'gateway')", 'ALLOWLIST', "RB3: joins Connector/Gateway service for implementer task_role_profiles (1)"],
  ["services/RolePermissionService.ts", "LEFT JOIN services s_trp_impl ON s_trp_impl.id = trp_impl.service_id AND s_trp_impl.kind IN ('connector', 'gateway')", 'ALLOWLIST', "RB3: joins Connector/Gateway service for implementer task_role_profiles (2)"],
  ["services/TaskRoleProfileService.ts", "`SELECT id::text AS pid FROM principals WHERE id = $1::uuid AND kind = 'service' AND status = 'active'`,", 'ALLOWLIST', "RB3: resolves Connector principal_id for role Warrant validation only when kind = 'service'"],
  ["services/TimelineService.ts", "if (kind === 'service') {", 'OTHER_VOCABULARY', "D-61: Timeline event kind ('service' for Connector invoker-disclosure notice) is not a principal kind"],
  // Stats & Analytics v2 S4 (card 529a9c61): CompareSubjectRef.kind ('account' vs 'group')
  ["services/WorkStatsService.ts", "const groupIds = subjects.filter((s) => s.kind === 'group').map((s) => s.id);", 'OTHER_VOCABULARY', "S4 compare: CompareSubjectRef subject kind ('account' vs 'group'), not a principal kind"],
  ["services/WorkStatsService.ts", "memberCount: s.kind === 'group' ? members.length : null,", 'OTHER_VOCABULARY', "S4 compare: CompareSubjectRef subject kind ('account' vs 'group'), not a principal kind"],
  // Task 1f225c9f: TaskReviewControlService.humanDecisionRefusal inspects the authenticated acting identity (a Group never authenticates).
  ["services/TaskReviewControlService.ts", "if (actor.boundTaskId || actor.kind === 'agent') return 'An Agent cannot make this decision; it belongs to an authorized person.';", 'ACTING_CHAIN', "1f225c9f: TaskReviewControlService.humanDecisionRefusal rejects authenticated Agent callers (a Group never authenticates)"],
  ["services/TaskReviewControlService.ts", "if (actor.kind !== 'human' && !actor.mainConnector) return 'Only a person, or the person\\'s appointed Main connector acting on their instruction, can make this decision.';", 'ACTING_CHAIN', "1f225c9f: TaskReviewControlService.humanDecisionRefusal requires an authenticated human Account or appointed Main connector"],
  ["services/TaskReviewControlService.ts", "isHuman: actor.kind === 'human',", 'ACTING_CHAIN', "1083e8af: TaskReviewControlService.explain inspects authenticated human standing for RecoveryActor"],
  // Task de79d9cd: pricing admin check in routes/stats.ts refuses acting agent principals.
  ["routes/stats.ts", "if (req.principal?.kind === 'agent') return false;", 'ACTING_CHAIN', "de79d9cd: pricing admin check rejects acting agent principals; a Group never authenticates"],
  // Card 68396ce9: ActionQueueReconciliationService checks credential expiration only on non-legacy agent/service principals.
  ["services/ActionQueueReconciliationService.ts", "CASE WHEN p.id IS NOT NULL AND p.kind IN ('agent', 'service') AND NOT p.legacy_identity AND NOT EXISTS (", 'ALLOWLIST', "68396ce9: inspects delegated agent/service principal credential expiry in reconciliation summary"],
  ["services/ActionQueueReconciliationService.ts", "`SELECT status FROM services WHERE id = $1::uuid AND kind IN ('connector', 'gateway') AND status = 'published' AND retired_at IS NULL`,", 'ALLOWLIST', "68396ce9: restricts approved test device status verification to published connector/gateway services"],
  ["services/ActionQueueReconciliationService.ts", "`SELECT id::text AS id, status, retired_at FROM services WHERE id = $1::uuid AND kind IN ('connector', 'gateway')`,", 'ALLOWLIST', "68396ce9: restricts approvedTestDeviceId validation to connector/gateway services"],
  // Card 125fbef7 (F6 Alerts): ConnectorAlertsService queries only active service Connectors and their minted Agents.
  ["services/ConnectorAlertsService.ts", "CASE WHEN p.kind = 'service' THEN p.parent_principal_id::text", 'ALLOWLIST', "125fbef7: expiry alerts attribute owning Account only for service Connectors vs Agents"],
  ["services/ConnectorAlertsService.ts", "LEFT JOIN services s ON s.principal_id = CASE WHEN p.kind = 'service' THEN p.id ELSE p.parent_principal_id END", 'ALLOWLIST', "125fbef7: expiry alerts join owning Connector service row for service vs Agent"],
  ["services/ConnectorAlertsService.ts", "AND p.kind IN ('service', 'agent')", 'ALLOWLIST', "125fbef7: expiry alerts strictly allowlist service and agent principals"],
  ["services/ConnectorAlertsService.ts", "AND (p.kind = 'service' OR (p.kind = 'agent' AND parent_p.status = 'active' AND parent_p.terminated_at IS NULL))", 'ALLOWLIST', "125fbef7: agent expiry alerts require active non-terminated parent Connector"],
  ["services/ConnectorAlertsService.ts", "AND p.kind = 'service'", 'ALLOWLIST', "125fbef7: stale telemetry alerts allowlist service Connectors only"],
  // Task 93086741: 1-click claim when autoStart=false checks explicit task-bound implementer agent on acting chain and bound_task_id ceiling.
  ["services/TaskLifecycleAccess.ts", "leadLink?.kind === 'agent'", 'ACTING_CHAIN', "93086741: allowUnarmedClaim checks explicit task-bound implementer agent on acting delegation link"],
  ["services/TaskManagerDB.ts", "(SELECT CASE WHEN p.kind = 'agent' AND NOT p.legacy_identity THEN p.bound_task_id ELSE NULL END", 'ALLOWLIST', "93086741: decideClaim checks non-legacy Agent bound_task_id ceiling"],
  ["services/TaskManagerDB.ts", "return kind === 'agent' || kind === 'service';", 'ACTING_CHAIN', "2ff837393: isAutoClaimEligibleCaller admits authenticated agent or service principals (a Group never authenticates)"],
  // Task 6b8cd289 (Auto-Warrants): AutoTaskRoleWarrantService strictly allowlists human Account creators, service Connector/gateway holders, and minted agent principals.
  ["services/AutoTaskRoleWarrantService.ts", "SELECT id::text AS id FROM anc WHERE kind = 'human' AND status = 'active' ORDER BY d ASC LIMIT 1`,", 'ALLOWLIST', "6b8cd289: creator resolution allowlists active human ancestor Accounts only"],
  ["services/AutoTaskRoleWarrantService.ts", "WHERE kind = 'human' AND status = 'active' AND role IN ('admin', 'orchestrator')", 'ALLOWLIST', "6b8cd289: fallback creator allowlists active admin/orchestrator human Accounts only"],
  ["services/AutoTaskRoleWarrantService.ts", "WHERE kind = 'human' AND status = 'active'", 'ALLOWLIST', "6b8cd289: last-resort fallback creator allowlists active human Accounts only"],
  ["services/AutoTaskRoleWarrantService.ts", "CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END", 'ALLOWLIST', "6b8cd289: task load resolves service Connector claimant holder only (impl_holder_id)"],
  ["services/AutoTaskRoleWarrantService.ts", "CASE WHEN acct_impl.kind = 'service' AND acct_impl.parent_principal_id IS NULL", 'ALLOWLIST', "6b8cd289: task load detects standalone root service Connector (acct_impl)"],
  ["services/AutoTaskRoleWarrantService.ts", "CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END", 'ALLOWLIST', "6b8cd289: task load verifies implementer service kind for acct_impl lookup"],
  ["services/AutoTaskRoleWarrantService.ts", "CASE WHEN p_shep.kind = 'service' THEN p_shep.id::text ELSE NULL END AS shep_holder_id,", 'ALLOWLIST', "6b8cd289: task load resolves service Connector shepherd holder only"],
  ["services/AutoTaskRoleWarrantService.ts", "CASE WHEN NOT t.verification_none AND p_ver.kind = 'service'", 'ALLOWLIST', "6b8cd289: task load resolves service Connector verifier holder only"],
  ["services/AutoTaskRoleWarrantService.ts", "LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')", 'ALLOWLIST', "6b8cd289: joins connector/gateway execution service for implementer holder"],
  ["services/AutoTaskRoleWarrantService.ts", "LEFT JOIN services s_trp_impl ON s_trp_impl.id = trp_impl.service_id AND s_trp_impl.kind IN ('connector', 'gateway')", 'ALLOWLIST', "6b8cd289: joins connector/gateway role-profile service for implementer holder"],
  ["services/AutoTaskRoleWarrantService.ts", "AND kind = 'agent'", 'ALLOWLIST', "6b8cd289: revokeAutoWarrantInTx disables minted agent principals under the warrant only"],
  ["services/AutoTaskRoleWarrantService.ts", "AND kind = 'agent'", 'ALLOWLIST', "6b8cd289: revokeForTaskOutsideTx disables minted agent principals under the task auto-warrant only"],
  // Task 3112669b (Forge security alert intake): validates configured default task owner admits active person Account or active Group.
  ["services/ForgeSecurityAlertService.ts", "|| !((row.kind === 'human' && !row.parent_principal_id) || row.kind === 'group')) {", 'ALLOWLIST', "3112669b: validateTargetProjectAndOwner admits active person Account or active Group as effective owner"],
  // Task 572888df (Wave 19 Track A): Group support for Shepherd/Verifier & scope default Warrant holder matching.
  ["services/AccessVehicleService.ts", "if (principal.kind === 'group') {", 'GROUP_SELF', "572888df: materializeRole skips per-principal grant rows for active Group role holders"],
  ["services/RolePermissionService.ts", "AND acct.kind = 'service'", 'ALLOWLIST', "572888df: connectorHolderMatches admits parent service Account Warrant for implementer scope default"],
  ["services/VerificationModes.ts", "AND vg.kind = 'group'", 'GROUP_SELF', "572888df: verifierStanding resolves active top-level Account membership of active Group Verifier"],
  ["utils/groupOwnerCondition.ts", "return `EXISTS (SELECT 1 FROM principals rg_g JOIN group_members rg_gm ON rg_gm.group_id = rg_g.id JOIN principals rg_a ON rg_a.id = rg_gm.account_principal_id WHERE rg_g.id = ${groupExpr} AND rg_g.kind = 'group' AND rg_g.status = 'active' AND rg_a.status = 'active' AND rg_a.parent_principal_id IS NULL AND rg_gm.account_principal_id = ${account})`;", 'GROUP_SELF', "572888df: roleGroupMemberCondition resolves active top-level Account members of Shepherd/Verifier Groups"],
];

/** The flagged readers may not grow: a new one needs a named refusal instead. */
const FLAGGED_CEILING = 2;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(SRC, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (rel === '__tests__' || rel === 'migrations') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function census(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (KIND_COMPARISON.test(line)) {
        found.set(rel, [...(found.get(rel) ?? []), line.trim()]);
      }
    }
  }
  return found;
}

const CENSUS = census();
const REGISTERED = new Map<string, string[]>();
for (const [file, text] of KIND_READER_REGISTER) {
  REGISTERED.set(file, [...(REGISTERED.get(file) ?? []), text]);
}
const FILES = [...new Set([...CENSUS.keys(), ...REGISTERED.keys()])].sort();

describe('C-3 kind-reader register (AZ-A12 clause 1: a fourth kind is admitted by every negation that predates it)', () => {
  it('the census finds kind comparisons at all, and states its command', () => {
    // A census of nothing proves nothing.
    expect(KIND_COMPARISON.source).toContain('human|agent|service|group');
    expect([...CENSUS.values()].flat().length).toBeGreaterThan(50);
  });

  it.each(FILES)('kind-reader register: %s is classified line by line', (file) => {
    const found = [...(CENSUS.get(file) ?? [])].sort();
    const registered = [...(REGISTERED.get(file) ?? [])].sort();
    expect({ file, lines: found }).toEqual({ file, lines: registered });
  });

  it('every refusal clause 3 names is registered, and the flagged readers do not grow', () => {
    const refusals = KIND_READER_REGISTER.filter((entry) => entry[2] === 'REFUSES_GROUP').map((entry) => entry[0]).sort();
    expect([...new Set(refusals)]).toEqual([
      'middleware/auth.ts', 'routes/principals.ts',
      // Card 1e56dbef: the Access Explorer never evaluates or lists a Group as an actor.
      'services/AccessExplorerService.ts', 'services/AccessProfileService.ts',
      'services/ChangeRequestService.ts',
      // Owner rulings E407 item 2 and E413: the grant-effect evaluator refuses
      // a Group principal as a grantee to evaluate.
      'services/GrantEffectService.ts',
      'services/GrantService.ts',
      // Card a09cc8e7 (E325 T3 S7): a Group is never a new member.
      'services/GroupChangeTargets.ts',
      'services/GroupService.ts', 'services/PrincipalRoleService.ts', 'services/PrincipalService.ts',
      // F7-QUOTA S2 (card 5908f92c): a Group principal has no limits and is never a principal.quota target.
      'services/QuotaChangeTargets.ts', 'services/QuotaOverrideService.ts',
      'services/ServiceRegistry.ts',
    ]);
    expect(KIND_READER_REGISTER.filter((entry) => entry[2] === 'BACKSTOPPED_FLAGGED').length).toBeLessThanOrEqual(FLAGGED_CEILING);
  });
});

// ─────────────────────────── the path-id route register ───────────────────────────

type RouteClass =
  | 'GUARDED'                 // a /principals/:id mutation: the Group guard runs first
  | 'REFUSES_BY_CONSTRUCTION' // the target must be a shape a Group never has
  | 'READ'                    // a read; GET /principals lists no Group unless asked
  | 'SELF'                    // the caller's own principal: a Group never authenticates
  | 'CREATE'                  // POST /principals: kind group stays refused (clause 1)
  | 'GROUP_ID'                // a /groups route: the id is the Group's, and so its principal's
  | 'GROUP_ID_STEP_UP'        // the ownership-status act: canonical id before the step-up
  | 'GROUP_ROLE';             // LENSES-c c1-A: a Group role route; the holder is an Account by the 152 trigger's allowlist

const ROUTE_REGISTER: Record<string, RouteClass> = {
  'POST /principals/:id/owner-control': 'REFUSES_BY_CONSTRUCTION',
  'GET /principals/:id/owner-control/oauth-transition': 'REFUSES_BY_CONSTRUCTION',
  'POST /principals/:id/owner-control/oauth-transition': 'REFUSES_BY_CONSTRUCTION',
  'GET /principals': 'READ',
  // Card a2d1e317: the role catalogue names no principal at all.
  'GET /principals/roles': 'READ',
  'GET /principals/me': 'SELF',
  'POST /principals/me/brief': 'SELF',
  'GET /principals/me/effective-access': 'SELF',
  // Card 4e159741 (RH-LENSES-d): the caller's own lenses; no path id at all.
  'GET /principals/me/lenses': 'SELF',
  'GET /principals/me/home-group': 'SELF',
  'PUT /principals/me/home-group': 'SELF',
  'DELETE /principals/me/home-group': 'SELF',
  'PUT /principals/:id/home-group': 'GUARDED',
  'GET /principals/me/directory-group-references': 'SELF',
  'GET /principals/me/connectors': 'SELF',
  'PATCH /principals/me/connectors/:id': 'REFUSES_BY_CONSTRUCTION',
  'PATCH /principals/me/connectors/:id/device': 'REFUSES_BY_CONSTRUCTION',
  'PATCH /principals/me/connectors/:id/alerts': 'REFUSES_BY_CONSTRUCTION',
  'POST /principals/me/connectors/:id/credentials': 'REFUSES_BY_CONSTRUCTION',
  'POST /principals/me/connectors/:id/retire': 'REFUSES_BY_CONSTRUCTION',
  'GET /principals/remediation-queue': 'READ',
  'POST /principals': 'CREATE',
  'PATCH /principals/:id': 'GUARDED',
  'POST /principals/:id/role': 'GUARDED',
  'GET /principals/:id/credentials': 'READ',
  'GET /principals/:id/grants': 'READ',
  'GET /principals/:id/groups': 'READ',
  'POST /principals/:id/credentials': 'GUARDED',
  'PUT /principals/:id/password': 'GUARDED',
  'DELETE /principals/:id/password': 'GUARDED',
  'POST /principals/:id/terminate': 'GUARDED',
  // F7-QUOTA S2 (card 5908f92c): the quota service resolves the target BY UUID and answers a Group
  // principal as not found (QuotaOverrideService principalFacts), so no Group ever has a limit.
  'GET /principals/me/quotas': 'SELF',
  'GET /principals/:id/quotas': 'READ',
  'PUT /principals/:id/quotas/:quota': 'REFUSES_BY_CONSTRUCTION',
  'DELETE /principals/:id/quotas/:quota': 'REFUSES_BY_CONSTRUCTION',
  'GET /groups': 'READ',
  'GET /groups/directory-sync': 'READ',
  'GET /groups/:id': 'GROUP_ID',
  'GET /groups/:id/members': 'GROUP_ID',
  'POST /groups': 'GROUP_ID',
  'PATCH /groups/:id': 'GROUP_ID',
  'DELETE /groups/:id': 'GROUP_ID',
  'DELETE /groups/:id/home-pointers': 'GROUP_ID',
  'PUT /groups/:id/ownership-status': 'GROUP_ID_STEP_UP',
  'POST /groups/:id/members': 'GROUP_ID',
  'DELETE /groups/:id/members/:principalId': 'GROUP_ID',
  // LENSES-c c1-A (card 46cfbd1d). The Group id is the Group's; the
  // principal id names a Group ROLE holder, which the 152 holder trigger
  // admits only from {human, service} (a Group principal is never one), and
  // GroupStewardService canonicalizes both ids before any step-up is spent.
  'GET /groups/:id/stewards': 'GROUP_ROLE',
  'GET /groups/:id/grants': 'GROUP_ID',
  // LENSES-c c2 (AZ-A8, E483): the steward grant act and its revoke. The Group
  // id is the Group's and is canonicalized before the step-up is spent; the
  // grantee is that Group and never a principal named in the body.
  'POST /groups/:id/grants': 'GROUP_ID',
  'DELETE /groups/:id/grants/:grantId': 'GROUP_ID',
  'POST /groups/:id/stewards': 'GROUP_ROLE',
  // LENSES-c c1-B (card b5c83682): gate (iii)'s appointment. The Group id is the
  // Group's; the appointee is an Account member, canonicalized before the step-up.
  'POST /groups/:id/managers': 'GROUP_ROLE',
  'DELETE /groups/:id/stewards/:principalId': 'GROUP_ROLE',
  'DELETE /groups/:id/managers/:principalId': 'GROUP_ROLE',
  'GET /groups/:id/knowledge-writers': 'GROUP_ID',
  'POST /groups/:id/knowledge-writers': 'GROUP_ID',
  'DELETE /groups/:id/knowledge-writers/:accountId': 'GROUP_ID',
  // Card 1e56dbef (AZ-A12 build 6). SR-3 reads one member through one Group:
  // the Group id is the Group's, the principal id a member, which the 094
  // member trigger admits only from Accounts. The Access Explorer hops are
  // reads; the principal hop refuses a Group principal by name and sends it
  // to the Group hop.
  'GET /groups/:id/members/:principalId/access': 'GROUP_ID',
  'GET /access-explorer/objects/:type/:id': 'READ',
  'GET /access-explorer/groups/:id': 'GROUP_ID',
  'GET /access-explorer/principals/:id': 'READ',
};

interface Declared { route: string; line: number; next: string }

function declaredRoutes(file: string, mount: string): Declared[] {
  const lines = fs.readFileSync(path.join(SRC, file), 'utf8').split('\n');
  const out: Declared[] = [];
  lines.forEach((line, index) => {
    const match = /^router\.(get|post|put|patch|delete)\('([^']*)'/.exec(line);
    if (!match) return;
    const suffix = match[2] === '/' ? '' : match[2];
    out.push({ route: `${match[1].toUpperCase()} ${mount}${suffix}`, line: index + 1, next: lines[index + 1] ?? '' });
  });
  return out;
}

const DECLARED = [
  ...declaredRoutes('routes/principals.ts', '/principals'),
  ...declaredRoutes('routes/groups.ts', '/groups'),
  ...declaredRoutes('routes/accessExplorer.ts', '/access-explorer'),
];

describe('C-3 path-id route register (AZ-A12 clause 2: a Group principal is managed only through /groups)', () => {
  // Card 1e56dbef: DECLARED also carries routes/accessExplorer.ts; the title stays, as the drill declares it.
  it('every route in routes/principals.ts and routes/groups.ts is classified, and no entry outlives its route', () => {
    expect(DECLARED.map((declared) => declared.route).sort()).toEqual(Object.keys(ROUTE_REGISTER).sort());
  });

  it.each(Object.entries(ROUTE_REGISTER).filter(([, klass]) => klass === 'GUARDED').map(([route]) => route))(
    'route register: %s runs the Group guard first, naming itself',
    (route) => {
      const declared = DECLARED.find((candidate) => candidate.route === route);
      expect(declared?.next).toBe(`  if (await refuseGroupPrincipal(req, res, '${route}')) return;`);
    },
  );

  it('the guard resolves the kind BY UUID in SQL, never through the id-keyed read cache', () => {
    const source = fs.readFileSync(path.join(SRC, 'routes/principals.ts'), 'utf8');
    const start = source.indexOf('async function refuseGroupPrincipal(');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(body).toContain("pool.query('SELECT kind FROM principals WHERE id = $1', [id])");
    expect(body).not.toMatch(/getPrincipalById|=== id\b|id ===/);
  });

  it('the ownership-status act canonicalizes the Group id before it spends the step-up, and binds the act to it', () => {
    const source = fs.readFileSync(path.join(SRC, 'services/GroupService.ts'), 'utf8');
    const start = source.indexOf('  async setOwnershipStatus(');
    const body = source.slice(start, source.indexOf('\n  }\n', start));
    const canonical = body.indexOf('const groupId = canonicalGroupId(id);');
    const consume = body.indexOf('stepUpService.consume(client, {');
    expect(canonical).toBeGreaterThan(-1);
    expect(consume).toBeGreaterThan(canonical);
    expect(body.slice(consume)).toMatch(/action: GROUP_OWNERSHIP_STATUS_ACT,\s+targetId: groupId,/);
  });
});
