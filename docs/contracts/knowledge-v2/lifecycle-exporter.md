# Lifecycle snapshot exporter

The opt-in core exporter renews a complete source-scoped signed provisioning snapshot every 15 seconds. It does not change Service visibility, source selection, A21 admission or content ACLs. A principal may have a provisioned Compartment while core search/get still denies the Service. Every read continues through existing core admission and current source authorization.

Set RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG to a deployment-owned absolute JSON file. Configuration and dedicated Ed25519 key must be root-owned mode 0600 or 0640 (the latter only with the core runtime primary GID), with root-owned, non-writable, symlink-free ancestor directories. They must not live in an agent-writable workspace. Runtime output and generation files share a protected directory owned by root or the core process; no group/other write or symlink ancestors are allowed. Do not use the assertion signing key.

The core signs lifecycle authority for a knowledge source only in the exact state that someone with root on the host last approved. A change made through the board alone, by a person or by an agent credential, must not keep that authority alive; it fails closed until the host agrees.

Configuration fields: optional accountSelection (explicit|all-human) and projectSelection (explicit|all-projects), enabled, sourceId (Service UUID), sourceConfigVersion (pinned string), acceptedServiceStates (array of 1 or 2 distinct `sha256:<64 hex>` Service state digests; mutually exclusive with legacy `expectedServiceRevision` UUID for one transition release, with neither or both refused fail-closed), issuer (same as assertions), actorRef, accountIds, projectIds, personalConsents [{owner_id,reader_id,consent_ref}], keyRef (file:absolute-path), kid, outputPath and generationPath. Compartment grants (`projects[].grants`) and shared writers (`shared_writers`) are exported from the core tables `knowledge_compartment_grants` and `knowledge_shared_writers` (with rows whose `expires_at` has passed omitted), not from configuration fields (`projectGrants` in the configuration file is accepted only as a one-shot migration 158 carry-over input and is ignored at runtime once core rows govern). Duplicate JSON keys, duplicate state digests, duplicate grants and malformed bounds are rejected.

An operator must seed generationPath as {generation:0,lastIat:0} only for a newly commissioned identity. Missing state never automatically resets. For an existing identity, restore its durable monotonic state or complete an explicit reviewed reseed with the consumer. Each renewal reserves and fsyncs the next generation before signing, then atomically replaces and fsyncs the snapshot. Crashes may skip generations. A PostgreSQL session advisory lock keyed by Service UUID serializes generation reservation through output replacement. Abrupt process exit releases the database connection and lock; there is no persistent filesystem lock to remove. Clock rollback over ten seconds refuses renewal.

Each renewal reads a consistent database snapshot. The Service must remain published, its descriptor nonretired and knowledge-capable, its canonical state digest included in `acceptedServiceStates` (or its revision exactly matched when legacy `expectedServiceRevision` is configured during the transition release), and its identity mode asserted. Accounts, projects and minimised stable group IDs come from current database entities intersected with trusted owner eligibility. Disabled accounts and archived projects are emitted inactive; missing entities disappear from the complete snapshot. No future household privileges are inferred. No A21 grants are written.

JWT header: alg EdDSA, typ rb-lifecycle-snapshot+jwt, dedicated kid. Payload: schema_version 1, iss, aud=Service UUID, iat, exp=iat+60, generation, complete true, source_config_version, accounts [{id,assertion_sub,label,active}], groups [{id,assertion_grp,active}], projects [{id,label,active,grants}], personal_consents, shared_writers, actor_ref. Pairwise subjects reuse the exact current assertion derivation. Limits: 10,000 total entities, 100,000 grants/consents, 10,000 shared-writer rows, 8 MiB JSON, 12 MiB token.

Mount output read-only into the source. Pin its public key, issuer, audience and config version. The consumer must deny managed authority after expiration plus ten seconds, including when renewal fails. Stop the exporter by removing its opt-in environment setting and restart core; stale authority then expires. No content ingestion, ownership rewrites or production deployment is part of enabling this code.

