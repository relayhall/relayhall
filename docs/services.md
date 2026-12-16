# Service registry

A **Service** is a registered external system. A **Connector** is a *kind of
Service* — one that pulls and executes work (a Claude Code runner, an n8n
instance, a Semaphore host). A shared browser, an artifact store or a RAG
endpoint are Services that are not Connectors. One registry, one table; the
`kind` field carries the distinction. A **Tool** is either a built-in board
operation or a runnable `unit` declared by a Connector descriptor; see
[tools.md](tools.md) for the Tools contract, area audiences, and unit-dispatch switches.

RelayHall stays connector-agnostic: a registered Service declares its own
selectable execution options in a **capability descriptor**, and the board
validates shape and renders pickers without ever interpreting the values.
Each connector owns its vocabulary.

## Capability descriptors

A descriptor is a versioned JSON contract:

- **`options`** — a flat list of typed option descriptors. Types:
  `enum | boolean | number | string | secretReference | resourceSelector`.
  Enum options carry `values`; every option may carry `label`, `help`,
  `required` and a type-matching `default`.
- **Per-option `parameters`** — exactly one level of typed parameters under
  an option (for example, the variables of an n8n workflow chosen by the
  `workflow` option). Parameters use the same types and may never nest
  further — a list, not a tree.
- **`secretReference`** entries never carry secret material. They declare
  `allowedReferences`: the *names* of credentials the connector resolves on
  its own side. The board stores and pins names; secret bytes never reach it.
- **`units`** — runnable unit declarations (`unitRef`, `kind`, `title`, `roles`,
  `inputs`, optional `area`) surfaced under [tools.md](tools.md) when a Connector's
  unit-dispatch switch is enabled. Legacy **`tools`** declarations (name +
  description) remain read-only metadata (`listed_not_runnable`).
- **`discovery.optionsEndpoint`** and **`health.endpoint`** — declared seats
  for option discovery and health probing. Nothing calls these URLs yet: at
  v1 the descriptor version itself is the option source (a connector
  republishes to change its options), so live remote discovery stays a
  declared seam.

**Descriptor versions are immutable.** Publishing writes a new version and
bumps the head pointer; nothing edits a published version. Publishing
byte-identical content is refused (`409 DESCRIPTOR_UNCHANGED`) rather than
silently bumping the version. A task's execution profile pins the descriptor
version it was validated against; retiring a version stops new consumers
while existing pins keep resolving, and dispatch against a retired pin fails
closed at the execution-profile paths.

See [descriptor-convention.md](descriptor-convention.md) for the published
`model`/`effort` convention, `availableWhen` conditional settings, optional
`personality: "ignored"` hint, unit roles, and publish shape checks.

## Lifecycle and authority

Services use the `draft · published · retired` subset of the registry
lifecycle vocabulary. A service starts `draft`, may move to `published` once
it has a descriptor version, and retires irreversibly.

| Operation | Requires |
|---|---|
| List / read services and descriptors | `services:read` |
| Register, update metadata, publish a descriptor version | `services:write` |
| Retire a service or a descriptor version, hard delete | `services:admin` |
| Delivery configuration, visibility tier, runtime mode | owner plane (`root`) |

On a Service that is a **knowledge source**, publishing a descriptor
(`PUT /services/{id}/descriptor`) and updating its metadata
(`PATCH /services/{id}`) are a person's acts, like retiring or deleting it:
every bearer credential (a Connector or Agent `rh_` credential, the CLI's
token, the legacy service key, and the MCP ingress, which reaches the same
routes) is refused `403 BEARER_ACT_REQUIRES_SESSION`, and a signed-in session
keeps working. Either act changes the record the lifecycle exporter pins, so a
bearer could otherwise stop the source's knowledge reads and writes. MCP has
no tool for either act. On a knowledge source both acts write an audit row
(`service.descriptor_publish`, `service.update`); a change request for them is
not offered yet. Other Services are unchanged.

The last row is deliberate: the delivery endpoint — and the delivery-mode
switch itself — is **subscription-class** configuration. It is settable only
through the owner plane, never with agent-plane `services:write`, so a
prompt-injected connector can never repoint its own delivery to an attacker
URL. The same applies to the visibility tier (how much of the board a
service sees; new registrations default to `assigned-only`) and the runtime
mode (`direct` today; `brokered` is a post-v1 capability and registration
refuses it with `BROKERED_MODE_NOT_AVAILABLE`).

Registration is deliberately cheap; trust is expressed in grants. Every
mutation records the acting principal, and descriptor history is append-only
— these records join the board-wide audit log when the Phase-2 audit scope
lands.

