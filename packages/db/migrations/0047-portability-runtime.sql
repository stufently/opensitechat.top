-- 0047-portability-runtime
-- Trusted import admission and worker handoff.
-- Workspace lock precedes every job lock. Enrollment proof is the authority.
-- The ZIP and its manifest are never a source of trust. No credential is returned.

ALTER TABLE public.portability_jobs
  ADD COLUMN import_enrollment_id uuid;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_import_enrollment_kind_chk
  CHECK (import_enrollment_id IS NULL OR kind = 'import');

COMMENT ON COLUMN public.portability_jobs.import_enrollment_id IS
  'Enrollment row bound at import admission. Immutable once set by the trusted wrapper. No FK: workspace erasure stays with the privacy catalog.';

CREATE OR REPLACE FUNCTION public.portability_runtime_prepare_import(
  p_validation uuid,
  p_idempotency uuid,
  p_member uuid,
  p_user text,
  p_requester_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_job_id uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_enrollment public.portability_transfer_enrollments%ROWTYPE;
  v_proof jsonb;
  v_manifest jsonb;
  v_source jsonb;
  v_result jsonb;
  v_gate uuid;
  v_archive uuid;
  v_source_workspace uuid;
  v_origin uuid;
  v_ledger uuid;
BEGIN
  IF current_user::text IS DISTINCT FROM 'osc_privacy'
     OR session_user::text IS DISTINCT FROM 'osc_tenant'
     OR public.tenant_id() IS NULL
     OR p_validation IS NULL
     OR p_idempotency IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_requester_hash IS NULL THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  v_workspace := public.tenant_id();

  -- Workspace before the nested job lock and before this wrapper locks the job.
  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  v_job_id := public.portability_prepare_import(
    p_validation,
    p_idempotency,
    p_member,
    p_user,
    p_requester_hash
  );

  SELECT j.*
  INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = v_job_id
    AND j.workspace_id = v_workspace
    AND j.kind = 'import'
    AND j.requester_membership_id = p_member
    AND j.requester_hash = p_requester_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  SELECT e.*
  INTO v_enrollment
  FROM public.portability_transfer_enrollments AS e
  WHERE e.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND OR v_enrollment.id IS NULL THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  v_proof := v_enrollment.config -> 'proof';
  v_manifest := v_job.validation_manifest;
  v_source := v_manifest -> 'source';
  v_result := v_job.validation_result;

  IF jsonb_typeof(v_proof) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_manifest) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_source) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_result) IS DISTINCT FROM 'object'
     OR (v_result -> 'valid') IS DISTINCT FROM 'true'::jsonb
     OR v_job.archive_hash IS NULL
     OR v_proof ->> 'archiveHash' IS DISTINCT FROM v_job.archive_hash
     OR v_proof ->> 'retirementId' IS NULL
     OR v_proof ->> 'sourceArtifactId' IS NULL
     OR v_proof ->> 'requiredFrom' IS NULL
     OR v_proof ->> 'snapshotAt' IS NULL
     OR v_source ->> 'snapshot_at' IS NULL
     OR jsonb_typeof(v_proof -> 'snapshotHead') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_source -> 'journal_head') IS DISTINCT FROM 'object'
     OR v_proof -> 'snapshotHead' ->> 'cursor' IS NULL
     OR v_proof -> 'snapshotHead' ->> 'digest' IS NULL
     OR (v_proof -> 'snapshotHead' ->> 'cursor')
        IS DISTINCT FROM (v_source -> 'journal_head' ->> 'cursor')
     OR (v_proof -> 'snapshotHead' ->> 'digest')
        IS DISTINCT FROM (v_source -> 'journal_head' ->> 'digest')
     OR jsonb_typeof(v_result -> 'sites') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_result -> 'invitations') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_result -> 'knowledgeSources') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_result -> 'knowledgeChunks') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_result -> 'dialogsByUtcMonth') IS DISTINCT FROM 'array'
     OR jsonb_typeof(v_result -> 'materialized_file_bytes') IS DISTINCT FROM 'string'
     OR v_proof ->> 'sourceGateId' IS NULL THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  BEGIN
    v_gate := (v_proof ->> 'sourceGateId')::uuid;
    v_archive := (v_proof ->> 'archiveObjectId')::uuid;
    v_source_workspace := (v_proof ->> 'sourceWorkspaceId')::uuid;
    v_origin := (v_proof ->> 'sourceOriginId')::uuid;
    v_ledger := (v_proof ->> 'sourceLedgerId')::uuid;
    IF v_gate IS NULL
       OR (v_proof ->> 'targetWorkspaceId')::uuid IS DISTINCT FROM v_workspace
       OR v_archive IS DISTINCT FROM (v_manifest ->> 'archive_id')::uuid
       OR v_source_workspace IS DISTINCT FROM (v_source ->> 'workspace_id')::uuid
       OR v_origin IS DISTINCT FROM (v_source ->> 'origin_id')::uuid
       OR v_ledger IS DISTINCT FROM (v_source ->> 'ledger_id')::uuid THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
    END IF;
  EXCEPTION
    WHEN invalid_text_representation OR data_exception THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
  END;

  IF public.portability_import_timestamp(v_proof ->> 'requiredFrom')
       > public.portability_import_timestamp(v_proof ->> 'snapshotAt')
     OR public.portability_import_timestamp(v_proof ->> 'snapshotAt')
       IS DISTINCT FROM public.portability_import_timestamp(v_source ->> 'snapshot_at') THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  IF v_job.import_authority IS NOT NULL THEN
    IF (v_job.import_authority - 'through') IS DISTINCT FROM (v_proof - 'through') THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
    END IF;
  END IF;

  IF v_job.import_enrollment_id IS NOT NULL
     AND v_job.import_enrollment_id IS DISTINCT FROM v_enrollment.id THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  IF v_job.import_enrollment_id IS NULL THEN
    UPDATE public.portability_jobs AS j
    SET import_enrollment_id = v_enrollment.id
    WHERE j.id = v_job.id
      AND j.workspace_id = v_workspace
      AND j.requester_membership_id = p_member
      AND j.kind = 'import'
      AND j.import_enrollment_id IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'id', v_job.id,
    'archive_hash', v_job.archive_hash,
    'state', v_job.state,
    'dimensions', jsonb_build_object(
      'kind', 'import',
      'sites', v_result -> 'sites',
      'invitations', v_result -> 'invitations',
      'temporaryBytes', '0',
      'materializedBytes', v_result ->> 'materialized_file_bytes',
      'knowledgeSources', v_result -> 'knowledgeSources',
      'knowledgeChunks', v_result -> 'knowledgeChunks',
      'dialogsByUtcMonth', v_result -> 'dialogsByUtcMonth'
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_worker_dispatch(
  p_job uuid,
  p_fence integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_job public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user::text IS DISTINCT FROM 'osc_privacy'
     OR session_user::text IS DISTINCT FROM 'osc_job'
     OR public.tenant_id() IS NULL
     OR p_job IS NULL
     OR p_fence IS NULL THEN
    RAISE EXCEPTION 'portability dispatch refused'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();

  -- Workspace lock before the job lock.
  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability dispatch refused'
      USING ERRCODE = '42501';
  END IF;

  SELECT j.*
  INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND
     OR v_job.fence IS DISTINCT FROM p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR NOT (
       v_job.state = 'running'
       OR (v_job.state = 'revoked' AND v_job.phase = 'cleanup')
     ) THEN
    RAISE EXCEPTION 'portability dispatch refused'
      USING ERRCODE = '42501';
  END IF;

  IF v_job.phase IS DISTINCT FROM 'cleanup'
     AND v_lifecycle NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'portability dispatch refused'
      USING ERRCODE = '42501';
  END IF;

  IF v_job.kind = 'import' AND v_job.phase IS DISTINCT FROM 'cleanup' THEN
    IF v_job.import_enrollment_id IS NULL THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
    END IF;

    PERFORM 1
    FROM public.portability_transfer_enrollments AS e
    WHERE e.id = v_job.import_enrollment_id
      AND e.workspace_id = v_workspace
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'kind', v_job.kind,
    'phase', v_job.phase,
    'state', v_job.state,
    'enrollment_id', v_job.import_enrollment_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_worker_retry(
  p_job uuid,
  p_fence integer,
  p_code text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
BEGIN
  IF current_user::text IS DISTINCT FROM 'osc_privacy'
     OR session_user::text IS DISTINCT FROM 'osc_job'
     OR public.tenant_id() IS NULL
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_code IS NULL
     OR p_code NOT IN (
       'PORTABILITY_AUTHORITY_REQUIRED',
       'TRANSFER_REPLAY_REQUIRED',
       'PORTABILITY_IO',
       'PORTABILITY_RETRY'
     ) THEN
    RAISE EXCEPTION 'portability retry refused'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();

  -- Workspace lock before the job lock. Lease clearance is not an I/O terminal.
  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability retry refused'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs AS j
  SET state = 'retrying',
      safe_error = p_code,
      due_at = pg_catalog.clock_timestamp() + interval '5 seconds',
      lease_until = NULL
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
    AND j.fence = p_fence
    AND j.lease_until > pg_catalog.clock_timestamp()
    AND j.state = 'running'
    AND j.phase IS DISTINCT FROM 'done';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability retry refused'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.portability_runtime_prepare_import(uuid, uuid, uuid, text, text) IS
  'Tenant import admission. Locks the workspace first, calls portability_prepare_import, then binds import_enrollment_id only when the persisted enrollment proof matches the job and manifest. Proof is the trusted authority; the archive is not. Raises P0047 and rolls back the new job when that authority is missing or rebound.';

COMMENT ON FUNCTION public.portability_worker_dispatch(uuid, integer) IS
  'Job-role dispatch read. Locks the workspace before the job. Returns kind, phase, state, and the persisted enrollment id. Import work outside cleanup requires that enrollment row. Does not decrypt or read a payload.';

COMMENT ON FUNCTION public.portability_worker_retry(uuid, integer, text) IS
  'Job-role retry. Locks the workspace before the job. On a live running lease, sets retrying, safe_error, due_at five seconds ahead, and lease_until NULL. Does not change fence, quota, holds, or authority. A stale or finished job is 42501.';

ALTER FUNCTION public.portability_runtime_prepare_import(uuid, uuid, uuid, text, text)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_worker_dispatch(uuid, integer)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_worker_retry(uuid, integer, text)
  OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_runtime_prepare_import(uuid, uuid, uuid, text, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_worker_dispatch(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_worker_retry(uuid, integer, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_runtime_prepare_import(uuid, uuid, uuid, text, text)
  TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_worker_dispatch(uuid, integer)
  TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_worker_retry(uuid, integer, text)
  TO osc_job;

GRANT EXECUTE ON FUNCTION public.portability_prepare_import(uuid, uuid, uuid, text, text)
  TO osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_import_timestamp(text)
  TO osc_privacy;

-- Source-owner cancellation. Additive fragment. Released 001-046 are unchanged.
-- Pending cancel_intent keeps the current gate state and denies artifact proof.
-- Ordinary source writes reopen only after the mirrored receipt is applied.

ALTER TABLE public.portability_transfer_gates
  ADD COLUMN cancel_intent jsonb,
  ADD COLUMN cancel_receipt jsonb;

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_cancel_intent_size_check
  CHECK (
    cancel_intent IS NULL
    OR (
      jsonb_typeof(cancel_intent) = 'object'
      AND octet_length(cancel_intent::text) BETWEEN 1 AND 4096
    )
  );

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_cancel_receipt_size_check
  CHECK (
    cancel_receipt IS NULL
    OR (
      jsonb_typeof(cancel_receipt) = 'object'
      AND octet_length(cancel_receipt::text) BETWEEN 1 AND 1024
    )
  );

CREATE FUNCTION public.transfer_cancel_context(
  p_gate uuid,
  p_member uuid,
  p_user text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  g public.portability_transfer_gates%ROWTYPE;
  v_id uuid;
  v_requested timestamptz;
  v_intent jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_gate IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR length(p_user) = 0
     OR length(p_user) > 256 THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships AS m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role = 'owner'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO g
  FROM public.portability_transfer_gates AS gate
  WHERE gate.id = p_gate
    AND gate.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF g.final_event_id IS NOT NULL
     OR g.state IN ('finalized', 'erased') THEN
    RAISE EXCEPTION 'transfer is not cancelable' USING ERRCODE = '55000';
  END IF;

  IF g.state NOT IN ('preparing', 'ready', 'canceled')
     OR g.origin_id IS NULL
     OR g.evidence_ledger_id IS NULL
     OR g.evidence_cursor IS NULL THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF g.cancel_intent IS NOT NULL THEN
    RETURN g.cancel_intent;
  END IF;

  IF g.state IS DISTINCT FROM 'preparing' AND g.state IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'transfer is not cancelable' USING ERRCODE = '55000';
  END IF;

  v_id := pg_catalog.gen_random_uuid();
  v_requested := pg_catalog.statement_timestamp();
  v_intent := pg_catalog.jsonb_build_object(
    'version', 1,
    'id', v_id,
    'origin_id', g.origin_id,
    'workspace_id', v_ws,
    'target_workspace_id', g.target_workspace_id,
    'gate_id', p_gate,
    'requested_at', to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'action', 'cancel',
    'export_job_id', to_jsonb(g.export_job_id),
    'archive_object_id', 'null'::jsonb,
    'archive_hash', 'null'::jsonb,
    'confirmation', 'null'::jsonb
  );

  IF octet_length(v_intent::text) > 4096 THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_transfer_gates AS gate
  SET cancel_intent = v_intent
  WHERE gate.id = p_gate
    AND gate.workspace_id = v_ws
    AND gate.cancel_intent IS NULL
    AND gate.final_event_id IS NULL
    AND gate.state IN ('preparing', 'ready')
    AND gate.origin_id IS NOT NULL
    AND gate.evidence_ledger_id IS NOT NULL
    AND gate.evidence_cursor IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  RETURN v_intent;
END;
$$;

ALTER FUNCTION public.transfer_cancel_context(uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_cancel_context(uuid, uuid, text) TO osc_tenant;

CREATE FUNCTION public.transfer_apply_cancellation(p_intent jsonb, p_receipt jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_lifecycle text;
  v_id uuid;
  v_origin uuid;
  v_source uuid;
  v_target uuid;
  v_gate uuid;
  v_export uuid;
  v_requested_text text;
  v_requested timestamptz;
  v_ledger uuid;
  v_cursor_text text;
  v_cursor numeric(20, 0);
  v_digest text;
  g public.portability_transfer_gates%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF p_intent IS NULL
     OR jsonb_typeof(p_intent) IS DISTINCT FROM 'object'
     OR p_receipt IS NULL
     OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object'
     OR octet_length(p_intent::text) > 4096
     OR octet_length(p_receipt::text) > 1024 THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF (
    SELECT coalesce(jsonb_agg(k ORDER BY k COLLATE "C"), '[]'::jsonb)
    FROM jsonb_object_keys(p_intent) AS k
  ) IS DISTINCT FROM
    '["action","archive_hash","archive_object_id","confirmation","export_job_id","gate_id","id","origin_id","requested_at","target_workspace_id","version","workspace_id"]'::jsonb
  OR (
    SELECT coalesce(jsonb_agg(k ORDER BY k COLLATE "C"), '[]'::jsonb)
    FROM jsonb_object_keys(p_receipt) AS k
  ) IS DISTINCT FROM '["cursor","digest","ledger_id"]'::jsonb THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_intent->'version') IS DISTINCT FROM 'number'
     OR p_intent->'version' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(p_intent->'action') IS DISTINCT FROM 'string'
     OR p_intent->>'action' IS DISTINCT FROM 'cancel'
     OR jsonb_typeof(p_intent->'archive_object_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_hash') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'confirmation') IS DISTINCT FROM 'null'
     OR (
       jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'null'
       AND jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'string'
     )
     OR jsonb_typeof(p_intent->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'origin_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'target_workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'gate_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'requested_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'ledger_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF (p_intent->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'origin_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'target_workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'gate_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (
       p_intent->'export_job_id' IS DISTINCT FROM 'null'::jsonb
       AND (p_intent->>'export_job_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     )
     OR (p_intent->>'requested_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]{0,19}$'
     OR (p_receipt->>'digest') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  v_id := (p_intent->>'id')::uuid;
  v_origin := (p_intent->>'origin_id')::uuid;
  v_source := (p_intent->>'workspace_id')::uuid;
  v_target := (p_intent->>'target_workspace_id')::uuid;
  v_gate := (p_intent->>'gate_id')::uuid;
  v_export := CASE
    WHEN p_intent->'export_job_id' = 'null'::jsonb THEN NULL
    ELSE (p_intent->>'export_job_id')::uuid
  END;
  v_requested_text := p_intent->>'requested_at';
  v_ledger := (p_receipt->>'ledger_id')::uuid;
  v_cursor_text := p_receipt->>'cursor';
  v_cursor := v_cursor_text::numeric;
  v_digest := p_receipt->>'digest';

  IF v_source = v_target
     OR v_cursor < 1
     OR v_cursor > 18446744073709551615
     OR v_cursor <> trunc(v_cursor) THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_requested := v_requested_text::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END;

  IF v_requested IS NULL
     OR NOT pg_catalog.isfinite(v_requested)
     OR to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL OR v_source IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
    INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_ws
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF v_lifecycle IN ('deleting', 'deleted') THEN
    RETURN false;
  END IF;

  IF v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO g
  FROM public.portability_transfer_gates AS gate
  WHERE gate.id = v_gate
    AND gate.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR g.target_workspace_id IS DISTINCT FROM v_target
     OR g.origin_id IS DISTINCT FROM v_origin
     OR g.evidence_ledger_id IS DISTINCT FROM v_ledger
     OR g.export_job_id IS DISTINCT FROM v_export
     OR g.origin_id IS NULL
     OR g.evidence_ledger_id IS NULL
     OR g.evidence_cursor IS NULL THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF g.state = 'erased' THEN
    RETURN false;
  END IF;

  IF g.final_event_id IS NOT NULL OR g.state = 'finalized' THEN
    RAISE EXCEPTION 'transfer is not cancelable' USING ERRCODE = '55000';
  END IF;

  IF g.state NOT IN ('preparing', 'ready', 'canceled') THEN
    RAISE EXCEPTION 'transfer is not cancelable' USING ERRCODE = '55000';
  END IF;

  IF v_cursor <= g.evidence_cursor
     OR (g.bind_cursor IS NOT NULL AND v_cursor <= g.bind_cursor) THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF g.state = 'canceled'
     AND g.cancel_intent IS NOT NULL
     AND g.cancel_receipt IS NOT NULL
     AND g.cancel_intent = p_intent
     AND g.cancel_receipt = p_receipt THEN
    RETURN true;
  END IF;

  IF g.cancel_intent IS NOT NULL AND g.cancel_intent IS DISTINCT FROM p_intent THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  IF g.state = 'canceled'
     AND g.cancel_receipt IS NOT NULL
     AND g.cancel_receipt IS DISTINCT FROM p_receipt THEN
    RAISE EXCEPTION 'transfer is not cancelable' USING ERRCODE = '55000';
  END IF;

  IF g.cancel_receipt IS NOT NULL AND g.cancel_receipt IS DISTINCT FROM p_receipt THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_transfer_gates AS gate
  SET cancel_intent = p_intent,
      cancel_receipt = p_receipt,
      state = 'canceled'
  WHERE gate.id = v_gate
    AND gate.workspace_id = v_ws
    AND gate.target_workspace_id = v_target
    AND gate.origin_id = v_origin
    AND gate.evidence_ledger_id = v_ledger
    AND gate.export_job_id IS NOT DISTINCT FROM v_export
    AND gate.evidence_cursor IS NOT NULL
    AND v_cursor > gate.evidence_cursor
    AND (gate.bind_cursor IS NULL OR v_cursor > gate.bind_cursor)
    AND gate.final_event_id IS NULL
    AND gate.state IN ('preparing', 'ready', 'canceled')
    AND gate.state IS DISTINCT FROM 'finalized'
    AND gate.state IS DISTINCT FROM 'erased'
    AND (gate.cancel_intent IS NULL OR gate.cancel_intent = p_intent)
    AND (gate.cancel_receipt IS NULL OR gate.cancel_receipt = p_receipt);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer cancellation denied' USING ERRCODE = '42501';
  END IF;

  RETURN true;
END;
$$;

ALTER FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_apply_cancellation(jsonb, jsonb) TO osc_job;

CREATE FUNCTION public.transfer_cancel_erase_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.state = 'erased' THEN
    NEW.cancel_intent := NULL;
    NEW.cancel_receipt := NULL;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.transfer_cancel_erase_guard() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_cancel_erase_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_cancel_erase_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_cancel_erase_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_cancel_erase_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_cancel_erase_guard() FROM osc_realtime;

CREATE TRIGGER transfer_cancel_erase_guard
  BEFORE UPDATE OF state
  ON public.portability_transfer_gates
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_cancel_erase_guard();

CREATE OR REPLACE FUNCTION public.transfer_artifact_proof(
  p_gate uuid,
  p_artifact uuid,
  p_object uuid,
  p_hash text,
  p_target uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  g public.portability_transfer_gates%ROWTYPE;
  p public.portability_export_provenance%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer artifact proof is job-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_gate IS NULL
     OR p_artifact IS NULL
     OR p_object IS NULL
     OR p_target IS NULL
     OR p_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer artifact proof is outside the workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO g
  FROM public.portability_transfer_gates AS gate
  WHERE gate.id = p_gate
    AND gate.workspace_id = v_ws
    AND gate.target_workspace_id = p_target
    AND gate.export_job_id = p_artifact
    AND gate.state = 'ready'
    AND gate.origin_id IS NOT NULL
    AND gate.evidence_ledger_id IS NOT NULL
    AND gate.evidence_cursor IS NOT NULL
    AND gate.evidence_digest IS NOT NULL
    AND gate.evidence_event_id IS NOT NULL
    AND gate.bind_event_id IS NOT NULL
    AND gate.bind_requested_at IS NOT NULL
    AND gate.bind_cursor IS NOT NULL
    AND gate.bind_digest IS NOT NULL
    AND gate.cancel_intent IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer artifact proof is missing' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.privacy_jobs AS barrier
    WHERE barrier.workspace_id = v_ws
      AND (
        barrier.state = 'preparing'
        OR barrier.subject_kind = 'workspace'
      )
  ) THEN
    RAISE EXCEPTION 'export workspace is deleting' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p
  FROM public.portability_export_provenance AS provenance
  WHERE provenance.artifact_id = p_artifact
    AND provenance.workspace_id = v_ws
    AND provenance.archive_hash = p_hash
    AND provenance.archive_object_id = p_object
    AND provenance.source_gate_id = p_gate
    AND provenance.source_origin_id = g.origin_id
    AND provenance.source_ledger_id IS DISTINCT FROM g.evidence_ledger_id
    AND provenance.archive_bytes IS NOT NULL
    AND provenance.required_from IS NOT NULL
    AND provenance.through_cursor IS NOT NULL
    AND provenance.through_digest IS NOT NULL
    AND provenance.snapshot_at IS NOT NULL;
  IF NOT FOUND OR p.source_gate_id IS NULL OR p.archive_object_id IS NULL THEN
    RAISE EXCEPTION 'transfer artifact proof is missing' USING ERRCODE = '42501';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'artifact_id', p.artifact_id,
    'archive_object_id', p.archive_object_id,
    'archive_hash', p.archive_hash,
    'archive_bytes', p.archive_bytes::text,
    'workspace_id', p.workspace_id,
    'target_workspace_id', g.target_workspace_id,
    'source_gate_id', p.source_gate_id,
    'source_origin_id', p.source_origin_id,
    'source_ledger_id', p.source_ledger_id,
    'required_from', pg_catalog.to_char(p.required_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'snapshot_at', pg_catalog.to_char(p.snapshot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'through_cursor', p.through_cursor::text,
    'through_digest', p.through_digest,
    'gate_evidence_ledger_id', g.evidence_ledger_id,
    'bind_cursor', g.bind_cursor::text,
    'bind_digest', g.bind_digest
  );
END;
$$;

ALTER FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) TO osc_job;

-- Preserve the released nested capability call used by credential issuance/finalization.
GRANT EXECUTE ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) TO osc_privacy;

-- Retained completed-import lineage, verified metadata GC, and target receipt fallback.

CREATE TABLE public.portability_import_lineage (
  import_job_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  enrollment_id uuid,
  authority jsonb NOT NULL,
  activation_receipt jsonb NOT NULL,
  requested_at timestamptz NOT NULL,
  map_salt bytea NOT NULL DEFAULT public.gen_random_bytes(32),
  CONSTRAINT portability_import_lineage_workspace_job_key UNIQUE (workspace_id, import_job_id),
  CONSTRAINT portability_import_lineage_authority_check CHECK (
    jsonb_typeof(authority) = 'object'
    AND pg_catalog.octet_length(authority::text) <= 8192
  ),
  CONSTRAINT portability_import_lineage_receipt_check CHECK (
    jsonb_typeof(activation_receipt) = 'object'
    AND pg_catalog.octet_length(activation_receipt::text) <= 8192
  ),
  CONSTRAINT portability_import_lineage_map_salt_check CHECK (pg_catalog.octet_length(map_salt) = 32)
);

CREATE TABLE public.portability_import_lineage_maps (
  import_job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  entity text NOT NULL CHECK (entity IN ('visitors', 'conversations')),
  source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  target_id uuid,
  parent_visitor_id uuid,
  erased boolean NOT NULL,
  PRIMARY KEY (import_job_id, entity, source_hash),
  FOREIGN KEY (workspace_id, import_job_id)
    REFERENCES public.portability_import_lineage (workspace_id, import_job_id)
    ON DELETE CASCADE,
  CONSTRAINT portability_import_lineage_maps_erasure_check CHECK (
    (erased = true AND target_id IS NULL AND parent_visitor_id IS NULL)
    OR (erased = false AND target_id IS NOT NULL)
  ),
  CONSTRAINT portability_import_lineage_maps_parent_check CHECK (
    entity = 'conversations' OR parent_visitor_id IS NULL
  )
);

CREATE INDEX portability_import_lineage_maps_target_idx
  ON public.portability_import_lineage_maps (workspace_id, target_id)
  WHERE target_id IS NOT NULL;

CREATE INDEX portability_import_lineage_maps_parent_idx
  ON public.portability_import_lineage_maps (workspace_id, parent_visitor_id)
  WHERE parent_visitor_id IS NOT NULL;

ALTER TABLE public.portability_import_lineage OWNER TO osc_privacy;
ALTER TABLE public.portability_import_lineage_maps OWNER TO osc_privacy;

REVOKE ALL ON public.portability_import_lineage FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON public.portability_import_lineage_maps FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

ALTER TABLE public.portability_import_lineage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_import_lineage FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_import_lineage_maps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_import_lineage_maps FORCE ROW LEVEL SECURITY;

CREATE POLICY portability_import_lineage_privacy
  ON public.portability_import_lineage
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY portability_import_lineage_maps_privacy
  ON public.portability_import_lineage_maps
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

GRANT EXECUTE ON FUNCTION public.portability_import_quota_committed(uuid, uuid, bigint) TO osc_privacy;

CREATE FUNCTION public.portability_capture_import_lineage()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  j public.portability_jobs%ROWTYPE;
  v_previous text := pg_catalog.current_setting('app.workspace_id', true);
  v_bytes text;
  v_actual bigint;
  v_source uuid;
  v_salt bytea;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_map record;
  v_kept bigint;
  v_targets bigint;
  v_target uuid;
  v_parent uuid;
  v_visitor_source text;
  v_visitor_count bigint;
  v_hash text;
  v_erased boolean;
  v_seen text[] := ARRAY[]::text[];
  v_existing public.portability_import_lineage_maps%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.set_config('app.workspace_id', NEW.workspace_id::text, true);

  SELECT q.*
    INTO j
  FROM public.portability_jobs AS q
  WHERE q.id = NEW.id
    AND q.workspace_id = NEW.workspace_id;

  v_bytes := j.import_activation_receipt->>'actualBytes';

  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'completed'
     OR j.phase IS DISTINCT FROM 'done'
     OR j.quota_reservation_id IS NULL
     OR j.archive_hash IS NULL
     OR j.import_authority IS NULL
     OR jsonb_typeof(j.import_authority) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(j.import_authority::text) > 8192
     OR j.import_activation_receipt IS NULL
     OR jsonb_typeof(j.import_activation_receipt) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(j.import_activation_receipt::text) > 8192
     OR j.protocol_quota IS NULL
     OR jsonb_typeof(j.protocol_quota) IS DISTINCT FROM 'object'
     OR j.import_authority->>'sourceWorkspaceId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR j.import_activation_receipt->>'jobId' IS DISTINCT FROM j.id::text
     OR j.import_activation_receipt->>'fence' IS DISTINCT FROM j.fence::text
     OR j.import_activation_receipt->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     OR j.import_activation_receipt->>'archiveHash' IS DISTINCT FROM j.archive_hash
     OR v_bytes IS NULL
     OR v_bytes !~ '^(0|[1-9][0-9]{0,18})$'
     OR j.protocol_quota->>'state' IS DISTINCT FROM 'committed'
     OR j.protocol_quota->>'boundArchiveHash' IS DISTINCT FROM j.archive_hash
     OR j.protocol_quota->>'actualBytes' IS DISTINCT FROM v_bytes
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text THEN
    RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
  END IF;

  v_actual := v_bytes::bigint;
  v_source := (j.import_authority->>'sourceWorkspaceId')::uuid;

  PERFORM pg_catalog.set_config('app.workspace_id', j.workspace_id::text, true);

  IF NOT public.portability_import_quota_committed(j.id, j.quota_reservation_id, v_actual) THEN
    RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.portability_import_lineage (
    import_job_id,
    workspace_id,
    enrollment_id,
    authority,
    activation_receipt,
    requested_at
  ) VALUES (
    j.id,
    j.workspace_id,
    j.import_enrollment_id,
    j.import_authority,
    j.import_activation_receipt,
    j.created_at
  )
  ON CONFLICT (import_job_id) DO NOTHING
  RETURNING map_salt INTO v_salt;

  IF NOT FOUND THEN
    SELECT lineage.*
      INTO v_lineage
    FROM public.portability_import_lineage AS lineage
    WHERE lineage.import_job_id = j.id;

    IF NOT FOUND
       OR v_lineage.workspace_id IS DISTINCT FROM j.workspace_id
       OR v_lineage.enrollment_id IS DISTINCT FROM j.import_enrollment_id
       OR v_lineage.requested_at IS DISTINCT FROM j.created_at
       OR v_lineage.activation_receipt IS DISTINCT FROM j.import_activation_receipt
       OR (v_lineage.authority - 'through') IS DISTINCT FROM (j.import_authority - 'through')
       OR pg_catalog.octet_length(v_lineage.map_salt) IS DISTINCT FROM 32 THEN
      RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
    END IF;

    v_salt := v_lineage.map_salt;
  END IF;

  FOR v_map IN
    SELECT mapped.entity, mapped.source_scope, mapped.source_id, mapped.target_id
    FROM public.portability_idmaps AS mapped
    WHERE mapped.job_id = j.id
      AND mapped.workspace_id = j.workspace_id
      AND mapped.entity IN ('visitors', 'conversations')
    ORDER BY mapped.entity, mapped.source_id
  LOOP
    IF v_map.source_scope IS DISTINCT FROM v_source
       OR v_map.source_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_map.target_id IS NULL THEN
      RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
    END IF;

    SELECT pg_catalog.count(*)::bigint,
           pg_catalog.count(DISTINCT rows.target_id)::bigint,
           (pg_catalog.array_agg(DISTINCT rows.target_id))[1]
      INTO v_kept, v_targets, v_target
    FROM public.portability_rows AS rows
    WHERE rows.job_id = j.id
      AND rows.workspace_id = j.workspace_id
      AND rows.entity = v_map.entity
      AND rows.source_scope = v_source
      AND rows.source_id = v_map.source_id;

    IF v_kept = 0 THEN
      v_erased := true;
      v_target := NULL;
      v_parent := NULL;
    ELSIF v_targets = 1 AND v_target IS NOT NULL AND v_target = v_map.target_id THEN
      v_erased := false;
      v_parent := NULL;
    ELSE
      RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
    END IF;

    IF v_erased = false AND v_map.entity = 'conversations' THEN
      SELECT pg_catalog.count(DISTINCT rows.payload->>'visitor_id')::bigint,
             pg_catalog.min(rows.payload->>'visitor_id')
        INTO v_visitor_count, v_visitor_source
      FROM public.portability_rows AS rows
      WHERE rows.job_id = j.id
        AND rows.workspace_id = j.workspace_id
        AND rows.entity = 'conversations'
        AND rows.source_scope = v_source
        AND rows.source_id = v_map.source_id;

      IF v_visitor_count IS DISTINCT FROM 1
         OR v_visitor_source IS NULL
         OR v_visitor_source !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
      END IF;

      SELECT mapped.target_id
        INTO v_parent
      FROM public.portability_idmaps AS mapped
      WHERE mapped.job_id = j.id
        AND mapped.workspace_id = j.workspace_id
        AND mapped.entity = 'visitors'
        AND mapped.source_scope = v_source
        AND mapped.source_id = v_visitor_source;

      IF NOT FOUND OR v_parent IS NULL THEN
        RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
      END IF;
    END IF;

    v_hash := pg_catalog.encode(
      public.hmac(
        pg_catalog.convert_to(v_map.entity || ':' || v_map.source_id, 'UTF8'),
        v_salt,
        'sha256'
      ),
      'hex'
    );

    IF v_hash !~ '^[a-f0-9]{64}$' OR v_hash = ANY (v_seen) THEN
      RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
    END IF;
    v_seen := v_seen || v_hash;

    INSERT INTO public.portability_import_lineage_maps (
      import_job_id,
      workspace_id,
      entity,
      source_hash,
      target_id,
      parent_visitor_id,
      erased
    ) VALUES (
      j.id,
      j.workspace_id,
      v_map.entity,
      v_hash,
      CASE WHEN v_erased THEN NULL ELSE v_target END,
      CASE WHEN v_erased THEN NULL ELSE v_parent END,
      v_erased
    )
    ON CONFLICT (import_job_id, entity, source_hash) DO NOTHING;

    IF NOT FOUND THEN
      SELECT existing.*
        INTO v_existing
      FROM public.portability_import_lineage_maps AS existing
      WHERE existing.import_job_id = j.id
        AND existing.entity = v_map.entity
        AND existing.source_hash = v_hash;

      IF NOT FOUND
         OR v_existing.workspace_id IS DISTINCT FROM j.workspace_id THEN
        RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
      END IF;

      IF v_existing.erased IS NOT TRUE
         AND (
           v_existing.erased IS DISTINCT FROM v_erased
           OR v_existing.target_id IS DISTINCT FROM CASE WHEN v_erased THEN NULL ELSE v_target END
           OR v_existing.parent_visitor_id IS DISTINCT FROM CASE WHEN v_erased THEN NULL ELSE v_parent END
         ) THEN
        RAISE EXCEPTION 'portability lineage capture denied' USING ERRCODE = '42501';
      END IF;
    END IF;
  END LOOP;

  PERFORM pg_catalog.set_config('app.workspace_id', coalesce(v_previous, ''), true);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config('app.workspace_id', coalesce(v_previous, ''), true);
  RAISE;
END;
$$;

CREATE CONSTRAINT TRIGGER portability_capture_import_lineage
  AFTER UPDATE ON public.portability_jobs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.kind = 'import' AND NEW.state = 'completed' AND NEW.phase = 'done')
  EXECUTE FUNCTION public.portability_capture_import_lineage();

ALTER FUNCTION public.portability_capture_import_lineage() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_capture_import_lineage() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_capture_import_lineage() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_capture_import_lineage() FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_capture_import_lineage() FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_capture_import_lineage() FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_capture_import_lineage() FROM osc_privacy;

CREATE FUNCTION public.portability_lineage_privacy_barrier()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_previous text := pg_catalog.current_setting('app.workspace_id', true);
  v_ws uuid;
  v_kind text;
  v_subject uuid;
  v_state text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR TG_TABLE_SCHEMA IS DISTINCT FROM 'public'
     OR TG_TABLE_NAME IS DISTINCT FROM 'privacy_jobs' THEN
    RAISE EXCEPTION 'portability lineage barrier denied' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.set_config('app.workspace_id', NEW.workspace_id::text, true);

  SELECT jobs.workspace_id, jobs.subject_kind, jobs.subject_id, jobs.state
    INTO v_ws, v_kind, v_subject, v_state
  FROM public.privacy_jobs AS jobs
  WHERE jobs.id = NEW.id;

  IF NOT FOUND
     OR v_ws IS NULL
     OR v_ws IS DISTINCT FROM NEW.workspace_id
     OR v_kind IS DISTINCT FROM NEW.subject_kind
     OR v_subject IS DISTINCT FROM NEW.subject_id
     OR v_state IS DISTINCT FROM NEW.state
     OR v_kind NOT IN ('visitor', 'range', 'workspace') THEN
    RAISE EXCEPTION 'portability lineage barrier denied' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.set_config('app.workspace_id', v_ws::text, true);

  IF v_kind = 'workspace' THEN
    IF v_subject IS DISTINCT FROM v_ws THEN
      RAISE EXCEPTION 'portability lineage barrier denied' USING ERRCODE = '42501';
    END IF;

    DELETE FROM public.portability_import_lineage AS lineage
    WHERE lineage.workspace_id = v_ws;
  ELSIF v_kind = 'visitor' THEN
    IF v_subject IS NULL THEN
      RAISE EXCEPTION 'portability lineage barrier denied' USING ERRCODE = '42501';
    END IF;

    UPDATE public.portability_import_lineage_maps AS maps
    SET target_id = NULL,
        parent_visitor_id = NULL,
        erased = true
    WHERE maps.workspace_id = v_ws
      AND (
        (maps.entity = 'visitors' AND maps.target_id = v_subject)
        OR (maps.entity = 'conversations' AND maps.parent_visitor_id = v_subject)
      );
  END IF;

  PERFORM pg_catalog.set_config('app.workspace_id', coalesce(v_previous, ''), true);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config('app.workspace_id', coalesce(v_previous, ''), true);
  RAISE;
END;
$$;

CREATE TRIGGER portability_lineage_privacy_barrier
  AFTER INSERT OR UPDATE OF state ON public.privacy_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_lineage_privacy_barrier();

ALTER FUNCTION public.portability_lineage_privacy_barrier() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_lineage_privacy_barrier() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_lineage_privacy_barrier() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_lineage_privacy_barrier() FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_lineage_privacy_barrier() FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_lineage_privacy_barrier() FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_lineage_privacy_barrier() FROM osc_privacy;

CREATE FUNCTION public.portability_completed_import_gc(p_job uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_bytes text;
  v_actual bigint;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget AS budget
  WHERE budget.singleton
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  SELECT q.*
    INTO j
  FROM public.portability_jobs AS q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;

  SELECT lineage.*
    INTO v_lineage
  FROM public.portability_import_lineage AS lineage
  WHERE lineage.import_job_id = p_job
    AND lineage.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_objects AS objects
    WHERE objects.job_id = p_job
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_writers AS writers
    WHERE writers.job_id = p_job
  ) THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  IF j.id IS NULL THEN
    RETURN true;
  END IF;

  v_bytes := j.import_activation_receipt->>'actualBytes';

  IF j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'completed'
     OR j.phase IS DISTINCT FROM 'done'
     OR j.temporary_byte_cap IS NOT NULL
     OR j.quota_reservation_id IS NULL
     OR j.archive_hash IS NULL
     OR v_bytes IS NULL
     OR v_bytes !~ '^(0|[1-9][0-9]{0,18})$'
     OR v_lineage.enrollment_id IS DISTINCT FROM j.import_enrollment_id
     OR v_lineage.requested_at IS DISTINCT FROM j.created_at
     OR v_lineage.activation_receipt IS DISTINCT FROM j.import_activation_receipt
     OR (v_lineage.authority - 'through') IS DISTINCT FROM (j.import_authority - 'through') THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  v_actual := v_bytes::bigint;
  IF NOT public.portability_import_quota_committed(j.id, j.quota_reservation_id, v_actual) THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.portability_rows AS rows
  WHERE rows.job_id = p_job
    AND rows.workspace_id = v_ws;

  DELETE FROM public.portability_idmaps AS mapped
  WHERE mapped.job_id = p_job
    AND mapped.workspace_id = v_ws;

  DELETE FROM public.portability_mapped_intents AS intents
  WHERE intents.job_id = p_job
    AND intents.workspace_id = v_ws;

  DELETE FROM public.portability_jobs AS jobs
  WHERE jobs.id = p_job
    AND jobs.workspace_id = v_ws
    AND jobs.kind = 'import'
    AND jobs.state = 'completed'
    AND jobs.phase = 'done';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability completed import gc denied' USING ERRCODE = '42501';
  END IF;

  RETURN true;
END;
$$;

ALTER FUNCTION public.portability_completed_import_gc(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_completed_import_gc(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_completed_import_gc(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_completed_import_gc(uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_completed_import_gc(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_completed_import_gc(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_completed_import_gc(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_completed_import_gc(uuid) TO osc_job;

UPDATE public.portability_jobs
SET state = state
WHERE kind = 'import'
  AND state = 'completed'
  AND phase = 'done'
  AND import_activation_receipt IS NOT NULL;

CREATE OR REPLACE FUNCTION public.transfer_target_receipt(
  p_job uuid,
  p_gate uuid,
  p_artifact uuid,
  p_object uuid,
  p_hash text,
  p_source uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_auth jsonb;
  v_receipt jsonb;
  v_quota jsonb;
  v_bytes text;
  v_live boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_job IS NULL
     OR p_gate IS NULL
     OR p_artifact IS NULL
     OR p_object IS NULL
     OR p_source IS NULL
     OR p_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$'
     OR p_source = v_ws THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  SELECT q.*
    INTO j
  FROM public.portability_jobs AS q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR SHARE;

  v_live := FOUND;

  IF v_live THEN
    v_auth := j.import_authority;
    v_receipt := j.import_activation_receipt;
    v_quota := j.protocol_quota;
  ELSE
    SELECT lineage.*
      INTO v_lineage
    FROM public.portability_import_lineage AS lineage
    WHERE lineage.import_job_id = p_job
      AND lineage.workspace_id = v_ws;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
    END IF;

    v_auth := v_lineage.authority;
    v_receipt := v_lineage.activation_receipt;
    v_quota := NULL;
  END IF;

  SELECT lineage.* INTO v_lineage
  FROM public.portability_import_lineage AS lineage
  WHERE lineage.import_job_id = p_job AND lineage.workspace_id = v_ws;
  IF FOUND THEN
    v_auth := v_lineage.authority;
    v_receipt := v_lineage.activation_receipt;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.portability_jobs replay
    WHERE replay.workspace_id = v_ws AND replay.kind = 'replay'
      AND replay.replay_import_id = p_job AND replay.state <> 'completed'
  ) THEN
    RAISE EXCEPTION 'transfer replay pending' USING ERRCODE = '42501';
  END IF;

  IF (v_live AND (
       j.kind IS DISTINCT FROM 'import'
       OR j.state IS DISTINCT FROM 'completed'
       OR j.phase IS DISTINCT FROM 'done'
       OR j.archive_hash IS DISTINCT FROM p_hash
       OR j.quota_reservation_id IS NULL
     ))
     OR v_auth IS NULL
     OR jsonb_typeof(v_auth) IS DISTINCT FROM 'object'
     OR v_receipt IS NULL
     OR jsonb_typeof(v_receipt) IS DISTINCT FROM 'object'
     OR (v_live AND (
       v_quota IS NULL
       OR jsonb_typeof(v_quota) IS DISTINCT FROM 'object'
     )) THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  IF v_auth->>'retirementId' IS DISTINCT FROM p_gate::text
     OR v_auth->>'sourceGateId' IS DISTINCT FROM p_gate::text
     OR v_auth->>'sourceArtifactId' IS DISTINCT FROM p_artifact::text
     OR v_auth->>'archiveObjectId' IS DISTINCT FROM p_object::text
     OR v_auth->>'archiveHash' IS DISTINCT FROM p_hash
     OR v_auth->>'targetWorkspaceId' IS DISTINCT FROM v_ws::text
     OR v_auth->>'sourceWorkspaceId' IS DISTINCT FROM p_source::text
     OR v_auth->>'sourceOriginId' IS NULL
     OR v_auth->>'sourceLedgerId' IS NULL
     OR v_auth->>'requiredFrom' IS NULL
     OR v_auth->>'snapshotAt' IS NULL
     OR jsonb_typeof(v_auth->'snapshotHead') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_auth->'through') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  v_bytes := v_receipt->>'actualBytes';
  IF v_receipt->>'jobId' IS DISTINCT FROM p_job::text
     OR v_receipt->>'archiveHash' IS DISTINCT FROM p_hash
     OR v_bytes IS NULL
     OR v_bytes !~ '^(0|[1-9][0-9]{0,18})$'
     OR v_receipt->>'fence' IS NULL
     OR v_receipt->>'reservationId' IS NULL
     OR (v_live AND (
       v_receipt->>'fence' IS DISTINCT FROM j.fence::text
       OR v_receipt->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
       OR v_quota->>'state' IS DISTINCT FROM 'committed'
       OR v_quota->>'boundArchiveHash' IS DISTINCT FROM p_hash
       OR v_quota->>'actualBytes' IS DISTINCT FROM v_bytes
       OR v_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     ))
     OR (v_live IS NOT TRUE AND (
       v_receipt->>'nonce' IS NULL
       OR v_receipt->>'nonce' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_receipt->>'fence' !~ '^(0|[1-9][0-9]{0,9})$'
       OR v_receipt->>'reservationId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     )) THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_mapped_intents AS mapped
    WHERE mapped.job_id = p_job
      AND mapped.workspace_id = v_ws
      AND mapped.replay_completed IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'transfer_target_receipt denied' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'job_id', to_jsonb(p_job),
    'authority', v_auth
  );
END;
$$;

ALTER FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid) TO osc_job;

-- Completed-import replay.
-- Durable replay worker jobs are claimed by the existing bounded
-- claim_portability_job (2 global / 1 per workspace). No new scheduler.
-- Workspace lock precedes every job lock. No global budget row and no payload table.
--
-- Parent requirements, deliberately not applied in this file:
--   privacy_purge_step must keep a job when matching portability_mapped_intents
--   remain and kind IN ('import', 'replay'); every other predicate stays as it is.
--   target_receipt must deny while any replay job for the import is still pending
--   (queued/running/retrying/cleaning/revoked) and must prefer
--   portability_import_lineage.authority even when the original import job exists.
-- This file does not update the original import job. Doing so would queue the
-- actual47 capture trigger; capture compares authority minus through and already
-- preserves erased maps, but the parent receipt path is the place that must
-- prefer lineage. Leaving the original job untouched keeps that trigger idle.

ALTER TABLE public.portability_jobs
  DROP CONSTRAINT portability_jobs_kind_check;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_kind_check
  CHECK (kind IN ('upload', 'export', 'validate', 'import', 'replay'));

ALTER TABLE public.portability_jobs
  DROP CONSTRAINT portability_jobs_import_enrollment_kind_chk;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_import_enrollment_kind_chk
  CHECK (import_enrollment_id IS NULL OR kind IN ('import', 'replay'));

ALTER TABLE public.portability_jobs
  ADD COLUMN replay_import_id uuid;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_replay_import_kind_chk
  CHECK (
    (kind = 'replay' AND replay_import_id IS NOT NULL)
    OR (kind IS DISTINCT FROM 'replay' AND replay_import_id IS NULL)
  );

COMMENT ON COLUMN public.portability_jobs.replay_import_id IS
  'Completed import whose retained lineage this replay job reads. Set only for kind replay. No FK: the original import job may already be gone, and a lineage FK would block workspace privacy erasure.';

CREATE UNIQUE INDEX portability_jobs_replay_pending_import_idx
  ON public.portability_jobs (workspace_id, replay_import_id)
  WHERE kind = 'replay'
    AND state IN ('queued', 'running', 'retrying', 'cleaning', 'revoked');

CREATE OR REPLACE FUNCTION public.portability_request_replay(
  p_import uuid,
  p_key uuid,
  p_member uuid,
  p_user text,
  p_requester text
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_mode text;
  v_lifecycle text;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_existing public.portability_jobs%ROWTYPE;
  v_authority jsonb;
  v_through jsonb;
  v_keys text[];
  v_request_hash text;
  v_job_id uuid;
  v_hash_re constant text := '^[0-9a-f]{64}$';
  v_cursor_re constant text := '^(0|[1-9][0-9]{0,39})$';
BEGIN
  IF current_user::text IS DISTINCT FROM 'osc_privacy'
     OR session_user::text IS DISTINCT FROM 'osc_tenant'
     OR public.tenant_id() IS NULL
     OR p_import IS NULL
     OR p_key IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_requester IS NULL
     OR p_requester !~ v_hash_re THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  v_workspace := public.tenant_id();
  v_request_hash := encode(digest('completed-replay:' || p_import::text, 'sha256'), 'hex');

  SELECT w.lifecycle, w.mode
  INTO v_lifecycle, v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND
     OR v_lifecycle IS DISTINCT FROM 'active'
     OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  PERFORM 1
  FROM public.memberships AS m
  WHERE m.id = p_member
    AND m.workspace_id = v_workspace
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('owner', 'admin');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  SELECT l.*
  INTO v_lineage
  FROM public.portability_import_lineage AS l
  WHERE l.import_job_id = p_import
    AND l.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND OR v_lineage.enrollment_id IS NULL THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  PERFORM 1
  FROM public.portability_transfer_enrollments AS e
  WHERE e.id = v_lineage.enrollment_id
    AND e.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  v_authority := v_lineage.authority;
  v_through := v_authority -> 'through';
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(v_authority) AS k;

  IF v_keys IS DISTINCT FROM ARRAY[
       'archiveHash', 'archiveObjectId', 'requiredFrom', 'retirementId',
       'snapshotAt', 'snapshotHead', 'sourceArtifactId', 'sourceGateId',
       'sourceLedgerId', 'sourceOriginId', 'sourceWorkspaceId',
       'targetWorkspaceId', 'through'
     ]::text[]
     OR jsonb_typeof(v_through) IS DISTINCT FROM 'object'
     OR (v_authority ->> 'archiveHash') !~ v_hash_re
     OR (v_through ->> 'cursor') !~ v_cursor_re
     OR (v_through ->> 'digest') !~ v_hash_re THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(v_through) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor', 'digest']::text[] THEN
    RAISE EXCEPTION 'portability authority required'
      USING ERRCODE = 'P0047';
  END IF;

  BEGIN
    IF (v_authority ->> 'targetWorkspaceId')::uuid IS DISTINCT FROM v_workspace
       OR (v_authority ->> 'sourceWorkspaceId')::uuid IS NULL
       OR (v_authority ->> 'sourceOriginId')::uuid IS NULL
       OR (v_authority ->> 'sourceLedgerId')::uuid IS NULL
       OR (v_authority ->> 'retirementId')::uuid IS NULL
       OR public.portability_import_timestamp(v_authority ->> 'requiredFrom') IS NULL THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
    END IF;
  EXCEPTION
    WHEN invalid_text_representation OR data_exception THEN
      RAISE EXCEPTION 'portability authority required'
        USING ERRCODE = 'P0047';
  END;

  SELECT j.*
  INTO v_existing
  FROM public.portability_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.requester_membership_id = p_member
    AND j.kind = 'replay'
    AND j.idempotency_key = p_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.request_hash IS DISTINCT FROM v_request_hash
       OR v_existing.requester_hash IS DISTINCT FROM p_requester
       OR v_existing.replay_import_id IS DISTINCT FROM p_import THEN
      RAISE EXCEPTION 'replay request changed'
        USING ERRCODE = '23505';
    END IF;
    RETURN v_existing.id;
  END IF;

  PERFORM 1
  FROM public.portability_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.kind = 'replay'
    AND j.replay_import_id = p_import
    AND j.state IN ('queued', 'running', 'retrying', 'cleaning', 'revoked')
  FOR UPDATE;

  IF FOUND THEN
    RAISE EXCEPTION 'replay already pending'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.portability_jobs (
    workspace_id,
    kind,
    state,
    phase,
    requester_membership_id,
    requester_hash,
    request_hash,
    idempotency_key,
    archive_hash,
    import_authority,
    import_enrollment_id,
    replay_import_id,
    retirement_id,
    source_workspace_id,
    source_origin_id,
    source_ledger_id,
    required_from,
    through_cursor,
    through_digest
  ) VALUES (
    v_workspace,
    'replay',
    'queued',
    'apply',
    p_member,
    p_requester,
    v_request_hash,
    p_key,
    v_authority ->> 'archiveHash',
    v_authority,
    v_lineage.enrollment_id,
    p_import,
    (v_authority ->> 'retirementId')::uuid,
    (v_authority ->> 'sourceWorkspaceId')::uuid,
    (v_authority ->> 'sourceOriginId')::uuid,
    (v_authority ->> 'sourceLedgerId')::uuid,
    public.portability_import_timestamp(v_authority ->> 'requiredFrom'),
    (v_through ->> 'cursor')::numeric,
    v_through ->> 'digest'
  )
  RETURNING id INTO v_job_id;

  RETURN v_job_id;
EXCEPTION
  WHEN unique_violation THEN
    SELECT j.id
    INTO v_job_id
    FROM public.portability_jobs AS j
    WHERE j.workspace_id = v_workspace
      AND j.requester_membership_id = p_member
      AND j.kind = 'replay'
      AND j.idempotency_key = p_key
      AND j.request_hash = v_request_hash
      AND j.requester_hash = p_requester
      AND j.replay_import_id = p_import;
    IF v_job_id IS NULL THEN
      RAISE EXCEPTION 'replay request changed'
        USING ERRCODE = '23505';
    END IF;
    RETURN v_job_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_replay_context(
  p_job uuid,
  p_fence integer
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_mode text;
  v_job public.portability_jobs%ROWTYPE;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_authority jsonb;
BEGIN
  IF current_user::text IS DISTINCT FROM 'osc_privacy'
     OR session_user::text IS DISTINCT FROM 'osc_job'
     OR public.tenant_id() IS NULL
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_fence < 0 THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();

  SELECT w.lifecycle, w.mode
  INTO v_lifecycle, v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND
     OR v_lifecycle IS DISTINCT FROM 'active'
     OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  SELECT j.*
  INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.kind IS DISTINCT FROM 'replay'
     OR v_job.state IS DISTINCT FROM 'running'
     OR v_job.phase IS DISTINCT FROM 'apply'
     OR v_job.fence IS DISTINCT FROM p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.replay_import_id IS NULL
     OR v_job.import_enrollment_id IS NULL
     OR v_job.import_authority IS NULL
     OR v_job.source_workspace_id IS NULL
     OR v_job.source_origin_id IS NULL
     OR v_job.source_ledger_id IS NULL
     OR v_job.through_cursor IS NULL
     OR v_job.through_digest IS NULL THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.memberships AS m
    WHERE m.id = v_job.requester_membership_id
      AND m.workspace_id = v_workspace
      AND m.user_id IS NOT NULL
      AND m.state = 'active'
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  SELECT l.*
  INTO v_lineage
  FROM public.portability_import_lineage AS l
  WHERE l.import_job_id = v_job.replay_import_id
    AND l.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND OR v_lineage.enrollment_id IS NULL THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_transfer_enrollments AS e
  WHERE e.id = v_lineage.enrollment_id
    AND e.workspace_id = v_workspace
    AND e.id = v_job.import_enrollment_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  v_authority := v_lineage.authority;

  BEGIN
    IF (v_authority ->> 'sourceWorkspaceId')::uuid IS DISTINCT FROM v_job.source_workspace_id
       OR (v_authority ->> 'sourceOriginId')::uuid IS DISTINCT FROM v_job.source_origin_id
       OR (v_authority ->> 'sourceLedgerId')::uuid IS DISTINCT FROM v_job.source_ledger_id
       OR (v_authority ->> 'retirementId')::uuid IS DISTINCT FROM v_job.retirement_id
       OR (v_authority ->> 'targetWorkspaceId')::uuid IS DISTINCT FROM v_workspace
       OR (v_authority ->> 'archiveHash') IS DISTINCT FROM v_job.archive_hash
       OR v_job.required_from IS DISTINCT FROM public.portability_import_timestamp(v_authority ->> 'requiredFrom')
       OR v_job.replay_import_id IS DISTINCT FROM v_lineage.import_job_id
       OR v_job.import_enrollment_id IS DISTINCT FROM v_lineage.enrollment_id THEN
      RAISE EXCEPTION 'portability replay refused'
        USING ERRCODE = '42501';
    END IF;
  EXCEPTION
    WHEN invalid_text_representation OR data_exception THEN
      RAISE EXCEPTION 'portability replay refused'
        USING ERRCODE = '42501';
  END;

  RETURN jsonb_build_object(
    'import_job_id', v_lineage.import_job_id,
    'requested_at', v_lineage.requested_at,
    'authority', v_lineage.authority,
    'enrollment_id', v_lineage.enrollment_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_replay_bind(
  p_job uuid,
  p_fence integer,
  p_proof jsonb
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_through jsonb;
  v_keys text[];
  v_cursor numeric;
  v_hash_re constant text := '^[0-9a-f]{64}$';
  v_cursor_re constant text := '^(0|[1-9][0-9]{0,39})$';
BEGIN
  PERFORM public.portability_replay_context(p_job, p_fence);

  IF p_proof IS NULL
     OR jsonb_typeof(p_proof) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(p_proof::text) > 8192 THEN
    RAISE EXCEPTION 'invalid replay proof'
      USING ERRCODE = '22023';
  END IF;

  v_workspace := public.tenant_id();

  SELECT j.*
  INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  SELECT l.*
  INTO v_lineage
  FROM public.portability_import_lineage AS l
  WHERE l.import_job_id = v_job.replay_import_id
    AND l.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(p_proof) AS k;
  IF v_keys IS DISTINCT FROM ARRAY[
       'archiveHash', 'archiveObjectId', 'requiredFrom', 'retirementId',
       'snapshotAt', 'snapshotHead', 'sourceArtifactId', 'sourceGateId',
       'sourceLedgerId', 'sourceOriginId', 'sourceWorkspaceId',
       'targetWorkspaceId', 'through'
     ]::text[] THEN
    RAISE EXCEPTION 'invalid replay proof'
      USING ERRCODE = '22023';
  END IF;

  v_through := p_proof -> 'through';
  IF jsonb_typeof(v_through) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid replay proof'
      USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(v_through) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor', 'digest']::text[]
     OR (v_through ->> 'cursor') !~ v_cursor_re
     OR (v_through ->> 'digest') !~ v_hash_re THEN
    RAISE EXCEPTION 'invalid replay proof'
      USING ERRCODE = '22023';
  END IF;

  IF (p_proof - 'through') IS DISTINCT FROM (v_lineage.authority - 'through') THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_cursor := (v_through ->> 'cursor')::numeric;
  EXCEPTION
    WHEN invalid_text_representation OR data_exception THEN
      RAISE EXCEPTION 'invalid replay proof'
        USING ERRCODE = '22023';
  END;

  IF v_job.through_cursor IS NULL
     OR v_cursor < v_job.through_cursor
     OR (
       v_cursor = v_job.through_cursor
       AND (v_through ->> 'digest') IS DISTINCT FROM v_job.through_digest
     ) THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs AS j
  SET import_authority = p_proof,
      through_cursor = v_cursor,
      through_digest = v_through ->> 'digest'
  WHERE j.id = v_job.id
    AND j.workspace_id = v_workspace
    AND j.kind = 'replay'
    AND j.state = 'running'
    AND j.phase = 'apply'
    AND j.fence = p_fence
    AND j.lease_until > pg_catalog.clock_timestamp();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_replay_resolve(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_source uuid
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_import uuid;
  v_salt bytea;
  v_target uuid;
BEGIN
  PERFORM public.portability_replay_context(p_job, p_fence);

  IF p_entity IS NULL OR p_entity NOT IN ('visitors', 'conversations') THEN
    RAISE EXCEPTION 'invalid replay entity'
      USING ERRCODE = '22023';
  END IF;
  IF p_source IS NULL THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();

  SELECT j.replay_import_id, l.map_salt
  INTO v_import, v_salt
  FROM public.portability_jobs AS j
  JOIN public.portability_import_lineage AS l
    ON l.import_job_id = j.replay_import_id
   AND l.workspace_id = j.workspace_id
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace;

  IF NOT FOUND OR v_salt IS NULL THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  SELECT m.target_id
  INTO v_target
  FROM public.portability_import_lineage_maps AS m
  WHERE m.import_job_id = v_import
    AND m.workspace_id = v_workspace
    AND m.entity = p_entity
    AND m.erased = false
    AND m.target_id IS NOT NULL
    AND m.source_hash = encode(
      hmac(convert_to(p_entity || ':' || p_source::text, 'UTF8'), v_salt, 'sha256'),
      'hex'
    );

  RETURN v_target;
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_replay_associate(
  p_job uuid,
  p_fence integer,
  p_source_record jsonb,
  p_target_intent jsonb
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_lineage public.portability_import_lineage%ROWTYPE;
  v_intent jsonb;
  v_receipt jsonb;
  v_subject jsonb;
  v_target_subject jsonb;
  v_keys text[];
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
  v_hash_re constant text := '^[0-9a-f]{64}$';
  v_cursor_re constant text := '^(0|[1-9][0-9]{0,39})$';
  v_seq_re constant text := '^(0|[1-9][0-9]{0,18})$';
  v_source_intent uuid;
  v_entity text;
  v_source_id text;
  v_target_id uuid;
  v_expected uuid;
  v_requested text;
  v_source_at timestamptz;
  v_existing public.portability_mapped_intents%ROWTYPE;
BEGIN
  IF current_user::text IS DISTINCT FROM 'osc_privacy'
     OR session_user::text IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_replay_associate denied'
      USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_source_record IS NULL OR p_target_intent IS NULL
     OR jsonb_typeof(p_source_record) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_target_intent) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(p_source_record::text) > 65536
     OR pg_catalog.octet_length(p_target_intent::text) > 8192 THEN
    RAISE EXCEPTION 'portability_replay_associate denied'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.portability_replay_context(p_job, p_fence);

  v_ws := public.tenant_id();

  SELECT *
  INTO j
  FROM public.portability_jobs
  WHERE id = p_job
    AND workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'replay'
     OR j.state IS DISTINCT FROM 'running'
     OR j.phase IS DISTINCT FROM 'apply'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.import_authority IS NULL
     OR j.source_workspace_id IS NULL
     OR j.source_ledger_id IS NULL
     OR j.through_cursor IS NULL
     OR j.through_digest IS NULL
     OR j.replay_import_id IS NULL THEN
    RAISE EXCEPTION 'portability_replay_associate denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT l.*
  INTO v_lineage
  FROM public.portability_import_lineage AS l
  WHERE l.import_job_id = j.replay_import_id
    AND l.workspace_id = v_ws
  FOR SHARE;

  IF NOT FOUND OR v_lineage.enrollment_id IS NULL OR v_lineage.map_salt IS NULL THEN
    RAISE EXCEPTION 'portability_replay_associate denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_source_record) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['intent', 'receipt']::text[] THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  v_intent := p_source_record -> 'intent';
  v_receipt := p_source_record -> 'receipt';
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_intent) AS k;
  IF v_keys IS DISTINCT FROM ARRAY[
    'command_key_id', 'deleted_command_hashes', 'id', 'origin_id',
    'requested_at', 'subject', 'version', 'workspace_id'
  ]::text[] OR v_intent ->> 'version' IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_receipt) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor', 'digest', 'ledger_id']::text[] THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  IF (v_intent ->> 'id') !~ v_uuid_re
     OR (v_intent ->> 'origin_id') !~ v_uuid_re
     OR (v_intent ->> 'workspace_id') !~ v_uuid_re
     OR (v_intent ->> 'command_key_id') !~ v_uuid_re
     OR (v_receipt ->> 'ledger_id') !~ v_uuid_re
     OR (v_receipt ->> 'cursor') !~ v_cursor_re
     OR (v_receipt ->> 'digest') !~ v_hash_re
     OR jsonb_typeof(v_intent -> 'deleted_command_hashes') IS DISTINCT FROM 'array'
     OR jsonb_array_length(v_intent -> 'deleted_command_hashes') > 1000 THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(v_intent -> 'deleted_command_hashes') AS h(item)
    GROUP BY h.item
    HAVING pg_catalog.count(*) > 1 OR h.item !~ v_hash_re
  ) THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  IF (v_intent ->> 'origin_id')::uuid IS DISTINCT FROM (j.import_authority ->> 'sourceOriginId')::uuid
     OR (v_intent ->> 'workspace_id')::uuid IS DISTINCT FROM j.source_workspace_id
     OR (v_intent ->> 'workspace_id')::uuid IS DISTINCT FROM (j.import_authority ->> 'sourceWorkspaceId')::uuid
     OR (v_receipt ->> 'ledger_id')::uuid IS DISTINCT FROM (j.import_authority ->> 'sourceLedgerId')::uuid
     OR (v_receipt ->> 'ledger_id')::uuid IS DISTINCT FROM j.source_ledger_id THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  END IF;

  IF (v_receipt ->> 'cursor')::numeric > j.through_cursor
     OR (
       (v_receipt ->> 'cursor')::numeric = j.through_cursor
       AND v_receipt ->> 'digest' IS DISTINCT FROM j.through_digest
     ) THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  END IF;

  v_subject := v_intent -> 'subject';
  IF jsonb_typeof(v_subject) IS DISTINCT FROM 'object' OR v_subject ->> 'kind' IS NULL THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  IF v_subject ->> 'kind' = 'workspace' THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  ELSIF v_subject ->> 'kind' = 'visitor' THEN
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['kind', 'visitor_id']::text[]
       OR (v_subject ->> 'visitor_id') !~ v_uuid_re THEN
      RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
    END IF;
    v_entity := 'visitors';
    v_source_id := v_subject ->> 'visitor_id';
  ELSIF v_subject ->> 'kind' = 'range' THEN
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['conversation_id', 'cutoff', 'kind', 'through_seq']::text[]
       OR (v_subject ->> 'conversation_id') !~ v_uuid_re
       OR (v_subject ->> 'through_seq') !~ v_seq_re
       OR ((v_subject ->> 'through_seq')::numeric > 9223372036854775807) THEN
      RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
    END IF;
    PERFORM public.portability_import_timestamp(v_subject ->> 'cutoff');
    v_entity := 'conversations';
    v_source_id := v_subject ->> 'conversation_id';
  ELSE
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_target_intent) AS k;
  IF v_keys IS DISTINCT FROM ARRAY[
    'command_key_id', 'deleted_command_hashes', 'id', 'origin_id',
    'requested_at', 'subject', 'version', 'workspace_id'
  ]::text[]
     OR p_target_intent ->> 'version' IS DISTINCT FROM '1'
     OR (p_target_intent ->> 'id') !~ v_uuid_re
     OR (p_target_intent ->> 'origin_id') !~ v_uuid_re
     OR (p_target_intent ->> 'command_key_id') !~ v_uuid_re
     OR (p_target_intent ->> 'workspace_id')::uuid IS DISTINCT FROM v_ws
     OR jsonb_typeof(p_target_intent -> 'deleted_command_hashes') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_target_intent -> 'deleted_command_hashes') IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  v_requested := pg_catalog.to_char(
    pg_catalog.date_trunc('milliseconds', v_lineage.requested_at AT TIME ZONE 'UTC'),
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  );
  IF p_target_intent ->> 'requested_at' IS DISTINCT FROM v_requested THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  END IF;

  v_target_subject := p_target_intent -> 'subject';
  IF v_entity = 'visitors' THEN
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_target_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['kind', 'visitor_id']::text[]
       OR v_target_subject ->> 'kind' IS DISTINCT FROM 'visitor'
       OR (v_target_subject ->> 'visitor_id') !~ v_uuid_re THEN
      RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_target_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['conversation_id', 'cutoff', 'kind', 'through_seq']::text[]
       OR v_target_subject ->> 'kind' IS DISTINCT FROM 'range'
       OR v_target_subject ->> 'cutoff' IS DISTINCT FROM v_subject ->> 'cutoff'
       OR v_target_subject ->> 'through_seq' IS DISTINCT FROM v_subject ->> 'through_seq' THEN
      RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_source_intent := (v_intent ->> 'id')::uuid;
  v_source_at := public.portability_import_timestamp(v_intent ->> 'requested_at');
  v_expected := public.portability_import_mapped_intent_id(j.replay_import_id, v_source_intent, v_ws);
  IF (p_target_intent ->> 'id')::uuid IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  END IF;

  -- Exact stored association wins before the lineage map lookup, so a retry
  -- still matches after a visitor barrier has erased the map. Reconcile finishes it.
  SELECT *
  INTO v_existing
  FROM public.portability_mapped_intents
  WHERE job_id = p_job
    AND source_intent = v_source_intent
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.workspace_id = v_ws
       AND v_existing.target_intent = v_expected
       AND v_existing.source_receipt_cursor = (v_receipt ->> 'cursor')::numeric
       AND v_existing.source_receipt_digest = v_receipt ->> 'digest'
       AND v_existing.target_subject = v_target_subject
       AND v_existing.source_requested_at IS NOT DISTINCT FROM v_source_at THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'mapped intent changed' USING ERRCODE = '23505';
  END IF;

  SELECT m.target_id
  INTO v_target_id
  FROM public.portability_import_lineage_maps AS m
  WHERE m.import_job_id = j.replay_import_id
    AND m.workspace_id = v_ws
    AND m.entity = v_entity
    AND m.erased = false
    AND m.target_id IS NOT NULL
    AND m.source_hash = encode(
      hmac(convert_to(v_entity || ':' || v_source_id, 'UTF8'), v_lineage.map_salt, 'sha256'),
      'hex'
    );

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  END IF;

  IF v_entity = 'visitors' THEN
    IF (v_target_subject ->> 'visitor_id')::uuid IS DISTINCT FROM v_target_id THEN
      RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
    END IF;
  ELSIF (v_target_subject ->> 'conversation_id')::uuid IS DISTINCT FROM v_target_id THEN
    RAISE EXCEPTION 'portability_replay_associate denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.portability_mapped_intents (
    job_id, workspace_id, source_intent, target_intent,
    source_receipt_cursor, source_receipt_digest,
    target_subject, source_requested_at, replay_completed
  ) VALUES (
    p_job, v_ws, v_source_intent, v_expected,
    (v_receipt ->> 'cursor')::numeric, v_receipt ->> 'digest',
    v_target_subject, v_source_at, false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_replay_complete(
  p_job uuid,
  p_fence integer,
  p_proof jsonb
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_import uuid;
BEGIN
  PERFORM public.portability_replay_context(p_job, p_fence);

  IF p_proof IS NULL OR jsonb_typeof(p_proof) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid replay proof'
      USING ERRCODE = '22023';
  END IF;

  v_workspace := public.tenant_id();

  SELECT j.*
  INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.import_authority IS DISTINCT FROM p_proof
     OR v_job.replay_import_id IS NULL THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  v_import := v_job.replay_import_id;

  -- replay_completed is not acceptance. import_replayed keeps subject_id on the
  -- completed privacy job, so the same subject id is required here.
  PERFORM 1
  FROM public.portability_mapped_intents AS mi
  WHERE mi.job_id = p_job
    AND mi.workspace_id = v_workspace
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM public.portability_mapped_intents AS mi
    WHERE mi.job_id = p_job
      AND mi.workspace_id = v_workspace
      AND NOT EXISTS (
        SELECT 1
        FROM public.privacy_jobs AS pj
        WHERE pj.id = mi.target_intent
          AND pj.workspace_id = v_workspace
          AND pj.state = 'completed'
          AND pj.receipt IS NOT NULL
          AND jsonb_typeof(pj.receipt) = 'object'
          AND pj.subject_kind = mi.target_subject ->> 'kind'
          AND pj.subject_id::text = CASE mi.target_subject ->> 'kind'
            WHEN 'visitor' THEN mi.target_subject ->> 'visitor_id'
            WHEN 'range' THEN mi.target_subject ->> 'conversation_id'
            ELSE NULL
          END
          AND (
            mi.target_subject ->> 'kind' = 'visitor'
            OR (
              pj.cutoff IS NOT DISTINCT FROM public.portability_import_timestamp(mi.target_subject ->> 'cutoff')
              AND pj.through_seq::numeric = (mi.target_subject ->> 'through_seq')::numeric
            )
          )
      )
  ) THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_import_lineage AS l
  SET authority = p_proof
  WHERE l.import_job_id = v_import
    AND l.workspace_id = v_workspace
    AND (l.authority - 'through') IS NOT DISTINCT FROM (p_proof - 'through');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.portability_mapped_intents AS mi
  WHERE mi.job_id = p_job
    AND mi.workspace_id = v_workspace;

  UPDATE public.portability_jobs AS j
  SET state = 'completed',
      phase = 'done',
      finished_at = pg_catalog.clock_timestamp(),
      lease_until = NULL
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
    AND j.kind = 'replay'
    AND j.state = 'running'
    AND j.phase = 'apply'
    AND j.fence = p_fence
    AND j.lease_until > pg_catalog.clock_timestamp();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability replay refused'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.portability_request_replay(uuid, uuid, uuid, text, text) IS
  'Tenant replay admission. Locks the active self-hosted workspace first, requires an owner or admin membership, and opens one queued apply job from retained import lineage. Same member and idempotency key returns the existing job. A changed request hash raises 23505. Another key while a replay for that import is pending raises 23505. A completed replay allows a new key. No quota, files, or audit callback.';

COMMENT ON FUNCTION public.portability_replay_context(uuid, integer) IS
  'Job-role replay capability. Locks the active self-hosted workspace before the running apply job. Returns the retained import id, original requested_at, lineage authority, and enrollment id. No maps and no credentials.';

COMMENT ON FUNCTION public.portability_replay_bind(uuid, integer, jsonb) IS
  'Job-role closure of replay through-coordinates. The thirteen authority keys must match retained lineage except through. Through may move forward; an equal cursor must keep the same digest. Updates the replay job only, not lineage.';

COMMENT ON FUNCTION public.portability_replay_resolve(uuid, integer, text, uuid) IS
  'Job-role HMAC lookup of a visitor or conversation in retained lineage maps. Returns NULL when the source is outside the archive or the map is erased. Does not persist the source id.';

COMMENT ON FUNCTION public.portability_replay_associate(uuid, integer, jsonb, jsonb) IS
  'Job-role replay association. Same closed source record and cut rules as import associate, without quota or a staging receipt. Target ids come from the lineage map. requested_at and the deterministic intent id use the original import. An exact existing row returns before the map lookup so an erased map does not block reconcile.';

COMMENT ON FUNCTION public.portability_replay_complete(uuid, integer, jsonb) IS
  'Job-role replay completion in one transaction. Requires job.import_authority to equal the proof and a completed privacy_jobs receipt for every mapped subject. Does not trust replay_completed. Copies the proof onto lineage authority, deletes mapped intents, and finishes the replay job. Does not update the original import job and does not mint quota.';

ALTER FUNCTION public.portability_request_replay(uuid, uuid, uuid, text, text)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_replay_context(uuid, integer)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_replay_bind(uuid, integer, jsonb)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_replay_resolve(uuid, integer, text, uuid)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_replay_associate(uuid, integer, jsonb, jsonb)
  OWNER TO osc_privacy;
ALTER FUNCTION public.portability_replay_complete(uuid, integer, jsonb)
  OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_request_replay(uuid, uuid, uuid, text, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_replay_context(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_replay_bind(uuid, integer, jsonb)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_replay_resolve(uuid, integer, text, uuid)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_replay_associate(uuid, integer, jsonb, jsonb)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_replay_complete(uuid, integer, jsonb)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_request_replay(uuid, uuid, uuid, text, text)
  TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_replay_context(uuid, integer)
  TO osc_privacy, osc_job;
GRANT EXECUTE ON FUNCTION public.portability_replay_bind(uuid, integer, jsonb)
  TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_replay_resolve(uuid, integer, text, uuid)
  TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_replay_associate(uuid, integer, jsonb, jsonb)
  TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_replay_complete(uuid, integer, jsonb)
  TO osc_job;

GRANT EXECUTE ON FUNCTION public.portability_import_timestamp(text)
  TO osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_import_mapped_intent_id(uuid, uuid, uuid)
  TO osc_privacy;

-- Preserve only the exact associated replay job during mapped target erasure.
CREATE OR REPLACE FUNCTION public.privacy_purge_step(p_id uuid, p_fence integer)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  j public.privacy_jobs%ROWTYPE;
  v_tenant uuid;
  v_keep uuid;
  v_proc integer;
  n integer;
BEGIN
  v_tenant := public.tenant_id();
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'tenant missing' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.workspaces w WHERE w.id = v_tenant FOR UPDATE;
  SELECT * INTO j
  FROM public.privacy_jobs
  WHERE id = p_id AND workspace_id = v_tenant
  FOR UPDATE;
  IF j.id IS NULL THEN
    RAISE EXCEPTION 'job missing' USING ERRCODE = 'P0002';
  END IF;
  IF j.fence <> p_fence OR j.workspace_id IS DISTINCT FROM v_tenant THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  IF j.subject_kind = 'workspace' AND j.subject_id IS DISTINCT FROM j.workspace_id THEN
    RAISE EXCEPTION 'workspace subject' USING ERRCODE = '55000';
  END IF;
  IF j.subject_kind NOT IN ('workspace', 'visitor', 'range') THEN
    RAISE EXCEPTION 'subject kind' USING ERRCODE = '55000';
  END IF;
  INSERT INTO public.privacy_execution_context (backend_pid, xid, job_id, fence)
  VALUES (pg_catalog.pg_backend_pid(), pg_catalog.txid_current(), p_id, p_fence)
  ON CONFLICT (backend_pid) DO UPDATE
    SET xid = EXCLUDED.xid, job_id = EXCLUDED.job_id, fence = EXCLUDED.fence;
  IF NOT public.privacy_context_current(j.workspace_id) THEN
    RAISE EXCEPTION 'privacy context required' USING ERRCODE = '42501';
  END IF;
  IF NOT public.privacy_job_current(p_id, p_fence) THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', j.workspace_id::text, true);
  v_proc := j.processed;
  v_keep := NULL;
  IF j.subject_kind IN ('visitor', 'range') THEN
    SELECT mi.job_id INTO v_keep
    FROM public.portability_mapped_intents mi
    JOIN public.portability_jobs pj
      ON pj.id = mi.job_id AND pj.workspace_id = mi.workspace_id
    WHERE mi.workspace_id = j.workspace_id
      AND mi.target_intent = j.id
      AND pj.kind IN ('import', 'replay')
      AND pj.workspace_id = j.workspace_id
    LIMIT 1;
  END IF;

  UPDATE public.portability_jobs pj
  SET state = 'revoked',
      phase = 'cleanup',
      lease_until = NULL,
      due_at = pg_catalog.clock_timestamp()
  WHERE pj.workspace_id = j.workspace_id
    AND pj.id IS DISTINCT FROM v_keep
    AND NOT (pj.state = 'revoked' AND pj.phase = 'done');

  UPDATE public.portability_objects o
  SET state = 'deleting'
  WHERE o.ctid IN (
    SELECT o2.ctid
    FROM public.portability_objects o2
    WHERE o2.workspace_id = j.workspace_id
      AND o2.state IN ('registered', 'ready')
      AND (
        o2.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND o2.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND o2.conversation_id = j.subject_id
          AND o2.message_created_at IS NOT NULL
          AND o2.message_created_at < j.cutoff
          AND o2.tombstone_seq IS NOT NULL
          AND o2.tombstone_seq <= j.through_seq
        )
      )
    LIMIT 500
  );

  INSERT INTO public.privacy_object_deletions (job_id, workspace_id, object_key, done)
  SELECT p_id, j.workspace_id, o.object_key, false
  FROM public.portability_objects o
  WHERE o.workspace_id = j.workspace_id
    AND o.state <> 'deleted'
    AND (
      o.job_id IS DISTINCT FROM v_keep
      OR (j.subject_kind = 'visitor' AND o.visitor_id = j.subject_id)
      OR (
        j.subject_kind = 'range'
        AND j.cutoff IS NOT NULL
        AND j.through_seq IS NOT NULL
        AND o.conversation_id = j.subject_id
        AND o.message_created_at IS NOT NULL
        AND o.message_created_at < j.cutoff
        AND o.tombstone_seq IS NOT NULL
        AND o.tombstone_seq <= j.through_seq
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.privacy_object_deletions d
      WHERE d.job_id = p_id AND d.workspace_id = j.workspace_id AND d.object_key = o.object_key
    )
  LIMIT 500;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_writers w
    JOIN public.portability_objects o
      ON o.job_id = w.job_id AND o.object_key = w.object_key AND o.workspace_id = w.workspace_id
    WHERE w.workspace_id = j.workspace_id
      AND w.state IN ('writing', 'unknown')
      AND (
        w.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND o.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND o.conversation_id = j.subject_id
          AND o.message_created_at IS NOT NULL
          AND o.message_created_at < j.cutoff
          AND o.tombstone_seq IS NOT NULL
          AND o.tombstone_seq <= j.through_seq
        )
      )
  ) THEN
    UPDATE public.privacy_jobs SET phase = 'drain' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'drain', 'processed', v_proc);
  END IF;

  IF n > 0 OR EXISTS (
    SELECT 1
    FROM public.portability_objects o
    WHERE o.workspace_id = j.workspace_id
      AND o.state <> 'deleted'
      AND (
        o.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND o.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND o.conversation_id = j.subject_id
          AND o.message_created_at IS NOT NULL
          AND o.message_created_at < j.cutoff
          AND o.tombstone_seq IS NOT NULL
          AND o.tombstone_seq <= j.through_seq
        )
      )
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.privacy_object_deletions d
          WHERE d.job_id = p_id AND d.workspace_id = j.workspace_id AND d.object_key = o.object_key
        )
        OR EXISTS (
          SELECT 1 FROM public.privacy_object_deletions d
          WHERE d.job_id = p_id AND d.workspace_id = j.workspace_id AND d.object_key = o.object_key AND NOT d.done
        )
      )
  ) THEN
    UPDATE public.privacy_jobs SET phase = 'objects' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'objects', 'processed', v_proc);
  END IF;

  DELETE FROM public.portability_writers w
  WHERE w.ctid IN (
    SELECT w2.ctid
    FROM public.portability_writers w2
    JOIN public.portability_objects o
      ON o.job_id = w2.job_id AND o.object_key = w2.object_key AND o.workspace_id = w2.workspace_id
    WHERE w2.workspace_id = j.workspace_id
      AND w2.state = 'settled'
      AND (
        w2.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND o.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND o.conversation_id = j.subject_id
          AND o.message_created_at IS NOT NULL
          AND o.message_created_at < j.cutoff
          AND o.tombstone_seq IS NOT NULL
          AND o.tombstone_seq <= j.through_seq
        )
      )
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
  IF n > 0 THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  DELETE FROM public.portability_objects o
  WHERE o.ctid IN (
    SELECT o2.ctid
    FROM public.portability_objects o2
    WHERE o2.workspace_id = j.workspace_id
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_writers w
        WHERE w.job_id = o2.job_id AND w.object_key = o2.object_key AND w.workspace_id = o2.workspace_id
      )
      AND EXISTS (
        SELECT 1 FROM public.privacy_object_deletions d
        WHERE d.job_id = p_id AND d.workspace_id = j.workspace_id AND d.object_key = o2.object_key AND d.done
      )
      AND (
        o2.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND o2.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND o2.conversation_id = j.subject_id
          AND o2.message_created_at IS NOT NULL
          AND o2.message_created_at < j.cutoff
          AND o2.tombstone_seq IS NOT NULL
          AND o2.tombstone_seq <= j.through_seq
        )
      )
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
  IF n > 0 THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  DELETE FROM public.portability_rows r
  WHERE r.ctid IN (
    SELECT r2.ctid
    FROM public.portability_rows r2
    WHERE r2.workspace_id = j.workspace_id
      AND (
        r2.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND r2.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND r2.conversation_id = j.subject_id
          AND r2.message_created_at IS NOT NULL
          AND r2.message_created_at < j.cutoff
          AND r2.tombstone_seq IS NOT NULL
          AND r2.tombstone_seq <= j.through_seq
        )
      )
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
  IF n > 0 THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  DELETE FROM public.portability_idmaps m
  WHERE m.ctid IN (
    SELECT m2.ctid
    FROM public.portability_idmaps m2
    WHERE m2.workspace_id = j.workspace_id
      AND m2.job_id IS DISTINCT FROM v_keep
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
  IF n > 0 THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  DELETE FROM public.portability_mapped_intents mi
  WHERE mi.ctid IN (
    SELECT mi2.ctid
    FROM public.portability_mapped_intents mi2
    WHERE mi2.workspace_id = j.workspace_id
      AND mi2.job_id IS DISTINCT FROM v_keep
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
  IF n > 0 THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  IF j.subject_kind = 'workspace' THEN
    DELETE FROM public.portable_actors a
    WHERE a.ctid IN (
      SELECT a2.ctid FROM public.portable_actors a2
      WHERE a2.workspace_id = j.workspace_id
      LIMIT 500
    );
    GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
    IF n > 0 THEN
      UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
    END IF;
  END IF;

  DELETE FROM public.portability_jobs pj
  WHERE pj.ctid IN (
    SELECT pj2.ctid
    FROM public.portability_jobs pj2
    WHERE pj2.workspace_id = j.workspace_id
      AND pj2.id IS DISTINCT FROM v_keep
      AND pj2.state = 'revoked'
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_rows r
        WHERE r.job_id = pj2.id AND r.workspace_id = pj2.workspace_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_objects o
        WHERE o.job_id = pj2.id AND o.workspace_id = pj2.workspace_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_writers w
        WHERE w.job_id = pj2.id AND w.workspace_id = pj2.workspace_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_idmaps m
        WHERE m.job_id = pj2.id AND m.workspace_id = pj2.workspace_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_mapped_intents mi
        WHERE mi.job_id = pj2.id AND mi.workspace_id = pj2.workspace_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_jobs child
        WHERE child.workspace_id = pj2.workspace_id AND child.validation_job_id = pj2.id
      )
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
  IF n > 0 THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  IF j.subject_kind = 'workspace' THEN
    DELETE FROM public.portability_workspace_turns t
    WHERE t.workspace_id = j.workspace_id
      AND NOT EXISTS (
        SELECT 1 FROM public.portability_jobs pj WHERE pj.workspace_id = j.workspace_id
      );
    GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    v_proc := v_proc + n;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
  END IF;
    IF n > 0 THEN
      UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.portability_jobs pj
    WHERE pj.workspace_id = j.workspace_id AND pj.id IS DISTINCT FROM v_keep
  ) OR EXISTS (
    SELECT 1 FROM public.portability_rows r
    WHERE r.workspace_id = j.workspace_id
      AND (
        r.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND r.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND r.conversation_id = j.subject_id
          AND r.message_created_at IS NOT NULL
          AND r.message_created_at < j.cutoff
          AND r.tombstone_seq IS NOT NULL
          AND r.tombstone_seq <= j.through_seq
        )
      )
  ) OR EXISTS (
    SELECT 1 FROM public.portability_objects o
    WHERE o.workspace_id = j.workspace_id
      AND (
        o.job_id IS DISTINCT FROM v_keep
        OR (j.subject_kind = 'visitor' AND o.visitor_id = j.subject_id)
        OR (
          j.subject_kind = 'range'
          AND j.cutoff IS NOT NULL
          AND j.through_seq IS NOT NULL
          AND o.conversation_id = j.subject_id
          AND o.message_created_at IS NOT NULL
          AND o.message_created_at < j.cutoff
          AND o.tombstone_seq IS NOT NULL
          AND o.tombstone_seq <= j.through_seq
        )
      )
  ) OR EXISTS (
    SELECT 1 FROM public.portability_writers w
    WHERE w.workspace_id = j.workspace_id AND w.job_id IS DISTINCT FROM v_keep
  ) OR EXISTS (
    SELECT 1 FROM public.portability_idmaps m
    WHERE m.workspace_id = j.workspace_id AND m.job_id IS DISTINCT FROM v_keep
  ) OR EXISTS (
    SELECT 1 FROM public.portability_mapped_intents mi
    WHERE mi.workspace_id = j.workspace_id AND mi.job_id IS DISTINCT FROM v_keep
  ) OR (
    j.subject_kind = 'workspace' AND (
      EXISTS (SELECT 1 FROM public.portable_actors a WHERE a.workspace_id = j.workspace_id)
      OR EXISTS (SELECT 1 FROM public.portability_workspace_turns t WHERE t.workspace_id = j.workspace_id)
    )
  ) THEN
    UPDATE public.privacy_jobs SET phase = 'rows' WHERE id = p_id AND workspace_id = j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  RETURN public.privacy_purge_core42(p_id, p_fence);
END;
$$;
CREATE OR REPLACE FUNCTION public.portability_job_status(p_id uuid, p_member uuid, p_user text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_life text;
  j public.portability_jobs%ROWTYPE;
  v_status jsonb;
  v_validation jsonb;
BEGIN
  IF v_ws IS NULL OR p_id IS NULL OR p_member IS NULL OR p_user IS NULL OR p_user = '' THEN
    RAISE EXCEPTION 'invalid portability status' USING ERRCODE = '22023';
  END IF;
  PERFORM 1
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT w.lifecycle INTO v_life
  FROM public.workspaces w
  WHERE w.id = v_ws;
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_id AND q.workspace_id = v_ws;
  IF NOT FOUND OR j.kind = 'upload' THEN
    RETURN NULL;
  END IF;
  IF j.kind IN ('export', 'replay') AND v_life IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  IF j.kind IN ('validate', 'import') AND v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  v_status := jsonb_build_object(
    'id', j.id,
    'kind', j.kind,
    'state', j.state,
    'created_at', j.created_at,
    'completed_at', j.finished_at,
    'expires_at', j.expires_at,
    'progress', jsonb_build_object(
      'phase', j.phase,
      'rows', j.processed_rows,
      'bytes', j.processed_bytes::text
    ),
    'error_code', j.safe_error,
    'download_ready', (
      j.kind = 'export'
      AND j.state = 'completed'
      AND j.expires_at IS NOT NULL
      AND j.expires_at > pg_catalog.clock_timestamp()
      AND j.archive_ref IS NOT NULL
      AND j.archive_hash IS NOT NULL
    )
  );
  IF j.kind = 'validate' AND j.state = 'completed' AND jsonb_typeof(j.validation_result) = 'object' THEN
    v_validation := jsonb_build_object(
      'valid', j.validation_result->'valid',
      'counts', j.validation_result->'counts',
      'expanded_bytes', j.validation_result->'expanded_bytes',
      'materialized_file_bytes', j.validation_result->'materialized_file_bytes',
      'sites', j.validation_result->'sites',
      'invitations', j.validation_result->'invitations',
      'knowledgeSources', j.validation_result->'knowledgeSources',
      'knowledgeChunks', j.validation_result->'knowledgeChunks',
      'dialogsByUtcMonth', j.validation_result->'dialogsByUtcMonth',
      'warnings', j.validation_result->'warnings',
      'errors', j.validation_result->'errors'
    );
    v_status := v_status || jsonb_build_object('validation', v_validation);
  END IF;
  RETURN v_status;
END;
$$;
GRANT EXECUTE ON FUNCTION public.transfer_target_receipt(uuid,uuid,uuid,uuid,text,uuid) TO osc_privacy;

-- Terminal lifecycle cleanup; fixed catalog and job-only discovery.
CREATE FUNCTION public.portability_cancel_import(p_job uuid, p_member uuid, p_user text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'import cancel is tenant-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR p_job IS NULL OR p_member IS NULL OR p_user IS NULL OR p_user = '' OR char_length(p_user) > 256 THEN
    RAISE EXCEPTION 'invalid import cancel' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle IN ('active', 'importing')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget b
  WHERE b.singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.kind = 'import'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import job is not current' USING ERRCODE = '42501';
  END IF;
  IF j.state = 'completed' AND j.phase = 'done' AND j.import_activation_receipt IS NOT NULL THEN
    RAISE EXCEPTION 'import activation is committed' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.portability_import_lineage l WHERE l.import_job_id = j.id AND l.workspace_id = v_ws) THEN
    RAISE EXCEPTION 'import activation is committed' USING ERRCODE = '42501';
  END IF;
  IF j.state = 'revoked' AND j.phase = 'cleanup' THEN
    RETURN public.portability_job_status(p_job, p_member, p_user);
  END IF;
  IF j.state NOT IN ('queued', 'running', 'retrying') THEN
    RAISE EXCEPTION 'import job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'revoked',
      phase = 'cleanup',
      lease_until = NULL,
      due_at = pg_catalog.clock_timestamp(),
      fence = q.fence + 1
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = j.fence
    AND q.kind = 'import'
    AND q.state IN ('queued', 'running', 'retrying');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_objects o
  SET state = 'deleting'
  WHERE o.job_id = j.id
    AND o.workspace_id = v_ws
    AND o.state IN ('registered', 'ready');

  RETURN public.portability_job_status(p_job, p_member, p_user);
END;
$$;

ALTER FUNCTION public.portability_cancel_import(uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_cancel_import(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_cancel_import(uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_cancel_import(uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_cancel_import(uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_cancel_import(uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_cancel_import(uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_cancel_import(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_job_status(uuid, uuid, text) TO osc_privacy;

CREATE FUNCTION public.portability_lifecycle_due(p_limit integer)
RETURNS TABLE (workspace_id uuid, id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'lifecycle due is job-only' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'invalid lifecycle due' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT q.workspace_id, q.id
  FROM public.portability_jobs q
  WHERE q.kind IN ('upload', 'validate', 'import', 'replay')
    AND NOT EXISTS (
      SELECT 1
      FROM public.portability_jobs child
      WHERE child.workspace_id = q.workspace_id
        AND child.validation_job_id = q.id
    )
    AND NOT (
      q.kind = 'upload'
      AND EXISTS (
        SELECT 1
        FROM public.portability_jobs dep
        WHERE dep.workspace_id = q.workspace_id
          AND dep.id IS DISTINCT FROM q.id
          AND dep.archive_ref = q.archive_ref
          AND dep.kind IN ('validate', 'import')
          AND dep.state IN ('queued', 'running', 'retrying')
      )
    )
    AND (
      (
        q.kind = 'import'
        AND q.state = 'completed'
        AND q.phase = 'done'
        AND q.finished_at IS NOT NULL
        AND q.finished_at + interval '24 hours' <= pg_catalog.clock_timestamp()
      )
      OR (
        q.kind = 'replay'
        AND q.state = 'completed'
        AND q.phase = 'done'
        AND q.finished_at IS NOT NULL
        AND q.finished_at + interval '24 hours' <= pg_catalog.clock_timestamp()
      )
      OR (
        q.kind = 'validate'
        AND q.state IN ('completed', 'failed', 'cancelled')
        AND q.phase = 'done'
        AND q.expires_at IS NOT NULL
        AND q.expires_at <= pg_catalog.clock_timestamp()
      )
      OR (
        q.kind = 'upload'
        AND q.state = 'completed'
        AND q.phase = 'done'
        AND q.expires_at IS NOT NULL
        AND q.expires_at <= pg_catalog.clock_timestamp()
        AND EXISTS (
          SELECT 1
          FROM public.portability_objects o
          WHERE o.job_id = q.id
            AND o.workspace_id = q.workspace_id
            AND o.kind = 'upload'
            AND o.state = 'ready'
        )
      )
      OR (
        q.state = 'revoked'
        AND q.phase = 'done'
        AND q.lease_until IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.portability_import_lineage l WHERE l.import_job_id = q.id AND l.workspace_id = q.workspace_id)
      )
    )
    AND NOT (
      q.kind = 'import'
      AND q.state IN ('queued', 'running', 'retrying')
    )
  ORDER BY
    CASE q.kind
      WHEN 'import' THEN 1
      WHEN 'validate' THEN 2
      WHEN 'upload' THEN 3
      ELSE 4
    END,
    q.id
  LIMIT p_limit;
END;
$$;

ALTER FUNCTION public.portability_lifecycle_due(integer) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_lifecycle_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_lifecycle_due(integer) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_lifecycle_due(integer) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_lifecycle_due(integer) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_lifecycle_due(integer) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_lifecycle_due(integer) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_lifecycle_due(integer) TO osc_job;

CREATE FUNCTION public.portability_lifecycle_expire(p_job uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_owner uuid;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'lifecycle expire is job-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'invalid lifecycle expire' USING ERRCODE = '22023';
  END IF;

  SELECT q.workspace_id INTO v_owner
  FROM public.portability_jobs q
  WHERE q.id = p_job;
  IF NOT FOUND OR v_owner IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget b
  WHERE b.singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR j.workspace_id IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;
  IF j.kind IS DISTINCT FROM 'import'
     AND j.kind IS DISTINCT FROM 'replay'
     AND j.kind IS DISTINCT FROM 'validate'
     AND j.kind IS DISTINCT FROM 'upload' THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.portability_jobs child
    WHERE child.workspace_id = v_ws
      AND child.validation_job_id = j.id
  ) THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;
  IF j.kind = 'upload' AND EXISTS (
    SELECT 1
    FROM public.portability_jobs dep
    WHERE dep.workspace_id = v_ws
      AND dep.id IS DISTINCT FROM j.id
      AND dep.archive_ref = j.archive_ref
      AND dep.kind IN ('validate', 'import')
      AND dep.state IN ('queued', 'running', 'retrying')
  ) THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;

  IF j.kind = 'import'
     AND j.state = 'completed'
     AND j.phase = 'done'
     AND j.finished_at IS NOT NULL
     AND j.finished_at + interval '24 hours' <= pg_catalog.clock_timestamp() THEN
    PERFORM public.portability_completed_import_gc(p_job);
    RETURN;
  END IF;

  IF j.kind = 'import' AND j.state IN ('queued', 'running', 'retrying') THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    (
      j.kind = 'replay'
      AND j.state = 'completed'
      AND j.phase = 'done'
      AND j.finished_at IS NOT NULL
      AND j.finished_at + interval '24 hours' <= pg_catalog.clock_timestamp()
    )
    OR (
      j.kind = 'validate'
      AND j.state IN ('completed', 'failed', 'cancelled')
      AND j.phase = 'done'
      AND j.expires_at IS NOT NULL
      AND j.expires_at <= pg_catalog.clock_timestamp()
    )
    OR (
      j.kind = 'upload'
      AND j.state = 'completed'
      AND j.phase = 'done'
      AND j.expires_at IS NOT NULL
      AND j.expires_at <= pg_catalog.clock_timestamp()
      AND EXISTS (
        SELECT 1
        FROM public.portability_objects o
        WHERE o.job_id = j.id
          AND o.workspace_id = v_ws
          AND o.kind = 'upload'
          AND o.state = 'ready'
      )
    )
    OR (
      j.state = 'revoked'
      AND j.phase = 'done'
      AND j.lease_until IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.portability_import_lineage l WHERE l.import_job_id = j.id AND l.workspace_id = v_ws)
    )
  ) THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'revoked',
      phase = 'cleanup',
      lease_until = NULL,
      due_at = pg_catalog.clock_timestamp(),
      fence = q.fence + 1
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = j.fence
    AND q.kind = j.kind;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_objects o
  SET state = 'deleting'
  WHERE o.job_id = j.id
    AND o.workspace_id = v_ws
    AND o.state IN ('registered', 'ready');
END;
$$;

ALTER FUNCTION public.portability_lifecycle_expire(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_lifecycle_expire(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_lifecycle_expire(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_lifecycle_expire(uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_lifecycle_expire(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_lifecycle_expire(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_lifecycle_expire(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_lifecycle_expire(uuid) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_completed_import_gc(uuid) TO osc_privacy;

CREATE FUNCTION public.portability_lifecycle_cleanup(p_job uuid, p_fence integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_owner uuid;
  j public.portability_jobs%ROWTYPE;
  n integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'lifecycle cleanup is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid lifecycle cleanup' USING ERRCODE = '22023';
  END IF;

  SELECT q.workspace_id INTO v_owner
  FROM public.portability_jobs q
  WHERE q.id = p_job;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.portability_objects o WHERE o.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_writers w WHERE w.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_rows r WHERE r.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_idmaps m WHERE m.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_mapped_intents mi WHERE mi.job_id = p_job) THEN
      RAISE EXCEPTION 'lifecycle cleanup residue' USING ERRCODE = '42501';
    END IF;
    RETURN true;
  END IF;
  IF v_owner IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget b
  WHERE b.singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.portability_objects o WHERE o.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_writers w WHERE w.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_rows r WHERE r.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_idmaps m WHERE m.job_id = p_job)
       OR EXISTS (SELECT 1 FROM public.portability_mapped_intents mi WHERE mi.job_id = p_job) THEN
      RAISE EXCEPTION 'lifecycle cleanup residue' USING ERRCODE = '42501';
    END IF;
    RETURN true;
  END IF;
  IF j.kind NOT IN ('upload', 'validate', 'import', 'replay') OR j.fence IS DISTINCT FROM p_fence THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    (j.state = 'running' AND j.phase = 'cleanup' AND j.lease_until > pg_catalog.clock_timestamp())
    OR (j.state = 'revoked' AND j.phase = 'cleanup' AND j.lease_until > pg_catalog.clock_timestamp())
    OR (j.state = 'revoked' AND j.phase = 'done' AND j.lease_until IS NULL)
  ) THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;
  IF j.kind = 'import' AND EXISTS (SELECT 1 FROM public.portability_import_lineage l WHERE l.import_job_id = j.id AND l.workspace_id = v_ws) THEN
    RAISE EXCEPTION 'import activation is committed' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_writers w
    WHERE w.job_id = p_job
      AND w.workspace_id = v_ws
      AND w.state IN ('writing', 'unknown')
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_objects o
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
      AND o.state IS DISTINCT FROM 'deleted'
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_mapped_intents mi
    WHERE mi.job_id = p_job
      AND mi.workspace_id = v_ws
      AND NOT EXISTS (
        SELECT 1
        FROM public.privacy_jobs pj
        WHERE pj.id = mi.target_intent
          AND pj.workspace_id = mi.workspace_id
          AND pj.state = 'completed'
          AND pj.receipt IS NOT NULL
      )
  ) THEN
    RAISE EXCEPTION 'lifecycle cleanup is not terminal' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.portability_rows r
  WHERE r.ctid IN (
    SELECT r2.ctid
    FROM public.portability_rows r2
    WHERE r2.job_id = p_job
      AND r2.workspace_id = v_ws
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RETURN false;
  END IF;

  DELETE FROM public.portability_idmaps m
  WHERE m.ctid IN (
    SELECT m2.ctid
    FROM public.portability_idmaps m2
    WHERE m2.job_id = p_job
      AND m2.workspace_id = v_ws
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RETURN false;
  END IF;

  DELETE FROM public.portability_mapped_intents mi
  WHERE mi.ctid IN (
    SELECT mi2.ctid
    FROM public.portability_mapped_intents mi2
    JOIN public.privacy_jobs pj
      ON pj.id = mi2.target_intent
     AND pj.workspace_id = mi2.workspace_id
     AND pj.state = 'completed'
     AND pj.receipt IS NOT NULL
    WHERE mi2.job_id = p_job
      AND mi2.workspace_id = v_ws
    LIMIT 500
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1 FROM public.portability_idmaps m
    WHERE m.job_id = p_job AND m.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1 FROM public.portability_mapped_intents mi
    WHERE mi.job_id = p_job AND mi.workspace_id = v_ws
  ) THEN
    RETURN false;
  END IF;

  DELETE FROM public.portability_writers w
  WHERE w.job_id = p_job
    AND w.workspace_id = v_ws
    AND w.state = 'settled';
  DELETE FROM public.portability_objects o
  WHERE o.job_id = p_job
    AND o.workspace_id = v_ws
    AND o.state = 'deleted';
  IF EXISTS (
    SELECT 1 FROM public.portability_writers w
    WHERE w.job_id = p_job AND w.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1 FROM public.portability_objects o
    WHERE o.job_id = p_job AND o.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1 FROM public.portability_jobs child
    WHERE child.workspace_id = v_ws AND child.validation_job_id = p_job
  ) THEN
    RAISE EXCEPTION 'lifecycle cleanup residue' USING ERRCODE = '42501';
  END IF;

  IF j.kind = 'import' THEN
    UPDATE public.workspaces w
    SET lifecycle = 'active'
    WHERE w.id = v_ws
      AND w.lifecycle = 'importing'
      AND NOT EXISTS (
        SELECT 1
        FROM public.portability_jobs other
        WHERE other.workspace_id = v_ws
          AND other.id IS DISTINCT FROM p_job
          AND other.kind = 'import'
          AND other.state IN ('queued', 'running', 'retrying')
      );
  END IF;

  DELETE FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.kind IN ('upload', 'validate', 'import', 'replay');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lifecycle job is not current' USING ERRCODE = '42501';
  END IF;
  RETURN true;
END;
$$;

ALTER FUNCTION public.portability_lifecycle_cleanup(uuid, integer) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_lifecycle_cleanup(uuid, integer) TO osc_job;

-- Private settlement of a self-hosted portability temporary hold.
-- Proof is the owned ready object plus settledTemporaryBytes. Callers pass no bytes or hash.

CREATE OR REPLACE FUNCTION public.portability_settle_temporary_hold(
  p_job uuid,
  p_fence integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_life text;
  v_limit bigint;
  j public.portability_jobs%ROWTYPE;
  o public.portability_objects%ROWTYPE;
  w public.portability_writers%ROWTYPE;
  v_obj_count integer;
  v_writer_count integer;
  v_proof text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant'
     AND session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_job IS NULL
     OR p_fence IS NULL
     OR v_ws = '00000000-0000-0000-0000-000000000000'::uuid
     OR p_job = '00000000-0000-0000-0000-000000000000'::uuid THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  SELECT ws.mode, ws.lifecycle INTO v_mode, v_life
  FROM public.workspaces ws
  WHERE ws.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_life IS DISTINCT FROM 'active' OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
  END IF;

  SELECT b.byte_limit INTO v_limit
  FROM public.portability_temp_budget b
  WHERE b.singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;

  IF j.kind IS NULL OR j.kind NOT IN ('upload', 'export')
     OR j.state IS DISTINCT FROM 'completed'
     OR j.phase IS DISTINCT FROM 'done'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.quota_reservation_id IS NULL
     OR j.temporary_byte_cap IS NULL
     OR j.temporary_byte_cap <= 0
     OR j.archive_ref IS NULL
     OR j.archive_hash IS NULL
     OR j.archive_hash !~ '^[0-9a-f]{64}$'
     OR j.protocol_quota IS NULL
     OR j.protocol_quota->>'state' IS DISTINCT FROM 'committed'
     OR j.protocol_quota->>'mode' IS NOT DISTINCT FROM 'exact'
     OR j.protocol_quota->>'kind' IS DISTINCT FROM j.kind
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     OR j.protocol_quota->>'boundArchiveHash' IS DISTINCT FROM j.archive_hash
     OR j.protocol_quota->>'selectedCap' IS NULL
     OR j.protocol_quota->>'selectedCap' !~ '^[0-9]+$'
     OR j.protocol_quota->>'actualBytes' IS NULL
     OR j.protocol_quota->>'actualBytes' !~ '^[0-9]+$'
     OR (j.protocol_quota->>'selectedCap')::bigint < j.temporary_byte_cap THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_objects obj
  WHERE obj.job_id = j.id
  FOR UPDATE;

  PERFORM 1
  FROM public.portability_writers wr
  WHERE wr.job_id = j.id
  FOR UPDATE;

  SELECT count(*)::integer INTO v_obj_count
  FROM public.portability_objects obj
  WHERE obj.job_id = j.id;

  SELECT count(*)::integer INTO v_writer_count
  FROM public.portability_writers wr
  WHERE wr.job_id = j.id;

  IF v_obj_count IS DISTINCT FROM 1 OR v_writer_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_objects obj
    WHERE obj.job_id = j.id
      AND (
        obj.workspace_id IS DISTINCT FROM v_ws
        OR obj.state IS NULL
        OR obj.state NOT IN ('registered', 'ready', 'deleting', 'deleted')
        OR obj.kind IS NULL
        OR obj.kind NOT IN ('upload', 'export', 'spool', 'attachment')
        OR obj.state IS DISTINCT FROM 'ready'
      )
  ) THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_writers wr
    WHERE wr.job_id = j.id
      AND (
        wr.workspace_id IS DISTINCT FROM v_ws
        OR wr.state IS NULL
        OR wr.state NOT IN ('writing', 'settled', 'unknown')
        OR wr.state IS DISTINCT FROM 'settled'
        OR wr.object_kind IS NULL
        OR wr.object_kind NOT IN ('upload', 'export', 'spool', 'attachment')
      )
  ) THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO o
  FROM public.portability_objects obj
  WHERE obj.job_id = j.id
    AND obj.workspace_id = v_ws
    AND obj.object_id = j.archive_ref
  FOR UPDATE;
  IF NOT FOUND
     OR o.kind IS DISTINCT FROM j.kind
     OR o.state IS DISTINCT FROM 'ready'
     OR o.bytes IS NULL
     OR o.bytes <= 0
     OR o.bytes > j.temporary_byte_cap
     OR o.sha256 IS DISTINCT FROM j.archive_hash
     OR o.object_key IS NULL
     OR j.protocol_quota->>'actualBytes' IS DISTINCT FROM o.bytes::text THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO w
  FROM public.portability_writers wr
  WHERE wr.job_id = j.id
    AND wr.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR w.state IS DISTINCT FROM 'settled'
     OR w.admitted_fence > p_fence
     OR w.object_key IS DISTINCT FROM o.object_key
     OR w.object_kind IS DISTINCT FROM o.kind THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  v_proof := j.protocol_quota->>'settledTemporaryBytes';
  IF v_proof IS NOT NULL THEN
    IF v_proof = o.bytes::text
       AND j.temporary_byte_cap = o.bytes
       AND (j.protocol_quota->>'selectedCap')::bigint >= o.bytes THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  IF j.protocol_quota->>'selectedCap' IS DISTINCT FROM j.temporary_byte_cap::text THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  UPDATE public.portability_jobs q
  SET temporary_byte_cap = o.bytes,
      protocol_quota = q.protocol_quota || jsonb_build_object(
        'settledTemporaryBytes', o.bytes::text
      )
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.kind = j.kind
    AND q.state = 'completed'
    AND q.phase = 'done'
    AND q.fence = p_fence
    AND q.quota_reservation_id = j.quota_reservation_id
    AND q.temporary_byte_cap = j.temporary_byte_cap
    AND q.archive_ref = j.archive_ref
    AND q.archive_hash = j.archive_hash
    AND q.protocol_quota->>'state' = 'committed'
    AND q.protocol_quota->>'kind' = j.kind
    AND q.protocol_quota->>'reservationId' = j.quota_reservation_id::text
    AND q.protocol_quota->>'selectedCap' = j.protocol_quota->>'selectedCap'
    AND q.protocol_quota->>'requestedMaximum' IS NOT DISTINCT FROM j.protocol_quota->>'requestedMaximum'
    AND q.protocol_quota->>'initialArchiveHash' IS NOT DISTINCT FROM j.protocol_quota->>'initialArchiveHash'
    AND q.protocol_quota->>'boundArchiveHash' = j.archive_hash
    AND q.protocol_quota->>'actualBytes' = o.bytes::text
    AND q.protocol_quota->>'settledTemporaryBytes' IS NULL
    AND o.bytes <= q.temporary_byte_cap
    AND o.bytes > 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_settle_temporary_hold(uuid, integer) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_settle_temporary_hold(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_settle_temporary_hold(uuid, integer) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_settle_temporary_hold(uuid, integer) FROM osc_realtime;
GRANT EXECUTE ON FUNCTION public.portability_settle_temporary_hold(uuid, integer) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_settle_temporary_hold(uuid, integer) TO osc_job;

CREATE OR REPLACE FUNCTION public.portability_selfhost_quota_up_to(
  p_job uuid,
  p_kind text,
  p_max bigint,
  p_hash text
)
RETURNS TABLE (id uuid, reserved_bytes bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_life text;
  v_limit bigint;
  v_held numeric;
  v_room numeric;
  v_grant bigint;
  v_job_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_id uuid;
  v_match boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_kind IS NULL OR p_kind NOT IN ('upload', 'export')
     OR p_max IS NULL OR p_max <= 0 OR p_max > 10804527104
     OR (p_hash IS NOT NULL AND p_hash !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_life IS DISTINCT FROM 'active' OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
  END IF;

  SELECT b.byte_limit INTO v_limit
  FROM public.portability_temp_budget b
  WHERE b.singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT q.workspace_id INTO v_job_ws
  FROM public.portability_jobs q
  WHERE q.id = p_job;
  IF NOT FOUND OR v_job_ws IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  IF j.kind IS DISTINCT FROM p_kind THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM 1
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  IF j.protocol_quota IS NOT NULL
     OR j.quota_reservation_id IS NOT NULL
     OR j.temporary_byte_cap IS NOT NULL THEN
    IF j.protocol_quota->>'state' = 'released' THEN
      RAISE EXCEPTION 'released reservation' USING ERRCODE = '42501';
    END IF;
    v_match := j.protocol_quota IS NOT NULL
      AND j.protocol_quota->>'state' IN ('reserved', 'committed')
      AND j.protocol_quota->>'mode' IS DISTINCT FROM 'exact'
      AND j.protocol_quota->>'kind' = p_kind
      AND j.protocol_quota->>'requestedMaximum' = p_max::text
      AND j.protocol_quota->>'initialArchiveHash' IS NOT DISTINCT FROM p_hash
      AND j.quota_reservation_id IS NOT NULL
      AND j.temporary_byte_cap IS NOT NULL
      AND j.protocol_quota->>'reservationId' = j.quota_reservation_id::text
      AND (
        j.protocol_quota->>'selectedCap' = j.temporary_byte_cap::text
        OR (
          j.protocol_quota->>'state' = 'committed'
          AND j.state = 'completed'
          AND j.phase = 'done'
          AND j.protocol_quota->>'selectedCap' ~ '^[0-9]+$'
          AND j.protocol_quota->>'settledTemporaryBytes' = j.temporary_byte_cap::text
          AND j.temporary_byte_cap <= (j.protocol_quota->>'selectedCap')::bigint
        )
      );
    IF v_match THEN
      id := j.quota_reservation_id;
      reserved_bytes := (j.protocol_quota->>'selectedCap')::bigint;
      RETURN NEXT;
      RETURN;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  IF j.state IS DISTINCT FROM 'queued' OR j.phase IS DISTINCT FROM 'admit' THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_held
  FROM public.portability_jobs q
  WHERE q.temporary_byte_cap IS NOT NULL
    AND q.temporary_byte_cap > 0;
  v_room := v_limit::numeric - v_held;
  IF v_room <= 0 THEN
    RAISE EXCEPTION 'insufficient_capacity' USING ERRCODE = 'P0001';
  END IF;
  v_grant := least(p_max::numeric, v_room)::bigint;
  IF v_grant <= 0 THEN
    RAISE EXCEPTION 'insufficient_capacity' USING ERRCODE = 'P0001';
  END IF;

  v_id := gen_random_uuid();
  UPDATE public.portability_jobs q
  SET quota_reservation_id = v_id,
      temporary_byte_cap = v_grant,
      protocol_quota = jsonb_build_object(
        'reservationId', v_id,
        'kind', p_kind,
        'requestedMaximum', p_max::text,
        'selectedCap', v_grant::text,
        'initialArchiveHash', p_hash,
        'state', 'reserved'
      )
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.quota_reservation_id IS NULL
    AND q.temporary_byte_cap IS NULL
    AND q.protocol_quota IS NULL
    AND q.state = 'queued'
    AND q.phase = 'admit';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  id := v_id;
  reserved_bytes := v_grant;
  RETURN NEXT;
END;
$$;

-- Operator metadata. Two new SECURITY DEFINER functions owned by osc_privacy.
-- Fixed workspace -> global temporary budget -> job lock order.
-- portability_jobs has no revoked_at column; retryability is state = 'retrying' AND lease_until IS NULL.

CREATE OR REPLACE FUNCTION public.portability_operator_overview(p_member uuid, p_user text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_role text;
  v_life text;
  v_jobs jsonb := '[]'::jsonb;
  v_imports jsonb := '[]'::jsonb;
  v_gates jsonb := '[]'::jsonb;
  v_enrollment jsonb;
  v_id uuid;
  v_one jsonb;
BEGIN
  IF CURRENT_USER IS DISTINCT FROM 'osc_privacy'
     OR SESSION_USER IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_user = '' THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle INTO v_life
  FROM public.workspaces w
  WHERE w.id = v_ws;
  IF NOT FOUND OR v_life IS NULL OR v_life = 'deleted' THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_life = 'transferred' THEN
    IF v_role IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
    END IF;
  ELSIF v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  IF v_life IS DISTINCT FROM 'transferred' THEN
    FOR v_id IN
      SELECT q.id
      FROM public.portability_jobs q
      WHERE q.workspace_id = v_ws
        AND q.kind <> 'upload'
        AND (
          (v_life = 'active' AND q.kind IN ('export', 'validate', 'import', 'replay'))
          OR (v_life = 'importing' AND q.kind IN ('validate', 'import'))
        )
      ORDER BY q.created_at DESC, q.id
      LIMIT 50
    LOOP
      v_one := public.portability_job_status(v_id, p_member, p_user);
      IF v_one IS NOT NULL THEN
        v_jobs := v_jobs || pg_catalog.jsonb_build_array(v_one);
      END IF;
    END LOOP;
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(s.item ORDER BY s.requested_at DESC, s.import_job_id), '[]'::jsonb)
  INTO v_imports
  FROM (
    SELECT
      l.requested_at,
      l.import_job_id,
      pg_catalog.jsonb_build_object(
        'id', l.import_job_id,
        'sourceWorkspaceId', l.authority -> 'sourceWorkspaceId',
        'sourceGateId', l.authority -> 'sourceGateId',
        'sourceArtifactId', l.authority -> 'sourceArtifactId',
        'archiveObjectId', l.authority -> 'archiveObjectId',
        'archiveHash', l.authority -> 'archiveHash',
        'targetWorkspaceId', l.authority -> 'targetWorkspaceId',
        'replayedThrough', l.authority -> 'through'
      ) AS item
    FROM public.portability_import_lineage l
    WHERE l.workspace_id = v_ws
    ORDER BY l.requested_at DESC, l.import_job_id
    LIMIT 50
  ) s;

  SELECT COALESCE(pg_catalog.jsonb_agg(s.item ORDER BY s.created_at DESC, s.id), '[]'::jsonb)
  INTO v_gates
  FROM (
    SELECT
      g.created_at,
      g.id,
      pg_catalog.jsonb_build_object(
        'id', g.id,
        'state', g.state,
        'targetWorkspaceId', g.target_workspace_id,
        'exportJobId', g.export_job_id,
        'artifactId', p.artifact_id,
        'archiveObjectId', p.archive_object_id,
        'archiveHash', p.archive_hash
      ) AS item
    FROM public.portability_transfer_gates g
    LEFT JOIN LATERAL (
      SELECT pr.artifact_id, pr.archive_object_id, pr.archive_hash
      FROM public.portability_export_provenance pr
      WHERE pr.source_gate_id = g.id
        AND pr.workspace_id = g.workspace_id
        AND pr.workspace_id = v_ws
      ORDER BY pr.snapshot_at DESC, pr.artifact_id
      LIMIT 1
    ) p ON true
    WHERE g.workspace_id = v_ws
    ORDER BY g.created_at DESC, g.id
    LIMIT 50
  ) s;

  SELECT pg_catalog.jsonb_build_object(
    'id', e.id,
    'sourceUrl', e.config ->> 'sourceUrl'
  )
  INTO v_enrollment
  FROM public.portability_transfer_enrollments e
  WHERE e.workspace_id = v_ws
  ORDER BY e.created_at DESC, e.id
  LIMIT 1;

  RETURN pg_catalog.jsonb_build_object(
    'workspace_id', v_ws,
    'lifecycle', v_life,
    'jobs', v_jobs,
    'imports', v_imports,
    'gates', v_gates,
    'enrollment', v_enrollment
  );
END;
$$;

ALTER FUNCTION public.portability_operator_overview(uuid, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_operator_overview(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_operator_overview(uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_operator_overview(uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_operator_overview(uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_operator_overview(uuid, text) FROM osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_operator_overview(uuid, text) TO osc_tenant;

CREATE OR REPLACE FUNCTION public.portability_operator_retry(p_job uuid, p_member uuid, p_user text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_life text;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF CURRENT_USER IS DISTINCT FROM 'osc_privacy'
     OR SESSION_USER IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_user = '' THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle INTO v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.portability_temp_budget WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'temporary budget missing' USING ERRCODE='55000'; END IF;
  -- Recheck member under the workspace serialization before touching the job.
  PERFORM 1 FROM public.memberships WHERE id=p_member AND workspace_id=v_ws AND user_id=p_user AND state='active' AND role IN ('owner','admin') FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE='42501'; END IF;

  IF p_job IS NULL THEN
    RAISE EXCEPTION 'portability job cannot be retried' USING ERRCODE = 'P0049';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.state IS DISTINCT FROM 'retrying'
     OR j.lease_until IS NOT NULL
     OR j.workspace_id IS DISTINCT FROM v_ws
     OR j.kind = 'upload'
     OR (v_life = 'active' AND j.kind NOT IN ('export', 'validate', 'import', 'replay'))
     OR (v_life = 'importing' AND j.kind NOT IN ('validate', 'import')) THEN
    RAISE EXCEPTION 'portability job cannot be retried' USING ERRCODE = 'P0049';
  END IF;

  UPDATE public.portability_jobs
  SET due_at = pg_catalog.clock_timestamp()
  WHERE id = j.id
    AND workspace_id = v_ws
    AND state = 'retrying'
    AND lease_until IS NULL;

  RETURN public.portability_job_status(j.id, p_member, p_user);
END;
$$;

ALTER FUNCTION public.portability_operator_retry(uuid, uuid, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_operator_retry(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_operator_retry(uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_operator_retry(uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_operator_retry(uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_operator_retry(uuid, uuid, text) FROM osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_operator_retry(uuid, uuid, text) TO osc_tenant;
