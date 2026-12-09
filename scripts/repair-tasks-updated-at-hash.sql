-- repair-tasks-updated-at-hash.sql (psql session helper; run by repair-tasks-updated-at.sh)
--
-- One definition of "the Task row apart from tasks.updated_at", shared by the
-- snapshot export (run against the pre-deploy copy) and the repair (run against
-- the live database), so both sides hash exactly the same columns. The list is
-- the Task columns as of migration 206, minus updated_at; columns added later
-- (migration 214 and after) are deliberately outside it.
--
-- The function pins the session time zone because to_jsonb renders timestamptz
-- in the caller's zone.
CREATE OR REPLACE FUNCTION pg_temp.repair_task_row_hash(task tasks) RETURNS text
LANGUAGE sql STABLE SET timezone = 'UTC' AS $fn$
  SELECT md5(COALESCE((
    SELECT jsonb_object_agg(e.key, e.value)
      FROM jsonb_each(to_jsonb(task)) AS e
     WHERE e.key = ANY (ARRAY[
       'id', 'title', 'description', 'status', 'priority', 'tags', 'project_id', 'auto_start',
       'started_at', 'archived_at', 'blocked_reason', 'links', 'created_at', 'personality_id',
       'thinking_budget', 'thinking_auto_estimated', 'model', 'execution_mode', 'execution_profile',
       'status_reason', 'attempt_count', 'parent_id', 'completed_at', 'discord_thread_id',
       'success_criteria', 'review_history', 'max_retries', 'review_status', 'reviewer_session_key',
       'reviewer_last_run_at', 'reviewer_timeout_seconds', 'definition_of_done', 'constraints',
       'last_reviewed_at', 'needs_review', 'archive_disposition', 'notes', 'owner_principal_id',
       'creator_principal_id', 'visibility', 'execution_service_id', 'execution_descriptor_version',
       'phase_id', 'shepherd_principal_id', 'verifier_principal_id', 'execution_warrant_id',
       'restricted_access', 'blueprint_key', 'blueprint_version', 'blueprint_content_sha256',
       'blueprint_identity_sha256', 'instantiation_id', 'due_at', 'account_owner_principal_id',
       'verifier_source', 'verification_none', 'verification_none_set_by', 'verification_none_basis',
       'verification_none_set_at', 'verification_none_cleared_at'
     ])
  ), '{}'::jsonb)::text)
$fn$;