## Manage services

```bash
relayhall service list
relayhall service list --kind connector --status published
relayhall service get <service>
relayhall service register <slug> --name <name>
relayhall service register <slug> --name <name> --kind connector --dry-run
relayhall service update <service> --name <name> --revision <revision>
relayhall service update-owner-plane <service> --file <file> --revision <revision> --dry-run
relayhall service publish-descriptor <service> --file <file> --revision <revision>
relayhall service descriptor <service>
relayhall service descriptor <service> --version <version>
relayhall service versions <service>
relayhall service options-history <service>
relayhall service options-history <service> --status all
relayhall service descriptor-diff <service>
relayhall service descriptor-diff <service> --from 1 --to <version>
relayhall drift
relayhall drift --connector <service>
relayhall drift --group <group-key> --limit 50
relayhall drift remap --connector <service> --address <address> --action replace --value <value> --dry-run
relayhall drift remap --connector <service> --address <address> --action replace --value <value> --expect <preview-hash> --idempotency-key <key>
relayhall service retire <service> --revision <revision>
relayhall service retire-descriptor-version <service> <version>
relayhall service delete <service>
relayhall services
```

Every mutating verb accepts `--dry-run`: the full validation path runs —
slug uniqueness, revision binding, descriptor validation — inside a
transaction that rolls back, and the response says `DRY RUN` so a rehearsal
is never mistaken for the real thing.

REST:

- `GET /services` (+`?kind=`, `?status=`, `?includeRetired=true`) · `POST /services` (a connector registration may carry its first `descriptor`; see below)
- `GET /services/{id}` · `PATCH /services/{id}` · `DELETE /services/{id}` — `{id}` is a UUID or slug
- `GET /services/{id}/descriptor` — the current version
- `PUT /services/{id}/descriptor` — publish a new immutable version (`If-Match`)
- `GET /services/{id}/descriptor/versions` (+`/{version}`)
- `GET /services/{id}/descriptor/history` — every version (publisher, time,
  added / withdrawn / changed counts) and the withdrawn-option catalog: each
  withdrawn model, effort, option, value or unit keeps its last label and the
  version and time that withdrew it; derived from the immutable versions
- `GET /services/{id}/descriptor/diff?from=&to=` — what one version added,
  withdrew and changed against another (default: previous → current)
- A publish (and its `?dryRun=true`) answers `diff` against the previous
  version and `impact`: how many open Task roles and Project/Phase defaults it
  would put into Needs adjustment, counted only over what the caller may read
  (Blueprint drafts are not counted yet; `impact.notComputed` says so). Every Connector publish leaves the audit row
  `service.descriptor_publish`.
- **Needs adjustment** is computed on read, never stored. A Task read and its
  Brief carry `executionNeedsAdjustment` and, per drifted role,
  `needsAdjustment.<role>` with its classes (`CHOICE_WITHDRAWN`,
  `UNIT_WITHDRAWN`, `CHOICE_UNAVAILABLE`, `REQUIRED_MISSING`,
  `VERSION_RETIRED`, `NEVER_OFFERED`, `ESTIMATE_WITHDRAWN`, `PIN_BEHIND`) and
  `blocksAutoRun`; the held choices, their last labels and the version that
  withdrew them are shown only to a caller who can read the Connector. A role
  whose drift holds runs is refused `409 ROLE_NEEDS_ADJUSTMENT` at arm, re-arm,
  claim, Agent mint and native execution, its wakes are held, and a Task created
  armed with one is created parked. Writes are never refused, and a run already
  started is never stopped. `NEVER_OFFERED` holds runs only while the
  execution-choices switch is on; `ESTIMATE_WITHDRAWN` and `PIN_BEHIND` never do.
- Task **list** and **board** items carry the same Task-level
  `executionNeedsAdjustment` flag and nothing else about the drift: no role,
  class, label or version (the Task read says which role and why). The
  Project and Phase **default role profiles** read
  (`GET /projects/{id}/default-role-profiles`, `/phases/{id}/…`) answers
  `needsAdjustment.<role>` for a drifted default Shepherd or Verifier profile,
  with the same per-reader rule. A Blueprint **draft or review** version read
  (and every draft save) answers `needsAdjustment`: each role entry whose
  choices are not in its Connector's current version, by builder field;
  role entries whose Connector reference uses `{{…}}` substitution are `checkedAtSetup` (substituted choice values on a concrete Connector are skipped while concrete choices on that role stay judged), a Connector the
  caller cannot read is not judged, and no held value is returned.