Selection modes default to explicit when omitted. Required accountIds/projectIds arrays must be empty for the corresponding dynamic mode; mixed dynamic and explicit IDs, nulls and unknown modes reject configuration. Only a deployment owner may opt into all-human/all-projects. Every scheduled renewal discovers current entities in the same consistent transaction, with each query bounded to 10,001 rows and the combined snapshot bounded to 10,000. Overflow refuses the whole generation before publication. New personal owners receive their own read/write access; a new project receives no inferred grant. Structurally valid policy references to missing, inactive or unselected entities are omitted; explicit mode still rejects references outside configured ID eligibility. Reactivation restores only current explicit policy. These modes do not grant outer A21 visibility or household privileges.

## shared_writers (16 October 2026)

Additive under `schema_version` 1: a consumer that reads only the named keys it knows is unaffected, and the version does not change. The element is always present:

`shared_writers: [{scope: "organisation", accounts: [<account id>, ...]}]`

`accounts` are the Accounts on this source's organisation-wide shared-area writer list (the core table `knowledge_shared_writers`, governed by root or an administrator login session with step-up; see `docs/authorization.md`), read in the same consistent transaction as the rest of the snapshot, without rows whose expiry has passed, sorted and unique. The core emits ONLY ids that are also exported, active, human Accounts in the same payload's `accounts` array: a listed Account outside the export selection, or one disabled since, is simply absent and never makes the snapshot invalid. An empty `accounts` array means nobody writes the shared area. More than 10,000 writer rows refuses the whole generation before publication.

Freshness: the exporter renews the snapshot every 15 seconds and the source refreshes it every 5 seconds, so a change to the list reaches the source's next write verb in about 20 seconds. A consumer that verifies this element strictly must treat a malformed element as a malformed snapshot, which denies reads as well as writes; the core's filtering above is what keeps a valid list from ever producing one.

Precedence with RelayBrain deployment settings: the snapshot's `shared_writers` element governs when present; the RelayBrain deployment setting `governor.shared_notes.accounts` remains the fail-closed floor for one release when the element is absent, and is refused once `shared_writers` is required. `kf.identity_map` and `governor.shared_notes` are deployment-only settings on RelayBrain, never core-applied change-request targets.

## repositories, forge_hosts and forge_credentials (repository map, RM-1)

Additive under `schema_version` 1, and ABSENT when no repository is exported
(the payload is then byte-for-byte the one without them):

`repositories: [{id, label, active, enabled, url, branch, interval_hours, quiet_window, credential_ref, grants: [{subject_type: user|group, subject_id, operation: read, consent_ref}]}]`,
`forge_hosts: [{host, port, schemes, ssh_host_key, allow_private_address, require_credential}]`,
`forge_credentials: [{name, host, port, allowed_url_prefixes}]`.

