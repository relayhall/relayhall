import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const FILE = '089_legacy_resource_ledger_v2.sql';
const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, FILE), 'utf8');
const code = sql
  .split('\n')
  .map((line) => {
    const commentStart = line.indexOf('--');
    return commentStart === -1 ? line : line.slice(0, commentStart);
  })
  .join('\n');

describe('089 forward-ledger position and immutable history', () => {
  it('claims exactly the next slot after 088 and remains executable', () => {
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    expect(files.filter((f) => f.startsWith('089_'))).toEqual([FILE]);
    expect(files.some((f) => f.startsWith('088_'))).toBe(true);
    expect(files.filter((f) => Number(f.slice(0, 3)) > 89)).toEqual([
      '090_lifecycle_policy_decisions.sql',
      '091_feed_events.sql',
      '092_telemetry_frames.sql',
      '093_notification_endpoints.sql',
      '094_groups.sql',
      '095_access_profiles.sql',
      '096_delegation_substrate.sql',
      '097_registry_unification.sql',
      '098_warrants_approvals.sql',
      '099_assignment_access_vehicles.sql',
      '100_warrant_ceiling_unification.sql',
      '101_webhook_subscriptions.sql',
      '102_mcp_bootstrap_records.sql',
      '103_oauth_authorization_server.sql',
      '104_sso_relying_party.sql',
      '105_sso_login_group_whitelist.sql',
      '106_scim_directory_provisioning.sql',
      // RH-P5.SSO.W4 candidate B — the lifecycle rung and the push heartbeat
      // (AZ-A4 clauses 2 and 4; owner ruling 6bdcc16c; wave brief 4bbfe967 §2.4-§2.7).
      '107_scim_lifecycle_heartbeat.sql',
      // RH-P5.SSO.W4 candidate C — SS-22 lifted: directory mode enableable where its SCIM client is named.
      '108_sso_directory_mode_enableable.sql',
      '109_access_surfaces.sql',
      // Card fb06c930 — the retry contract. 109 landed with the
      // settings-governance lane while this candidate was in review,
      // so the ledger is contiguous again; `RESERVED` remains the
      // authority on any gap a still-unintegrated lane leaves.
      '110_operation_idempotency_records.sql',
      '111_telemetry_envelope_foundation.sql',
      '112_telemetry_receiver_limits.sql',
      '113_telemetry_side_channel_governance.sql',
      // RH-KW1 candidate A — 114, reserved to rh-0b4b779b-kw1.
      '114_knowledge_source_plane.sql',
      // RH-KW1 candidate B — the §5.2 jti seen-set. 116 stays reserved.
      '115_knowledge_assertion_jti.sql',
      '116_knowledge_board_source_and_audit.sql',
      // RH-AZ.PROJ-a (card b363a38c) - reserved slot 117 under owner ruling
      // PARALLEL-WRITERS 0464ad54 §2; RESERVED is the authority on the gap.
      '117_task_restricted_access.sql',
      '121_blueprint_registry.sql',
      '122_blueprint_provenance.sql',
      // RH-FEAT-A (card 7d38a6e0) - reserved slot 124; the gap below it is
      // other lanes' reservations, and src/migrations/RESERVED is its authority.
      '124_task_due_date.sql',
      // RH-AZ.PROJ-b (card 95572530) - reserved slot 125, the fourth
      // selector form. 118-124 are other lanes' reservations.
      '125_project_bounded_selector_form.sql',
      // RH-LENSES-a (card 74e02a05): directory group references and their
      // carriage. 127, because four lanes claimed 126 independently -- see backend/src/migrations/RESERVED
      // -- 124 and 125 belong to other lanes.
      '127_directory_group_references.sql',
      '128_lenses_featured_home_group_grant_origin.sql',
      // SCALE-5K (card 590e88cc) - reserved slot 126, the two
      // child-lookup indexes the init.sql baseline lost.
      '129_task_child_lookup_indexes.sql',
      '130_personality_versions.sql',
        '131_pristine_install_identity_cleanup.sql',
        // P02: Account-scoped quota snapshots and observed service metrics.
        '132_usage_quota_snapshots.sql',
        // Planning MCP: credential-scoped Phase creation retry.
        '133_operation_idempotency_phase_create.sql',
        '134_flat_task_review_attempts.sql',
        '135_native_verification_requests.sql',
        '136_native_execution_correlation.sql',
        '137_native_generation_coordination.sql',
        '138_task_report_workflow.sql',
      '139_account_resource_control.sql',
      // Card a3e76724 - step-up through the Identity provider (reserved 140).
      '140_sso_step_up_binding.sql',
      // Card b13e5ac9 - the per-Project inbox phase (reserved 141).
      '141_project_inbox_phase.sql',
      // Card 785e1eed P1-B - reserved slot 142: AZ-A9 grant requests (the approvals kind).
      '142_access_requests_grant_kind.sql',
      // Card 785e1eed P2-B - reserved slot 143: AZ-A10 clause 6, the assignment grant rows' expiry.
      '143_assignment_grant_expiry.sql',
      // Card b1e3b16d (hub lane L2) - reserved slot 144: per-Account notification read state.
      '144_notification_read_state.sql',
      // Card 785e1eed P1-B-2 - reserved slot 145: AZ-A9 credential requests (clause 13).
      '145_access_requests_credential_kind.sql',
      // Card 20f40e40 (AZ-A12 build 1) - reserved slot 146: the Group principal kind.
      '146_group_principal_kind.sql',
      // Card b796067e (RB-11 Governor v0 core door) - reserved slot 147: the knowledge write door.
      '147_knowledge_write_door.sql',
      // Card 1a38270d (AZ-A13 stage 2) - reserved slot 148: edit in place, the authority-edit kind.
      '148_authority_edit_in_place.sql',
      '149_az_a10_role_grants.sql',
      // Card c84ac03b - reserved slot 150: product metric completion events.
      '150_product_metric_completion_events.sql',
      // Card 68f9dffe (E108 3b) - reserved slot 151: the six writer-less Task columns retire.
      '151_retire_writerless_task_columns.sql',
      // Card 46cfbd1d (LENSES-c c1-A) - reserved slot 152 (149-151 are reserved to
      // lanes not yet on this line): group_stewards, the Group roles relation.
      '152_lenses_c_group_stewards.sql',
      // Card 7a99d63e (step-up re-authentication) - reserved slot 153: the Identity provider's step_up_policy.
      // 149-152 are other lanes' reservations; RESERVED is the authority on the gap.
      '153_identity_provider_step_up_policy.sql',
      // Card 41e24358 (default Verifier) - reserved slot 155 (154 is another lane's): the
      // Project and Phase default Verifier and tasks.verifier_source.
      '155_default_verifier.sql',
      // Card 311229fd (AZ-A12 build 3) - reserved slot 156: the Group-owned create's own retry operation.
      // 154 is a held slot (RESERVED is the authority on the gap); 155 is the default Verifier.
      '156_project_group_owned_create_retry.sql',
      // Card 549cc51f (shared-area writer list) - reserved slot 157: knowledge_shared_writers.
      // 154 is a held slot (RESERVED is the authority on the gap); 155 and 156 precede it.
      '157_knowledge_shared_writers.sql',
      // Card 502fb19e (the universal change request, E325) - reserved slot 158: kind change,
      // approval_change_objects and the core tables the lifecycle exporter reads.
      '158_universal_change_requests.sql',
      // Card 502fb19e (the universal change request, slice S2) - reserved slot 159: the session
      // door's and the preview's route families join settings.access-manager.
      '159_change_request_session_door.sql',
      // Card ab8f78e9 (the MCP action log, E91) - reserved slot 161 (160 is held for a
      // parallel lane; RESERVED is the authority on the gap): mcp_action_log.
      '161_mcp_action_log.sql',
      '162_skill_owner.sql',
      // Card dac2ca71 (RH-TW1b slice 1) - reserved slot 163 (162 is held for the parallel
      // lane d67e6990; RESERVED is the authority on the gap): the OTLP receiver-limit surfaces.
      '163_telemetry_otlp_rate_surfaces.sql',
      // Card 2bc7b303 (the MCP Subtask structure verbs, E374) - reserved slot 164 (162 and
      // 163 are held for parallel lanes; RESERVED is the authority on the gap): the
      // retry contract's closed operation set gains task.subtask.create/reorder/text.
      '164_subtask_structure_retry.sql',
      // Card 742fae98 (the Map's Reports display mode) - reserved slot 165: the
      // per-principal Collapsed | Expanded choice on principal_preferences.
      '165_principal_map_reports_mode.sql',
      // Card bedf50cc (plugin availability and settings, E380) - reserved slot 166:
      // plugin_policies, plugin_settings, plugin_account_choices and the retry
      // contract's five plugin operations.
      '166_plugin_availability_settings.sql',
      // Card 5854f0d6 (Notifications and Timeline, E394) - reserved slot 167:
      // the four Timeline indexes.
      '167_notifications_timeline_indexes.sql',
      // Card 08792425 (member N6, knowledge source registration) - reserved slot 168:
      // knowledge_source_registrations.
      '168_knowledge_source_registrations.sql',
      // Owner ruling E455 (the Action Center, card 5854f0d6): per-caller seen marks
      // on action items.
      '169_notification_action_seen.sql',
      // Owner ruling E462 S4b: the per-Task verification mode `none`.
      '170_task_verification_none.sql',
      // Owner ruling E492 (Budgets, slice H1): the core hold switch per connector.
      '171_connector_holds.sql',
      // Owner ruling E492 (Budgets, slice H2): the hold Connector enrolment and the quota history.
      '173_connector_hold_enrolments.sql',
      // CLI step-up (E560) slice CS-1, reserved slot 174 (171-173 held for parallel lanes).
      '174_cli_handoffs.sql',
      // D1-d (E500): the per-Service pinned trust dial, the next slot after 174.
      '175_knowledge_endpoint_trust.sql',
      // KA-2 (E612): two knowledge-source change targets widen 158's vocabulary, the next slot after 175.
      '176_knowledge_source_change_targets.sql',
      // KA-4 part C (E629, E635): the fulfilled state of a request for a new source, the next slot after 176.
      '177_knowledge_source_request_notice.sql',
      // RM-1 (E538): the knowledge repository records, forge declarations and three change targets, the next slot after 177.
      '178_knowledge_repositories.sql',
      // KA-3 (E612): the configuration target widens 178's vocabulary, the next slot after 178.
      '179_knowledge_source_configuration_target.sql',
      // F2-MAIN S1 (card f631af29): six tranche-1 targets widen 179's vocabulary, the next slot after 179.
      '180_main_s1_tranche1_targets.sql',
      // Card 338ba77d (F2 · MAIN S2, E721) - reserved slot 181 (180 is held for S1; RESERVED is the authority on the gap): narrowed_scopes on principal_credentials.
      '181_principal_credentials_narrowed_scopes.sql',
      // F2-MAIN T2a (card 07f81357): five task/phase/report targets widen 180's vocabulary (181 reserved for S2).
      '182_main_t2a_task_targets.sql',
      // F2-MAIN T2b (card 2994beef): two registry targets widen 182's vocabulary.
      '183_main_t2b_registry_targets.sql',
      // F2-MAIN T3a (card 1fd0327e): five identity/connector targets widen 183's vocabulary.
      '184_main_t3a_identity_targets.sql',
      // F2-MAIN T3b (card 38f33673): six config targets widen 184's vocabulary.
      '185_main_t3b_config_targets.sql',
      // F2-MAIN T3c (card 58966fa8): four rest targets widen 185's vocabulary.
      '186_main_t3c_rest_targets.sql',
      // F2-MAIN T3d (card 4c2defde): four E716 targets widen 186's vocabulary.
      '187_main_t3d_e716_targets.sql',
      // Card 1f091ec8 (F2 · MAIN S5, E721) - reserved slot 188 (182-187 are held for T2a-T3d; RESERVED is the authority on the gap): oauth_main_transitions.
      '188_oauth_main_transitions.sql',
      // Card c1694c88 (note erase design v1.4, E794): the knowledge.note_erase target widens 187's vocabulary.
      '189_knowledge_note_erase_target.sql',
      // Card 7caff884 (document door section 10, DD-7): the knowledge.document_erase target widens 189's vocabulary.
      '190_knowledge_document_erase_target.sql',
      // Card f3322b25 (E767, ratified design E830 section 4): reserved slot 191 (190 is held for DD-7): task_report_link_unlink.
      '191_task_report_link_unlink.sql',
      // Card f3322b25 (E767, design 2.7): the link door's retry contract restates the two retry CHECKs.
      '192_task_report_link_idempotency.sql',
      // Card c3853d59 (Phase reorder, E832) - reserved slot 193 (190, 191 and 192 are held for parallel lanes;
      // RESERVED is the authority on the gap): the retry contract's closed operation set gains phase.reorder.
      '193_phase_reorder_retry.sql',
      // Card 62fc7bef (task-activity contract v2, E864) - reserved slot 194: mcp_action_log.board_write
      // and its partial Task-write index.
      '194_mcp_action_log_board_write.sql',
      // Card 83d4b807 (Group & Public knowledge saves, PAK v3 amendment v6) - reserved slot 196 (195 held in RESERVED):
      // group_knowledge_writers, knowledge_public_group_writers, knowledge_write_proposal_targets.
      '196_knowledge_group_and_public_writes.sql',
      // Card fce79f19 (Wave 10 E950): unified object-scoped delegated roles & blueprint owner_principal_id.
      '197_unified_object_role_grants.sql',
      // Card 33329326 (D1 Option A2, E945): connector.object_cap target widens 190's vocabulary.
      '198_connector_object_cap_target.sql',
      // Card cccec258 (F8 messaging gateway border, E743/E944) - reserved slots 199 & 200.
      '199_gateway_core_contract.sql',
      '200_gateway_change_targets.sql',
      // Cards dac2ca71 / 5854f0d6 (telemetry design v3, E961) - reserved slot 201 (199 and 200 are held in RESERVED for F8):
      // session_task_links.
      '201_task_session_telemetry.sql',
      // Card 2bc7b303 (keyed bulk archive retry, E960 item 3) - reserved slot 203 (199-202 are held for parallel
      // lanes; RESERVED is the authority on the gap): the retry contract's closed operation set gains task.bulk.archive.
      // CodeMap v2 RM-1b (card 9c73ea38, E961(b)) - reserved slot 202, integrated after 203: the CQ2/CQ3 core contract.
      '202_codemap_cq2_cq3_contract.sql',
      '203_task_bulk_archive_retry.sql',
      '204_step_up_token_provenance.sql',
      // Card 94e78d19 (One Administration area, slice ADM-S3, design Q-B A) - reserved slot 205 (202 and 204 are
      // held for parallel lanes; RESERVED is the authority on the gap): access_surfaces menu_path and label data only.
      '205_admin_area_menu_paths.sql',
      // Card a4ee4a62 (amendment E1006, Part 2) - reserved slot 206: the reports.visibility default and the
      // trigger production carries; no row is rewritten.
      '206_private_report_defaults.sql',
      '207_tool_registry.sql',
      '208_bulk_change_requests.sql',
      '209_decision_wake.sql',
      '210_telemetry_rollups.sql',
      '211_connector_decision_wake_unflag_retire.sql',
      '212_tools_page_v1_6.sql',
      // E1137 (UI/knowledge RC) - reserved slot 213: board search ordering + pg_trgm + evidence-audience indexes.
      '213_knowledge_board_search_indexes.sql',
      // Card f069a303 (Task Role Model v1.4, E1113) - reserved slot 214 (207-213 held for parallel lanes in RESERVED).
      '214_task_role_model.sql',
      '215_f8_messaging_gateway_completion.sql',
      '216_rc_approvals_target_type_union.sql',
      '217_telemetry_model_session_rollups.sql',
      '218_connector_pairing.sql',
      '219_connector_selectability.sql',
      // Card 430db0a2 (CC-1, D-S3 E1384) - reserved slot 220 (218 held in RESERVED): consent records & run fingerprints.
      '220_content_consent_records.sql',
      '221_access_map_authority_epoch.sql',
      '222_connector_client_state.sql',
      // ATT-B3 (9b30eb36) - reserved slot 223 (218-222 held for parallel lanes in RESERVED).
      '223_knowledge_document_attachments.sql',
      // Card bfdb4229 (E1202 S1) - reserved slot 224 (218-223 held in RESERVED): additive telemetry_session_days tables only.
      '224_telemetry_stats_series.sql',
      '225_task_list_read_indexes.sql',
      '226_execution_choices_and_automation_mark.sql',
      '227_role_profile_unit_inputs.sql',
      '228_execution_setting_change_requests.sql',
      '229_role_profile_warrants.sql',
      // Connector option lifecycle OL-3 (card e8abb985) - reserved slot 230: the Action Center seen mark admits `adjust`.
      '230_action_seen_adjust_kind.sql',
      '231_work_metric_rollups.sql',
      // F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal_quota_overrides, warrants.agent_quota, principal.quota.
      '232_principal_quota_overrides.sql',
      // My requests S5 (cards aa3f2a58, 86bdd138; E1425) - reserved slot 233: step_up_tokens.manifest_hash only; no grants row.
      '233_step_up_token_manifest_hash.sql',
      // Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): invoker provenance, disclosure, connector.invoker_disclosure.
      '234_invoker_provenance_and_disclosure.sql',
      // Connector option lifecycle OL-4 (card e8abb985; D-69, Amendment 1 A1) - reserved slot 235: the closed idempotency
      // operation set gains connector.drift.remap (CHECKs restated from 203); no grants row.
      '235_connector_drift_remap_retry.sql',
      '236_connector_device_names.sql',
      '237_bulk_archive_batch_id.sql',
      '238_skill_attached_files.sql',
      '239_appearance_v2_enterprise.sql',
      '240_appearance_orb_branding.sql',
      '241_drop_dead_notification_tables.sql',
      '242_task_batch_idempotency.sql',
      '243_action_seen_expiry_stale_alerts.sql',
      '244_action_seen_adjust_holders.sql',
      '245_session_cross_channel_links.sql',
      '246_board_publication_pilot.sql',
      '247_task_review_controls.sql',
      '248_task_shepherd_recovery.sql',
      '249_connector_device_bindings.sql',
      '250_model_pricing_and_usage_attribution.sql',
      '251_task_verify_dispatch.sql',
      '252_action_queue_reconciliation.sql',
      '253_connector_agnostic_verify_dispatch.sql',
      '254_auto_task_role_warrants.sql',
      '255_default_worker_role.sql',
      '256_connector_health_notice_dismissals.sql',
      '257_auto_warrant_task_delete_fix.sql',
      '258_plugin_usage_preferences.sql',
      '259_forge_security_alert_intake.sql',
      '260_board_publication_projects.sql',
      '261_forge_alert_min_severity.sql',
      '262_session_events_usage_attribution_backfill_index.sql',
      '263_unified_role_groups_and_default_warrants.sql',
    ]);
    expect(fs.readFileSync(path.join(MIGRATIONS_DIR, 'BASELINE'), 'utf8')).not.toContain(FILE);
    expect(fs.readFileSync(path.join(MIGRATIONS_DIR, 'RETIRED'), 'utf8')).not.toContain(FILE);
    expect(code).not.toMatch(/^\s*COMMIT\s*;/im);
  });

  it('does not rewrite historical 067 or the prior 088 tip', () => {
    const sha = (name: string) => crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(MIGRATIONS_DIR, name)))
      .digest('hex');
    expect(sha('067_project_resource_contract.sql')).toBe(
      '210b8f5b0fe6d9560fde6ace469698a98e6200b9f047375a7df90bfa67b00c02',
    );
    expect(sha('088_report_handover.sql')).toBe(
      'e859e86a1fe65c99a592f4999ff8bd098da69ff1a266ba835382c1c53eb6aceb',
    );
  });
});