- **Affected assignments** (`GET /drift`, ceiling `tasks:read`, and
  `GET /services/{id}/drift`, ceiling `services:read`): the open Task roles,
  Project and Phase defaults and Blueprint drafts whose saved choice has
  drifted, grouped by (Connector, withdrawn option address) with counts per
  holder kind; `?group=` lists one group's holders, keyset-paged (`cursor`,
  `limit` 1-200). Each holder is admitted by the caller's own authority before
  it is judged or counted (read for a Task, Project or Phase; write for a
  Blueprint draft), so an unreadable holder is neither listed nor counted.
  Where the caller cannot read the Connector, its holders are grouped by class
  only (`concealed|CLASS`), with no Connector, address, label, version, date or
  held value; a free unit input's value is in no group key or item. The
  Action Center lists the kind `adjust`: one item per readable Connector on
  which holders the caller may change hold drift that blocks automatic runs,
  linking to the Connector's Affected assignments; it takes a seen mark like
  the other kinds.
- **Bulk remap** (`POST /services/{id}/drift/remap`, ceiling `services:read`):
  one address of one group, one action (`replace`, `clear`, `useDefault`, or
  `repin` for a `pin:N` address). With `?dryRun=true` it previews each holder
  the caller can read (before, after, the settings a re-pin would clear,
  eligibility, the pending change requests it makes stale) and a
  `previewHash`, writing nothing. The apply is a login-session act (dashboard
  or `relayhall login`) with an `Idempotency-Key` (operation
  `connector.drift.remap`) and `expectedPreviewHash`: a different hash is
  `409 REMAP_PREVIEW_STALE` and nothing is written. Every item goes through
  the ordinary writer of its kind (the Task write, the default's writer, the
  Blueprint draft save) in one all-or-nothing transaction of at most 200
  items; an item the caller may read but not change is `not_yours`, a
  Blueprint version in review `not_a_draft`; neither is written. One
  `connector.drift.remap` audit row per apply; every timeline entry names the
  batch. A free unit input's value is in no item, hash or audit row.
- `POST /services/{id}/retire` · `POST /services/{id}/descriptor/versions/{version}/retire`
- `PATCH /services/{id}/owner-plane` — subscription-class fields, `root` only
- `GET /services/{id}/invoker-disclosure` · `PUT /services/{id}/invoker-disclosure` —
  what a Connector is told about the person who invoked a run: the disclosed
  Group ids, the subject mode (`pairwise` or `direct`), the handle switch and
  the push switch. The Connector itself, its owner and an administrator read
  them (ids only); anyone else gets the concealed `404`. Changing them is a
  login-session act. Widening (a Group added, `pairwise` to `direct`, the
  handle on) is an administrator's, with step-up
  (`service.invoker_disclosure.widen`); the owner files a
  `connector.invoker_disclosure` change request instead. Narrowing (a Group
  removed, `direct` to `pairwise`, the handle off, push off) is the owner's or
  an administrator's and takes effect at once. Turning push back on is refused
  for now (`INVOKER_DISCLOSURE_PUSH_ON_UNDECIDED`). Every change is audited as
  `service.invoker_disclosure.changed` with counts and switches, never the
  Group list. CLI: `relayhall service invoker-disclosure <connector>` and
  `relayhall service set-invoker-disclosure <connector> [--groups …]
  [--subject-mode …] [--handle on|off] [--push off]`. MCP read:
  `relayhall_service_invoker_disclosure_get`.
- Mutating routes accept `?dryRun=true`

MCP exposes read-only introspection tools — `relayhall_service_list`,
`relayhall_service_get`, `relayhall_service_descriptor_get`,
`relayhall_service_descriptor_history`, `relayhall_service_descriptor_diff`,
`relayhall_connector_drift_list`, `relayhall_connector_drift_remap_preview` (the
remap's dry run; the apply stays off MCP), and
`relayhall_service_selectability_settings_get`; registry mutation stays on CLI/REST behind
`services:write` and `services:admin`.

## Registering a connector: the contract

What an external system's author does, end to end:

1. **Register**: `relayhall service register my-runner --name "My Runner"
   --kind connector` (needs `services:write`). The registration starts
   `draft`, `direct` mode, `assigned-only` visibility, no delivery.
2. **Publish a descriptor**: declare the options your runner actually
   honours — models, effort levels, workflows, templates — plus per-option
   parameters where choosing an option requires arguments. If an option
   needs a secret, declare a `secretReference` with the *names* your runner
   resolves locally; never put secret material in a descriptor.
3. **Publish the service**: `relayhall service update my-runner --status
   published --revision <revision>`.
4. **Ask the deployment's human authority** to set delivery (webhook or
   poll) and, where appropriate, a wider visibility tier — these are
   owner-plane by design and no agent credential can set them.
