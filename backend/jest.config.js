// The literal gate command is `npx jest` with no environment preamble; an
// inherited NODE_ENV=production would flip environment-sensitive suites
// (review d2ed1775 B4). Pin the test environment at config load, before any
// worker spawns, so the gate is deterministic under any caller.
process.env.NODE_ENV = 'test';
// D11 (card 47718b8f, incident 2026-09-18). `src/db/connection.ts` refuses an
// UNSET DB_NAME, because an absent variable is exactly how a spawned review
// session resolved the pool onto the production ClawBoard database. Tier-1 CI
// (.github/workflows/ci.yml job `backend`, and its byte-identical Gitea twin)
// runs `npx jest` with no `env:` block and no PostgreSQL by design, and 251
// files import that module — so the default run must NAME a database or every
// push reds at `require`. This names one that resolves to nothing: the mocked
// suite connects to no database, and a suite that did would fail to connect
// rather than reach a real server.
//
// `||` fills an UNSET value only. An inherited DB_NAME=clawboard /
// DB_HOST=clawboard-db pair — the incident configuration — is left exactly as
// it arrived and is still refused by the guard. Pinned by
// src/__tests__/dbConnectionGuard.test.ts.
process.env.DB_NAME = process.env.DB_NAME || 'relayhall_test_unreachable';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
// AZ-S3 (design 4d961e37 par.7.2): a deterministic TEST keyset so credential
// encryption is exercised in unit tests; production keysets come from the
// deployment environment, never from here.
process.env.RELAYHALL_CREDENTIAL_KEYS = process.env.RELAYHALL_CREDENTIAL_KEYS
  || JSON.stringify({ testkey: Buffer.alloc(32, 7).toString('base64') });