One element per knowledge repository record of this Service that is not
unregistered, `id` = the record id = the repository compartment's id. Its
grants come from the record's attachments: a Group attachment is a group read
grant; a Project attachment is that Project's read grantees in
`knowledge_compartment_grants` on this Service, copied. Grantees pass the
project-grant filter (exported, active, human Accounts and relevant Groups),
and an attachment outside the credential's current audience ceiling
contributes nothing. A Project attachment ships its filtered grantees whether
or not the Project is selected (never the Project's own element or label). A
disabled record ships `active: true, enabled: false`: its map stays readable,
stale. No write grant is ever emitted.

Each element is built and validated ALONE, with the rules of the shared
fixture `lifecycle-repositories-v1.json` (the same file the Service's loader
tests read). A record that fails is omitted and its status recorded
(`omitted:unknown_target | invalid_field | no_readable_grantee | grant_budget |
byte_budget`; `exported` otherwise), with the audit row
`knowledge.repository.export {exportStatus, generation, sourceId}` when the
status changes; the snapshot is still signed and published. Repository grants
count against their own cap, `LIFECYCLE_REPOSITORY_GRANT_CAP` (20,000 by
default, at most 100,000), never against the 100,000 project grants or the
10,000 entities, and the serialised payload stays within 7 MiB (the 8 MiB
parser limit minus a 1 MiB margin). Records are added least recently attached
first, so the most recently attached are omitted first when a budget is
reached, never the snapshot.

## The core tables

Project compartment grants and personal consents are core tables
(`knowledge_compartment_grants`, `knowledge_personal_consents`, migration 158),
not configuration. Each renewal reads them, unexpired, in the same consistent
transaction as the rest of the snapshot and emits them as `projects[].grants`
and `personal_consents`, in a canonical order (subject type, subject id,
operation; owner, reader), through the same filter as before: only exported,
active, human Accounts and relevant Groups are emitted, and a row for any other
subject is filtered, never shipped. More than 100,000 compartment rows refuses
the whole generation.

**The carry-over.** On the first renewal for a source, the configuration's
`projectGrants` become compartment rows with their `consent_ref` preserved, no
approval and `added_by` `system` (a Project the board does not hold is
skipped), and its `personalConsents` become consent rows, in their own
committed transaction. That generation is then built from the tables and
compared, element by element and in the canonical order, with the snapshot the
configuration alone would have produced: anything but an exact match refuses
`LIFECYCLE_EXPORT_REFUSED` and nothing is published. A match is recorded once,
after the snapshot is written, as the audit row `knowledge.lifecycle.import
{generation, rowCount, digest, sourceConfigVersion, selection}`, where
`selection` is the configuration's `accountSelection` and `projectSelection`
with the number of ids each names. From then on the tables govern and the
configuration fields are carry-over input only; a later release removes them.

**Change requests.** A `knowledge.compartment` or `knowledge.shared_writer`
change approved on `/approvals` writes its core row at decide. The first
generation that carries the row records `approval.applied {generation}` on the
request, once; a row no generation carried within 20 generations (about five
minutes) of its decide is marked `export: stalled` with
`approval.export_stalled`. The request door refuses a subject or Project
outside the live export selection (`KNOWLEDGE_NOT_EXPORTED`), which this process
records each time it writes a generation; a process that exports nothing
refuses every knowledge change.

## Service state digest, offline command and pin status

`acceptedServiceStates` pins the content that governs routing and snapshot claims rather than the random `services.revision` counter:

- **State digest formula:** `sha256:<64 lowercase hex>` over key-sorted canonical JSON of `{descriptorContentHash, ownerPlane, serviceId}`, where `serviceId` is the lowercase Service UUID, `descriptorContentHash` is the 64-hex SHA-256 of the normalised current descriptor version (`content_hash`), and `ownerPlane` carries the eight knowledge owner-plane fields (`knowledgeQueryEndpoint`, `knowledgeGetEndpoint`, `knowledgeWriteEndpoint`, `knowledgeCoreCredentialRef`, `knowledgeClaimsMode`, `knowledgeSubjectMode`, `knowledgeRelevantGroups`, `knowledgeAllowedNetworks`, with unset fields represented as `null`).
- **Scope and overlap:** `acceptedServiceStates` holds 1 or 2 distinct digests (`[current]` in steady state, `[current, next]` while a pre-approved descriptor or owner-plane change is rolled out, with the old digest removed after read-back). Zero states, three or more states, duplicate digests, malformed digests, or supplying neither or both of `acceptedServiceStates` and `expectedServiceRevision` are refused fail-closed (`LIFECYCLE_EXPORT_REFUSED`). Non-pinned Service metadata (`name`, `description`, `telemetryTier`) and `knowledgeEndpointCertificateSha256` lie outside the digest so revision-rotating metadata updates do not interrupt snapshot renewal.
- **Offline host helper and shared contract:** `scripts/lifecycle-state-digest.py` computes the `sha256:<64 hex>` digest offline using only the Python standard library (`--service-id <uuid> --descriptor <file> --owner-plane <file>`, missing owner-plane keys treated as `null`). Both the core test suite and `scripts/lifecycle-state-digest.py --self-test` validate against the shared contract fixture `docs/contracts/knowledge-v2/lifecycle-state-digest-v1.json`.
- **In-process pin status and four-plane read (`E537`):** Each exporter tick records the validated `acceptedServiceStates`, `acceptedStateCount`, `sourceId` and `validatedAt` in process memory at configuration validation (so accepted digests remain known even while renewals are refused), together with `currentServiceState`, `lastGoodRenewalAt`, `lastRefusalAt`, a closed non-secret `lastRefusalReason` category, and per-lapse `staleSinceAt` (`null` while fresh, latched once when a configured source passes `> 45 s` without a good renewal, and cleared back to `null` upon the next good renewal). These fields are surfaced without secrets on REST (`GET /knowledge-source-status/{id}` as `lifecyclePin` and `GET /knowledge-source-registrations` / `GET /knowledge-source-administration` on `registration.lifecycleExport`), MCP (`relayhall_knowledge_source_status_get` and the registration read tools), CLI (`relayhall knowledge-status` and `relayhall knowledge-source-registrations`), and the Dashboard Services and Knowledge Sources panels.
- **Stale lifecycle snapshot standing-check owner action item (`E901` Option E #3, Q4 A):** When a configured source's lifecycle snapshot passes `45 s` (`> 45_000 ms`, distinct from the `30 s` write refusal threshold) without a good renewal, `ApprovalHubService` and `NotificationActionsService` surface at most one open owner action item per source lapse (`kind: 'decision'`, `approvalKind: 'lifecycle-stale'`, `key: decision:lifecycle-stale-<sourceId>`) through a zero-migration read adapter visible only to root and administrator login sessions (never to bearer credentials). `since` stays frozen at that lapse's `staleSinceAt` so marking the occurrence seen persists for that lapse, and a subsequent good renewal clears `staleSinceAt` and resolves the item automatically.
- **Write refusal guard, dry-run preview and deliberate-stop override (`E901` Option E #3, Q1 E, Q2 A, Q5 A):** When `RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG` is unset, no Service is guarded. When set, descriptor publish (`PUT /services/{id}/descriptor`), owner-plane updates (`PATCH /services/{id}/owner-plane`), and their registration and change-request callers fail closed with `503 LIFECYCLE_STATE_UNKNOWN` whenever the exporter configuration is invalid or the validation snapshot is missing or older than 30 s. On a source pinned in `acceptedServiceStates` mode with a fresh validation snapshot (`<= 30 s`), a change whose resulting `sha256:<64 hex>` state digest is not in `acceptedServiceStates` is refused with `409 LIFECYCLE_STATE_NOT_ACCEPTED` (naming `lifecycleStateDigest` and recording `lastRefusalReason = 'service_state_not_accepted'` / `lastRefusalAt`), while legacy `expectedServiceRevision` configs remain unaffected during transition. `?dryRun=true` computes and returns `lifecycleStateDigest` and `lifecycleStateAccepted` on REST, CLI, and Dashboard without mutating or refusing `409`. An explicit deliberate-stop override (`allowUnacceptedLifecycleState: true` with a single-use `stepUpToken` minted for `knowledge.source.lifecycle_deliberate_stop` bound to the lowercase Service UUID) is accepted only from a signed-in human dashboard session, refused (`403 BEARER_ACT_REQUIRES_SESSION`) from any bearer credential, absent from MCP, and recorded in `audit_events` metadata (`allowUnacceptedLifecycleState`, `deliberateLifecycleStop`, `resultingLifecycleState`, `stepUpTokenId`, `stepUpMethod`) on `service.descriptor_publish` or `subscription.configuration.update`.

## Setting it up with setup.sh

On a standard Compose install, `sudo ./setup.sh --with-knowledge-exporter --service <id>` writes everything above for one registered Service: the dedicated key and the configuration with `acceptedServiceStates` computed from the registered Service's descriptor and owner-plane fields via `scripts/lifecycle-state-digest.py` (root:PGID 0640 in a root-owned 0755 directory outside the board's data), the named volume `relayhall-lifecycle` for the output and generation files (root owned PUID:PGID 0700, generation seeded once for a new identity), and a Compose override that sets RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG and mounts both. See "The lifecycle exporter" in docs/services.md.