describe('089 complete delta inventory', () => {
  it('uses JSON-array segments for unknown roots and known-parent children', () => {
    expect(code).toMatch(/jsonb_each\(proj\.resources\)/);
    expect(code).toMatch(/jsonb_each\(proj\.resources->'repositories'\)/);
    expect(code).toMatch(/jsonb_each\(proj\.resources->'environments'\)/);
    expect(code).toMatch(/jsonb_each\(proj\.resources->'localPaths'\)/);
    expect(code).toMatch(/jsonb_each\(proj\.resources->'notebooks'\)/);
    expect(code).toContain(`'unknown:' || jsonb_build_array(legacy.key)::TEXT`);
    expect(code).toContain(`jsonb_build_array('repositories', legacy.key)::TEXT`);
    expect(code).toContain(`jsonb_build_array('environments', legacy.key)::TEXT`);
    expect(code).toContain(`jsonb_build_array('localPaths', legacy.key)::TEXT`);
    expect(code).toContain(`jsonb_build_array('notebooks', legacy.key)::TEXT`);
    expect(code).toContain(`encode(digest(legacy.value::TEXT, 'sha256'), 'hex')`);
  });

  it('splits notebook config by member and holds malformed entries atomically', () => {
    expect(code).toContain(`'notebooks.' || v_key || '.config:' || jsonb_build_array(legacy.key)::TEXT`);
    expect(code).toMatch(/jsonb_typeof\(proj\.resources->'notebooks'->v_key\) != 'object'/);
    expect(code).toContain(`'held', 'container failed validation'`);
    expect(code).toContain(`'notebook configuration is compatibility-held'`);
    expect(code).toMatch(/WHERE key <> 'url'/);
  });

  it('corrects JSON-null notebook members with null bytes and reason', () => {
    expect(code).toMatch(/v_url := proj\.resources->'notebooks'->'additional'->>v_key::INTEGER/);
    expect(code).toMatch(/IF v_url IS NULL THEN[\s\S]*?encode\(digest\('null', 'sha256'\), 'hex'\)[\s\S]*?'null value'/);
  });
});