5. **Evolve by version**: changing options or parameter schemas is a new
   descriptor version. Old pins keep resolving until versions are retired;
   retirement is the admin verb and existing work fails closed rather than
   silently running against a changed contract.

**Registering and publishing in one call.** `POST /services` with
`kind: "connector"` also accepts `descriptor`: the connector's first
descriptor. The board validates it and publishes it as version 1 in the same
transaction as the registration, and the service ends `published`. If any
step fails, nothing is written. `telemetryTier` defaults to the tier the
descriptor declares (an explicit value wins). A descriptor on a non-connector
registration is refused (`INVALID_SERVICE_VALUE`), and `?dryRun=true`
rehearses the whole act. The dashboard's Connect your agent wizard uses this
for the four harness templates (see
[connector-onboarding.md](connector-onboarding.md#one-connector-per-harness)),
because a connector the wake and the telemetry can use must be published and
must declare its tier and product; those steps are no longer separate calls
that could stop half-way. The second and third steps above remain the way to
evolve a descriptor after registration.

What the board will do with each field today, honestly: options and
parameters drive the dynamic execution-profile form and are validated at
profile-set against the pinned version (see
[execution-profiles.md](execution-profiles.md)); declared Tools are stored but
not yet listed on a Tool surface; `discovery`/`health` are stored, not yet
called;
delivery configuration is stored, dispatched by the Phase-3 delivery worker;
the telemetry tier is stored, consumed by the Phase-3 ingest; the visibility
tier is stored, enforced by the Phase-2 shared authorization predicate.
Descriptor text shown to agents renders as delimited, provenance-labelled
data — never in instruction position.

## Enforcement switches

The Services page exposes two platform-wide enforcement switches under
**Platform enforcement switches** (both require administrator sign-in with
single-use step-up verification):

### Connector selectability enforcement

Restricts Project defaults and Task role assignments to Connectors marked
selectable for that role. Before enabling this switch, the Services page runs a
preflight check listing any defaults or open Task namings that would be cleared
and any open Tasks left without an effective owner or Verifier so operators can
review each bucket in advance.

### Execution choices enforcement

Requires Tasks and Blueprints to use governed Automation Connectors and valid
execution profile choices instead of legacy free-form runs. Turning this switch
on enforces governed execution choices for future work without removing
existing assignees.

<a id="knowledge-sources"></a>

## Registering a knowledge source from an installer bundle

A knowledge source installed with its own installer joins the board in two
steps, with no new credential type. Registration is a human act on the
**Services** page (Administration → Services): root or an administrator, signed in
to the dashboard. Bearer credentials, root bearers included, are refused, and
no MCP tool offers it.

1. **The installer prints a registration bundle**
   (`rh.knowledge-source.registration/1`): `name`, optional `slug` and
   `description`, `endpoint` (the search URL), optional `getEndpoint` and
   `writeEndpoint`, a `descriptor` whose `knowledgeSource` block is
   `protocol_version: 2`, and `certificateSha256`, the sha256 fingerprint of
   the endpoint's TLS certificate. A source on a private network prints format
   **/2** (`rh.knowledge-source.registration/2`), which also carries
   `certificatePem`, the endpoint's certificate itself (see "Private sources:
   the pinned certificate" below).
2. **An administrator uploads it** on the Services page, compares the
   fingerprint the page shows with the one the installer printed on its
   console, ticks that they match, and confirms it is them (a single-use
   step-up bound to `knowledge.source.register` and the fingerprint). If the
   endpoint's address is private, the administrator also gives its allowed
   networks (CIDRs). In one transaction the board creates and publishes the
   Service with the bundle's descriptor, records the endpoints, the allowed
   networks and the channel credential reference name
   `knowledge-source/<slug>`, records the fingerprint as confirmed, and writes
   one audit row (`knowledge.source.register`) carrying the fingerprint and
   how it was confirmed. A duplicate endpoint, fingerprint or slug, an invalid
   bundle and an unconfirmed fingerprint are each refused by name, and a
   refused registration leaves nothing behind.

   The reference name must be **free**, because a new source cannot have had
   step 4 yet: a bearer already placed under the name would reach the new
   endpoint at once. The act refuses `REGISTRATION_CREDENTIAL_REFERENCE_TAKEN`
   (409, `field: slug`), before the step-up is spent and before anything is
   written, with a `reason`:
   - `resolves`: the exact name already resolves in
     `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS`;
   - `environment-entry`: an entry of that variable, resolving or not, is the
     same name once case, Unicode compatibility forms, accents, invisible
     characters, whitespace and the separators `.` `_` `:` `-` are folded
     (for example `Knowledge_Source/Team.Notes` and `knowledge-source/team-notes`);
   - `service-reference`: any Service, draft, published or retired, records the
     same folded name as its channel credential reference.

   Choose another slug (the `slug` field of the request), or, if the entry is
   left over from a source that no longer exists, remove it on the core host
   and restart first. A hard-deleted Service leaves no row behind, so its old
   entry is caught only while it is still in the environment.
3. **The page offers the return bundle** (`rh.knowledge-source.return/1`) to
   download or copy for the installer: the Service id (the audience), the
   issuer, the board's assertion public keys and, once the lifecycle exporter
   signs snapshots for this Service, its lifecycle public key. It is public
   material only.
4. **The operator places the channel bearer on the core host.** This is one
   root act and a restart; the value never passes through the browser and is
   never stored on the board:
   - add an entry named `knowledge-source/<slug>` (the name the page shows) to
     the JSON in `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS`, of the form
     `{"bearer": "<the channel bearer the installer printed>"}`, keeping every
     other entry;
   - restart the core.

   Until then every search of the source answers `unavailable:transport`,
   and the page says so. Once the core finds the reference, the page says
   **Channel credential in place**: the board now tries the source on a
   search. That is not yet a successful connection; the certificate rule below
   still decides it.

A source registered from a format /1 bundle is reached only through Node's
default trust store, so the certificate at the endpoint must chain to a public
certificate authority for the endpoint's name. Its fingerprint is checked by a
person at upload; it is not pinned when the board dials, and no installer
certificate authority is trusted.

### Private sources: the pinned certificate

A source on a private network (for example a gateway on the compose network,
with a self-signed certificate its installer issued) cannot chain to a public
authority. Its installer prints a format /2 bundle carrying `certificatePem`:

- The board reads exactly one PEM certificate (a chain, or a key beside it, is
  refused `REGISTRATION_CERTIFICATE_NOT_ONE`), recomputes its sha256 and refuses
  unless it equals `certificateSha256`, and so the fingerprint you confirm
  (`REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH`). The certificate must name
  the host of every endpoint in its subjectAltName
  (`REGISTRATION_CERTIFICATE_NAME_MISMATCH`) and be inside its validity dates
  (`REGISTRATION_CERTIFICATE_NOT_CURRENT`).
- In the same act the Service is **pinned** to that certificate, for its whole
  life: the trust mode is chosen by the Service row, never by the address the
  endpoint resolves to. Every search, read and write of it trusts exactly that
  one certificate: no certificate authority (neither the default store nor
  `NODE_EXTRA_CA_CERTS`), the host name is still checked against the
  certificate, the presented certificate's sha256 must be the pinned one (a
  different certificate with the same name, even one the pinned certificate
  signed, is refused), no connection or session is reused, and an expired pin
  refuses the dial before anything is sent. Every other Service keeps the
  default trust store, unchanged.
- An undotted compose service name (`https://relaybrain-gateway:8443/...`) is a
  valid endpoint; give the compose network's subnet as the allowed networks.
- The page shows **Endpoint trust: Pinned to one certificate**, the pinned
  fingerprint and its validity dates.

**Replace endpoint certificate.** The pinned certificate changes only by this
act, on the source's card (`POST /knowledge-source-registrations/{id}/endpoint-certificate`):
root or an administrator, signed in, with a single-use step-up bound to
`knowledge.source.certificate_replace` and the NEW certificate's fingerprint.
In order: (a) the installer stages the new key and certificate on the source;
(b) you paste the new certificate, type the fingerprint the installer's console
shows, and confirm; the board checks it as at registration, refuses the same
certificate (`REGISTRATION_CERTIFICATE_UNCHANGED`), a pin that changed since
the page showed it (`REGISTRATION_CERTIFICATE_STALE`, from `expectedCurrentSha256`), one another Service
presents (`REGISTRATION_FINGERPRINT_TAKEN`) and a source that is not pinned
(`REGISTRATION_NOT_PINNED`), re-pins the row (its revision is unchanged, so the
lifecycle exporter keeps running) and writes one audit row
(`knowledge.source.certificate_replace`, the old and the new fingerprint);
(c) the gateway reloads with the new pair. Between (b) and (c) searches of the
source are refused, so do (c) at once. The installer issues a 2-year
certificate and its `doctor` prompts for the replacement 30 days before it
expires. Like registration, the act is a login-session act and is not offered
over MCP or the CLI (owner ruling E549).

### The built-in default knowledge connector: RelayBrain

A fresh install offers RelayBrain (slug `relaybrain`, the `solo-compose`
profile, the standalone plugin `relaybrain`) as its built-in default knowledge
connector (owner ruling E543). Nothing is seeded for it: the core describes it
on every read of `GET /knowledge-source-administration` and
`GET /knowledge-source-registrations` as `defaultConnector`, derived from the
Services, registration and grant tables and this process's own channel and
lifecycle state, and marks each row `builtInDefault` when its slug is
`relaybrain`. The description has four states: `available` (no non-retired
Service has the slug), `registered-pending-operator`, `core-side-ready` (the core
holds the bearer and has signed a lifecycle generation; it does not mean
RelayBrain imported the return bundle or passed its `verify`; both lifecycle
fields are in process memory and read false after a restart until the next
signed generation) and `by-hand` (a Service with the slug and no registration
row). It lists six set-up steps; the core ticks the ones it can see, and the two
only the RelayBrain host can observe (importing the return bundle with the
lifecycle soak, and `verify`) are never ticked: they say "confirm on the
RelayBrain host". A credential entry named `knowledge-source/relaybrain` placed
before registration is shown as a problem (`credentialEntryConflict`): the
registration refuses `REGISTRATION_CREDENTIAL_REFERENCE_TAKEN` until it is
removed, so the bearer is placed only after registration (step 3).

The Sources tab shows a RelayBrain card after the board's own source while it is
`available`, with a link to this page (`/admin/services?connector=relaybrain`,
which fills in the slug); this page shows the same checklist in a banner, and
**Use RelayBrain defaults** fills in the slug `relaybrain` and nothing else. MCP
leads the concise answers of `relayhall_knowledge_source_administration_list`
and `relayhall_knowledge_source_registration_list` with its status and next
step; the CLI prints it in `relayhall knowledge-sources admin` and
`relayhall knowledge-source-registrations list`. Registering it is the usual act
on this page or through the CLI hand-off, never over MCP (E549). Nothing skips
either clock soak or the fingerprint confirmation with a step-up.

`./setup.sh --with-default-knowledge` checks the host (the key sets, Docker
without `userns-remap`, time discipline, the `relaybrain` CLI on `PATH`) and
prints the six steps, with the Service id once one has the slug. It writes
nothing and needs no root; it exits 1 when a check fails. Where neither
`timedatectl` nor `chronyc` answers (a container), it warns instead.

`sudo ./setup.sh --with-default-knowledge --install --estate <dir> [--non-interactive] [--dry-run] [--init-arg <arg>]`
drives the Solo-Compose host steps in order (owner ruling E820 C0(b)) while
keeping `./setup.sh --with-default-knowledge` read-only:

- checks root, `--estate <dir>` (an absolute non-symlink directory outside the
  RelayHall stack directory; never defaulted), the key sets, Docker without
  `userns-remap` or rootless mode, synchronised host time discipline, the
  `relaybrain` CLI on `PATH`, the running `relayhall-db` and `relayhall-backend`
  containers, and that no `knowledge-source/relaybrain` entry is placed in
  `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS` before registration;
- runs `relaybrain install init --estate <dir> --profile solo-compose` (pass
  RelayBrain's release flags such as `--source-dir`, `--clock-probe`,
  `--clock-probe-sha256`, or `--accept-docker-group` with repeatable
  `--init-arg`, for example `--init-arg --source-dir=/opt/relaybrain --init-arg --clock-probe=/opt/relaybrain/clock_probe --init-arg --clock-probe-sha256=<sha256>`),
  `relaybrain install register` / `register-bundle` once (echoing the
  installer's non-secret console output including `allowedNetworks` for the
  core's Docker network and writing `<dir>/relaybrain-registration.json`), the
  return-bundle import once `<dir>/relaybrain-return.json` carries all eight
  `rh.knowledge-source.return/1` fields and a valid `lifecycleKey` (`{kid, jwk}`),
  and `relaybrain install verify --estate <dir>`;
- stops cleanly with **exit status 2** at every human or root gate, printing the
  exact action and the resume command:
  1. `[GATE:soak-clock]` — D1 Part 1 clock soak under load and operator bounds
     acceptance (`sudo relaybrain install soak-clock --estate <dir>`; tracked
     authoritatively from `<dir>/install-state.json` `step`, never from
     pre-acceptance measurement files);
  2. `[GATE:register-step-up]` — format /2 bundle registration with the exact
     `allowedNetworks` CIDRs reported by the installer and SHA-256 fingerprint
     confirmation with single-use step-up on Administration → Services
     (`/admin/services?connector=relaybrain`) or
     `relayhall knowledge source register --bundle-file ...` (CS-4);
  3. `[GATE:knowledge-exporter]` — lifecycle exporter `y/N` confirmation (run
     inline in interactive mode via `setup_knowledge_exporter`, or paused in
     `--non-interactive` mode);
  4. `[GATE:place-channel-bearer]` and `[GATE:restart-core]` — manual placement
     of `knowledge-source/relaybrain` in `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS`
     (in `relayhall.keys.env` or a Compose override passed to
     `relayhall-backend`; `secrets/channel.secret` is never read, printed,
     defaulted or copied) followed by `docker compose up -d --wait relayhall-backend`;
  5. `[GATE:return-bundle]` — authenticated administrator export of the return
     bundle (`relayhall knowledge-source-registrations return-bundle <id> --json > <dir>/relaybrain-return.json`);
  6. `[GATE:soak-lifecycle]` — D1 Part 2 lifecycle soak (at least 20 minutes)
     and operator bounds acceptance (`sudo relaybrain install soak-lifecycle --estate <dir>`).
- resumes idempotently from `<dir>` and `relayhall-db` when re-run, never
  re-runs `register` / `register-bundle` once a bundle exists in `<dir>` so
  `secrets/channel.secret` and `tls/gateway.pem` are preserved, refuses if the
  estate bundle's SHA-256 fingerprint drifts from the Service's pinned
  fingerprint, and exits **0** once `verify` succeeds (or **1** on any refusal
  or command failure). `--dry-run` needs no root, writes nothing, and prints the
  next driven command or gate.

### The lifecycle exporter: `sudo ./setup.sh --with-knowledge-exporter --service <id>`

After the source is registered, the core host's root act sets up the core's
lifecycle exporter for it (see `docs/contracts/knowledge-v2/lifecycle-exporter.md`).
Run it as root from the RelayHall directory, with the stack running:

```sh
sudo ./setup.sh --with-knowledge-exporter --service <the Service id>
```

It refuses without root, and refuses a Service that is not a published,
registered knowledge source on this board. `--service` may be left out when
exactly one published, registered Service has the slug `relaybrain` (owner
ruling E543): setup then shows its name, endpoint and pinned fingerprint and
asks y/N before anything is written (this choice decides where account and
project data is exported); any other answer writes nothing. Two such Services,
or none, are refused. It then:

- reads the backend's PUID and PGID from its running container's main process
  (never assumed) and the Service's revision from the database;
- creates the named volume `relayhall-lifecycle`, its root owned PUID:PGID
  mode 0700, and seeds `generation.json` (`{"generation":0,"lastIat":0}`, mode
  0600) exactly once for this new Service identity; a volume that already
  holds a generation is never reseeded;
- asks for the issuer (the return bundle's `issuer`), the source configuration
  version the source's installer pins, an actor reference, and the Accounts and
  Projects to export: explicit ids by default; only a deployment owner may
  answer `all-human` or `all-projects`;
- generates a dedicated Ed25519 lifecycle key and writes the exporter
  configuration, each `root:PGID` mode 0640, in a root-owned 0755 directory
  outside the board's data (`/etc/relayhall/knowledge-exporter/<id>`, or the
  directory in `RELAYHALL_KNOWLEDGE_EXPORTER_ROOT`); the key is never printed.
  Only the directories it creates are made root-owned 0755: a directory that
  already exists keeps its owner and mode, and a per-Service directory that is
  writable by its group or others is refused;
- seeds the volume LAST and only then names the configuration `config.json`,
  so a failure before that (a key OpenSSL could not generate, say) leaves the
  volume untouched and a re-run completes the act;
- writes `docker-compose.knowledge-exporter.yml` (the
  `RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG` variable, the read-only configuration
  mount and the volume) and adds it to `COMPOSE_FILE` in `.env`, then reads the
  result back through Compose.

Restart the core once (`docker compose up -d --wait relayhall-backend`), then
download the return bundle again: it now carries the lifecycle public key. A
re-run for the same Service changes nothing; a second Service is refused, as
the core runs one exporter. The knowledge source mounts the volume read-only as
an external volume.

People who search the source need `knowledge-contents:read` and a read grant
on its Service. The grant is made on Administration → Access grants (`POST /grants`:
resource type `service`, the Service id, verb `read`). That route's ceiling is
the `root` scope, so root, or an `admin` or `orchestrator` Account signed in to
the dashboard, makes it; an `operator` cannot make it on that direct route,
which stays root-only (the live suite proves both an `admin` session's 201 and
an `operator` session's 403). The page offers no change request for this grant
and links to Access grants only. A `grant.rows` read request on a knowledge
source is filed by anyone the source is not yet usable for and is refused
`ALREADY_HELD` for one who can already use it: root, or an Account with a grant
or selector on it. So an operator (an administrator who is not root) may file a
`grant.rows` read on a knowledge source outside her set and decide it under the
change-request rules, including her own self-approval with one step-up on a
stored login session; only the direct Access-grants route is closed to her.

### Reading the sources (the Knowledge page, Sources tab)

Registration stays here, on Administration, Services. The **Sources** tab of the
Knowledge page lists every knowledge source the viewer may see and links to
this page for registering a new one. For root and administrators the tab reads
`GET /knowledge-source-administration`: every capable source, including one
registered by hand (the production source has no registration row, so it never
appears in `GET /knowledge-source-registrations`), marked **Registered by hand**,
**Registered through Services** or **Built in**, with the settings the core
holds for it as names and booleans (endpoints, the credential reference name and
whether it resolves, claims and subject mode, relevant groups, allowed networks)
and the registration state where there is one. The page never reads these from
`GET /services` and never edits them: changing an owner-plane setting stays the
root act on `PATCH /services/{id}/owner-plane`. Anyone, an agent included, may
also PREPARE such a change as a `knowledge.source_configuration` change request
(KA-3; [API](api.md)) naming each field's current value; a root session decides
it on `/approvals` with one step-up, and the decision runs that same act.
An administrator who is not root sees the request and cannot decide it.

Reachability for each source comes from the core's own audit of searches and
reads (`GET /knowledge-source-status/{id}`, [API](api.md#knowledge-sources-administration-and-reachability-f14-knowledge-pages)):
estate-wide for root and administrators, the viewer's own searches for everyone
else (for an Account, together with those of its own Connectors and Agents; for an
`rh_` credential, over MCP or the CLI token, only that credential's own principal's). A source's own settings (embedder, content store, ingest) belong to its
plugin and are not shown here; the tab links to the plugin's settings page when
a plugin for that source is installed.

Who may use each source, the Projects exported to it, their compartment grants,
the shared-area writers and (for administrators) the personal-consent count, is
on the Knowledge page's **Access** tab (`GET /knowledge-source-access/{id}`,
[API](api.md#knowledge-source-access-f14-knowledge-pages-access-tab)). It is
read-only beside the existing acts: a compartment changes through a
`knowledge.compartment` request, the writer list through the shared-writer act.

REST (root or an administrator login session for all four; the three reads
also answer an administrator bearer, owner ruling E612: an administrator Account's own credential, its Main Connector or a Connector holding `services:admin` (owner ruling E612; never an Agent); every other bearer is refused
`KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION`, and the reads carry the
`services:read` ceiling). A refused registration is
audited as denied with its code; a refused read (the three `GET` routes) is
not audited, by design, because it changes nothing:

- `GET /knowledge-source-registrations` — every registered source with its state
- `POST /knowledge-source-registrations` — `{bundle, confirmedFingerprint, confirmation, allowedNetworks?, slug?, stepUpToken}`
- `GET /knowledge-source-registrations/{id}` — one source's state and the operator's step, by name
- `GET /knowledge-source-registrations/{id}/return-bundle` — the return bundle;
  the CLI reads all three after `relayhall login` or with an administrator
  credential (`relayhall knowledge-source-registrations list|show|return-bundle`;
  owner rulings E549, E612), and MCP serves them to an administrator bearer
  (`relayhall_knowledge_source_registration_list`, `_registration_get`,
  `relayhall_knowledge_source_return_bundle_get`). Registering and replacing the
  certificate stay on this page and REST until the CLI has its signed-in step-up
  path, and never reach MCP (K-C10: administrator credentials read only).
  The bundle itself:
  it carries Ed25519 (OKP) public keys only and answers 503
  `RETURN_BUNDLE_KEY_UNSUPPORTED` for a key of any other type rather than
  cutting it down
## Gateway borders

Controls external chat workspace installations (Slack, Discord, and Teams),
per-venue clearance scopes, identity links between chat handles and RelayHall
Accounts, and outbound dead-letter recovery. See [Gateway Border](gateway-border.md)
for the core/plugin contract.