process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY = process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY || 'testkey';

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // E1225 (owner, 30 Nov 2026): "a limit should catch a hung job, not a slow
  // one". Jest's 5-second default per test is a hang detector, not a speed
  // assertion, and on a loaded CI runner it failed tests that were merely
  // slow. 30 seconds still fails a hung test well inside its job. A suite or
  // test that names its own timeout keeps it; a test that asserts SPEED does
  // so with an explicit elapsed-time expectation, never through this value.
  testTimeout: 30000,
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  // Card fb06c930: the retry contract is measured against a REAL PostgreSQL and
  // FAILS — never skips — without one, so it cannot ride the default `npx jest`
  // run, which passes with no database at all. It runs from its own script
  // (`npm run test:idempotency`), on the VM gate chain and UNCONDITIONALLY in
  // CI against a `services: postgres` (owner ruling 94ecf329 item 4).
  // Card 08f42f36: the list/point parity gate measures a SQL predicate against a
  // real PostgreSQL and fails - never skips - without one, for the same reason
  // the retry contract does. It runs from `npm run test:list-parity`, on the VM
  // gate chain and unconditionally in CI against the same `services: postgres`.
  // Card 0b4b779b (RH-KW1 candidate C): the knowledge fan-out set and the board
  // adapter are SQL predicates measured against a REAL PostgreSQL, and the suite
  // FAILS - never skips - without one, for the same reason the two above do. It
  // runs from `npm run test:knowledge-board`, on the VM gate chain and
  // unconditionally in CI against the same `services: postgres`.
  testPathIgnorePatterns: [
    '<rootDir>/src/__tests__/productMetricsLive.test.ts',
    // Card b595b3b0: task activity attribution and reads need migrated PostgreSQL; ci-full runs it by name.
    '<rootDir>/src/__tests__/taskActivityLive.test.ts',
    // Card 62fc7bef: agent writes (contract v2) are action-log rows read back through the
    // production MCP server and router; they need migrated PostgreSQL, and ci-full runs
    // 'npm run test:task-agent-writes' by name.
    '<rootDir>/src/__tests__/taskAgentWritesLive.test.ts',
    // Cards dac2ca71 / 5854f0d6 (E961): session-to-Task links are read back through the production
    // MCP server and routers on migrated PostgreSQL; ci-full runs 'npm run test:task-session-linkage' by name.
    '<rootDir>/src/__tests__/taskSessionLinkageLive.test.ts',
    // Card bedf50cc: plugin availability and settings are measured on stored rows; ci-full runs it by name.
    '<rootDir>/src/__tests__/pluginAvailabilityLive.test.ts',
    // Card bedf50cc slice 4: the example plugin is proven live on stored rows; ci-full runs it by name.
    '<rootDir>/src/__tests__/pluginExampleLive.test.ts',
    // Card 08792425: knowledge source registration is measured on stored rows; ci-full runs it by name.
    '<rootDir>/src/__tests__/knowledgeSourceRegistrationLive.test.ts',
    // D1-d (E500): the pinned trust dial and its replace act are measured on stored rows; ci-full runs it by name.
    '<rootDir>/src/__tests__/knowledgeEndpointTrustLive.test.ts',
    // KA-2 (E612): knowledge-source change requests are measured on stored rows; ci-full runs it by name.
    '<rootDir>/src/__tests__/knowledgeSourceChangeTargetsLive.test.ts',
    // Repository map RM-1 (E538): records, attachments, change requests and the exporter section on stored rows; ci-full runs it by name.
    '<rootDir>/src/__tests__/knowledgeRepositoriesLive.test.ts',
    '<rootDir>/src/__tests__/knowledgeSourceConfigurationTargetLive.test.ts',
    '<rootDir>/src/__tests__/charterApprovalAuditLive.test.ts',
    // P2-C Task history readers require migrated PostgreSQL; ci-full runs this exact suite.
    'mcpTaskHistoryLive\\.test\\.ts$',
    '<rootDir>/src/__tests__/accountControlLive.test.ts',
    '<rootDir>/src/__tests__/taskAccountOwnershipLive.test.ts',
    // Explicit disposable-PG acquisition race suite; never silently skip.
    '<rootDir>/src/__tests__/idempotencyTakeoverRace.test.ts|ssoRetryConvergence.test.ts',
    // Task9522: exact Unicode persistence requires owned disposable PostgreSQL.
    '<rootDir>/src/__tests__/unicodeImportPersistence.test.ts',
    // Standalone Report atomicity requires the explicit disposable database script.
    '<rootDir>/src/__tests__/standaloneReportAtomicLive.test.ts',
    '<rootDir>/src/__tests__/lifecycleEntrySchedulerLive.test.ts',
    '<rootDir>/src/__tests__/mixedCompletionCleanupLive.test.ts',
    '<rootDir>/src/__tests__/completionReferenceLifecycleLive.test.ts',
    '<rootDir>/src/__tests__/completionReferenceFencingLive.test.ts',
    // Native verification exercises real transactional evidence and authority.
    '<rootDir>/src/__tests__/nativeReviewLive.test.ts',
    '<rootDir>/src/__tests__/nativeExecutionLive.test.ts',
    '<rootDir>/src/__tests__/taskCreatorAccessLive.test.ts',
    // Card ff410dc4 (E407 item 1): the paged grants list against a REAL
    // PostgreSQL; it runs from `npm run test:grants-list` in the full tier.
    '<rootDir>/src/__tests__/grantsListLive.test.ts',
    // Owner rulings E407 item 2, E413 and E418(b): the grant writer, the bulk
    // revoke and the single delete against a REAL PostgreSQL; it runs from
    // `npm run test:grants-bulk-revoke` in the full tier.
    '<rootDir>/src/__tests__/grantsBulkRevokeLive.test.ts',
    '<rootDir>/src/__tests__/assignedClaimLive.test.ts',
    // Card 3fc32dd1: the human claim and progress Report path (real PG).
    '<rootDir>/src/__tests__/humanClaimReportLive.test.ts',
    // Card 41e24358: the default Verifier (inheritance, the usable predicate,
    // the Review warning, the MCP create field and the default write's gates)
    // is measured on a disposable PostgreSQL: npm run test:default-verifier.
    '<rootDir>/src/__tests__/defaultVerifierLive.test.ts',
    // Card 19dd180c: a finish dry run paired with the real finish for the same
    // actor and state, through REST and MCP, on a disposable PostgreSQL:
    // npm run test:finish-dryrun-parity.
    '<rootDir>/src/__tests__/finishDryRunParityLive.test.ts',
    // Card e5240c73: the bounded Task-read lock wait, the native evidence retry
    // and the Report save replay refusal are measured against real row locks.
    '<rootDir>/src/__tests__/taskReadLockLive.test.ts',
    // Dependency concurrency/disclosure requires an explicit disposable PostgreSQL.
    '<rootDir>/src/__tests__/dependencyPlanningLive.test.ts',
    // Scoped connector sockets require the explicit disposable-PostgreSQL full-tier gate.
    '<rootDir>/src/__tests__/connectorNotificationsDb.integration.test.ts',
    // Card 6dea3cca: the wake receipt rows and the spawned-server wake drill
    // ride the same disposable-PostgreSQL gate (npm run test:connector-notifications).
    '<rootDir>/src/__tests__/connectorWakeDb.integration.test.ts',
    '<rootDir>/src/__tests__/connectorWakeProcess.integration.test.ts',
    // Owner ruling E462: wake protocol 2 (verify, stuck, wake.outcome) rides the same gate.
    '<rootDir>/src/__tests__/connectorWakeKindsDb.integration.test.ts',
    // Owner ruling E462 S4b: verification modes (section 6.8) need their disposable PostgreSQL.
    '<rootDir>/src/__tests__/verificationModesLive.test.ts',
    // Card 9b761f09: the Task predicate's planner cost at board size needs its disposable PostgreSQL.
    '<rootDir>/src/__tests__/authorizationPlannerCostLive.test.ts',
    // Owner ruling E492 (Budgets H1): connector holds are measured on stored rows in their disposable PostgreSQL.
    '<rootDir>/src/__tests__/connectorHoldsLive.test.ts',
    '<rootDir>/src/__tests__/usageQuotaPlanesLive.test.ts',
    '<rootDir>/src/__tests__/quotaOverridesLive.test.ts',
    '<rootDir>/src/__tests__/quotaWarrantBlueprintLive.test.ts',
    // Runner identity S1 (card 7ad3f3f0): invoker provenance and disclosure on stored rows in their disposable PostgreSQL.
    '<rootDir>/src/__tests__/runnerInvokerIdentityLive.test.ts',
    '<rootDir>/src/__tests__/connectorClientStateLive.test.ts',
    // Owner ruling E492 (Budgets H2): the hold Connector and its reads, on stored rows in their disposable PostgreSQL.
    '<rootDir>/src/__tests__/connectorHoldEnrolmentLive.test.ts',
    // C9 live Blueprint contract fails closed without its disposable PostgreSQL.
    '<rootDir>/src/__tests__/blueprintLiveContract.test.ts',
    '<rootDir>/src/__tests__/blueprintCreatorAccessLive.test.ts',
    // S-BP-SAVE (E1191): the dashboard draft-save request against the real route.
    '<rootDir>/src/__tests__/blueprintDraftSaveLive.test.ts',
    '<rootDir>/src/__tests__/blueprintGateAuthorityLive.test.ts',
    '<rootDir>/src/__tests__/blueprintExamplesLive.test.ts',
    '<rootDir>/src/__tests__/blueprintDescriptorLive.test.ts',
    '<rootDir>/src/__tests__/blueprintSetupLive.test.ts',
    '/node_modules/',
    // Exact Project inheritance is a mandatory real-PostgreSQL gate.
    '<rootDir>/src/__tests__/projectTaskGrantInheritanceLive.test.ts',
    // Explicit Project owner authority/atomicity requires disposable PostgreSQL.
    '<rootDir>/src/__tests__/projectOwnershipLive.test.ts',
    // Immutable versions require a disposable PostgreSQL; the explicit CI gate never skips.
    '<rootDir>/src/__tests__/personalityVersionLive.test.ts',
    '<rootDir>/src/__tests__/idempotencyContract.test.ts',
    '<rootDir>/src/__tests__/listPointParity.test.ts',
    '<rootDir>/src/__tests__/listPointParityObjectsLive.test.ts',
    // E1191 (S-PERF-REPORTS): the in-query Reports list against the Node narrowing, on migrated
    // PostgreSQL; ci-full runs it inside npm run test:list-parity.
    '<rootDir>/src/__tests__/reportsListInQueryLive.test.ts',
    // Card fc7ebe9f: GET /tasks admits before it limits (paired, byte-identical answers
    // with and without hidden matches); ci-full runs it inside npm run test:list-parity.
    '<rootDir>/src/__tests__/taskListAdmitBeforeLimitLive.test.ts',
    // Card 9e40f835: GET /personalities/:id admits its linkedTasks and linkedSessions (paired,
    // byte-identical answers with and without hidden linked rows); inside npm run test:list-parity.
    '<rootDir>/src/__tests__/personalityLinksAdmitLive.test.ts',
    '<rootDir>/src/__tests__/pageBeforeHideHubFeedLive.test.ts',
    '<rootDir>/src/__tests__/pageBeforeHideReadsLive.test.ts',
    '<rootDir>/src/__tests__/pageBeforeHideKnowledgeLive.test.ts',
    '<rootDir>/src/__tests__/pageBeforeHideCostLive.test.ts',
    // Card 1528ae7b: five detail-read fields answer only from rows the caller may read (paired,
    // byte-identical answers on REST, MCP and the CLI with and without hidden rows); inside
    // npm run test:list-parity.
    '<rootDir>/src/__tests__/detailFieldLeaksLive.test.ts',
    // Card ccd3939c: a GET /tasks/board item names only Tasks the caller may read
    // (dependsOn, blockingTasks, dependentTasks, parentId), as do the Task write
    // answers (paired, byte-identical on REST, MCP and the CLI); inside
    // npm run test:list-parity.
    '<rootDir>/src/__tests__/boardEmbedLeakLive.test.ts',
    // Card e48fff86 (E1247/E1252): deleted Report readers, byte-identical never-existed answers (real PostgreSQL; test:list-parity).
    '<rootDir>/src/__tests__/deletedReportReadersLive.test.ts',
    '<rootDir>/src/__tests__/deletedReportRestoreLive.test.ts',
    // Card 00dcd30a: the access inspection reads (self preview, Explorer, SR-3, object access)
    // give the same bytes with and without hidden rows on REST, MCP and the CLI;
    // inside npm run test:authority-preview.
    '<rootDir>/src/__tests__/explorerConcealmentLive.test.ts',
    // Card 55646349: socket frames and ?parentId= paired over real rows; runs in test:list-parity.
    '<rootDir>/src/__tests__/parentIdLeaksLive.test.ts',
    // Card 1aeae416 (V-92): parent integrity on POST/PATCH/DELETE paired over real rows; runs in test:list-parity / test:parent-integrity.
    '<rootDir>/src/__tests__/taskParentIntegrityLive.test.ts',
    // Card 95572530: which ROWS a project-bounded selector reaches is a
    // property of SQL over real rows. It fails - never skips - without a
    // real PostgreSQL, and runs from `npm run test:project-bounded` on the
    // VM gate chain and unconditionally in CI.
    '<rootDir>/src/__tests__/projectBoundedSelectorLive.test.ts',
    // Cards 6e25ae48 / 3f145fa3: the day-one connection acceptance measures
    // what a REFUSED connection leaves in the database and whether an issued
    // credential authenticates. Both are properties of stored rows, so it
    // fails — never skips — without a real PostgreSQL, and runs from
    // `npm run test:day-one-connection` on the VM gate chain and
    // unconditionally in CI against the same `services: postgres` block.
    '<rootDir>/src/__tests__/dayOneConnectionAcceptance.test.ts',
    // Card bc5cd9f0: the password act measures whether a person can actually
    // SIGN IN after an administrator sets their password, and who may perform
    // that act. Both are properties of the login path over stored rows, so it
    // fails - never skips - without a real PostgreSQL, and runs from
    // `npm run test:password-act` on the VM gate chain and unconditionally in
    // CI against the same `services: postgres` block.
    '<rootDir>/src/__tests__/accountPasswordAct.test.ts',
    // Card a3e76724: step-up for an Identity-provider-only Account is a pending
    // row, a proof, a single-winner collection and a burned token - all stored
    // rows. It fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:step-up-sso' and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/stepUpSsoLive.test.ts',
    // CLI step-up (E560) slice CS-1: migration 174's constraints measured on stored rows;
    // fails - never skips - without a real PostgreSQL; 'npm run test:cli-handoffs-schema'.
    '<rootDir>/src/__tests__/cliHandoffsMigrationLive.test.ts',
    // CLI step-up (E560) slice CS-2: the hand-off routes, the act session and the sweeper over
    // real rows; fails - never skips - without a real PostgreSQL; 'npm run test:cli-handoffs'.
    '<rootDir>/src/__tests__/cliHandoffsLive.test.ts',
    // W95 (card 0ea090b2, E988): the step-up grace window and batch approval over real step-up,
    // approval and hand-off rows; fails - never skips - without a real PostgreSQL;
    // 'npm run test:step-up-grace'.
    '<rootDir>/src/__tests__/stepUpGraceLive.test.ts',
    // E1425 (cards aa3f2a58, 86bdd138; design v0.2 S5): credential and warrant.create approved with one
    // sign-in, every decision naming its batch (migration 233). 'npm run test:step-up-batch-credential-warrant'.
    '<rootDir>/src/__tests__/stepUpBatchCredentialWarrantLive.test.ts',
    // Card 8491557e: the touch-burst gate measures POOL behaviour under
    // contention - a tuple lock and a connection ceiling, neither of which a
    // mocked pool has - so it fails, never skips, without a real PostgreSQL,
    // and runs from 'npm run test:touch-burst' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/sessionTouchBurst.test.ts',
    // Card 45e7110a: the mint-target gate reads its expected set back from the
    // POINT ROUTE over real rows, and measures what a refusal discloses. Both
    // are properties of stored rows and a SQL predicate, so it fails - never
    // skips - without a real PostgreSQL, and runs from 'npm run test:mint-target'
    // on the VM gate chain and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/mintTargetAuthorization.test.ts',
    // Cards aad1894b / 91af25a6: who may link a Report to a Task is decided by
    // a SQL predicate over two principals whose identifiers COLLIDE, and only
    // PostgreSQL can resolve that collision - a mocked pool hands back a row
    // already chosen. So it fails, never skips, without a real PostgreSQL, and
    // runs from 'npm run test:report-link' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/reportLinkAuthorization.test.ts',
    // Row 2086774: a bound Agent never reads a Report its parent Account is
    // refused, measured over real rows through the routers and MCP; it fails,
    // never skips, without PostgreSQL and runs from 'npm run test:report-link'.
    '<rootDir>/src/__tests__/agentReportGuardLive.test.ts',
    // Amendment E1006 (card a4ee4a62): a Project reader reads every Report of the
    // Project whatever its label (row 2086790 with it), and migration 206 stores
    // a no-Project Report private; both need migrated PostgreSQL, fail without it
    // and run from 'npm run test:report-link'.
    '<rootDir>/src/__tests__/reportsProjectReadAmendmentLive.test.ts',
    '<rootDir>/src/__tests__/privateReportDefaultsMigrationLive.test.ts',
    '<rootDir>/src/__tests__/taskReportAcceptanceLive.test.ts',
    // Card 50b5e9c4 slice 3: which Reports two principals are COUNTED for one
    // Task is the shared READ predicate over real rows, read back from the
    // point route. Same gate, same script, same CI step.
    '<rootDir>/src/__tests__/taskReportContextLive.test.ts',
    // Card 7f0c84f0: the fail-closed deployment identity is measured by
    // booting the COMPILED server against a REAL migrated PostgreSQL. It
    // fails - never skips - without one or without a current build, and runs
    // from 'npm run test:deployment-identity', which builds first.
    '<rootDir>/src/__tests__/deploymentIdentityBootLive.test.ts',
    '<rootDir>/src/__tests__/kw1KnowledgeBoardAuthorization.test.ts',
    // Card 50e74c1d: the telemetry projection gate measures which rows a
    // caller may READ - a SQL conjunct over stored rows - and whether a
    // replayed batch moves a derived aggregate. Both are properties of a real
    // PostgreSQL, so it fails, never skips, without one, and runs from
    // 'npm run test:telemetry-projection' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/telemetryProjectionAuthorization.test.ts',
    // Card dac2ca71 (RH-TW1b slice 1): the OTLP receivers measured against a
    // REAL PostgreSQL through the production router; fails, never skips, without
    // one. Runs from `npm run test:telemetry-otlp` and in the full CI tier.
    '<rootDir>/src/__tests__/telemetryOtlpReceiverLive.test.ts',
    // Card dac2ca71 (RH-TW1b slice 2): the OTLP/gRPC receivers, the same way,
    // through the production gRPC ingress app; the same script runs both.
    '<rootDir>/src/__tests__/telemetryOtlpGrpcLive.test.ts',
    // Card 35b73092: MCP-derived sessions are telemetry ROWS a Connector's own
    // tool calls leave behind, read back through the production router as each
    // Account, plus a whole-schema diff proving nothing else moved. A mocked
    // pool has no unique key to bound a heartbeat and no schema to diff, so it
    // fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:mcp-derived-sessions' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/mcpDerivedSessionsLive.test.ts',
    // Card 9c177e6a: whether a create lands where its author may reach is
    // decided by the shared SQL predicate over real Project and grant rows,
    // and its expected set is READ BACK from the Project point route. It
    // fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:project-target' on the VM gate chain and unconditionally
    // in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/taskProjectTargetAuthorization.test.ts',
    // Card f9b7febe: whether every Task point route answers absent and
    // unreadable identically is measured by DRIVING every route the
    // production classifier calls a Task point route, over real rows, and the
    // partition between the route ceiling and the point stage is read off the
    // answers rather than predicted. It fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:point-refusal' on the VM gate
    // chain and unconditionally in CI against the same 'services: postgres'
    // block.
    '<rootDir>/src/__tests__/taskPointRefusalShape.test.ts',
    // RH-LENSES-a (card 74e02a05): the carriage seam is a claim about ROWS
    // under LOCKS inside TRANSACTIONS. A mocked pool has no advisory locks,
    // no deadlock detector and no CHECK constraints, so the suite fails -
    // never skips - without a real PostgreSQL, and runs from
    // 'npm run test:carriage' on the VM gate chain and unconditionally in CI
    // against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/directoryCarriageLive.test.ts',
    // Card 590e88cc: the scale-load gate measures how many connections a
    // request takes out of the POOL and what the pool's waiting queue does
    // under concurrent load at estate scale. A mocked pool acquires nothing
    // and has no planner to be wrong, so it fails - never skips - without a
    // real PostgreSQL, and runs from 'npm run test:scale-load' on the VM gate
    // chain and unconditionally in CI against the same 'services: postgres'
    // block.
    '<rootDir>/src/__tests__/scaleReadLoad.test.ts',
    // Row 2086755: a Report search reads each matching body once; the cost is a
    // property of the planner over real Report bodies, so it needs migrated
    // PostgreSQL and runs from 'npm run test:report-search-cost' in ci-full.
    '<rootDir>/src/__tests__/reportSearchCostLive.test.ts',
    // Row 2086773: a Report list, search or count compiles no JIT code; the plan
    // is PostgreSQL's, so it needs migrated PostgreSQL and runs from
    // 'npm run test:report-read-jit' in ci-full.
    '<rootDir>/src/__tests__/reportReadJitLive.test.ts',
    // Cards 9c3a1aa4 / 7d38a6e0: the Task write-field contract measures what
    // POST /tasks actually STORES, compared against what PATCH /tasks/:id
    // stores, and who may read or alter the stored value. The defect it
    // exists for was a column missing from an INSERT, which a mocked pool
    // replays without complaint, so it fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:task-write-fields' on the VM
    // gate chain and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/taskWriteFieldContract.test.ts',
    // Card 4287af8a (RH-LENSES-b): whether `SELECT ... FOR SHARE` on the Group
    // row actually BLOCKS a concurrent PATCH, whether a clause flipped while
    // the act waits on that lock is the value the act decides on, and whether a
    // failed second grant insert takes the project row with it are all
    // properties of a real transaction. A mocked pool has no locks, no
    // transactions and no constraints, so the drill fails - never skips -
    // without a real PostgreSQL, and runs from 'npm run test:lenses-home-group'
    // on the VM gate chain and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/lensesCreationDefaultLive.test.ts',
    // Card f87776ad: which provenance a Skill Version's creator may record is
    // decided by migration 083's insert trigger over the creator's stored
    // Principal row, driven here through the production router with a real
    // login session and a real bearer credential. A mocked pool has neither the
    // trigger nor the row, so the suite fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:skill-provenance' on the VM gate
    // chain and unconditionally in CI against the same 'services: postgres'
    // block.
    '<rootDir>/src/__tests__/skillDraftProvenanceLive.test.ts',
    // Card d67e6990: Skill ownership and owner-scoped drafts are decided by
    // migration 162's column and trigger and by the owner rows two real
    // Accounts write through the production router. A mocked pool has neither,
    // so the suite fails - never skips - without a real PostgreSQL, and runs
    // from 'npm run test:skill-ownership' and unconditionally in CI against the
    // same 'services: postgres' block.
    '<rootDir>/src/__tests__/skillOwnershipLive.test.ts',
    // Card 1118fefa: whether an ordinary task-scoped Agent can BOOTSTRAP is a
    // property of the credential the approval path stores, the bootstrap row
    // the session route writes and the claim, Report and Review rows the work
    // that follows leaves behind - all over the production router and the MCP
    // ingress. A mocked pool has none of them, so the drill fails - never
    // skips - without a real PostgreSQL, and runs from
    // 'npm run test:session-bootstrap' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/sessionBootstrapScopeLive.test.ts',
    // Card 785e1eed P1-B (AZ-A9): whether a grant request files, is decided by
    // root or an administrator session, writes expiring grant rows the live
    // predicate then reads, and is revoked at task-terminal by both terminal
    // writers is a property of stored approval, grant, audit and task rows over
    // the production router. A mocked pool has none of them, so the drill
    // fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:access-requests' on the VM gate chain and unconditionally
    // in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/accessRequestsGrantLive.test.ts',
    // Card 785e1eed P1-B-2 (AZ-A9 clause 13): whether a Connector's credential
    // request files, is decided and narrowed, is collected once by the same
    // credential, yields a key that WORKS, and is revoked at task- and
    // phase-terminal is a property of stored approval, credential, audit and
    // task rows over the production router and the MCP ingress. A mocked pool
    // has none of them, so the drill fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:access-requests' beside the grant
    // drill, in the local gate chain and unconditionally in CI.
    '<rootDir>/src/__tests__/accessRequestsCredentialLive.test.ts',
    // Card 7c77fcf3: whether a body carrying the internal execution keys
    // (executionServiceId, executionDescriptorVersion) can move a Task's
    // assignment, descriptor pin, access vehicle or assignment epoch is a
    // property of stored task, vehicle, grant and epoch rows over the
    // production router and the MCP ingress. A mocked pool has none of them,
    // so the drill fails - never skips - without a real PostgreSQL, and runs
    // from 'npm run test:raw-execution-keys' on the local gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/rawExecutionKeysLive.test.ts',
    // Card c3880767: whether a body carrying a key that names a server-written
    // column of `tasks` can change it, and whether every column of the live
    // table is classified, are properties of stored task rows and of
    // information_schema over the production router and the MCP ingress. A
    // mocked pool has neither, so the drill fails - never skips - without a
    // real PostgreSQL, and runs from npm run test:task-server-written-columns
    // on the local gate chain and unconditionally in CI against the same
    // services: postgres block.
    '<rootDir>/src/__tests__/taskServerWrittenColumnsLive.test.ts',
    // Physical column retirement and canonical evidence require disposable PG.
    '<rootDir>/src/__tests__/taskColumnRetirementLive.test.ts',
    // Card 5854f0d6 (Notifications and Timeline, E394): two Accounts, the
    // in-query arms, keyset windows, EXPLAIN on a seeded feed and the payload
    // emits, over the production router. Real PostgreSQL only: it fails, never
    // skips, without one, and runs from 'npm run test:notifications-timeline'.
    '<rootDir>/src/__tests__/notificationsTimelineLive.test.ts',
    // Owner ruling E467 (the Action Center queue for agents): a person's own
    // Connector and an Agent under it list the items waiting on the person's
    // Account, titles only where the caller can read the object, over the
    // production router, the MCP ingress and the CLI. Real PostgreSQL only: it
    // fails, never skips, without one, and runs from 'npm run test:action-items-owner'.
    '<rootDir>/src/__tests__/actionItemsOwnerLive.test.ts',
    // Card b1e3b16d (the approvals hub view): the grouping, the reference
    // titles, the skill-review adapter, the verification requests waiting on a
    // verifier and the decidable flag are read from approval, grant, group,
    // project, task, skill and native review rows over the production router,
    // and `decidable` is checked against the decide route itself. A
    // mocked pool has none of them, so the drill fails - never skips - without
    // a real PostgreSQL, and runs from 'npm run test:approvals-hub' on the VM
    // gate chain and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/approvalsHubLive.test.ts',
    // Card aa3f2a58 (My requests, slices S1 and S4): the chain read, its concealment and the MCP subtree
    // status on a REAL PostgreSQL; it runs from 'npm run test:my-requests' in the full tier.
    '<rootDir>/src/__tests__/myRequestsChainLive.test.ts',
    // Card 785e1eed P2-B (AZ-A10 clause 6): the date an assigning act sets on
    // the grant rows its assignment writes, the shared row's maximum over its
    // links, the audit before and after, and the unchanged terminal reapers are
    // properties of stored grant, link, audit and task rows over the production
    // router and the MCP ingress. A mocked pool has none of them, so the drill
    // fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:role-grant-expiry' on the VM gate chain and unconditionally
    // in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/roleGrantExpiryLive.test.ts',
    '<rootDir>/src/__tests__/taskExecutionWarrantVisibilityLive.test.ts',
    // P2-D live source/evaluator/router parity; mandatory disposable-PG gate.
    '<rootDir>/src/__tests__/authorityPreviewLive.test.ts',
    // Card c334177b: whether an Agent minted with NO object rule can work its
    // bound Task is a property of the approval, credential and own() rows the
    // real approval path stores and of the claim, Report and Review rows the
    // work leaves behind - over the production router and the MCP ingress. A
    // mocked pool has none of them, so the drill fails - never skips - without
    // a real PostgreSQL, and runs from 'npm run test:bound-agent-claim' on the
    // VM gate chain and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/boundAgentClaimLive.test.ts',
    // Owner ruling E462 S5 (N14): whether a task-bounded implementer Agent can
    // claim and finish a Task assigned to its parent Connector is a property of
    // the stored assignment, Warrant, mint, claim and Report rows over the
    // production router. It runs from the same 'npm run test:bound-agent-claim'
    // and fails - never skips - without a disposable PostgreSQL.
    '<rootDir>/src/__tests__/connectorRunClaimLive.test.ts',
    // Card b13e5ac9: where a new Task lands - the Project's inbox phase with
    // status Ideas when no phase is named - is decided inside the creating
    // transaction over the stored project and phase rows, and is proven over
    // the production router, the MCP ingress and the real CLI program for all
    // four creation surfaces. A mocked pool has none of those rows or
    // constraints, so the drill fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:inbox-defaults' on the VM gate
    // chain and unconditionally in CI against the same 'services: postgres'
    // block.
    '<rootDir>/src/__tests__/projectInboxDefaultLive.test.ts',
    // Card 785e1eed P1-C: whether the Agent mint ceiling equals the live
    // predicate is measured against Agents the production mint writer stores
    // and acts they then take through the production router and the MCP
    // ingress, over real grant, profile, Project and Task rows. A mocked pool
    // has none of them, so the drill fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:mint-ceiling' on the VM gate
    // chain and unconditionally in CI against the same 'services: postgres'
    // block.
    '<rootDir>/src/__tests__/mintCeilingParityLive.test.ts',
    // Card 20f40e40 (AZ-A12 build 1): whether a Group principal is born with
    // its Group, refused as a credential holder, session, member, chain
    // parent, grantee, task role holder or author, guarded on every
    // /principals/:id mutation, left out of the directory, refused deletion
    // while it owns objects, terminated on delete and switched only by a root
    // login session with step-up is a property of stored principal, group,
    // grant, task, report, step-up and audit rows and of migration 146 itself
    // over the production router and the MCP ingress. A mocked pool has none
    // of them, so the drill fails - never skips - without a real PostgreSQL,
    // and runs from 'npm run test:group-principal' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/groupPrincipalLive.test.ts',
    // Card 46cfbd1d (LENSES-c c1-A): whether a Group role row is refused by
    // its holder rules, never edited, live only while its holder is active,
    // a member and not elevated, appointed and removed only by a root login
    // session (or, for a manager row, by a live owner with step-up), counted
    // by GROUP_HAS_STEWARDS, and projected into the catalog and the team-grants
    // read is a property of stored steward, member, grant, step-up and audit
    // rows and of migration 152 itself over the production router. A mocked
    // pool has none of them, so the drill fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:lenses-stewards' on the VM gate
    // chain and unconditionally in CI against the same 'services: postgres'
    // block.
    '<rootDir>/src/__tests__/groupStewardsLive.test.ts',
    // Card ee81ee0f (AZ-A12 build 2): whether the owner arm resolves a Group
    // owner by tier (member: read/use/invoke; live owner or manager: the write
    // subset; never admin, shepherd or verify), reaches a Group-owned
    // Project's Phases and Tasks by clause 7's paths and restriction rules,
    // stays on the Account side of the chain and keeps point/list parity is a
    // property of stored principal, member, role, owner and grant rows read by
    // the production predicate. A mocked pool has none of them, so the drill
    // fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:group-owner-arm' on the VM gate chain and unconditionally
    // in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/groupOwnerArmLive.test.ts',
    // AZ-A12 build 3 (card 311229fd): the Group ownership transfer act. Its
    // standing test, the step-up it spends, the refusal audit written outside
    // a rolled-back transaction and the creation transaction are properties of
    // stored owners, tokens and audit rows read through the production router
    // and the MCP ingress, so it fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:group-ownership-transfer' on the
    // VM gate chain and in the full CI tier.
    '<rootDir>/src/__tests__/groupOwnershipTransferLive.test.ts',
    // Card a9b1e69c (AZ-A12 build 5, clauses 12-13): the hub class order, the
    // owner fields and the feed fan-out are properties of stored owners,
    // grants, steward rows and feed rows read through the production router,
    // so it fails - never skips - without a real PostgreSQL, and runs from
    // 'npm run test:group-owner-hub' and in the full CI tier.
    '<rootDir>/src/__tests__/groupOwnerHubLive.test.ts',
    // Card 1e56dbef (AZ-A12 build 6, clause 12): the Access Explorer read
    // model is compared with the enforcing evaluator over stored principals,
    // credentials, grants, profiles, warrants and owned objects through the
    // production router, so it fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:access-explorer' and in the full
    // CI tier.
    '<rootDir>/src/__tests__/accessExplorerLive.test.ts',
    '<rootDir>/src/__tests__/accessMapLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2AdmissionLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2VisibilityLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2CacheLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2LinksLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2LoopbackLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2PathLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2RequirementsLive.test.ts',
    '<rootDir>/src/__tests__/accessMapV2SimulationLive.test.ts',
    // Card 4e159741 (RH-LENSES-d): the lens contract. Whether a bearer holding
    // root is refused the admin lens while the same Account's login session
    // and dashboard token receive it, and whether every outcome and body of the
    // touched route families and the dashboard family is identical with the
    // lens surface removed (control R-8-v1), are facts about real requests
    // through the production router over stored rows, so it fails - never
    // skips - without a real PostgreSQL, and runs from
    // 'npm run test:lenses-contract' and in the full CI tier.
    '<rootDir>/src/__tests__/lensesContractLive.test.ts',
    // Card b5c83682 (LENSES-c c1-B): the owner-only gates and the manager
    // lens. Whether a live owner-role holder appoints a manager, approves a
    // Group-owned Project's Charter and moves an object out of or into the
    // Group with a step-up - and whether each refusal comes before the token
    // is spent - are properties of stored steward, member, owner, Charter,
    // step-up and audit rows through the production router, so it fails -
    // never skips - without a real PostgreSQL, and runs from
    // 'npm run test:lenses-gates' and in the full CI tier.
    '<rootDir>/src/__tests__/lensesGatesLive.test.ts',
    // LENSES-c c2 (AZ-A8, ratified E483; F2 subtask 2085756): the steward
    // grant arm. Whether a live owner or manager shares an object it holds with
    // its own Group, and whether every refusal comes before the token is spent,
    // are properties of stored grant, steward, step-up and audit rows through
    // the production router, so it fails - never skips - without a real
    // PostgreSQL, and runs from 'npm run test:steward-grants' and in the full
    // CI tier.
    '<rootDir>/src/__tests__/stewardGrantArmLive.test.ts',
    // RB-11 Governor v0 (card b796067e): the knowledge write door. The
    // fail-closed audit table, the route ceiling that names the write scope,
    // the proposal binding and the schema-wide no-content scan are properties
    // of a real PostgreSQL, the production router, the MCP ingress and a real
    // TLS dial to a stub source. A mocked pool has none of them, so the suite
    // fails - never skips - without a database, and runs from
    // 'npm run test:knowledge-write' on the VM gate chain and unconditionally
    // in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/knowledgeWriteDoorLive.test.ts',
    '<rootDir>/src/__tests__/knowledgeDocumentUploadLive.test.ts',
    '<rootDir>/src/__tests__/knowledgeDocumentUploadMcpLive.test.ts',
    '<rootDir>/src/__tests__/knowledgeDocumentAttachmentCensusLive.test.ts',
    // Card 1a38270d (AZ-A13 stage 2): editing a Connector credential, a warrant
    // and a grant in place, and the authority-edit Approval kind, are
    // properties of stored credential, warrant, grant, approval, ledger and
    // audit rows and of migration 148 itself, used with the same token through
    // the production router and the MCP ingress. A mocked pool has none of
    // them, so the drill fails - never skips - without a real PostgreSQL, and
    // runs from 'npm run test:authority-edit' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/authorityEditLive.test.ts',
    '<rootDir>/src/__tests__/authorityEditE754MatrixLive.test.ts',
    // Card 1a38270d follow-ups (owner rulings E148 and E149): the residual a
    // revert keeps and the closing record that names it, and the edit routes
    // refusing to add knowledge-contents:write to an Agent credential, are
    // properties of stored credential, warrant, grant, approval, ledger and
    // audit rows, measured through the production router and the MCP ingress.
    // A mocked pool has none of them, so the suite fails - never skips -
    // without a real PostgreSQL, and runs from 'npm run test:authority-edit'
    // beside the stage 2 suite, and unconditionally in CI.
    '<rootDir>/src/__tests__/authorityEditFollowupsLive.test.ts',
    // Card 40e0e542 (owner ruling E127 (5)): the default search scope. Which
    // categories each source is asked to search, what the coverage record says
    // and what a sealed handle opens are measured through the production router
    // and the MCP ingress over real source, descriptor and grant rows and a real
    // TLS dial to a stub source. A mocked pool has none of them, so the suite
    // fails - never skips - without a database, and runs from
    // 'npm run test:knowledge-default-scope' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/knowledgeDefaultScopeLive.test.ts',
    // Card bc847bd0 (owner ruling E159): whether a path id that is not a full
    // UUID is refused by name before anything reads it is measured by driving
    // every route with a path parameter through the production routers and
    // the MCP ingress over stored rows - the defect was PostgreSQL's own cast
    // failure, which a mocked pool does not have. It fails - never skips -
    // without a real PostgreSQL, and runs from 'npm run test:non-uuid-path-ids'
    // on the VM gate chain and unconditionally in CI against the same
    // 'services: postgres' block.
    '<rootDir>/src/__tests__/nonUuidPathIdLive.test.ts',
    // Card 549cc51f (owner rulings E298, E299, E310): the shared-area writer
    // list. Its gate, its step-up, its audit rows, its expiry sweep and the
    // snapshot element are measured through the production router and the MCP
    // ingress over stored writer, step-up and audit rows. A mocked pool has
    // none of them, so the suite fails - never skips - without a database, and
    // runs from 'npm run test:shared-writers' on the VM gate chain and
    // unconditionally in CI against the same 'services: postgres' block.
    '<rootDir>/src/__tests__/knowledgeSharedWritersLive.test.ts',
    // Card 1fd5de08, line 1 (E428): the Knowledge search console's door with two
    // Accounts over real source, descriptor and grant rows and a stub source;
    // it fails - never skips - without a database, and runs from
    // 'npm run test:knowledge-console' unconditionally in the CI full tier.
    '<rootDir>/src/__tests__/knowledgeConsoleLive.test.ts',
    // F14 Knowledge pages, slice F14-3a (E497): the Sources tab's two core reads
    // (the administrator list and a source's reachability from the core's own
    // audit) over stored source, grant and audit rows and several Accounts; it
    // fails - never skips - without a database, and runs from
    // 'npm run test:knowledge-source-pages' in the CI full tier.
    '<rootDir>/src/__tests__/knowledgeSourcePagesLive.test.ts',
    // ATT-B5 (E1259): deployment digestion settings over PostgreSQL 16 +
    // production routers + StepUpService + ServiceRegistry; runs from
    // 'npm run test:knowledge-digestion' in the CI full tier.
    '<rootDir>/src/__tests__/knowledgeDigestionSettingsLive.test.ts',
    // Owner ruling E612 (slice KA-1): the administrator bearer over stored chains and credentials; it runs from
    // `npm run test:knowledge-source-pages` in the full tier.
    '<rootDir>/src/__tests__/knowledgeAdministratorBearerLive.test.ts',
    // F14 Knowledge pages, slice F14-3b (E497, choice C4): the Access tab read
    // over stored ownership, Group steward, grant, consent and writer rows and
    // several Accounts; it fails - never skips - without a database, and runs
    // from 'npm run test:knowledge-source-access' in the CI full tier.
    '<rootDir>/src/__tests__/knowledgeSourceAccessLive.test.ts',
    // Owner ruling E622 (K-C8 option A): "Sources I can use" over stored grant,
    // profile, compartment and audit rows; it fails - never skips - without a
    // database, and runs from 'npm run test:knowledge-source-access' in the CI
    // full tier.
    '<rootDir>/src/__tests__/knowledgeSourcesUsableLive.test.ts',
    // F14 Knowledge pages, slice F14-3c (E497 sections 3.1 and 3.4): the status
    // panel's recorded figures over stored audit rows of several Accounts and
    // Connectors; it fails - never skips - without a database, and runs from
    // 'npm run test:knowledge-statistics' in the CI full tier.
    '<rootDir>/src/__tests__/knowledgeStatisticsLive.test.ts',
    // Card 502fb19e (the universal change request, E325, migration 158): the
    // change kind is filed, decided and applied on stored approval, grant,
    // compartment, writer-list and audit rows, and the lifecycle exporter's
    // carry-over and read-back are measured on the core tables. It fails -
    // never skips - without a disposable PostgreSQL, and runs from
    // 'npm run test:change-requests' in the full tier.
    '<rootDir>/src/__tests__/changeRequestsLive.test.ts',
    // Card 9ce0b0b0 (train T2 of the universal change request, E325): the
    // identity targets - a role through the lifted role-change seam, a new
    // Account, an Account's status on both doors with its cascade, another
    // principal's credential revoked, and the four warrant acts - filed,
    // decided and applied on stored principal, session, credential, warrant
    // and audit rows. It fails - never skips - without a disposable
    // PostgreSQL, and runs from 'npm run test:change-request-targets' in the
    // full tier.
    '<rootDir>/src/__tests__/changeRequestTargetsLive.test.ts',
    // Card 9ce0b0b0 (train T2 slice S5 of the universal change request, E325):
    // the object targets - a Project's owner, a Task's and a Report's account
    // owner, the default Verifiers through the lifted seam, a Charter revision,
    // a Phase goal, a Task's roles, restricted access and a Report's opening
    // visibility - filed, decided and applied on stored rows with the decider
    // as the acting principal. It fails - never skips - without a disposable
    // PostgreSQL, and runs beside the identity section from
    // 'npm run test:change-request-targets' in the full tier.
    '<rootDir>/src/__tests__/changeRequestObjectTargetsLive.test.ts',
    // Card 9ce0b0b0 (train T2 slice S6): how a change request ends and who is
    // told - the date revert sweep, the deletion of expired approval-made grant
    // rows, the task-bound class at a terminal and the approval.decided notice -
    // on stored rows. It fails - never skips - without a disposable PostgreSQL,
    // and runs beside the S4 and S5 sections from
    // 'npm run test:change-request-targets' in the full tier.
    '<rootDir>/src/__tests__/changeRequestLifetimesLive.test.ts',
    // Card a09cc8e7 (E325 T3 S7): the Group-plane targets need migrated PostgreSQL; test:change-request-targets runs it by name.
    '<rootDir>/src/__tests__/changeRequestGroupTargetsLive.test.ts',
    '<rootDir>/src/__tests__/changeRequestPluginTargetLive.test.ts',
    // Card ab8f78e9 (owner ruling E91): the per-session MCP action log through
    // the production MCP server and router - one row per admitted call, the
    // closed error code, no argument stored, the retention sweep, and who may
    // read it. It fails - never skips - without a disposable PostgreSQL, and
    // runs from 'npm run test:mcp-action-log' in the full tier.
    '<rootDir>/src/__tests__/mcpActionLogLive.test.ts',
    // Card e220be94 (owner ruling E353): the plugin bridge's board metrics
    // (queue and throughput for the caller's own Account) are counted over
    // stored task and stream rows through the production router with real
    // session and bearer authentication. It fails - never skips - without a
    // disposable PostgreSQL, and runs from 'npm run test:board-metrics' in
    // the full tier.
    '<rootDir>/src/__tests__/boardMetricsLive.test.ts',
    // Card 6f981219 (K-B, K-C): the bridge's holds and agents members, measured on stored hold and telemetry
    // rows on a disposable PostgreSQL; runs from 'npm run test:board-metrics' in ci-full.
    '<rootDir>/src/__tests__/pluginBridgeHoldsLive.test.ts',
    // Card 76369965: relayhall_lease_claim through the production MCP route
    // and router - claim, exact retry, renew and release for the admitted
    // Connectors, and each route refusal by name. It fails - never skips -
    // without a disposable PostgreSQL, and runs from
    // 'npm run test:mcp-lease-claim' in the full tier.
    '<rootDir>/src/__tests__/mcpLeaseClaimLive.test.ts',
    // Card 2bc7b303 (owner ruling E374): the Subtask structure verbs
    // (relayhall_subtask_create, _reorder, _update_text) through the
    // production MCP route and router - stable ids, positions, permutation
    // refusals, retry receipts and authorization parity with
    // relayhall_subtask_set. It fails - never skips - without a disposable
    // PostgreSQL, and runs from 'npm run test:subtask-structure' in the full
    // tier.
    '<rootDir>/src/__tests__/subtaskStructureLive.test.ts',
    // Card c3853d59 (owner ruling E832): the atomic Phase reorder through the
    // production router, the MCP route and the CLI as a process - parity of
    // every refusal across the three planes, revisions, feed and audit, the
    // retry receipt and atomicity under concurrent writes. It fails - never
    // skips - without a disposable PostgreSQL, and runs from
    // 'npm run test:phase-reorder' in the full tier.
    '<rootDir>/src/__tests__/phaseReorderLive.test.ts',
    // Card 2bc7b303 subtask 2085113 (E960 item 3): the keyed bulk archive
    // retry and its read-back through the production router, the MCP route
    // and the CLI as a process, plus migration 203 pinned by name. It fails -
    // never skips - without a disposable PostgreSQL, and runs from
    // 'npm run test:bulk-archive-retry' in the full tier.
    '<rootDir>/src/__tests__/taskBulkArchiveRetryLive.test.ts',
    // E1546 M2 (242_task_batch_idempotency.sql): keyed PATCH /tasks/batch
    // retry, partial resumption, carried readBack, and migration 242 CHECK
    // constraints against a real PG16. Runs via 'npm run test:tasks-batch-retry'.
    '<rootDir>/src/__tests__/tasksBatchRetryLive.test.ts',
    // Card 742fae98: the Map's Reports display mode - per-task Report counts
    // from GET /tasks/graph as two Accounts read them, anchored on each
    // Account's Report point reads, and the Collapsed | Expanded preference
    // stored per principal (migration 165). It fails - never skips - without
    // a disposable PostgreSQL, and runs from 'npm run test:map-reports' in the
    // full tier.
    '<rootDir>/src/__tests__/mapReportsLive.test.ts',
    // Card 3b7a58e7 (F2 · MAIN S0): live standard refusal across REST/MCP/CLI
    // and attributed audit_events rows require a disposable PostgreSQL.
    '<rootDir>/src/__tests__/s0RefusalAndAuditLive.test.ts',
    // Card 338ba77d (F2 MAIN S2): live scopesInForce resolver, narrowed_scopes, and reader drills require a disposable PostgreSQL.
    '<rootDir>/src/__tests__/s2MainResolverLive.test.ts',
    // Card 9dc211b3 (F2 MAIN S3): live narrowing, revert, rotation, E703, E705, and E697/E717 seed drills require a disposable PostgreSQL.
    '<rootDir>/src/__tests__/s3MainNarrowingLive.test.ts',
    // Card 1fa08157 (F2 MAIN S4): live mainAccountRole, worker webhook/mint, appointment, and archive drills require a disposable PostgreSQL.
    '<rootDir>/src/__tests__/s4MainRoleLive.test.ts',
    '<rootDir>/src/__tests__/s6MainDisclosureLive.test.ts',
    // Card 1f091ec8 (F2 MAIN S5): live OAuth Main transition drills (d10-d11, m15-m18) require a disposable PostgreSQL.
    '<rootDir>/src/__tests__/s5OAuthMainTransitionLive.test.ts',
    // RF-4 slice B (card 93b9683b): every appointment door seeds the Main keys, live on a disposable PostgreSQL.
    '<rootDir>/src/__tests__/mainKeySeedingLive.test.ts',
    // Review brief 3.3: the Verifier's Report read and supersession links are SQL measured on a disposable PostgreSQL.
    '<rootDir>/src/__tests__/reviewerSupersessionLive.test.ts',
    // Card f3322b25 (E767): the Task Report link door and migration 191 are measured on a disposable PostgreSQL.
    '<rootDir>/src/__tests__/taskReportLinkLive.test.ts',
    '<rootDir>/src/__tests__/taskReportLinkMigrationLive.test.ts',
    // Card fce79f19 (E950): unified sharing and delegated object role grants + Knowledge export parity require migrated PG16; ci-full runs them via npm run test:object-role-sharing.
    '<rootDir>/src/__tests__/objectRoleSharingLive.test.ts',
    '<rootDir>/src/__tests__/knowledgeObjectRoleParityLive.test.ts',
    // PAK M K2: Project-derived knowledge source coverage requires migrated PG16.
    '<rootDir>/src/__tests__/knowledgeProjectSourceCoverageLive.test.ts',
    // Card cccec258 (Wave 10 F8, E743/E944): live gateway perimeter, 2-link intersection, and 4-surface attribution.
    '<rootDir>/src/__tests__/gatewayBorderLive.test.ts',
    '<rootDir>/src/__tests__/gatewayAttributionLive.test.ts',
    // F9 Tool Registry Slice 1 (E1053): live PG16 contract suite.
    '<rootDir>/src/__tests__/f9ToolRegistryLive.test.ts',
    // E1083 Bulk Change Requests Slice 1 live PG16 suite; runs via npm run test:bulk-change-requests.
    '<rootDir>/src/__tests__/bulkChangeRequestsLive.test.ts',
    // Decision Wake v1.1 Slice 1 (E1085): requires migrated PostgreSQL 16; ci-full runs it via npm run test:connector-notifications.
    '<rootDir>/src/__tests__/decisionWakeLive.test.ts',
    '<rootDir>/src/__tests__/telemetryRollupsLive.test.ts',
    // Card 38dc2510 (V-50): breakdowns from the rollups; live PG16, ci-full runs it via npm run test:telemetry-projection.
    '<rootDir>/src/__tests__/telemetryBreakdownRollupsLive.test.ts',
    // Card bfdb4229 (E1202 S1): interactive stats series & retention freeze; live PG16, ci-full runs it via npm run test:telemetry-projection.
    '<rootDir>/src/__tests__/telemetryStatsSeriesLive.test.ts',
    // Q3b (1fa0fd4b & 4b5f4bcb): historical backfill live PG16 proof; runs via npm run test:telemetry-projection.
    '<rootDir>/src/__tests__/telemetryBackfillLive.test.ts',
    // Stats & Analytics v2 S1/S2 (card 529a9c61): the stats audience, 623632b0 kept for sessions and presence,
    // concealment, filters and the series cache key on the real routes; live PG16, ci-full runs it via
    // npm run test:telemetry-projection.
    '<rootDir>/src/__tests__/statsAudienceLive.test.ts',
    // Stats v2 S3 (card 529a9c61): migration 231, the work-metric freeze and backfill need migrated PostgreSQL; ci-full runs it in test:telemetry-projection.
    '<rootDir>/src/__tests__/workMetricRollupsLive.test.ts',
    // Stats v2 S4 (card 529a9c61): GET /stats/work and /stats/compare live PG16 suite; ci-full runs it in test:telemetry-projection.
    '<rootDir>/src/__tests__/workStatsLive.test.ts',
    // Card de79d9cd: model usage, inference duration & historical cost live PG16 suite; ci-full runs it in test:telemetry-projection.
    '<rootDir>/src/__tests__/modelPricingLive.test.ts',
    // Sessions "My agents" (card 89796bca): whose mine|all on the real routes, MCP and the CLI; live PG16,
    // ci-full runs it via npm run test:telemetry-projection.
    '<rootDir>/src/__tests__/telemetrySessionsWhoseLive.test.ts',
    // Tools Page & Area-Audience Amendment v1.6 (E1127-E1134): live PG16 suite.
    '<rootDir>/src/__tests__/toolsPageV16Live.test.ts',
    '<rootDir>/src/__tests__/taskRoleModelV14Live.test.ts',
    // TRM Shepherd execution delta v2 (E1190/E1194): the Shepherd run live suite needs migrated PG16; ci-full runs it via npm run test:shepherd-run.
    '<rootDir>/src/__tests__/shepherdRunLive.test.ts',
    // SD-A1 (2cef5587): live PG16 shepherded-Task acknowledge contract; ci-full runs it via npm run test:shepherd-acknowledge.
    '<rootDir>/src/__tests__/shepherdAcknowledgeLive.test.ts',
    // Card 2686b928 (E1190 S2): per-Task role profiles REST/MCP/CLI parity, live PG16; npm run test:task-role-profiles-planes.
    '<rootDir>/src/__tests__/taskRoleProfilesPlanesLive.test.ts',
    // Card be301477 (E1190 S3): the Verifier role profile Connector rule, live PG16; npm run test:verifier-profile-connector.
    '<rootDir>/src/__tests__/verifierProfileConnectorLive.test.ts',
    // Card 754c6f9f (E1190 S5): a role-bound Agent edits only its own role's profile, live PG16; npm run test:task-role-profile-cross-role.
    '<rootDir>/src/__tests__/taskRoleProfileCrossRoleLive.test.ts',
    // Card 0e8d333e (V-62): a role scope is not a write scope, REST/MCP/CLI, live PG16; npm run test:role-scope-route-act.
    '<rootDir>/src/__tests__/roleScopeRouteActLive.test.ts',
    '<rootDir>/src/__tests__/f8HardeningLive.test.ts',
    // Item 25: live PG16 statement_timeout & telemetryReadPool isolation proof; runs via npm run test:telemetry-projection.
    '<rootDir>/src/__tests__/perfIsolationLive.test.ts',
    // SETGOV 6cd12685 / E1158: executed seeded projection requires real PostgreSQL 16; ci-full runs it via npm run test:setgov-seed-projection.
    '<rootDir>/src/__tests__/setgovSeedProjectionLive.test.ts',
    // Card 01703f1f: review-lifecycle defects live PG16 proof; ci-full runs it via npm run test:review-lifecycle-defects.
    '<rootDir>/src/__tests__/reviewLifecycleDefectsLive.test.ts',
    // Archived-Project cascade hiding & lossless restore live PG16 suite; runs via npm run test:archived-project-cascade.
    '<rootDir>/src/__tests__/archivedProjectCascadeLive.test.ts',
    '<rootDir>/src/__tests__/taskReadListCteParityLive.test.ts',
    '<rootDir>/src/__tests__/connectorPairingLive.test.ts',
    // SD-C1 (card 048b4cca): Connector selectability schema, backfill & census live PG16 suite; npm run test:connector-selectability-migration.
    '<rootDir>/src/__tests__/connectorSelectabilityMigrationLive.test.ts',
    // CC-1 (card 430db0a2): Content-change channel consent record, fingerprints, concealment & erasure live PG16 suite; npm run test:content-consent.
    '<rootDir>/src/__tests__/contentConsentRecordLive.test.ts',
    // CC-2 (card 82ac79c4): Explicit consent acts, Q12c, unconfirmed starts & Q5c edit hooks live PG16 suite; npm run test:content-consent-acts.
    '<rootDir>/src/__tests__/contentConsentActsLive.test.ts',
    // CC-3 (card a4226e05): Run-start holds, claim fingerprints, Brief gate & wakes live PG16 suite; npm run test:content-consent-holds.
    '<rootDir>/src/__tests__/contentConsentHoldsLive.test.ts',
    // CC-4 (card 15ca2b1d): Text locked while claimed live PG16 suite; npm run test:content-consent-locked.
    '<rootDir>/src/__tests__/contentConsentLockedLive.test.ts',
    // CC-5 (card eca91d4c): Notes, Verifier feedback, contentHold visibility & non-disclosing warnings live PG16 suite; npm run test:content-consent-feedback.
    '<rootDir>/src/__tests__/contentConsentFeedbackAndVisibilityLive.test.ts',
    // SD-C2 (card 5069f32e): Connector selectability naming enforcement, concealment, re-check, on_approval & switch-off parity; npm run test:connector-selectability-enforce.
    '<rootDir>/src/__tests__/connectorSelectabilityEnforceLive.test.ts',
    // SD-C2b (card 664044f6): Connector naming clearing, reopen rule & census live PG16 suite; npm run test:connector-selectability-clearing.
    '<rootDir>/src/__tests__/connectorSelectabilityClearingLive.test.ts',
    // SD-C3 (card 178f9aa3): Connector selectability enforcement switch, preflight & switch-on re-validation live PG16 suite; npm run test:connector-selectability-switch.
    '<rootDir>/src/__tests__/connectorSelectabilitySwitchLive.test.ts',
    // Execution Options v3.8 X1: general rule, convention, one place, effective values, keep-or-clear, N4, E1348, Agent-in-role, Shepherd Amendment 3 §2; npm run test:execution-options-x1.
    '<rootDir>/src/__tests__/executionOptionsX1Live.test.ts',
    // Execution Options v3.8 X6: Blueprint v1.2, unitInputs, capture keys-only/omitted, preview/setup changed-descriptor misfits, E1402; npm run test:blueprint-x6.
    '<rootDir>/src/__tests__/blueprintUnitInputsX6Live.test.ts',
    // Execution Options v3.8 X2 (E1370): descriptor publish warnings & MCP descriptor read concealment live PG16 suite; npm run test:mcp-descriptor-read.
    '<rootDir>/src/__tests__/mcpDescriptorReadLive.test.ts',
    // Card e8abb985 OL-1: option history, descriptor diff, publish impact and audit row live PG16 suite; npm run test:option-history.
    '<rootDir>/src/__tests__/descriptorOptionHistoryLive.test.ts',
    // Card e8abb985 OL-2: drift gate on live PostgreSQL (npm run test:option-lifecycle).
    '<rootDir>/src/__tests__/optionLifecycleLive.test.ts',
    // Card e8abb985 OL-3: the Affected assignments queue and the adjust kind on live PostgreSQL (npm run test:option-queue).
    '<rootDir>/src/__tests__/connectorDriftQueueLive.test.ts',
    // Card e8abb985 OL-4: the bulk remap (dry run, hash, apply, idempotency, C3) on live PostgreSQL (npm run test:option-remap).
    '<rootDir>/src/__tests__/connectorDriftRemapLive.test.ts',
    // RB2 (v3.8 §8.3 & §18 row 17): pre-run Auto permission resolution & V-127 B4 concealment live PG16 suite; npm run test:role-permission-auto.
    '<rootDir>/src/__tests__/rolePermissionLive.test.ts',
    // X3 (v3.8 §2, §2.1, §10 row 24, Q10a): automation mark, agent-only limits & executionChoicesEnforced switch live PG16 suite; npm run test:execution-choices-x3.
    '<rootDir>/src/__tests__/executionChoicesAndAutomationMarkLive.test.ts',
    // Execution Options v3.8 X4 (§3.6, §4.4, §6.2-§6.4): unit roles, unitInputs, keep-or-clear & Shepherd delta naming live PG16 suite; npm run test:execution-units-x4.
    '<rootDir>/src/__tests__/executionUnitsAndInputsLive.test.ts',
    // Execution Options v3.8 X5: task.execution_settings change requests (§7, §18 rows 14-15, 20; E1286, E1293, E1368, E1369); npm run test:execution-options-x5.
    '<rootDir>/src/__tests__/executionOptionsX5Live.test.ts',
    // RB3 (v3.8 §8.3, §8.2, §18 rows 16-17): per-role Warrant selection, mint honoring & Who-change reset live PG16 suite; npm run test:role-permission-warrant.
    '<rootDir>/src/__tests__/rolePermissionWarrantLive.test.ts',
    // E1549 Slice 2 (ce190068): Knowledge board overview stats & All sources parity live PG16 suite; npm run test:knowledge-board-overview.
    '<rootDir>/src/__tests__/knowledgeBoardOverviewLive.test.ts',
    // Task 1f225c9f: Review controls, Stuck explanation, atomic rework charge & bounded extension live PG16 suite; npm run test:review-controls.
    '<rootDir>/src/__tests__/reviewControls1f225c9fLive.test.ts',
    // Card 68396ce9: Action queue reconciliation & isolated per-project staged rollout preview live PG16 suite; npm run test:action-reconciliation.
    '<rootDir>/src/__tests__/actionQueueReconciliationLive.test.ts',
    // Task 89b72105 / RELAYHAL-83: Verify-dispatch live PG16 regression suite (npm run test:verify-dispatch).
    '<rootDir>/src/__tests__/verifyDispatch89b72105Live.test.ts',
    // Card 125fbef7 (F6 Alerts): Credential expiry & stale connector telemetry alerts live PG16 suite (npm run test:connector-alerts).
    '<rootDir>/src/__tests__/connectorAlerts125fbef7Live.test.ts',
    // TaskShepherdRecoveryService live task_references schema regression suite (npm run test:shepherd-refs).
    '<rootDir>/src/__tests__/shepherdRecoveryTaskRefLive.test.ts',
    // Card 2bc7b303 / 2085883 (E560 §14 CS-5): auth & step-up baselines + negative controls live PG16 suite (npm run test:cs5-drill).
    '<rootDir>/src/__tests__/cs5NegativeControlsLive.test.ts',
    // Task 6b8cd289 (Auto-Warrants): automatic narrow task role warrants live PG16 suite (npm run test:auto-role-warrants).
    '<rootDir>/src/__tests__/autoTaskRoleWarrantsLive.test.ts',
    // Wave 8 Track 8A (572888df): unified 3-role tiles, Default Worker & searchable Warrants live PG16 suite.
    '<rootDir>/src/__tests__/wave8UnifiedRolesLive.test.ts',
    // Beta.277 hotfix: live PG16 verification for connectorDeviceBindingService.listInventory (JSONB scopes/transport).
    '<rootDir>/src/__tests__/connectorDeviceInventoryLive.test.ts',
    // Track 10B: live PG16 verification for Task Report link recompute & AssignmentAccessError mapping.
    '<rootDir>/src/__tests__/reportLinkRoleRecomputeLive.test.ts',
    // RH-20: live PG16 schema & subquery verification for BoardPublicationEligibility and BoardPublicationService.
    '<rootDir>/src/__tests__/boardPublicationEligibilityLive.test.ts',
    // RB-12: live PG16 verification for relayhall-project Board publication eligibility & Charter/Phase triggers.
    '<rootDir>/src/__tests__/boardPublicationProjectsLive.test.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // No module mapping for the MCP SDK: `@modelcontextprotocol/server` (v2,
  // card bec87735) publishes real `require` exports (`dist/index.cjs`), so
  // jest's resolver and the runtime `require()` reach the same CJS build
  // without help. The v1-era mapping onto `sdk/dist/cjs/*` was dead once the
  // v1 package left the tree, and is gone (owner decision D7).
};