describe('089 provenance repair and safety', () => {
  it('adds an explicit supersession marker and preserves v1 rows', () => {
    expect(code).toContain('superseded_by_migration_version INTEGER');
    expect(code).toMatch(/superseded_by_migration_version > migration_version/);
    expect(code).toMatch(/UPDATE project_resource_migration_items old[\s\S]*?old\.migration_version = 1/);
    expect(code).not.toMatch(/DELETE\s+FROM\s+project_resource_migration_items/i);
  });

  it('writes a v2 receipt and makes completed raw replay a no-op', () => {
    expect(code).toMatch(/INSERT INTO project_resource_migration_runs[\s\S]*?v_installation, proj\.id, 2/);
    expect(code).toMatch(/WHERE NOT EXISTS \([\s\S]*?r\.migration_version = 2/);
    expect(code).toContain('planned_items, mapped_items, held_items');
    expect(code).toMatch(/v_planned, 0, v_planned/);
  });

  it('checks v1 snapshot, v2 items and v2 receipt before apply', () => {
    const failures = code.match(/RAISE EXCEPTION 'MIGRATION_SOURCE_DRIFT/g) ?? [];
    expect(failures).toHaveLength(3);
    const firstFailure = code.indexOf("RAISE EXCEPTION 'MIGRATION_SOURCE_DRIFT");
    const apply = code.indexOf('INSERT INTO project_resource_migration_items');
    expect(firstFailure).toBeGreaterThan(-1);
    expect(firstFailure).toBeLessThan(apply);
  });

  it('preserves legacy bytes and never recreates canonical resources', () => {
    expect(code).not.toMatch(/UPDATE\s+(projects|project_links)\b/i);
    expect(code).not.toMatch(/DELETE\s+FROM\s+(projects|project_links)\b/i);
    expect(code).not.toMatch(/INSERT\s+INTO\s+project_resources\b/i);
    expect(code).not.toMatch(/UPDATE\s+project_resources\b/i);
    expect(code).not.toMatch(/\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i);
  });

  it('holds source and ledger locks through the implicit transaction', () => {
    expect(code).toContain('LOCK TABLE projects IN SHARE MODE');
    expect(code).toContain('LOCK TABLE project_links IN SHARE MODE');
    expect(code).toContain('LOCK TABLE project_resource_migration_items IN SHARE ROW EXCLUSIVE MODE');
    expect(code).toContain('LOCK TABLE project_resource_migration_runs IN SHARE ROW EXCLUSIVE MODE');
  });
});
