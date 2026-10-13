-- Import core: hidden staging, source-journal replay and atomic quota-backed activation.
-- Released migrations 001..044 remain immutable.

-- Section: 0045-portability-import.sql
-- Import admission only. Copies a measured validation onto one queued import.
-- Does not materialize rows, stage an archive, pin source authority, or change lifecycle.
-- Quota reservation is the caller's later self-host reserve in the same transaction.

ALTER TABLE public.portability_jobs
  ADD COLUMN import_validation_id uuid;

CREATE FUNCTION public.portability_import_target_empty(p_workspace uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF p_workspace IS NULL OR p_workspace IS DISTINCT FROM public.tenant_id() THEN
    RAISE EXCEPTION 'import target is not empty' USING ERRCODE = '42501';
  END IF;

  -- Sites stand for their foreign-key children. Memberships, auth, and audit stay.
  -- Upload and validation jobs are technical and are not business rows.
  RETURN NOT EXISTS (
    SELECT 1 FROM public.sites WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.visitors WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.contacts WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.conversations WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.messages WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.attachments WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.knowledge_sources WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.knowledge_source_versions WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.knowledge_chunks WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.business_schedules WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.service_cycles WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.csat_ratings WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.ai_confirmed_resolutions WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.tags WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.canned_replies WHERE workspace_id = p_workspace
  ) AND NOT EXISTS (
    SELECT 1 FROM public.portable_actors WHERE workspace_id = p_workspace
  );
END;
$$;

CREATE FUNCTION public.portability_prepare_import(
  p_validation uuid,
  p_idempotency uuid,
  p_member uuid,
  p_user text,
  p_requester_hash text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_life text;
  v_existing public.portability_jobs%ROWTYPE;
  v_validation public.portability_jobs%ROWTYPE;
  v_upload public.portability_jobs%ROWTYPE;
  v_object_id uuid;
  v_bytes bigint;
  v_request_hash text;
  v_id uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'import request is tenant-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL
     OR p_validation IS NULL
     OR p_idempotency IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_user = ''
     OR char_length(p_user) > 256
     OR p_requester_hash IS NULL
     OR p_requester_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid import request' USING ERRCODE = '22023';
  END IF;

  SELECT w.lifecycle INTO v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle IN ('active', 'importing')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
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

  SELECT * INTO v_existing
  FROM public.portability_jobs j
  WHERE j.workspace_id = v_ws
    AND j.requester_membership_id = p_member
    AND j.kind = 'import'
    AND j.idempotency_key = p_idempotency
  FOR UPDATE;
  IF FOUND THEN
    v_request_hash := encode(
      sha256(convert_to(jsonb_build_array(p_validation::text, v_existing.archive_hash)::text, 'UTF8')),
      'hex'
    );
    IF v_existing.import_validation_id = p_validation
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.request_hash = v_request_hash THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  IF v_life IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_validation
  FROM public.portability_jobs j
  WHERE j.id = p_validation
    AND j.workspace_id = v_ws
    AND j.kind = 'validate'
  FOR UPDATE;
  IF NOT FOUND
     OR v_validation.state IS DISTINCT FROM 'completed'
     OR v_validation.phase IS DISTINCT FROM 'done'
     OR v_validation.validation_result IS NULL
     OR jsonb_typeof(v_validation.validation_result) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_validation.validation_result->'valid') IS DISTINCT FROM 'boolean'
     OR (v_validation.validation_result->>'valid') IS DISTINCT FROM 'true'
     OR v_validation.archive_hash IS NULL
     OR v_validation.archive_hash !~ '^[0-9a-f]{64}$'
     OR v_validation.archive_ref IS NULL
     OR v_validation.source_upload_job_id IS NULL
     OR v_validation.validation_manifest IS NULL
     OR jsonb_typeof(v_validation.validation_manifest) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'validation is not admissible' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_upload
  FROM public.portability_jobs j
  WHERE j.id = v_validation.source_upload_job_id
    AND j.workspace_id = v_ws
    AND j.kind = 'upload'
  FOR UPDATE;
  IF NOT FOUND
     OR v_upload.state IS DISTINCT FROM 'completed'
     OR v_upload.phase IS DISTINCT FROM 'done'
     OR v_upload.archive_hash IS DISTINCT FROM v_validation.archive_hash
     OR v_upload.archive_ref IS DISTINCT FROM v_validation.archive_ref
     OR v_upload.expires_at IS NULL
     OR v_upload.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'upload is not a live archive' USING ERRCODE = '42501';
  END IF;

  SELECT o.object_id, o.bytes INTO v_object_id, v_bytes
  FROM public.portability_objects o
  WHERE o.job_id = v_upload.id
    AND o.workspace_id = v_ws
    AND o.object_id = v_upload.archive_ref
    AND o.kind = 'upload'
    AND o.state = 'ready'
    AND o.sha256 = v_validation.archive_hash
    AND o.bytes >= 0
    AND o.bytes <= 10737418240
  FOR SHARE;
  IF NOT FOUND OR v_object_id IS DISTINCT FROM v_validation.archive_ref THEN
    RAISE EXCEPTION 'upload object is not ready' USING ERRCODE = '42501';
  END IF;

  v_request_hash := encode(
    sha256(convert_to(jsonb_build_array(p_validation::text, v_validation.archive_hash)::text, 'UTF8')),
    'hex'
  );

  PERFORM 1
  FROM public.portability_jobs j
  WHERE j.workspace_id = v_ws
    AND j.kind = 'import'
    AND j.state IN ('queued', 'running', 'retrying', 'cleaning')
  FOR UPDATE;
  IF FOUND THEN
    RAISE EXCEPTION 'import already pending' USING ERRCODE = '23505';
  END IF;

  IF NOT public.portability_import_target_empty(v_ws) THEN
    RAISE EXCEPTION 'import target is not empty' USING ERRCODE = '42501';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO public.portability_jobs (
    id, workspace_id, kind, state, phase,
    requester_membership_id, requester_hash, request_hash,
    idempotency_key, site_ids,
    archive_ref, archive_hash, source_upload_job_id,
    validation_job_id, import_validation_id, validation_manifest, validation_result,
    processed_bytes, expires_at, due_at
  ) VALUES (
    v_id, v_ws, 'import', 'queued', 'admit',
    p_member, p_requester_hash, v_request_hash,
    p_idempotency, '{}',
    v_object_id, v_validation.archive_hash, v_upload.id,
    v_validation.id, v_validation.id, v_validation.validation_manifest, v_validation.validation_result,
    v_bytes, v_upload.expires_at, pg_catalog.clock_timestamp()
  );
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
END;
$$;

ALTER FUNCTION public.portability_import_target_empty(uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_prepare_import(uuid, uuid, uuid, text, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_import_target_empty(uuid)
  FROM PUBLIC, osc_auth, osc_job, osc_realtime, osc_tenant;
REVOKE ALL ON FUNCTION public.portability_prepare_import(uuid, uuid, uuid, text, text)
  FROM PUBLIC, osc_auth, osc_job, osc_realtime, osc_tenant;

GRANT EXECUTE ON FUNCTION public.portability_import_target_empty(uuid) TO osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_prepare_import(uuid, uuid, uuid, text, text) TO osc_tenant;


-- Section: staging.sql
-- Import admit, stable id maps, and staging rows.
-- import_authority is operator metadata received from MigrationAuthorityPort.
-- This database does not cryptographically verify the journal and does not prove the source runtime.

ALTER TABLE public.portability_jobs
  ADD COLUMN import_authority jsonb;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_import_authority_object_check
  CHECK (
    import_authority IS NULL
    OR (
      jsonb_typeof(import_authority) = 'object'
      AND pg_catalog.octet_length(import_authority::text) <= 16384
    )
  );

CREATE FUNCTION public.portability_import_timestamp(p_text text)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_body text;
BEGIN
  IF current_user <> 'osc_privacy' THEN
    RAISE EXCEPTION 'portability_import_timestamp is private'
      USING ERRCODE = '42501';
  END IF;

  IF p_text IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,6})?Z$' THEN
    RAISE EXCEPTION 'invalid import timestamp'
      USING ERRCODE = '22023';
  END IF;

  -- ISO year 0000 is 1 BC. Keep the Gregorian month, day, and microseconds.
  IF substring(p_text FROM 1 FOR 4) = '0000' THEN
    v_body := '0001'
      || substring(p_text FROM 5 FOR pg_catalog.char_length(p_text) - 5)
      || '+00 BC';
  ELSE
    v_body := substring(p_text FROM 1 FOR pg_catalog.char_length(p_text) - 1) || '+00';
  END IF;

  BEGIN
    RETURN v_body::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation THEN
      RAISE EXCEPTION 'invalid import timestamp'
        USING ERRCODE = '22023';
  END;
END;
$$;

CREATE FUNCTION public.portability_import_admit(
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
  v_ws uuid;
  v_lifecycle text;
  v_mode text;
  v_job public.portability_jobs%ROWTYPE;
  v_manifest jsonb;
  v_source jsonb;
  v_source_ids jsonb;
  v_journal jsonb;
  v_head jsonb;
  v_through jsonb;
  v_keys text[];
  v_nested text[];
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_hash_re constant text := '^[0-9a-f]{64}$';
  v_cursor_re constant text := '^(0|[1-9][0-9]{0,39})$';
  v_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'canned_replies', 'knowledge_sources',
    'knowledge_source_versions', 'knowledge_chunks', 'service_cycles', 'audit_events'
  ];
  v_source_w uuid;
  v_source_o uuid;
  v_source_l uuid;
  v_target uuid;
  v_retirement uuid;
  v_source_artifact uuid;
  v_archive_object uuid;
  v_gate uuid;
  v_hash text;
  v_required timestamptz;
  v_snapshot timestamptz;
  v_manifest_snapshot timestamptz;
  v_head_cursor text;
  v_head_digest text;
  v_through_cursor text;
  v_through_digest text;
  v_journal_cursor text;
  v_journal_digest text;
  v_reservation text;
BEGIN
  IF current_user <> 'osc_privacy' OR session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0 OR p_proof IS NULL THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_proof) <> 'object'
     OR pg_catalog.octet_length(p_proof::text) > 16384 THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  SELECT j.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS j
  WHERE j.id = p_job AND j.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle, w.mode
    INTO v_lifecycle, v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws
  FOR UPDATE;

  IF NOT FOUND OR v_lifecycle NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget
  WHERE singleton = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability temp budget missing'
      USING ERRCODE = '55000';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(8420044::bigint);

  SELECT j.*
    INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.kind <> 'import'
     OR v_job.state <> 'running'
     OR v_job.fence <> p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.phase NOT IN ('admit', 'staging')
     OR v_job.archive_hash IS NULL
     OR v_job.quota_reservation_id IS NULL
     OR v_job.validation_manifest IS NULL THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.memberships AS m
    WHERE m.id = v_job.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  v_reservation := v_job.protocol_quota->>'reservationId';
  IF v_job.protocol_quota IS NULL
     OR jsonb_typeof(v_job.protocol_quota) <> 'object'
     OR v_reservation IS DISTINCT FROM v_job.quota_reservation_id::text
     OR v_job.protocol_quota->>'kind' IS DISTINCT FROM 'import'
     OR v_job.protocol_quota->>'state' IS DISTINCT FROM 'reserved'
     OR v_job.protocol_quota->>'mode' IS DISTINCT FROM 'exact'
     OR v_job.protocol_quota->>'initialArchiveHash' IS DISTINCT FROM v_job.archive_hash THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k)
    INTO v_keys
  FROM jsonb_object_keys(p_proof) AS k;

  IF v_keys IS DISTINCT FROM ARRAY[
    'archiveHash', 'archiveObjectId', 'requiredFrom', 'retirementId',
    'snapshotAt', 'snapshotHead', 'sourceArtifactId', 'sourceGateId', 'sourceLedgerId',
    'sourceOriginId', 'sourceWorkspaceId', 'targetWorkspaceId', 'through'
  ]::text[] THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_proof->'retirementId') <> 'string'
     OR jsonb_typeof(p_proof->'sourceArtifactId') <> 'string'
     OR jsonb_typeof(p_proof->'archiveObjectId') <> 'string'
     OR jsonb_typeof(p_proof->'archiveHash') <> 'string'
     OR jsonb_typeof(p_proof->'targetWorkspaceId') <> 'string'
     OR jsonb_typeof(p_proof->'sourceWorkspaceId') <> 'string'
     OR jsonb_typeof(p_proof->'sourceOriginId') <> 'string'
     OR jsonb_typeof(p_proof->'sourceLedgerId') <> 'string'
     OR jsonb_typeof(p_proof->'requiredFrom') <> 'string'
     OR jsonb_typeof(p_proof->'snapshotAt') <> 'string'
     OR jsonb_typeof(p_proof->'snapshotHead') <> 'object'
     OR jsonb_typeof(p_proof->'through') <> 'object'
     OR jsonb_typeof(p_proof->'sourceGateId') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  v_hash := p_proof->>'archiveHash';
  IF v_hash !~ v_hash_re
     OR (p_proof->>'retirementId') !~ v_uuid_re
     OR (p_proof->>'sourceArtifactId') !~ v_uuid_re
     OR (p_proof->>'archiveObjectId') !~ v_uuid_re
     OR (p_proof->>'targetWorkspaceId') !~ v_uuid_re
     OR (p_proof->>'sourceWorkspaceId') !~ v_uuid_re
     OR (p_proof->>'sourceOriginId') !~ v_uuid_re
     OR (p_proof->>'sourceLedgerId') !~ v_uuid_re THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_proof->'sourceGateId') = 'string'
     AND (p_proof->>'sourceGateId') !~ v_uuid_re THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  v_head := p_proof->'snapshotHead';
  v_through := p_proof->'through';

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_nested FROM jsonb_object_keys(v_head) AS k;
  IF v_nested IS DISTINCT FROM ARRAY['cursor', 'digest']::text[]
     OR jsonb_typeof(v_head->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_head->'digest') <> 'string' THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_nested FROM jsonb_object_keys(v_through) AS k;
  IF v_nested IS DISTINCT FROM ARRAY['cursor', 'digest']::text[]
     OR jsonb_typeof(v_through->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_through->'digest') <> 'string' THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  v_head_cursor := v_head->>'cursor';
  v_head_digest := v_head->>'digest';
  v_through_cursor := v_through->>'cursor';
  v_through_digest := v_through->>'digest';

  IF v_head_cursor !~ v_cursor_re
     OR v_through_cursor !~ v_cursor_re
     OR v_head_digest !~ v_hash_re
     OR v_through_digest !~ v_hash_re THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  v_target := (p_proof->>'targetWorkspaceId')::uuid;
  v_source_w := (p_proof->>'sourceWorkspaceId')::uuid;
  v_source_o := (p_proof->>'sourceOriginId')::uuid;
  v_source_l := (p_proof->>'sourceLedgerId')::uuid;
  v_retirement := (p_proof->>'retirementId')::uuid;
  v_source_artifact := (p_proof->>'sourceArtifactId')::uuid;
  v_archive_object := (p_proof->>'archiveObjectId')::uuid;
  v_gate := CASE
    WHEN jsonb_typeof(p_proof->'sourceGateId') = 'null' THEN NULL
    ELSE (p_proof->>'sourceGateId')::uuid
  END;
  v_required := public.portability_import_timestamp(p_proof->>'requiredFrom');
  v_snapshot := public.portability_import_timestamp(p_proof->>'snapshotAt');

  IF v_source_artifact IS NULL THEN
    RAISE EXCEPTION 'invalid import proof'
      USING ERRCODE = '22023';
  END IF;

  v_manifest := v_job.validation_manifest;
  v_source := v_manifest->'source';
  v_source_ids := v_manifest->'source_ids';
  v_journal := v_source->'journal_head';

  IF jsonb_typeof(v_manifest) <> 'object'
     OR jsonb_typeof(v_source) <> 'object'
     OR jsonb_typeof(v_source_ids) <> 'object'
     OR jsonb_typeof(v_journal) <> 'object'
     OR (v_source->>'workspace_id') !~ v_uuid_re
     OR (v_source->>'origin_id') !~ v_uuid_re
     OR (v_source->>'ledger_id') !~ v_uuid_re
     OR (v_manifest->>'archive_id') !~ v_uuid_re THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_manifest_snapshot := public.portability_import_timestamp(v_source->>'snapshot_at');
  EXCEPTION
    WHEN SQLSTATE '22023' THEN
      RAISE EXCEPTION 'portability_import_admit denied'
        USING ERRCODE = '42501';
  END;

  v_journal_cursor := v_journal->>'cursor';
  v_journal_digest := v_journal->>'digest';

  IF v_target <> v_ws
     OR v_source_w = v_target
     OR v_source_w IS DISTINCT FROM (v_source->>'workspace_id')::uuid
     OR v_source_o IS DISTINCT FROM (v_source->>'origin_id')::uuid
     OR v_source_l IS DISTINCT FROM (v_source->>'ledger_id')::uuid
     OR v_hash IS DISTINCT FROM v_job.archive_hash
     OR v_archive_object IS DISTINCT FROM (v_manifest->>'archive_id')::uuid
     OR v_archive_object IS NOT DISTINCT FROM v_job.archive_ref
     OR v_source_artifact IS NOT DISTINCT FROM v_job.archive_ref
     OR v_snapshot IS DISTINCT FROM v_manifest_snapshot
     OR v_required > v_snapshot
     OR v_journal_cursor !~ v_cursor_re
     OR v_journal_digest !~ v_hash_re
     OR v_head_cursor::numeric IS DISTINCT FROM v_journal_cursor::numeric
     OR v_head_digest IS DISTINCT FROM v_journal_digest
     OR v_through_cursor::numeric < v_head_cursor::numeric
     OR (
       v_through_cursor::numeric = v_head_cursor::numeric
       AND v_through_digest IS DISTINCT FROM v_head_digest
     ) THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.portability_import_target_empty(v_ws) THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_jobs AS other
    WHERE other.workspace_id = v_ws
      AND other.kind = 'import'
      AND other.id <> p_job
      AND other.state IN ('queued', 'running', 'retrying')
  ) THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_each(v_source_ids) AS e(key, val)
    WHERE e.key <> ALL (v_entities)
       OR jsonb_typeof(e.val) <> 'array'
  ) OR NOT (v_source_ids ? 'workspace') THEN
    RAISE EXCEPTION 'invalid import id map'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_each(v_source_ids) AS e(key, val)
    CROSS JOIN LATERAL jsonb_array_elements(e.val) AS el
    WHERE jsonb_typeof(el) <> 'string'
       OR el #>> '{}' !~ v_uuid_re
  ) THEN
    RAISE EXCEPTION 'invalid import id map'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_each(v_source_ids) AS e(key, val)
    CROSS JOIN LATERAL jsonb_array_elements_text(e.val) AS src(source_id)
    GROUP BY e.key, src.source_id
    HAVING pg_catalog.count(*) > 1
  ) THEN
    RAISE EXCEPTION 'invalid import id map'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(v_source_ids->'workspace') AS src(source_id)
    WHERE src.source_id IS DISTINCT FROM v_source_w::text
  ) OR (
    SELECT pg_catalog.count(*)
    FROM jsonb_array_elements_text(v_source_ids->'workspace')
  ) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'invalid import id map'
      USING ERRCODE = '22023';
  END IF;

  IF v_job.import_authority IS NULL THEN
    IF v_job.phase <> 'admit' OR v_lifecycle <> 'active' THEN
      RAISE EXCEPTION 'portability_import_admit denied'
        USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.portability_idmaps (
      job_id, workspace_id, entity, source_scope, source_id, target_id
    )
    SELECT
      p_job,
      v_ws,
      e.key,
      v_source_w,
      src.source_id,
      CASE
        WHEN e.key = 'workspace' THEN v_ws
        ELSE pg_catalog.gen_random_uuid()
      END
    FROM jsonb_each(v_source_ids) AS e(key, val)
    CROSS JOIN LATERAL jsonb_array_elements_text(e.val) AS src(source_id);

    UPDATE public.portability_jobs
    SET source_workspace_id = v_source_w,
        source_origin_id = v_source_o,
        source_ledger_id = v_source_l,
        required_from = v_required,
        through_cursor = v_through_cursor::numeric,
        through_digest = v_through_digest,
        retirement_id = v_retirement,
        source_gate_id = v_gate,
        snapshot_at = v_snapshot,
        import_authority = p_proof,
        phase = 'staging'
    WHERE id = p_job
      AND workspace_id = v_ws;

    UPDATE public.workspaces
    SET lifecycle = 'importing'
    WHERE id = v_ws;

    RETURN;
  END IF;

  IF v_job.import_authority IS DISTINCT FROM p_proof THEN
    RAISE EXCEPTION 'import authority is immutable'
      USING ERRCODE = '23505';
  END IF;

  IF v_job.phase <> 'staging'
     OR v_lifecycle <> 'importing'
     OR v_job.source_workspace_id IS DISTINCT FROM v_source_w
     OR v_job.source_origin_id IS DISTINCT FROM v_source_o
     OR v_job.source_ledger_id IS DISTINCT FROM v_source_l
     OR v_job.required_from IS DISTINCT FROM v_required
     OR v_job.snapshot_at IS DISTINCT FROM v_snapshot
     OR v_job.through_cursor IS DISTINCT FROM v_through_cursor::numeric
     OR v_job.through_digest IS DISTINCT FROM v_through_digest
     OR v_job.retirement_id IS DISTINCT FROM v_retirement
     OR v_job.source_gate_id IS DISTINCT FROM v_gate THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_each(v_source_ids) AS e(key, val)
    CROSS JOIN LATERAL jsonb_array_elements_text(e.val) AS src(source_id)
    LEFT JOIN public.portability_idmaps AS m
      ON m.job_id = p_job
     AND m.workspace_id = v_ws
     AND m.entity = e.key
     AND m.source_scope = v_source_w
     AND m.source_id = src.source_id
    WHERE m.target_id IS NULL
       OR (e.key = 'workspace' AND m.target_id <> v_ws)
  ) THEN
    RAISE EXCEPTION 'portability_import_admit denied'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_import_resolve(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_source_id text
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_target uuid;
  v_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ];
BEGIN
  IF current_user <> 'osc_privacy' OR session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_resolve denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL
     OR p_fence IS NULL
     OR p_fence < 0
     OR p_entity IS NULL
     OR p_entity <> ALL (v_entities)
     OR p_source_id IS NULL
     OR pg_catalog.char_length(p_source_id) < 1
     OR pg_catalog.char_length(p_source_id) > 512 THEN
    RAISE EXCEPTION 'portability_import_resolve denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT j.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS j
  WHERE j.id = p_job AND j.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_resolve denied'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'importing'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_resolve denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT j.*
    INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
  FOR SHARE;

  IF NOT FOUND
     OR v_job.kind <> 'import'
     OR v_job.state <> 'running'
     OR v_job.fence <> p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.phase NOT IN ('staging', 'objects', 'apply')
     OR v_job.source_workspace_id IS NULL
     OR v_job.import_authority IS NULL THEN
    RAISE EXCEPTION 'portability_import_resolve denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT m.target_id
    INTO v_target
  FROM public.portability_idmaps AS m
  WHERE m.job_id = p_job
    AND m.workspace_id = v_ws
    AND m.entity = p_entity
    AND m.source_scope = v_job.source_workspace_id
    AND m.source_id = p_source_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_resolve denied'
      USING ERRCODE = '42501';
  END IF;

  RETURN v_target;
END;
$$;

CREATE FUNCTION public.portability_import_stage(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_ordinal bigint,
  p_payload jsonb
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_job public.portability_jobs%ROWTYPE;
  v_existing public.portability_rows%ROWTYPE;
  v_source_w uuid;
  v_source_id text;
  v_target uuid;
  v_limit text;
  v_have bigint;
  v_site uuid;
  v_visitor uuid;
  v_conversation uuid;
  v_created timestamptz;
  v_seq bigint;
  v_conv_source text;
  v_visitor_source text;
  v_message public.portability_rows%ROWTYPE;
  v_version public.portability_rows%ROWTYPE;
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_int_re constant text := '^(0|[1-9][0-9]{0,9})$';
  v_seq_re constant text := '^(0|[1-9][0-9]{0,18})$';
  v_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ];
  v_uuid_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'canned_replies', 'knowledge_sources',
    'knowledge_source_versions', 'knowledge_chunks', 'service_cycles', 'audit_events'
  ];
BEGIN
  IF current_user <> 'osc_privacy' OR session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0 OR p_ordinal IS NULL OR p_ordinal < 0 THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_entity IS NULL OR p_entity <> ALL (v_entities) THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_payload IS NULL
     OR jsonb_typeof(p_payload) <> 'object'
     OR pg_catalog.octet_length(p_payload::text) > 1048576 THEN
    RAISE EXCEPTION 'invalid import payload'
      USING ERRCODE = '22023';
  END IF;

  SELECT j.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS j
  WHERE j.id = p_job AND j.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.mode
    INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'importing'
  FOR UPDATE;

  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT j.*
    INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.kind <> 'import'
     OR v_job.state <> 'running'
     OR v_job.phase <> 'staging'
     OR v_job.import_stage_receipt IS NOT NULL
     OR v_job.fence <> p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.import_authority IS NULL
     OR v_job.source_workspace_id IS NULL
     OR v_job.archive_hash IS NULL
     OR v_job.quota_reservation_id IS NULL
     OR v_job.validation_result IS NULL THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.memberships AS m
    WHERE m.id = v_job.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF v_job.protocol_quota IS NULL
     OR jsonb_typeof(v_job.protocol_quota) <> 'object'
     OR v_job.protocol_quota->>'reservationId' IS DISTINCT FROM v_job.quota_reservation_id::text
     OR v_job.protocol_quota->>'kind' IS DISTINCT FROM 'import'
     OR v_job.protocol_quota->>'state' IS DISTINCT FROM 'reserved'
     OR v_job.protocol_quota->>'mode' IS DISTINCT FROM 'exact'
     OR v_job.protocol_quota->>'initialArchiveHash' IS DISTINCT FROM v_job.archive_hash THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  v_source_w := v_job.source_workspace_id;
  v_limit := v_job.validation_result->'counts'->>p_entity;

  IF v_limit IS NULL OR v_limit !~ '^(0|[1-9][0-9]{0,18})$' OR p_ordinal >= v_limit::bigint THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_entity = 'workspace' THEN
    v_source_id := p_payload->>'id';
    IF v_source_id IS DISTINCT FROM v_source_w::text THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF p_payload->>'workspace_id' IS DISTINCT FROM v_source_w::text THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_entity = ANY (v_uuid_entities) THEN
    IF p_entity <> 'workspace' THEN
      v_source_id := p_payload->>'id';
    END IF;
    IF v_source_id IS NULL OR v_source_id !~ v_uuid_re THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
  ELSIF p_entity = 'conversation_tags' THEN
    IF (p_payload->>'conversation_id') !~ v_uuid_re
       OR (p_payload->>'tag_id') !~ v_uuid_re THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_source_id := (p_payload->>'conversation_id') || '/' || (p_payload->>'tag_id');
  ELSIF p_entity = 'business_schedules' THEN
    IF (p_payload->>'site_id') !~ v_uuid_re
       OR (p_payload->>'version') !~ v_int_re THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_source_id := (p_payload->>'site_id')
      || '/'
      || pg_catalog.lpad(p_payload->>'version', 10, '0');
  ELSIF p_entity IN ('csat_ratings', 'ai_confirmed_resolutions') THEN
    IF (p_payload->>'conversation_id') !~ v_uuid_re
       OR (p_payload->>'resolution_no') !~ v_int_re THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_source_id := (p_payload->>'conversation_id')
      || '/'
      || pg_catalog.lpad(p_payload->>'resolution_no', 10, '0');
  ELSE
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.char_length(v_source_id) < 1 OR pg_catalog.char_length(v_source_id) > 512 THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT r.*
    INTO v_existing
  FROM public.portability_rows AS r
  WHERE r.job_id = p_job
    AND r.workspace_id = v_ws
    AND r.entity = p_entity
    AND r.ordinal = p_ordinal;

  IF FOUND THEN
    IF v_existing.source_scope = v_source_w
       AND v_existing.source_id = v_source_id
       AND v_existing.payload = p_payload THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'import stage conflict'
      USING ERRCODE = '23505';
  END IF;

  IF p_entity = 'conversation_tags' THEN
    PERFORM public.portability_import_resolve(p_job, p_fence, 'conversations', p_payload->>'conversation_id');
    PERFORM public.portability_import_resolve(p_job, p_fence, 'tags', p_payload->>'tag_id');
  ELSIF p_entity = 'business_schedules' THEN
    PERFORM public.portability_import_resolve(p_job, p_fence, 'sites', p_payload->>'site_id');
  ELSIF p_entity IN ('csat_ratings', 'ai_confirmed_resolutions') THEN
    PERFORM public.portability_import_resolve(p_job, p_fence, 'conversations', p_payload->>'conversation_id');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_rows AS r
    WHERE r.job_id = p_job
      AND r.workspace_id = v_ws
      AND r.entity = p_entity
      AND r.source_scope = v_source_w
      AND r.source_id = v_source_id
      AND r.ordinal <> p_ordinal
  ) THEN
    RAISE EXCEPTION 'import stage conflict'
      USING ERRCODE = '23505';
  END IF;

  SELECT pg_catalog.count(*)
    INTO v_have
  FROM public.portability_rows AS r
  WHERE r.job_id = p_job
    AND r.workspace_id = v_ws
    AND r.entity = p_entity;

  IF p_ordinal <> v_have THEN
    RAISE EXCEPTION 'portability_import_stage denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_entity = ANY (v_uuid_entities) THEN
    SELECT m.target_id
      INTO v_target
    FROM public.portability_idmaps AS m
    WHERE m.job_id = p_job
      AND m.workspace_id = v_ws
      AND m.entity = p_entity
      AND m.source_scope = v_source_w
      AND m.source_id = v_source_id;

    IF NOT FOUND OR (p_entity = 'workspace' AND v_target IS DISTINCT FROM v_ws) THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    INSERT INTO public.portability_idmaps (
      job_id, workspace_id, entity, source_scope, source_id, target_id
    ) VALUES (
      p_job, v_ws, p_entity, v_source_w, v_source_id, pg_catalog.gen_random_uuid()
    )
    ON CONFLICT (job_id, entity, source_scope, source_id) DO NOTHING;

    SELECT m.target_id
      INTO v_target
    FROM public.portability_idmaps AS m
    WHERE m.job_id = p_job
      AND m.workspace_id = v_ws
      AND m.entity = p_entity
      AND m.source_scope = v_source_w
      AND m.source_id = v_source_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_payload ? 'site_id' AND jsonb_typeof(p_payload->'site_id') <> 'null' THEN
    v_site := public.portability_import_resolve(p_job, p_fence, 'sites', p_payload->>'site_id');
  END IF;

  IF p_entity = 'sites' THEN
    v_site := v_target;
  ELSIF p_entity = 'visitors' THEN
    v_visitor := v_target;
  ELSIF p_entity = 'conversations' THEN
    v_visitor := public.portability_import_resolve(p_job, p_fence, 'visitors', p_payload->>'visitor_id');
    v_conversation := v_target;
  ELSIF p_entity = 'contacts' THEN
    v_visitor := public.portability_import_resolve(p_job, p_fence, 'visitors', p_payload->>'visitor_id');
  ELSIF p_entity IN ('messages', 'conversation_events') THEN
    v_conv_source := p_payload->>'conversation_id';
    v_conversation := public.portability_import_resolve(p_job, p_fence, 'conversations', v_conv_source);
    SELECT r.payload->>'visitor_id'
      INTO v_visitor_source
    FROM public.portability_rows AS r
    WHERE r.job_id = p_job
      AND r.workspace_id = v_ws
      AND r.entity = 'conversations'
      AND r.source_scope = v_source_w
      AND r.source_id = v_conv_source;
    IF NOT FOUND OR v_visitor_source IS NULL THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_visitor := public.portability_import_resolve(p_job, p_fence, 'visitors', v_visitor_source);
    IF (p_payload->>'created_at') IS NULL OR (p_payload->>'seq') !~ v_seq_re THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_created := public.portability_import_timestamp(p_payload->>'created_at');
    v_seq := (p_payload->>'seq')::bigint;
  ELSIF p_entity = 'attachments' THEN
    v_visitor := public.portability_import_resolve(p_job, p_fence, 'visitors', p_payload->>'visitor_id');
    SELECT r.*
      INTO v_message
    FROM public.portability_rows AS r
    WHERE r.job_id = p_job
      AND r.workspace_id = v_ws
      AND r.entity = 'messages'
      AND r.source_scope = v_source_w
      AND r.source_id = p_payload->>'message_id';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_conversation := v_message.conversation_id;
    v_created := public.portability_import_timestamp(v_message.payload->>'created_at');
    IF (v_message.payload->>'seq') IS NOT NULL THEN
      IF (v_message.payload->>'seq') !~ v_seq_re THEN
        RAISE EXCEPTION 'portability_import_stage denied'
          USING ERRCODE = '42501';
      END IF;
      v_seq := (v_message.payload->>'seq')::bigint;
    END IF;
  ELSIF p_entity IN ('conversation_tags', 'csat_ratings', 'ai_confirmed_resolutions', 'service_cycles') THEN
    IF p_payload ? 'conversation_id' AND jsonb_typeof(p_payload->'conversation_id') <> 'null' THEN
      v_conv_source := p_payload->>'conversation_id';
      v_conversation := public.portability_import_resolve(p_job, p_fence, 'conversations', v_conv_source);
      SELECT r.payload->>'visitor_id'
        INTO v_visitor_source
      FROM public.portability_rows AS r
      WHERE r.job_id = p_job
        AND r.workspace_id = v_ws
        AND r.entity = 'conversations'
        AND r.source_scope = v_source_w
        AND r.source_id = v_conv_source;
      IF FOUND AND v_visitor_source IS NOT NULL THEN
        v_visitor := public.portability_import_resolve(p_job, p_fence, 'visitors', v_visitor_source);
      END IF;
    END IF;
  ELSIF p_entity IN ('knowledge_sources', 'knowledge_source_versions') THEN
    v_created := public.portability_import_timestamp(p_payload->>'created_at');
    v_seq := 0;
  ELSIF p_entity = 'knowledge_chunks' THEN
    IF p_payload ? 'created_at' AND jsonb_typeof(p_payload->'created_at') <> 'null' THEN
      v_created := public.portability_import_timestamp(p_payload->>'created_at');
    ELSE
      SELECT r.*
        INTO v_version
      FROM public.portability_rows AS r
      WHERE r.job_id = p_job
        AND r.workspace_id = v_ws
        AND r.entity = 'knowledge_source_versions'
        AND r.source_scope = v_source_w
        AND r.source_id = p_payload->>'source_version_id';
      IF FOUND THEN
        v_created := public.portability_import_timestamp(v_version.payload->>'created_at');
      END IF;
    END IF;
    v_seq := 0;
  END IF;

  IF p_entity = 'service_cycles' THEN
    IF p_payload->>'state' IN ('answered', 'closed_without_reply') THEN
      v_created := public.portability_import_timestamp(p_payload->>'opened_at');
      v_seq := 0;
    ELSE
      v_created := NULL;
      v_seq := NULL;
    END IF;
  ELSIF p_entity = 'csat_ratings' THEN
    v_created := public.portability_import_timestamp(p_payload->>'created_at');
    v_seq := 0;
  ELSIF p_entity = 'ai_confirmed_resolutions' THEN
    SELECT r.*
      INTO v_message
    FROM public.portability_rows AS r
    WHERE r.job_id = p_job
      AND r.workspace_id = v_ws
      AND r.entity = 'messages'
      AND r.conversation_id = v_conversation
      AND r.source_scope = v_source_w
      AND r.payload->>'seq' = p_payload->>'trigger_seq';
    IF NOT FOUND
       OR (v_message.payload->>'seq') !~ v_seq_re
       OR v_message.payload->>'created_at' IS NULL THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_created := public.portability_import_timestamp(v_message.payload->>'created_at');
    v_seq := (v_message.payload->>'seq')::bigint;
  ELSIF p_entity = 'conversation_tags' THEN
    v_created := NULL;
    v_seq := NULL;
  END IF;

  IF v_visitor IS NULL
     AND p_payload ? 'visitor_id'
     AND jsonb_typeof(p_payload->'visitor_id') <> 'null'
     AND p_entity NOT IN ('messages', 'conversation_events') THEN
    v_visitor := public.portability_import_resolve(p_job, p_fence, 'visitors', p_payload->>'visitor_id');
  END IF;

  IF v_conversation IS NULL
     AND p_payload ? 'conversation_id'
     AND jsonb_typeof(p_payload->'conversation_id') <> 'null'
     AND p_entity NOT IN ('messages', 'conversation_events') THEN
    v_conversation := public.portability_import_resolve(
      p_job, p_fence, 'conversations', p_payload->>'conversation_id'
    );
  END IF;

  IF p_entity IN ('audit_events', 'historical_actors', 'invitation_intents', 'tags', 'canned_replies', 'site_origins')
     AND p_payload ? 'created_at'
     AND jsonb_typeof(p_payload->'created_at') <> 'null' THEN
    v_created := public.portability_import_timestamp(p_payload->>'created_at');
  END IF;

  IF p_entity = 'audit_events'
     AND p_payload ? 'seq'
     AND jsonb_typeof(p_payload->'seq') <> 'null' THEN
    IF (p_payload->>'seq') !~ v_seq_re THEN
      RAISE EXCEPTION 'portability_import_stage denied'
        USING ERRCODE = '42501';
    END IF;
    v_seq := (p_payload->>'seq')::bigint;
  END IF;

  INSERT INTO public.portability_rows (
    job_id,
    workspace_id,
    entity,
    ordinal,
    source_scope,
    source_id,
    target_id,
    site_id,
    visitor_id,
    conversation_id,
    message_created_at,
    tombstone_seq,
    payload,
    applied
  ) VALUES (
    p_job,
    v_ws,
    p_entity,
    p_ordinal,
    v_source_w,
    v_source_id,
    v_target,
    v_site,
    v_visitor,
    v_conversation,
    v_created,
    v_seq,
    p_payload,
    false
  );
END;
$$;

ALTER FUNCTION public.portability_import_timestamp(text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_admit(uuid, integer, jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_resolve(uuid, integer, text, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_stage(uuid, integer, text, bigint, jsonb) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_import_timestamp(text)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime, osc_job;
REVOKE ALL ON FUNCTION public.portability_import_admit(uuid, integer, jsonb)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_resolve(uuid, integer, text, text)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_stage(uuid, integer, text, bigint, jsonb)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_import_admit(uuid, integer, jsonb) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_resolve(uuid, integer, text, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_stage(uuid, integer, text, bigint, jsonb) TO osc_job;

COMMENT ON COLUMN public.portability_jobs.import_authority IS
  'Closed operator metadata from MigrationAuthorityPort. Not a cryptographic proof of the source runtime.';


-- Section: activation.sql
-- Import seal, atomic activation, and deferred quota gate.
-- Receipt nonce stays on the job. No customer-facing boolean. No dynamic SQL.

ALTER TABLE public.portability_jobs
  ADD COLUMN import_activation_receipt jsonb;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_import_activation_receipt_object_check
  CHECK (
    import_activation_receipt IS NULL
    OR (
      jsonb_typeof(import_activation_receipt) = 'object'
      AND pg_catalog.octet_length(import_activation_receipt::text) <= 2048
    )
  );

ALTER TABLE public.portability_rows
  ADD COLUMN import_object_id uuid;

ALTER TABLE public.conversations
  ADD COLUMN historical_assignee_id uuid;

ALTER TABLE public.conversations
  ADD CONSTRAINT conversations_historical_assignee_fkey
  FOREIGN KEY (workspace_id, historical_assignee_id)
  REFERENCES public.portable_actors (workspace_id, id)
  ON DELETE SET NULL (historical_assignee_id);

CREATE FUNCTION public.portability_import_map_target(
  p_job uuid,
  p_entity text,
  p_source_id text
) RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_target uuid;
  v_scope uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'portability map denied' USING ERRCODE = '42501';
  END IF;

  IF p_source_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT j.source_workspace_id
    INTO v_scope
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = public.tenant_id();

  IF NOT FOUND OR v_scope IS NULL THEN
    RAISE EXCEPTION 'portability map denied' USING ERRCODE = '42501';
  END IF;

  SELECT m.target_id
    INTO v_target
  FROM public.portability_idmaps AS m
  WHERE m.job_id = p_job
    AND m.workspace_id = public.tenant_id()
    AND m.entity = p_entity
    AND m.source_scope = v_scope
    AND m.source_id = p_source_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability map denied' USING ERRCODE = '42501';
  END IF;

  RETURN v_target;
END;
$$;

CREATE FUNCTION public.portability_import_remap_event(
  p_job uuid,
  p_payload jsonb
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payload jsonb := p_payload;
  v_key text;
  v_entity text;
  v_source text;
  v_actor jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'portability map denied' USING ERRCODE = '42501';
  END IF;

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid import payload' USING ERRCODE = '22023';
  END IF;

  FOREACH v_key IN ARRAY ARRAY[
    'assignee_membership_id', 'originating_membership_id', 'message_id', 'cycle_id'
  ]
  LOOP
    IF NOT (v_payload ? v_key) OR jsonb_typeof(v_payload->v_key) = 'null' THEN
      CONTINUE;
    END IF;
    IF jsonb_typeof(v_payload->v_key) <> 'string' THEN
      RAISE EXCEPTION 'invalid import payload' USING ERRCODE = '22023';
    END IF;
    v_source := v_payload->>v_key;
    v_entity := CASE v_key
      WHEN 'message_id' THEN 'messages'
      WHEN 'cycle_id' THEN 'service_cycles'
      WHEN 'conversation_id' THEN 'conversations'
      WHEN 'visitor_id' THEN 'visitors'
      WHEN 'tag_id' THEN 'tags'
      WHEN 'site_id' THEN 'sites'
      ELSE 'historical_actors'
    END;
    v_payload := jsonb_set(
      v_payload,
      ARRAY[v_key],
      to_jsonb(public.portability_import_map_target(p_job, v_entity, v_source)::text),
      true
    );
  END LOOP;

  IF v_payload ? 'actor' AND jsonb_typeof(v_payload->'actor') = 'object' AND v_payload->'actor' ? 'id'
     AND jsonb_typeof(v_payload->'actor'->'id') = 'string' THEN
    v_actor := jsonb_set(
      v_payload->'actor',
      '{id}',
      to_jsonb(public.portability_import_map_target(p_job, 'historical_actors', v_payload->'actor'->>'id')::text),
      true
    );
    v_payload := jsonb_set(v_payload, '{actor}', v_actor, true);
  END IF;

  IF v_payload ? 'assignee' AND jsonb_typeof(v_payload->'assignee') = 'object' AND v_payload->'assignee' ? 'id'
     AND jsonb_typeof(v_payload->'assignee'->'id') = 'string' THEN
    v_actor := jsonb_set(
      v_payload->'assignee',
      '{id}',
      to_jsonb(public.portability_import_map_target(p_job, 'historical_actors', v_payload->'assignee'->>'id')::text),
      true
    );
    v_payload := jsonb_set(v_payload, '{assignee}', v_actor, true);
  END IF;

  IF v_payload ? 'message' AND jsonb_typeof(v_payload->'message') = 'object' AND v_payload->'message' ? 'id'
     AND jsonb_typeof(v_payload->'message'->'id') = 'string' THEN
    v_actor := jsonb_set(
      v_payload->'message',
      '{id}',
      to_jsonb(public.portability_import_map_target(p_job, 'messages', v_payload->'message'->>'id')::text),
      true
    );
    v_payload := jsonb_set(v_payload, '{message}', v_actor, true);
  END IF;

  IF v_payload ? 'message_id' THEN
    SELECT to_jsonb(m) INTO v_actor FROM public.messages m
    WHERE m.workspace_id=public.tenant_id() AND m.id=(v_payload->>'message_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing imported message' USING ERRCODE='42501'; END IF;
    RETURN jsonb_build_object('message',v_actor);
  END IF;
  RETURN v_payload;
END;
$$;

CREATE FUNCTION public.portability_import_materialize(
  p_job uuid,
  p_fence integer
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_requester uuid;
  r public.portability_rows%ROWTYPE;
  v_previous uuid;
  v_sender uuid;
  v_version_id uuid;
  v_source_id uuid;
  v_state text;
  v_object public.portability_objects%ROWTYPE;
  v_message uuid;
  v_total bigint := 0;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
  END IF;

  SELECT j.workspace_id, j.requester_membership_id
    INTO v_ws, v_requester
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = public.tenant_id()
    AND j.fence = p_fence
    AND j.kind = 'import';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
  END IF;

  FOR r IN
    SELECT *
    FROM public.portability_rows
    WHERE job_id = p_job
      AND workspace_id = v_ws
      AND entity = 'workspace'
    ORDER BY ordinal
  LOOP
    UPDATE public.workspaces AS w
    SET name = r.payload->>'name',
        retention_days = (r.payload->>'retention_days')::integer,
        pending_retention_days = CASE
          WHEN jsonb_typeof(r.payload->'pending_retention_days') = 'null' THEN NULL
          ELSE (r.payload->>'pending_retention_days')::integer
        END,
        retention_delete_after = public.portability_import_timestamp(
          CASE
            WHEN jsonb_typeof(r.payload->'retention_delete_after') = 'null' THEN NULL
            ELSE r.payload->>'retention_delete_after'
          END
        ),
        created_at = public.portability_import_timestamp(r.payload->>'created_at'),
        updated_at = public.portability_import_timestamp(r.payload->>'updated_at')
    WHERE w.id = v_ws
      AND r.target_id = v_ws;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'sites'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.sites (
      id, workspace_id, name, default_locale, timezone, settings, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.payload->>'name',
      r.payload->>'default_locale',
      r.payload->>'timezone',
      COALESCE(r.payload->'settings', '{}'::jsonb),
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
    IF jsonb_typeof(r.payload->'engagement') = 'object' THEN
      INSERT INTO public.site_engagement (workspace_id, site_id, settings, updated_at)
      VALUES (
        v_ws,
        r.target_id,
        r.payload->'engagement',
        public.portability_import_timestamp(r.payload->>'updated_at')
      );
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'site_origins'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.site_origins (
      id, workspace_id, site_id, origin, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.payload->>'origin',
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'visitors'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.visitors (
      id, workspace_id, site_id, external_user_id, blocked_at, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      CASE WHEN jsonb_typeof(r.payload->'external_user_id') = 'null' THEN NULL ELSE r.payload->>'external_user_id' END,
      public.portability_import_timestamp(
        CASE WHEN jsonb_typeof(r.payload->'blocked_at') = 'null' THEN NULL ELSE r.payload->>'blocked_at' END
      ),
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'contacts'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.contacts (
      id, workspace_id, site_id, visitor_id, display_name, email, phone, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.visitor_id,
      CASE WHEN jsonb_typeof(r.payload->'display_name') = 'null' THEN NULL ELSE r.payload->>'display_name' END,
      CASE WHEN jsonb_typeof(r.payload->'email') = 'null' THEN NULL ELSE r.payload->>'email' END,
      CASE WHEN jsonb_typeof(r.payload->'phone') = 'null' THEN NULL ELSE r.payload->>'phone' END,
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'historical_actors'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.portable_actors (workspace_id, id, display_name)
    VALUES (v_ws, r.target_id, r.payload->>'display_name');
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'tags'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.tags (id, workspace_id, name, normalized_name, color)
    VALUES (
      r.target_id,
      v_ws,
      r.payload->>'name',
      lower(r.payload->>'name'),
      r.payload->>'color'
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'canned_replies'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.canned_replies (
      id, workspace_id, site_id, title, shortcut, body, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.payload->>'title',
      r.payload->>'shortcut',
      r.payload->>'body',
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'business_schedules'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.business_schedules (
      workspace_id, site_id, version, timezone, weekly, exceptions, created_at
    ) VALUES (
      v_ws,
      r.site_id,
      (r.payload->>'version')::integer,
      r.payload->>'timezone',
      r.payload->'weekly',
      r.payload->'exceptions',
      public.portability_import_timestamp(r.payload->>'created_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'knowledge_sources'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.knowledge_sources (
      id, workspace_id, site_id, title, body, published, version, kind, locale, state,
      url, public_url_allowed, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.payload->>'title',
      r.payload->>'body',
      (r.payload->>'published')::boolean,
      (r.payload->>'version')::integer,
      r.payload->>'kind',
      r.payload->>'locale',
      r.payload->>'state',
      CASE WHEN jsonb_typeof(r.payload->'url') = 'null' THEN NULL ELSE r.payload->>'url' END,
      COALESCE((r.payload->>'public_url_allowed')::boolean, false),
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'knowledge_source_versions'
    ORDER BY ordinal
  LOOP
    v_source_id := public.portability_import_map_target(p_job, 'knowledge_sources', r.payload->>'source_id');
    INSERT INTO public.knowledge_source_versions (
      id, workspace_id, site_id, source_id, version, title, body, locale, content_hash, state, created_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      v_source_id,
      (r.payload->>'version')::integer,
      r.payload->>'title',
      r.payload->>'body',
      r.payload->>'locale',
      r.payload->>'content_hash',
      'indexing',
      public.portability_import_timestamp(r.payload->>'created_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'knowledge_chunks'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.knowledge_chunks (
      id, workspace_id, site_id, source_id, source_version, ordinal, body, source_version_id, locale
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      public.portability_import_map_target(p_job, 'knowledge_sources', r.payload->>'source_id'),
      (r.payload->>'source_version')::integer,
      (r.payload->>'ordinal')::integer,
      r.payload->>'body',
      public.portability_import_map_target(p_job, 'knowledge_source_versions', r.payload->>'source_version_id'),
      r.payload->>'locale'
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'knowledge_source_versions'
    ORDER BY ordinal
  LOOP
    v_state := r.payload->>'state';
    IF v_state = 'ready' THEN
      UPDATE public.knowledge_source_versions
      SET state = 'ready'
      WHERE id = r.target_id
        AND workspace_id = v_ws
        AND state = 'indexing';
    ELSIF v_state IS DISTINCT FROM 'indexing' THEN
      RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'knowledge_sources'
    ORDER BY ordinal
  LOOP
    UPDATE public.knowledge_sources
    SET current_version_id = public.portability_import_map_target(
          p_job, 'knowledge_source_versions',
          CASE WHEN jsonb_typeof(r.payload->'current_version_id') = 'null' THEN NULL ELSE r.payload->>'current_version_id' END
        ),
        draft_version_id = public.portability_import_map_target(
          p_job, 'knowledge_source_versions',
          CASE WHEN jsonb_typeof(r.payload->'draft_version_id') = 'null' THEN NULL ELSE r.payload->>'draft_version_id' END
        )
    WHERE id = r.target_id
      AND workspace_id = v_ws;
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'conversations'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.conversations (
      id, workspace_id, site_id, visitor_id, previous_id, status, resolution_no,
      next_seq, last_public_seq, retention_floor, public_retention_floor, visibility_epoch,
      historical_assignee_id, assignee_id, opened_at, resolved_at, created_at, updated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.visitor_id,
      NULL,
      r.payload->>'status',
      (r.payload->>'resolution_no')::integer,
      (r.payload->>'next_seq')::bigint,
      (r.payload->>'last_public_seq')::bigint,
      (r.payload->>'retention_floor')::bigint,
      (r.payload->>'public_retention_floor')::bigint,
      (r.payload->>'visibility_epoch')::integer,
      public.portability_import_map_target(
        p_job,
        'historical_actors',
        CASE WHEN jsonb_typeof(r.payload->'historical_assignee_id') = 'null' THEN NULL ELSE r.payload->>'historical_assignee_id' END
      ),
      NULL,
      public.portability_import_timestamp(r.payload->>'opened_at'),
      public.portability_import_timestamp(
        CASE WHEN jsonb_typeof(r.payload->'resolved_at') = 'null' THEN NULL ELSE r.payload->>'resolved_at' END
      ),
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'conversations'
    ORDER BY ordinal
  LOOP
    IF jsonb_typeof(r.payload->'previous_id') = 'null' OR r.payload->>'previous_id' IS NULL THEN
      CONTINUE;
    END IF;
    v_previous := public.portability_import_map_target(p_job, 'conversations', r.payload->>'previous_id');
    UPDATE public.conversations
    SET previous_id = v_previous
    WHERE id = r.target_id
      AND workspace_id = v_ws;
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'messages'
    ORDER BY ordinal
  LOOP
    IF r.payload->>'sender_kind' = 'visitor' THEN
      v_sender := public.portability_import_map_target(
        p_job, 'visitors',
        CASE WHEN jsonb_typeof(r.payload->'sender_id') = 'null' THEN NULL ELSE r.payload->>'sender_id' END
      );
    ELSIF r.payload->>'sender_kind' = 'agent' THEN
      v_sender := public.portability_import_map_target(
        p_job, 'historical_actors',
        CASE WHEN jsonb_typeof(r.payload->'sender_id') = 'null' THEN NULL ELSE r.payload->>'sender_id' END
      );
    ELSIF r.payload->>'sender_kind' = 'ai' THEN
      v_sender := NULL;
    ELSE
      RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.messages (
      id, workspace_id, site_id, conversation_id, seq, public_seq, sender_kind, sender_id,
      visibility, body, client_message_id, created_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.conversation_id,
      (r.payload->>'seq')::bigint,
      CASE WHEN jsonb_typeof(r.payload->'public_seq') = 'null' THEN NULL ELSE (r.payload->>'public_seq')::bigint END,
      r.payload->>'sender_kind',
      v_sender,
      r.payload->>'visibility',
      r.payload->>'body',
      r.target_id,
      public.portability_import_timestamp(r.payload->>'created_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'conversation_events'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.conversation_events (
      id, workspace_id, site_id, conversation_id, seq, public_seq, type, payload, created_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.conversation_id,
      (r.payload->>'seq')::bigint,
      CASE WHEN jsonb_typeof(r.payload->'public_seq') = 'null' THEN NULL ELSE (r.payload->>'public_seq')::bigint END,
      r.payload->>'type',
      public.portability_import_remap_event(p_job, r.payload->'payload'),
      public.portability_import_timestamp(r.payload->>'created_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'conversation_tags'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.conversation_tags (workspace_id, conversation_id, tag_id)
    VALUES (
      v_ws,
      public.portability_import_map_target(p_job, 'conversations', r.payload->>'conversation_id'),
      public.portability_import_map_target(p_job, 'tags', r.payload->>'tag_id')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'invitation_intents'
    ORDER BY ordinal
  LOOP
    IF EXISTS (
      SELECT 1
      FROM public.memberships AS m
      JOIN public."user" AS u ON u.id = m.user_id
      WHERE m.workspace_id = v_ws
        AND m.state = 'active'
        AND lower(u.email) = lower(r.payload->>'email')
    ) THEN
      CONTINUE;
    END IF;
    INSERT INTO public.invitations (
      id, workspace_id, email, role, token_hash, expires_at, invited_by, created_at, portable_display_name
    ) VALUES (
      r.target_id,
      v_ws,
      r.payload->>'email',
      CASE WHEN r.payload->>'role' = 'owner' THEN 'admin' ELSE r.payload->>'role' END,
      pg_catalog.encode(public.gen_random_bytes(32), 'hex'),
      pg_catalog.clock_timestamp() + interval '7 days',
      v_requester,
      public.portability_import_timestamp(r.payload->>'created_at'),
      r.payload->>'display_name'
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'audit_events'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.audit_events (
      id, workspace_id, actor_ref, action, resource_id, safe_metadata, created_at
    ) VALUES (
      r.target_id,
      v_ws,
      jsonb_build_object('membership_id', public.portability_import_map_target(p_job,'historical_actors',r.payload->'actor'->>'id')),
      r.payload->>'action',
      CASE
        WHEN jsonb_typeof(r.payload->'resource_id') = 'null' OR r.payload->>'resource_id' IS NULL THEN NULL
        ELSE (SELECT im.target_id FROM public.portability_idmaps im
          WHERE im.job_id=p_job AND im.workspace_id=v_ws
            AND im.source_id=r.payload->>'resource_id'
            AND im.entity=CASE r.payload->>'action'
              WHEN 'site.created' THEN 'sites' WHEN 'site.updated' THEN 'sites'
              WHEN 'site.engagement_updated' THEN 'sites' WHEN 'schedule.updated' THEN 'sites'
              WHEN 'knowledge.staged' THEN 'knowledge_sources' WHEN 'knowledge.published' THEN 'knowledge_sources'
              WHEN 'knowledge.unpublished' THEN 'knowledge_sources' WHEN 'knowledge.removed' THEN 'knowledge_sources'
              WHEN 'knowledge.saved' THEN 'knowledge_sources'
              WHEN 'invitation.created' THEN 'invitation_intents'
              WHEN 'membership.changed' THEN 'historical_actors' WHEN 'membership.removed' THEN 'historical_actors'
              ELSE NULL END)
      END,
      '{}'::jsonb,
      public.portability_import_timestamp(r.payload->>'created_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'service_cycles'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.service_cycles (
      id, workspace_id, site_id, conversation_id, cycle_no, opened_at, schedule_version,
      schedule_snapshot, due_at, escalation_due_at, scheduling_reason, state, answered_at,
      closed_at, business_seconds, breached_at, escalated_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.conversation_id,
      (r.payload->>'cycle_no')::integer,
      public.portability_import_timestamp(r.payload->>'opened_at'),
      CASE WHEN jsonb_typeof(r.payload->'schedule_version') = 'null' THEN NULL ELSE (r.payload->>'schedule_version')::integer END,
      r.payload->'schedule_snapshot',
      public.portability_import_timestamp(CASE WHEN jsonb_typeof(r.payload->'due_at') = 'null' THEN NULL ELSE r.payload->>'due_at' END),
      public.portability_import_timestamp(CASE WHEN jsonb_typeof(r.payload->'escalation_due_at') = 'null' THEN NULL ELSE r.payload->>'escalation_due_at' END),
      CASE WHEN jsonb_typeof(r.payload->'scheduling_reason') = 'null' THEN NULL ELSE r.payload->>'scheduling_reason' END,
      r.payload->>'state',
      public.portability_import_timestamp(CASE WHEN jsonb_typeof(r.payload->'answered_at') = 'null' THEN NULL ELSE r.payload->>'answered_at' END),
      public.portability_import_timestamp(CASE WHEN jsonb_typeof(r.payload->'closed_at') = 'null' THEN NULL ELSE r.payload->>'closed_at' END),
      CASE WHEN jsonb_typeof(r.payload->'business_seconds') = 'null' THEN NULL ELSE (r.payload->>'business_seconds')::double precision END,
      public.portability_import_timestamp(CASE WHEN jsonb_typeof(r.payload->'breached_at') = 'null' THEN NULL ELSE r.payload->>'breached_at' END),
      public.portability_import_timestamp(CASE WHEN jsonb_typeof(r.payload->'escalated_at') = 'null' THEN NULL ELSE r.payload->>'escalated_at' END)
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'csat_ratings'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.csat_ratings (
      workspace_id, site_id, conversation_id, resolution_no, rating, created_at
    ) VALUES (
      v_ws,
      r.site_id,
      r.conversation_id,
      (r.payload->>'resolution_no')::integer,
      r.payload->>'rating',
      public.portability_import_timestamp(r.payload->>'created_at')
    );
  END LOOP;

  FOR r IN
    SELECT * FROM public.portability_rows
    WHERE job_id = p_job AND workspace_id = v_ws AND entity = 'ai_confirmed_resolutions'
    ORDER BY ordinal
  LOOP
    INSERT INTO public.ai_confirmed_resolutions (
      workspace_id, site_id, conversation_id, resolution_no, trigger_seq, confirmed_at
    ) VALUES (
      v_ws,
      r.site_id,
      r.conversation_id,
      (r.payload->>'resolution_no')::integer,
      (r.payload->>'trigger_seq')::bigint,
      public.portability_import_timestamp(r.payload->>'confirmed_at')
    );
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM public.portability_rows
    WHERE job_id = p_job
      AND workspace_id = v_ws
      AND entity NOT IN (
        'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
        'messages', 'conversation_events', 'attachments', 'historical_actors',
        'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
        'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
        'business_schedules', 'service_cycles', 'csat_ratings',
        'ai_confirmed_resolutions', 'audit_events'
      )
  ) THEN
    RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
  END IF;

  FOR r IN
    SELECT *
    FROM public.portability_rows
    WHERE job_id = p_job
      AND workspace_id = v_ws
      AND entity = 'attachments'
    ORDER BY ordinal
  LOOP
    IF r.import_object_id IS NULL
       OR r.payload->>'message_id' IS NULL
       OR r.payload->>'sha256' !~ '^[0-9a-f]{64}$'
       OR r.payload->>'byte_size' !~ '^(0|[1-9][0-9]{0,7})$' THEN
      RAISE EXCEPTION 'attachment object is not bound' USING ERRCODE = '42501';
    END IF;

    SELECT o.*
      INTO v_object
    FROM public.portability_objects AS o
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
      AND o.object_id = r.import_object_id
      AND o.kind = 'attachment'
      AND o.state = 'ready'
      AND o.sha256 = r.payload->>'sha256'
      AND o.bytes = (r.payload->>'byte_size')::bigint
      AND o.object_key = v_ws::text || '/portability/' || p_job::text || '/' || o.object_id::text
    FOR UPDATE;

    IF NOT FOUND
       OR EXISTS (
         SELECT 1
         FROM public.portability_writers AS w
         WHERE w.job_id = v_object.job_id
           AND w.object_key = v_object.object_key
           AND w.state IN ('writing', 'unknown')
       )
       OR NOT EXISTS (
         SELECT 1
         FROM public.portability_writers AS w
         WHERE w.job_id = v_object.job_id
           AND w.object_key = v_object.object_key
           AND w.workspace_id = v_ws
           AND w.state = 'settled'
       ) THEN
      RAISE EXCEPTION 'attachment object is not bound' USING ERRCODE = '42501';
    END IF;

    v_message := public.portability_import_map_target(p_job, 'messages', r.payload->>'message_id');
    v_total := v_total + v_object.bytes;

    INSERT INTO public.attachments (
      id, workspace_id, site_id, visitor_id, uploader_scope, uploader_session_id,
      conversation_id, message_id, ordinal, state, declared_mime, mime, filename,
      quarantine_key, ready_key, byte_size, width, height, sha256, created_at, updated_at, expires_at
    ) VALUES (
      r.target_id,
      v_ws,
      r.site_id,
      r.visitor_id,
      'visitor',
      NULL,
      r.conversation_id,
      v_message,
      (r.payload->>'ordinal')::integer,
      'ready',
      r.payload->>'mime',
      r.payload->>'mime',
      CASE WHEN jsonb_typeof(r.payload->'filename') = 'null' THEN NULL ELSE r.payload->>'filename' END,
      v_object.object_key,
      v_object.object_key,
      v_object.bytes::integer,
      CASE WHEN jsonb_typeof(r.payload->'width') = 'null' THEN NULL ELSE (r.payload->>'width')::integer END,
      CASE WHEN jsonb_typeof(r.payload->'height') = 'null' THEN NULL ELSE (r.payload->>'height')::integer END,
      v_object.sha256,
      public.portability_import_timestamp(r.payload->>'created_at'),
      public.portability_import_timestamp(r.payload->>'updated_at'),
      timestamptz '9999-01-01 00:00:00+00'
    );

    INSERT INTO public.attachment_objects (workspace_id, attachment_id, object_key, created_at)
    VALUES (
      v_ws,
      r.target_id,
      v_object.object_key,
      public.portability_import_timestamp(r.payload->>'created_at')
    );

    INSERT INTO public.storage_reservations (
      workspace_id, attachment_id, amount, state, expires_at
    ) VALUES (
      v_ws,
      r.target_id,
      v_object.bytes,
      'settled',
      pg_catalog.clock_timestamp() + interval '24 hours'
    );

    DELETE FROM public.portability_writers AS w
    WHERE w.job_id = v_object.job_id
      AND w.workspace_id = v_ws
      AND w.object_key = v_object.object_key
      AND w.state = 'settled';

    DELETE FROM public.portability_objects AS o
    WHERE o.job_id = v_object.job_id
      AND o.workspace_id = v_ws
      AND o.object_id = v_object.object_id;

    UPDATE public.portability_rows
    SET import_object_id = NULL,
        applied = true
    WHERE job_id = p_job
      AND workspace_id = v_ws
      AND entity = 'attachments'
      AND ordinal = r.ordinal;
  END LOOP;

  IF v_total > 0 OR EXISTS (
    SELECT 1
    FROM public.portability_rows
    WHERE job_id = p_job
      AND workspace_id = v_ws
      AND entity = 'attachments'
  ) THEN
    UPDATE public.storage_accounts
    SET used_bytes = used_bytes + v_total
    WHERE workspace_id = v_ws;
    IF NOT FOUND THEN
      INSERT INTO public.storage_accounts (workspace_id, used_bytes, reserved_bytes)
      VALUES (v_ws, v_total, 0);
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_objects AS o
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_writers AS w
    WHERE w.job_id = p_job
      AND w.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'portability import objects remain' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs
  SET temporary_byte_cap = NULL
  WHERE id = p_job
    AND workspace_id = v_ws
    AND kind = 'import';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_materialize denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_rows
  SET applied = true
  WHERE job_id = p_job
    AND workspace_id = v_ws;
END;
$$;

CREATE FUNCTION public.portability_import_seal(
  p_job uuid,
  p_fence integer,
  p_archive_hash text
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_job public.portability_jobs%ROWTYPE;
  v_nonce uuid;
  v_bytes bigint := 0;
  v_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ];
  v_keys text[];
  v_have bigint;
  v_limit text;
  v_entity text;
  v_receipt jsonb;
  v_stage jsonb;
  v_budget text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_archive_hash IS NULL OR p_archive_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  SELECT j.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode
    INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'importing'
  FOR UPDATE;

  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget
  WHERE singleton = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability temp budget missing' USING ERRCODE = '55000';
  END IF;

  SELECT j.*
    INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.kind <> 'import'
     OR v_job.state <> 'running'
     OR v_job.fence <> p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.archive_hash IS DISTINCT FROM p_archive_hash
     OR v_job.import_authority IS NULL
     OR v_job.quota_reservation_id IS NULL
     OR v_job.validation_result IS NULL THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.memberships AS m
    WHERE m.id = v_job.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  v_stage := v_job.import_stage_receipt;
  IF v_stage IS NULL
     OR v_job.phase NOT IN ('objects', 'apply')
     OR v_stage->>'jobId' IS DISTINCT FROM p_job::text
     OR v_stage->>'archiveHash' IS DISTINCT FROM p_archive_hash
     OR v_stage->>'archiveHash' IS DISTINCT FROM v_job.archive_hash
     OR jsonb_typeof(v_stage->'counts') IS DISTINCT FROM 'object'
     OR v_stage->>'materializedBytes' !~ '^(0|[1-9][0-9]{0,18})$' THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_mapped_intents AS mapped
    WHERE mapped.job_id = p_job
      AND mapped.workspace_id = v_ws
      AND mapped.replay_completed IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  IF v_job.import_activation_receipt IS NOT NULL THEN
    v_receipt := v_job.import_activation_receipt;
    IF v_job.phase = 'apply'
       AND v_receipt->>'jobId' = p_job::text
       AND v_receipt->>'fence' = p_fence::text
       AND v_receipt->>'archiveHash' = p_archive_hash
       AND v_receipt->>'reservationId' = v_job.quota_reservation_id::text
       AND v_receipt->>'nonce' IS NOT NULL THEN
      RETURN (v_receipt->>'nonce')::uuid;
    END IF;
    IF v_receipt->>'fence' = p_fence::text THEN
      RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k)
    INTO v_keys
  FROM jsonb_object_keys(v_stage->'counts') AS k;

  IF v_keys IS DISTINCT FROM (
    SELECT pg_catalog.array_agg(e ORDER BY e) FROM pg_catalog.unnest(v_entities) AS e
  ) THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  FOREACH v_entity IN ARRAY v_entities
  LOOP
    v_limit := v_stage->'counts'->>v_entity;
    IF v_limit IS NULL OR v_limit !~ '^(0|[1-9][0-9]{0,18})$' THEN
      RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
    END IF;
    SELECT pg_catalog.count(*)
      INTO v_have
    FROM public.portability_rows AS row
    WHERE row.job_id = p_job
      AND row.workspace_id = v_ws
      AND row.entity = v_entity;
    IF v_have > v_limit::bigint THEN
      RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  SELECT COALESCE(SUM(o.bytes), 0)
    INTO v_bytes
  FROM public.portability_rows AS a
  JOIN public.portability_objects AS o
    ON o.job_id = a.job_id
   AND o.workspace_id = a.workspace_id
   AND o.object_id = a.import_object_id
  WHERE a.job_id = p_job
    AND a.workspace_id = v_ws
    AND a.entity = 'attachments'
    AND o.kind = 'attachment'
    AND o.state = 'ready'
    AND o.sha256 = a.payload->>'sha256'
    AND o.bytes = (a.payload->>'byte_size')::bigint
    AND o.object_key = v_ws::text || '/portability/' || p_job::text || '/' || o.object_id::text
    AND EXISTS (
      SELECT 1
      FROM public.portability_writers AS w
      WHERE w.job_id = o.job_id
        AND w.workspace_id = v_ws
        AND w.object_key = o.object_key
        AND w.state = 'settled'
        AND w.storage_kind IN ('local', 'remote')
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.portability_writers AS w
      WHERE w.job_id = o.job_id
        AND w.object_key = o.object_key
        AND (w.state IN ('writing', 'unknown') OR w.storage_kind = 'unknown')
    );

  IF (
    SELECT pg_catalog.count(*)
    FROM public.portability_rows AS a
    WHERE a.job_id = p_job
      AND a.workspace_id = v_ws
      AND a.entity = 'attachments'
  ) IS DISTINCT FROM (
    SELECT pg_catalog.count(*)
    FROM public.portability_rows AS a
    JOIN public.portability_objects AS o
      ON o.job_id = a.job_id
     AND o.workspace_id = a.workspace_id
     AND o.object_id = a.import_object_id
    WHERE a.job_id = p_job
      AND a.workspace_id = v_ws
      AND a.entity = 'attachments'
      AND o.kind = 'attachment'
      AND o.state = 'ready'
      AND o.sha256 = a.payload->>'sha256'
      AND o.bytes = (a.payload->>'byte_size')::bigint
      AND o.object_key = v_ws::text || '/portability/' || p_job::text || '/' || o.object_id::text
      AND EXISTS (
        SELECT 1
        FROM public.portability_writers AS w
        WHERE w.job_id = o.job_id
          AND w.workspace_id = v_ws
          AND w.object_key = o.object_key
          AND w.state = 'settled'
          AND w.storage_kind IN ('local', 'remote')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.portability_writers AS w
        WHERE w.job_id = o.job_id
          AND w.object_key = o.object_key
          AND (w.state IN ('writing', 'unknown') OR w.storage_kind = 'unknown')
      )
  ) THEN
    RAISE EXCEPTION 'attachment object is not bound' USING ERRCODE = '42501';
  END IF;

  v_budget := v_stage->>'materializedBytes';
  v_limit := v_job.protocol_quota #>> '{dimensions,materializedBytes}';
  IF v_budget IS NULL OR v_bytes > v_budget::bigint
     OR v_limit IS NULL OR v_limit !~ '^(0|[1-9][0-9]{0,18})$'
     OR v_bytes > v_limit::bigint THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  v_nonce := pg_catalog.gen_random_uuid();
  v_receipt := jsonb_build_object(
    'nonce', v_nonce::text,
    'jobId', p_job::text,
    'fence', p_fence,
    'archiveHash', p_archive_hash,
    'reservationId', v_job.quota_reservation_id::text,
    'actualBytes', v_bytes::text
  );

  UPDATE public.portability_jobs
  SET phase = 'apply',
      import_activation_receipt = v_receipt
  WHERE id = p_job
    AND workspace_id = v_ws
    AND fence = p_fence
    AND (
      import_activation_receipt IS NULL
      OR (import_activation_receipt->>'fence') IS DISTINCT FROM p_fence::text
    );

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_seal denied' USING ERRCODE = '42501';
  END IF;

  RETURN v_nonce;
END;
$$;

CREATE FUNCTION public.portability_import_activate(
  p_job uuid,
  p_fence integer,
  p_nonce uuid,
  p_membership uuid,
  p_user text
) RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_job public.portability_jobs%ROWTYPE;
  v_bytes bigint;
  v_receipt jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0 OR p_nonce IS NULL
     OR p_membership IS NULL OR p_user IS NULL THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  SELECT j.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode
    INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'importing'
  FOR UPDATE;

  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget
  WHERE singleton = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability temp budget missing' USING ERRCODE = '55000';
  END IF;

  SELECT j.*
    INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
  FOR UPDATE;

  v_receipt := v_job.import_activation_receipt;

  IF NOT FOUND
     OR v_job.kind <> 'import'
     OR v_job.state <> 'running'
     OR v_job.phase <> 'apply'
     OR v_job.fence <> p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.import_authority IS NULL
     OR v_job.archive_hash IS NULL
     OR v_job.quota_reservation_id IS NULL
     OR v_receipt IS NULL THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.memberships AS m
    WHERE m.id = p_membership
      AND m.id = v_job.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.user_id::text = p_user
      AND m.state = 'active'
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  IF NOT public.portability_import_target_empty(v_ws) THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  IF v_receipt->>'nonce' IS DISTINCT FROM p_nonce::text
     OR v_receipt->>'jobId' IS DISTINCT FROM p_job::text
     OR v_receipt->>'fence' IS DISTINCT FROM p_fence::text
     OR v_receipt->>'archiveHash' IS DISTINCT FROM v_job.archive_hash
     OR v_receipt->>'reservationId' IS DISTINCT FROM v_job.quota_reservation_id::text
     OR v_receipt->>'actualBytes' IS NULL
     OR v_receipt->>'actualBytes' !~ '^(0|[1-9][0-9]{0,18})$'
     OR v_job.protocol_quota IS NULL
     OR v_job.protocol_quota->>'reservationId' IS DISTINCT FROM v_job.quota_reservation_id::text
     OR v_job.protocol_quota->>'kind' IS DISTINCT FROM 'import'
     OR COALESCE(v_job.protocol_quota->>'boundArchiveHash', v_job.protocol_quota->>'initialArchiveHash')
        IS DISTINCT FROM v_job.archive_hash THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  v_bytes := (v_receipt->>'actualBytes')::bigint;
  IF v_bytes IS DISTINCT FROM (
    SELECT COALESCE(SUM((a.payload->>'byte_size')::bigint), 0)
    FROM public.portability_rows AS a
    WHERE a.job_id = p_job
      AND a.workspace_id = v_ws
      AND a.entity = 'attachments'
  ) THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  PERFORM public.portability_import_materialize(p_job, p_fence);

  UPDATE public.portability_jobs
  SET state = 'completed',
      phase = 'done',
      finished_at = pg_catalog.clock_timestamp()
  WHERE id = p_job
    AND workspace_id = v_ws
    AND fence = p_fence
    AND import_activation_receipt = v_receipt;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.workspaces
  SET lifecycle = 'active'
  WHERE id = v_ws
    AND lifecycle = 'importing';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_activate denied' USING ERRCODE = '42501';
  END IF;

  RETURN v_bytes;
END;
$$;

CREATE FUNCTION public.portability_import_quota_committed(
  p_job uuid,
  p_reservation uuid,
  p_bytes bigint
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'portability quota verifier denied' USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL OR p_reservation IS NULL OR p_bytes IS NULL OR p_bytes < 0 THEN
    RETURN false;
  END IF;

  SELECT q.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS q
  WHERE q.id = p_job
    AND q.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT w.mode
    INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws;

  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RETURN false;
  END IF;

  SELECT q.*
    INTO j
  FROM public.portability_jobs AS q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws;

  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.quota_reservation_id IS DISTINCT FROM p_reservation
     OR j.archive_hash IS NULL
     OR j.import_activation_receipt IS NULL
     OR j.protocol_quota IS NULL
     OR jsonb_typeof(j.protocol_quota) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  IF j.protocol_quota->>'state' IS DISTINCT FROM 'committed'
     OR j.protocol_quota->>'kind' IS DISTINCT FROM 'import'
     OR j.protocol_quota->>'boundArchiveHash' IS DISTINCT FROM j.archive_hash
     OR j.protocol_quota->>'boundArchiveHash' IS DISTINCT FROM j.import_activation_receipt->>'archiveHash'
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM p_reservation::text
     OR j.protocol_quota->>'actualBytes' IS DISTINCT FROM p_bytes::text
     OR j.import_activation_receipt->>'reservationId' IS DISTINCT FROM p_reservation::text
     OR j.import_activation_receipt->>'actualBytes' IS DISTINCT FROM p_bytes::text
     OR j.import_activation_receipt->>'jobId' IS DISTINCT FROM p_job::text
     OR j.import_activation_receipt->>'fence' IS DISTINCT FROM j.fence::text
     OR j.import_activation_receipt->>'archiveHash' IS DISTINCT FROM j.archive_hash THEN
    RETURN false;
  END IF;

  RETURN true;
END;
$$;

CREATE FUNCTION public.portability_import_completion_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  j public.portability_jobs%ROWTYPE;
  v_bytes bigint;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'portability completion guard denied' USING ERRCODE = '42501';
  END IF;

  IF NEW.kind IS DISTINCT FROM 'import' THEN
    RETURN NULL;
  END IF;

  IF OLD.state IS NOT DISTINCT FROM 'completed' OR NEW.state IS DISTINCT FROM 'completed' THEN
    RETURN NULL;
  END IF;

  SELECT q.*
    INTO j
  FROM public.portability_jobs AS q
  WHERE q.id = NEW.id
    AND q.workspace_id = NEW.workspace_id;

  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'completed'
     OR j.import_activation_receipt IS NULL
     OR j.quota_reservation_id IS NULL
     OR j.fence IS DISTINCT FROM (j.import_activation_receipt->>'fence')::integer
     OR j.import_activation_receipt->>'actualBytes' !~ '^(0|[1-9][0-9]{0,18})$' THEN
    RAISE EXCEPTION 'import quota is not committed' USING ERRCODE = '42501';
  END IF;

  v_bytes := (j.import_activation_receipt->>'actualBytes')::bigint;

  IF NOT public.portability_import_quota_committed(j.id, j.quota_reservation_id, v_bytes) THEN
    RAISE EXCEPTION 'import quota is not committed' USING ERRCODE = '42501';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER portability_import_completion_guard
  AFTER UPDATE ON public.portability_jobs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_import_completion_guard();

ALTER FUNCTION public.portability_import_map_target(uuid, text, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_remap_event(uuid, jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_materialize(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_seal(uuid, integer, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_activate(uuid, integer, uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_quota_committed(uuid, uuid, bigint) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_completion_guard() OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_import_map_target(uuid, text, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_remap_event(uuid, jsonb)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_materialize(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_seal(uuid, integer, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_activate(uuid, integer, uuid, uuid, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_quota_committed(uuid, uuid, bigint)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_completion_guard()
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_import_seal(uuid, integer, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_activate(uuid, integer, uuid, uuid, text) TO osc_tenant;

GRANT SELECT, UPDATE ON public.workspaces TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.sites TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.site_origins TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.site_engagement TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.visitors TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.contacts TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.conversations TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.messages TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.conversation_events TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.attachments TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.attachment_objects TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.storage_accounts TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.storage_reservations TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.portable_actors TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.invitations TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.tags TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.conversation_tags TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.canned_replies TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.knowledge_sources TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.knowledge_source_versions TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.knowledge_chunks TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.business_schedules TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.service_cycles TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.csat_ratings TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.ai_confirmed_resolutions TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.audit_events TO osc_privacy;
GRANT SELECT, UPDATE ON public.portability_jobs TO osc_privacy;
GRANT SELECT, UPDATE ON public.portability_rows TO osc_privacy;
GRANT SELECT ON public.portability_idmaps TO osc_privacy;
GRANT SELECT ON public.memberships TO osc_privacy;

CREATE POLICY portability_activation_workspaces_update
  ON public.workspaces
  FOR UPDATE
  TO osc_privacy
  USING (id = public.tenant_id() AND lifecycle = 'importing')
  WITH CHECK (id = public.tenant_id() AND lifecycle IN ('importing', 'active'));

CREATE POLICY portability_activation_workspaces_select
  ON public.workspaces
  FOR SELECT
  TO osc_privacy
  USING (id = public.tenant_id() AND lifecycle IN ('importing', 'active'));

CREATE POLICY portability_activation_sites_write
  ON public.sites
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = sites.workspace_id AND w.lifecycle = 'importing'
    )
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = sites.workspace_id AND w.lifecycle = 'importing'
    )
  );

CREATE POLICY portability_activation_site_origins_write
  ON public.site_origins
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = site_origins.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = site_origins.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_site_engagement_write
  ON public.site_engagement
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = site_engagement.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = site_engagement.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_visitors_write
  ON public.visitors
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = visitors.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = visitors.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_contacts_write
  ON public.contacts
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = contacts.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = contacts.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_conversations_write
  ON public.conversations
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = conversations.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = conversations.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_messages_write
  ON public.messages
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = messages.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = messages.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_events_write
  ON public.conversation_events
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = conversation_events.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = conversation_events.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_attachments_write
  ON public.attachments
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = attachments.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = attachments.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_attachment_objects_write
  ON public.attachment_objects
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = attachment_objects.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = attachment_objects.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_storage_accounts_write
  ON public.storage_accounts
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = storage_accounts.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = storage_accounts.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_storage_reservations_write
  ON public.storage_reservations
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = storage_reservations.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = storage_reservations.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_actors_write
  ON public.portable_actors
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = portable_actors.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = portable_actors.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_invitations_write
  ON public.invitations
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = invitations.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = invitations.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_tags_write
  ON public.tags
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = tags.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = tags.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_conversation_tags_write
  ON public.conversation_tags
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = conversation_tags.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = conversation_tags.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_canned_write
  ON public.canned_replies
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = canned_replies.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = canned_replies.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_knowledge_sources_write
  ON public.knowledge_sources
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = knowledge_sources.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = knowledge_sources.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_knowledge_versions_write
  ON public.knowledge_source_versions
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = knowledge_source_versions.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = knowledge_source_versions.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_knowledge_chunks_write
  ON public.knowledge_chunks
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = knowledge_chunks.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = knowledge_chunks.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_schedules_write
  ON public.business_schedules
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = business_schedules.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = business_schedules.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_cycles_write
  ON public.service_cycles
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = service_cycles.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = service_cycles.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_csat_write
  ON public.csat_ratings
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = csat_ratings.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = csat_ratings.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_ai_write
  ON public.ai_confirmed_resolutions
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = ai_confirmed_resolutions.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = ai_confirmed_resolutions.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_audit_write
  ON public.audit_events
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = audit_events.workspace_id AND w.lifecycle = 'importing')
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (SELECT 1 FROM public.workspaces AS w WHERE w.id = audit_events.workspace_id AND w.lifecycle = 'importing')
  );

CREATE POLICY portability_activation_jobs_update
  ON public.portability_jobs
  FOR UPDATE
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_jobs.workspace_id
        AND w.lifecycle IN ('importing', 'active')
    )
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_jobs.workspace_id
        AND w.lifecycle IN ('importing', 'active')
    )
  );

CREATE POLICY portability_activation_jobs_select
  ON public.portability_jobs
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY portability_activation_rows_update
  ON public.portability_rows
  FOR UPDATE
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_rows.workspace_id AND w.lifecycle = 'importing'
    )
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_rows.workspace_id AND w.lifecycle = 'importing'
    )
  );

CREATE POLICY portability_activation_rows_select
  ON public.portability_rows
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY portability_activation_idmaps_select
  ON public.portability_idmaps
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY portability_activation_memberships_select
  ON public.memberships
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

COMMENT ON COLUMN public.portability_jobs.import_activation_receipt IS
  'Server-only seal nonce and byte binding. Not a customer capability.';


-- Section: attachment-binding.sql
-- Job-only attachment bind. Storage put and writer terminal already happened.
-- This function checks the ledger. It does not read or write the object bytes.

CREATE UNIQUE INDEX portability_rows_import_object_uidx
  ON public.portability_rows (job_id, import_object_id)
  WHERE import_object_id IS NOT NULL;

CREATE FUNCTION public.portability_import_bind_attachment(
  p_job uuid,
  p_fence integer,
  p_source_attachment_id text,
  p_object_id uuid,
  p_sha256 text,
  p_bytes bigint
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_job public.portability_jobs%ROWTYPE;
  v_row public.portability_rows%ROWTYPE;
  v_object public.portability_objects%ROWTYPE;
  v_key text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_source_attachment_id IS NULL
     OR pg_catalog.char_length(p_source_attachment_id) < 1
     OR pg_catalog.char_length(p_source_attachment_id) > 512
     OR p_object_id IS NULL
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_bytes IS NULL OR p_bytes < 0 OR p_bytes > 5242880 THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  SELECT j.workspace_id
    INTO v_ws
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode
    INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'importing'
  FOR UPDATE;

  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_temp_budget
  WHERE singleton = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability temp budget missing' USING ERRCODE = '55000';
  END IF;

  SELECT j.*
    INTO v_job
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.kind <> 'import'
     OR v_job.state <> 'running'
     OR v_job.phase NOT IN ('staging', 'objects')
     OR v_job.fence <> p_fence
     OR v_job.lease_until IS NULL
     OR v_job.lease_until <= pg_catalog.clock_timestamp()
     OR v_job.source_workspace_id IS NULL
     OR v_job.archive_hash IS NULL
     OR v_job.quota_reservation_id IS NULL
     OR v_job.protocol_quota IS NULL
     OR v_job.protocol_quota->>'state' IS DISTINCT FROM 'reserved'
     OR v_job.protocol_quota->>'kind' IS DISTINCT FROM 'import'
     OR v_job.protocol_quota->>'reservationId' IS DISTINCT FROM v_job.quota_reservation_id::text
     OR v_job.protocol_quota->>'boundArchiveHash' IS DISTINCT FROM v_job.archive_hash THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.memberships AS m
    WHERE m.id = v_job.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  SELECT r.*
    INTO v_row
  FROM public.portability_rows AS r
  WHERE r.job_id = p_job
    AND r.workspace_id = v_ws
    AND r.entity = 'attachments'
    AND r.source_scope = v_job.source_workspace_id
    AND r.source_id = p_source_attachment_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_row.payload->>'sha256' IS DISTINCT FROM p_sha256
     OR v_row.payload->>'byte_size' IS DISTINCT FROM p_bytes::text THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  v_key := v_ws::text || '/portability/' || p_job::text || '/' || p_object_id::text;

  SELECT o.*
    INTO v_object
  FROM public.portability_objects AS o
  WHERE o.job_id = p_job
    AND o.workspace_id = v_ws
    AND o.object_id = p_object_id
    AND o.kind = 'attachment'
    AND o.state IN ('registered', 'ready')
    AND o.object_key = v_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.portability_writers AS w
    WHERE w.job_id = p_job
      AND w.workspace_id = v_ws
      AND w.object_key = v_key
      AND w.object_kind = 'attachment'
      AND w.state = 'settled'
      AND w.storage_kind IN ('local', 'remote')
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_writers AS w
    WHERE w.job_id = p_job
      AND w.object_key = v_key
      AND (w.state IN ('writing', 'unknown') OR w.storage_kind = 'unknown')
  ) THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_rows AS other
    WHERE other.job_id = p_job
      AND other.workspace_id = v_ws
      AND other.import_object_id = p_object_id
      AND other.ordinal IS DISTINCT FROM v_row.ordinal
  ) THEN
    RAISE EXCEPTION 'attachment object is already bound' USING ERRCODE = '23505';
  END IF;

  IF v_row.import_object_id IS NOT NULL AND v_row.import_object_id IS DISTINCT FROM p_object_id THEN
    RAISE EXCEPTION 'attachment binding changed' USING ERRCODE = '23505';
  END IF;

  IF v_object.state = 'ready'
     AND (v_object.sha256 IS DISTINCT FROM p_sha256 OR v_object.bytes IS DISTINCT FROM p_bytes) THEN
    RAISE EXCEPTION 'attachment binding changed' USING ERRCODE = '23505';
  END IF;

  IF v_row.import_object_id = p_object_id
     AND v_object.state = 'ready'
     AND v_object.sha256 = p_sha256
     AND v_object.bytes = p_bytes THEN
    RETURN;
  END IF;

  UPDATE public.portability_objects
  SET state = 'ready',
      sha256 = p_sha256,
      bytes = p_bytes
  WHERE job_id = p_job
    AND workspace_id = v_ws
    AND object_id = p_object_id
    AND object_key = v_key
    AND kind = 'attachment'
    AND state IN ('registered', 'ready');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_bind_attachment denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_rows
  SET import_object_id = p_object_id
  WHERE job_id = p_job
    AND workspace_id = v_ws
    AND entity = 'attachments'
    AND source_scope = v_job.source_workspace_id
    AND source_id = p_source_attachment_id
    AND (import_object_id IS NULL OR import_object_id = p_object_id);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'attachment binding changed' USING ERRCODE = '23505';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_import_bind_attachment(uuid, integer, text, uuid, text, bigint) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_import_bind_attachment(uuid, integer, text, uuid, text, bigint)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_import_bind_attachment(uuid, integer, text, uuid, text, bigint) TO osc_job;

GRANT SELECT, UPDATE, DELETE ON public.portability_objects TO osc_privacy;
GRANT SELECT, DELETE ON public.portability_writers TO osc_privacy;

CREATE POLICY portability_activation_objects_write
  ON public.portability_objects
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_objects.workspace_id
        AND w.lifecycle = 'importing'
    )
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_objects.workspace_id
        AND w.lifecycle = 'importing'
    )
  );

CREATE POLICY portability_activation_writers_delete
  ON public.portability_writers
  FOR ALL
  TO osc_privacy
  USING (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_writers.workspace_id
        AND w.lifecycle = 'importing'
    )
  )
  WITH CHECK (
    workspace_id = public.tenant_id()
    AND EXISTS (
      SELECT 1 FROM public.workspaces AS w
      WHERE w.id = portability_writers.workspace_id
        AND w.lifecycle = 'importing'
    )
  );


-- Section: export-readers.sql
-- Additive v45 projections. Released v44 is byte-identical.
ALTER TABLE public.invitations ADD COLUMN portable_display_name text
 CHECK(portable_display_name IS NULL OR char_length(portable_display_name) BETWEEN 1 AND 120);
CREATE FUNCTION public.portability_export_timestamp(p_value timestamptz) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE y integer;
BEGIN
 IF current_user IS DISTINCT FROM 'osc_privacy' THEN RAISE EXCEPTION 'private codec' USING ERRCODE='42501'; END IF;
 y:=extract(year from p_value AT TIME ZONE 'UTC')::integer;
 IF y<0 THEN y:=y+1; END IF;
 IF y<0 OR y>9999 THEN RAISE EXCEPTION 'invalid portable timestamp' USING ERRCODE='22023'; END IF;
 RETURN lpad(y::text,4,'0') || to_char(p_value AT TIME ZONE 'UTC','-MM-DD"T"HH24:MI:SS.US"Z"');
END; $$;
ALTER FUNCTION public.portability_export_timestamp(timestamptz) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_export_timestamp(timestamptz) FROM PUBLIC,osc_tenant,osc_job,osc_auth,osc_realtime;


CREATE OR REPLACE FUNCTION public.portability_export_core_page(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_cursor uuid,
  p_statement_timeout_ms integer
)
RETURNS TABLE (
  source_id uuid,
  source_scope uuid,
  created_at text,
  sequence text,
  payload jsonb,
  engagement jsonb,
  ready_key text,
  file_bytes bigint,
  has_more boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_missing integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export reader is job-only' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'repeatable read' THEN
    RAISE EXCEPTION 'export snapshot requires one repeatable read transaction' USING ERRCODE = '25001';
  END IF;
  -- The lease is 15s and this function locks the job row FOR SHARE, which blocks
  -- portability_heartbeat. The caller must SET LOCAL statement_timeout before this
  -- call and must commit with headroom inside that lease. set_config inside this
  -- body does not bound the statement that is already running, so it is not used.
  IF p_statement_timeout_ms IS NULL
     OR p_statement_timeout_ms < 1
     OR p_statement_timeout_ms > 10000
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_entity IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  IF p_entity IN (
    'conversation_events', 'historical_actors', 'invitation_intents', 'tags',
    'conversation_tags', 'canned_replies', 'knowledge_sources',
    'knowledge_source_versions', 'knowledge_chunks', 'business_schedules',
    'service_cycles', 'csat_ratings', 'ai_confirmed_resolutions', 'audit_events'
  ) THEN
    RAISE EXCEPTION 'export entity is not in this core reader' USING ERRCODE = '0A000';
  END IF;
  IF p_entity NOT IN (
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts',
    'conversations', 'messages', 'attachments'
  ) THEN
    RAISE EXCEPTION 'invalid export entity' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_job
  FROM public.portability_jobs j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
    AND j.fence = p_fence
    AND j.kind = 'export'
    AND j.state = 'running'
    AND j.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = v_job.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  IF (SELECT count(DISTINCT site_id) FROM unnest(v_job.site_ids) AS site_id) <> cardinality(v_job.site_ids) THEN
    RAISE EXCEPTION 'duplicate export site id' USING ERRCODE = '22023';
  END IF;
  IF p_entity <> 'workspace' AND cardinality(v_job.site_ids) < 1 THEN
    RAISE EXCEPTION 'export site scope is empty' USING ERRCODE = '22023';
  END IF;
  IF cardinality(v_job.site_ids) > 0 THEN
    SELECT count(*)::integer INTO v_missing
    FROM unnest(v_job.site_ids) AS requested(id)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.sites s
      WHERE s.id = requested.id
        AND s.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
    );
    IF v_missing <> 0 THEN
      RAISE EXCEPTION 'export site is missing or deleting' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_entity = 'workspace' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT w.id
      FROM public.workspaces w
      WHERE w.id = v_ws
        AND w.lifecycle = 'active'
        AND (p_cursor IS NULL OR w.id > p_cursor)
      ORDER BY w.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n
      FROM eligible e
    )
    SELECT
      w.id,
      w.id,
      public.portability_export_timestamp(w.created_at),
      '0'::text,
      jsonb_build_object(
        'id', w.id,
        'name', w.name,
        'retention_days', w.retention_days,
        'pending_retention_days', w.pending_retention_days,
        'retention_delete_after', public.portability_export_timestamp(w.retention_delete_after),
        'created_at', public.portability_export_timestamp(w.created_at),
        'updated_at', public.portability_export_timestamp(w.updated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.workspaces w ON w.id = n.id
    WHERE n.n <= 200
    ORDER BY w.id;
    RETURN;
  END IF;

  IF p_entity = 'sites' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT s.id
      FROM public.sites s
      WHERE s.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND (p_cursor IS NULL OR s.id > p_cursor)
      ORDER BY s.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      s.id,
      s.id,
      public.portability_export_timestamp(s.created_at),
      '0'::text,
      jsonb_build_object(
        'id', s.id,
        'workspace_id', s.workspace_id,
        'name', s.name,
        'default_locale', s.default_locale,
        'timezone', s.timezone,
        'settings', s.settings,
        'created_at', public.portability_export_timestamp(s.created_at),
        'updated_at', public.portability_export_timestamp(s.updated_at)
      ),
      e.settings,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.sites s ON s.id = n.id AND s.workspace_id = v_ws
    LEFT JOIN public.site_engagement e ON e.site_id = s.id AND e.workspace_id = s.workspace_id
    WHERE n.n <= 200
    ORDER BY s.id;
    RETURN;
  END IF;

  IF p_entity = 'site_origins' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT o.id
      FROM public.site_origins o
      JOIN public.sites s ON s.id = o.site_id AND s.workspace_id = o.workspace_id
      WHERE o.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND (p_cursor IS NULL OR o.id > p_cursor)
      ORDER BY o.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      o.id,
      o.site_id,
      public.portability_export_timestamp(o.created_at),
      '0'::text,
      jsonb_build_object(
        'id', o.id,
        'workspace_id', o.workspace_id,
        'site_id', o.site_id,
        'origin', o.origin,
        'created_at', public.portability_export_timestamp(o.created_at),
        'updated_at', public.portability_export_timestamp(o.updated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.site_origins o ON o.id = n.id AND o.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY o.id;
    RETURN;
  END IF;

  IF p_entity = 'visitors' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT v.id
      FROM public.visitors v
      JOIN public.sites s ON s.id = v.site_id AND s.workspace_id = v.workspace_id
      WHERE v.workspace_id = v_ws
        AND v.deleted_at IS NULL
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND (p_cursor IS NULL OR v.id > p_cursor)
      ORDER BY v.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      v.id,
      v.site_id,
      public.portability_export_timestamp(v.created_at),
      '0'::text,
      jsonb_build_object(
        'id', v.id,
        'workspace_id', v.workspace_id,
        'site_id', v.site_id,
        'external_user_id', v.external_user_id,
        'blocked_at', public.portability_export_timestamp(v.blocked_at),
        'created_at', public.portability_export_timestamp(v.created_at),
        'updated_at', public.portability_export_timestamp(v.updated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.visitors v ON v.id = n.id AND v.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY v.id;
    RETURN;
  END IF;

  IF p_entity = 'contacts' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT c.id
      FROM public.contacts c
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      JOIN public.sites s ON s.id = c.site_id AND s.workspace_id = c.workspace_id
      WHERE c.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND (p_cursor IS NULL OR c.id > p_cursor)
      ORDER BY c.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      c.id,
      c.site_id,
      public.portability_export_timestamp(c.created_at),
      '0'::text,
      jsonb_build_object(
        'id', c.id,
        'workspace_id', c.workspace_id,
        'site_id', c.site_id,
        'visitor_id', c.visitor_id,
        'display_name', c.display_name,
        'email', c.email,
        'phone', c.phone,
        'created_at', public.portability_export_timestamp(c.created_at),
        'updated_at', public.portability_export_timestamp(c.updated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.contacts c ON c.id = n.id AND c.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY c.id;
    RETURN;
  END IF;

  IF p_entity = 'conversations' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT c.id
      FROM public.conversations c
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      JOIN public.sites s ON s.id = c.site_id AND s.workspace_id = c.workspace_id
      WHERE c.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND (p_cursor IS NULL OR c.id > p_cursor)
      ORDER BY c.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      c.id,
      c.site_id,
      public.portability_export_timestamp(c.created_at),
      c.next_seq::text,
      jsonb_build_object(
        'id', c.id,
        'workspace_id', c.workspace_id,
        'site_id', c.site_id,
        'visitor_id', c.visitor_id,
        'previous_id', c.previous_id,
        'status', c.status,
        'resolution_no', c.resolution_no,
        'next_seq', c.next_seq::text,
        'last_public_seq', c.last_public_seq::text,
        'retention_floor', c.retention_floor::text,
        'public_retention_floor', c.public_retention_floor::text,
        'visibility_epoch', c.visibility_epoch,
        'assignee_id', COALESCE(c.assignee_id,c.historical_assignee_id),
        'opened_at', public.portability_export_timestamp(c.opened_at),
        'resolved_at', public.portability_export_timestamp(c.resolved_at),
        'created_at', public.portability_export_timestamp(c.created_at),
        'updated_at', public.portability_export_timestamp(c.updated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.conversations c ON c.id = n.id AND c.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY c.id;
    RETURN;
  END IF;

  IF p_entity = 'messages' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT m.id
      FROM public.messages m
      JOIN public.conversations c
        ON c.id = m.conversation_id AND c.workspace_id = m.workspace_id
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      JOIN public.sites s ON s.id = m.site_id AND s.workspace_id = m.workspace_id
      WHERE m.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND m.seq > c.retention_floor
        AND (
          m.visibility = 'private'
          OR (m.public_seq IS NOT NULL AND m.public_seq > c.public_retention_floor)
        )
        -- Range jobs hide matching rows in every state, including preparing and
        -- completed. privacy_message_visible is not used: it also requires an
        -- active site and would drop disabled sites, which this export keeps.
        AND NOT EXISTS (
          SELECT 1
          FROM public.privacy_jobs barrier
          WHERE barrier.workspace_id = m.workspace_id
            AND barrier.subject_kind = 'range'
            AND barrier.subject_id = m.conversation_id
            AND m.created_at < barrier.cutoff
            AND m.seq <= barrier.through_seq
        )
        AND (p_cursor IS NULL OR m.id > p_cursor)
      ORDER BY m.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      m.id,
      m.site_id,
      public.portability_export_timestamp(m.created_at),
      m.seq::text,
      jsonb_build_object(
        'id', m.id,
        'workspace_id', m.workspace_id,
        'site_id', m.site_id,
        'conversation_id', m.conversation_id,
        'seq', m.seq::text,
        'public_seq', m.public_seq::text,
        'sender_kind', m.sender_kind,
        'sender_id', m.sender_id,
        'visibility', m.visibility,
        'body', m.body,
        'created_at', public.portability_export_timestamp(m.created_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.messages m ON m.id = n.id AND m.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY m.id;
    RETURN;
  END IF;

  RETURN QUERY
  WITH eligible AS (
    SELECT a.id
    FROM public.attachments a
    JOIN public.messages m
      ON m.id = a.message_id AND m.workspace_id = a.workspace_id
    JOIN public.conversations c
      ON c.id = a.conversation_id AND c.workspace_id = a.workspace_id
    JOIN public.visitors v
      ON v.id = a.visitor_id AND v.workspace_id = a.workspace_id AND v.deleted_at IS NULL
    JOIN public.sites s ON s.id = a.site_id AND s.workspace_id = a.workspace_id
    WHERE a.workspace_id = v_ws
      AND a.state IN ('ready', 'attached')
      AND a.conversation_id IS NOT NULL
      AND a.message_id IS NOT NULL
      AND a.ordinal IS NOT NULL
      AND s.state IN ('active', 'disabled')
      AND s.id = ANY (v_job.site_ids)
      AND m.seq > c.retention_floor
      AND (
        m.visibility = 'private'
        OR (m.public_seq IS NOT NULL AND m.public_seq > c.public_retention_floor)
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.privacy_jobs barrier
        WHERE barrier.workspace_id = m.workspace_id
          AND barrier.subject_kind = 'range'
          AND barrier.subject_id = m.conversation_id
          AND m.created_at < barrier.cutoff
          AND m.seq <= barrier.through_seq
      )
      AND (p_cursor IS NULL OR a.id > p_cursor)
    ORDER BY a.id
    LIMIT 201
  ),
  numbered AS (
    SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
  )
  SELECT
    a.id,
    a.site_id,
    public.portability_export_timestamp(a.created_at),
    '0'::text,
    jsonb_build_object(
      'id', a.id,
      'workspace_id', a.workspace_id,
      'site_id', a.site_id,
      'visitor_id', a.visitor_id,
      'conversation_id', a.conversation_id,
      'message_id', a.message_id,
      'ordinal', a.ordinal,
      'mime', a.mime,
      'filename', a.filename,
      'byte_size', a.byte_size,
      'width', a.width,
      'height', a.height,
      'sha256', a.sha256,
      'state', a.state,
      'created_at', public.portability_export_timestamp(a.created_at),
      'updated_at', public.portability_export_timestamp(a.updated_at)
    ),
    NULL::jsonb,
    a.ready_key,
    COALESCE(a.byte_size, 0)::bigint,
    EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
  FROM numbered n
  JOIN public.attachments a ON a.id = n.id AND a.workspace_id = v_ws
  WHERE n.n <= 200
  ORDER BY a.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_export_history_page(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_cursor text,
  p_statement_timeout_ms integer
)
RETURNS TABLE (
  source_id text,
  source_scope uuid,
  created_at text,
  sequence text,
  payload jsonb,
  actor_name text,
  invitation_email text,
  invitation_role text,
  invitation_display_name text,
  has_more boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_missing integer;
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
  v_composite_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export reader is job-only' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'repeatable read' THEN
    RAISE EXCEPTION 'export snapshot requires one repeatable read transaction' USING ERRCODE = '25001';
  END IF;
  IF p_statement_timeout_ms IS NULL
     OR p_statement_timeout_ms < 1
     OR p_statement_timeout_ms > 120000
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_entity IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('statement_timeout', p_statement_timeout_ms::text, true);
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  IF p_entity NOT IN (
    'conversation_events', 'historical_actors', 'invitation_intents', 'tags',
    'conversation_tags', 'canned_replies', 'audit_events'
  ) THEN
    RAISE EXCEPTION 'invalid export entity' USING ERRCODE = '22023';
  END IF;
  IF p_cursor IS NOT NULL THEN
    IF p_entity = 'conversation_tags' THEN
      IF p_cursor !~ v_composite_re THEN
        RAISE EXCEPTION 'export cursor shape' USING ERRCODE = '22023';
      END IF;
    ELSIF p_cursor !~ v_uuid_re THEN
      RAISE EXCEPTION 'export cursor shape' USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_job
  FROM public.portability_jobs j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
    AND j.fence = p_fence
    AND j.kind = 'export'
    AND j.state = 'running'
    AND j.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = v_job.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  IF (SELECT count(DISTINCT site_id) FROM unnest(v_job.site_ids) AS site_id) <> cardinality(v_job.site_ids) THEN
    RAISE EXCEPTION 'duplicate export site id' USING ERRCODE = '22023';
  END IF;
  IF cardinality(v_job.site_ids) < 1 THEN
    RAISE EXCEPTION 'export site scope is empty' USING ERRCODE = '22023';
  END IF;
  SELECT count(*)::integer INTO v_missing
  FROM unnest(v_job.site_ids) AS requested(id)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.sites s
    WHERE s.id = requested.id
      AND s.workspace_id = v_ws
      AND s.state IN ('active', 'disabled')
  );
  IF v_missing <> 0 THEN
    RAISE EXCEPTION 'export site is missing or deleting' USING ERRCODE = '42501';
  END IF;

  IF p_entity = 'conversation_events' THEN
    IF EXISTS (
      SELECT 1
      FROM public.conversation_events e
      JOIN public.conversations c
        ON c.id = e.conversation_id AND c.workspace_id = e.workspace_id
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      JOIN public.sites s
        ON s.id = e.site_id AND s.workspace_id = e.workspace_id
      WHERE e.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND e.type IN ('message.created', 'note.created')
        AND COALESCE(e.payload #>> '{message,id}', '') !~ v_uuid_re
        AND NOT EXISTS (
          SELECT 1
          FROM public.privacy_jobs barrier
          WHERE barrier.workspace_id = e.workspace_id
            AND barrier.subject_kind = 'range'
            AND barrier.subject_id = e.conversation_id
            AND e.created_at < barrier.cutoff
            AND e.seq <= barrier.through_seq
        )
    ) THEN
      RAISE EXCEPTION 'message event has no message id' USING ERRCODE = '22023';
    END IF;

    RETURN QUERY
    WITH eligible AS (
      SELECT e.id
      FROM public.conversation_events e
      JOIN public.conversations c
        ON c.id = e.conversation_id AND c.workspace_id = e.workspace_id
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      JOIN public.sites s
        ON s.id = e.site_id AND s.workspace_id = e.workspace_id
      WHERE e.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        -- Pending range barrier, every job state, before physical purge. Same predicate
        -- as the message reader: created_at < cutoff AND seq <= through_seq. Disabled
        -- sites stay. privacy_event_visible is not used: it also requires an active site.
        AND NOT EXISTS (
          SELECT 1
          FROM public.privacy_jobs barrier
          WHERE barrier.workspace_id = e.workspace_id
            AND barrier.subject_kind = 'range'
            AND barrier.subject_id = e.conversation_id
            AND e.created_at < barrier.cutoff
            AND e.seq <= barrier.through_seq
        )
        AND (
          e.type NOT IN ('message.created', 'note.created')
          OR (
            (e.payload #>> '{message,id}') ~ v_uuid_re
            AND EXISTS (
              SELECT 1
              FROM public.messages m
              JOIN public.conversations mc
                ON mc.id = m.conversation_id AND mc.workspace_id = m.workspace_id
              WHERE m.id = (e.payload #>> '{message,id}')::uuid
                AND m.workspace_id = e.workspace_id
                AND m.conversation_id = e.conversation_id
                AND m.site_id = e.site_id
                AND m.seq > mc.retention_floor
                AND (
                  m.visibility = 'private'
                  OR (m.public_seq IS NOT NULL AND m.public_seq > mc.public_retention_floor)
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM public.privacy_jobs barrier
                  WHERE barrier.workspace_id = m.workspace_id
                    AND barrier.subject_kind = 'range'
                    AND barrier.subject_id = m.conversation_id
                    AND m.created_at < barrier.cutoff
                    AND m.seq <= barrier.through_seq
                )
            )
          )
        )
        AND (p_cursor IS NULL OR e.id > p_cursor::uuid)
      ORDER BY e.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      e.id::text,
      e.site_id,
      public.portability_export_timestamp(e.created_at),
      e.seq::text,
      jsonb_build_object(
        'id', e.id,
        'workspace_id', e.workspace_id,
        'site_id', e.site_id,
        'conversation_id', e.conversation_id,
        'seq', e.seq::text,
        'public_seq', CASE
          WHEN e.public_seq IS NULL THEN 'null'::jsonb
          ELSE to_jsonb(e.public_seq::text)
        END,
        'type', e.type,
        'schema_version', e.schema_version,
        'payload', CASE e.type
          WHEN 'message.created' THEN jsonb_build_object(
            'message', jsonb_build_object('id', (e.payload #>> '{message,id}')::uuid)
          )
          WHEN 'note.created' THEN jsonb_build_object(
            'message', jsonb_build_object('id', (e.payload #>> '{message,id}')::uuid)
          )
          WHEN 'conversation.assigned' THEN
            jsonb_build_object(
              'assigned', e.payload->'assigned',
              'assignee_membership_id', e.payload->'assignee_membership_id'
            ) || CASE
              WHEN e.payload ? 'originating_membership_id' THEN jsonb_build_object(
                'originating_membership_id', e.payload->'originating_membership_id'
              )
              ELSE '{}'::jsonb
            END
          WHEN 'conversation.handoff' THEN jsonb_build_object('reason', e.payload->'reason')
          WHEN 'conversation.status_changed' THEN jsonb_build_object(
            'status', e.payload->'status',
            'resolution_no', e.payload->'resolution_no'
          )
          WHEN 'history.truncated' THEN jsonb_build_object(
            'retention_floor', e.payload->>'retention_floor',
            'public_retention_floor', e.payload->>'public_retention_floor',
            'visibility_epoch', e.payload->'visibility_epoch'
          )
          WHEN 'sla.breached' THEN jsonb_build_object(
            'cycle_id', e.payload->'cycle_id',
            'cycle_no', e.payload->'cycle_no',
            'due_at', e.payload->'due_at'
          )
          WHEN 'sla.escalated' THEN jsonb_build_object(
            'cycle_id', e.payload->'cycle_id',
            'cycle_no', e.payload->'cycle_no',
            'due_at', e.payload->'due_at'
          )
          ELSE '{}'::jsonb
        END,
        'created_at', public.portability_export_timestamp(e.created_at)
      ),
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.conversation_events e ON e.id = n.id AND e.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY e.id;
    RETURN;
  END IF;

  IF p_entity = 'historical_actors' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT src.id
      FROM (
        SELECT m.id
        FROM public.memberships m
        JOIN public."user" u ON u.id = m.user_id
        WHERE m.workspace_id = v_ws
        UNION
        SELECT p.id
        FROM public.portable_actors p
        WHERE p.workspace_id = v_ws
          AND NOT EXISTS (
            SELECT 1
            FROM public.memberships m
            WHERE m.workspace_id = p.workspace_id
              AND m.id = p.id
          )
      ) src
      WHERE p_cursor IS NULL OR src.id > p_cursor::uuid
      ORDER BY src.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      src.id::text,
      v_ws,
      NULL::text,
      NULL::text,
      jsonb_build_object(
        'id', src.id,
        'workspace_id', v_ws
      ),
      src.display_name,
      NULL::text,
      NULL::text,
      NULL::text,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN (
      SELECT m.id, u.name AS display_name
      FROM public.memberships m
      JOIN public."user" u ON u.id = m.user_id
      WHERE m.workspace_id = v_ws
      UNION ALL
      SELECT p.id, p.display_name
      FROM public.portable_actors p
      WHERE p.workspace_id = v_ws
        AND NOT EXISTS (
          SELECT 1
          FROM public.memberships m
          WHERE m.workspace_id = p.workspace_id
            AND m.id = p.id
        )
    ) src ON src.id = n.id
    WHERE n.n <= 200
    ORDER BY src.id;
    RETURN;
  END IF;

  IF p_entity = 'invitation_intents' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT src.id
      FROM (
        SELECT m.id
        FROM public.memberships m
        JOIN public."user" u ON u.id = m.user_id
        WHERE m.workspace_id = v_ws
          AND m.state = 'active'
        UNION
        SELECT i.id
        FROM public.invitations i
        WHERE i.workspace_id = v_ws
          AND (
            i.accepted_at IS NOT NULL
            OR (
              i.accepted_at IS NULL
              AND i.expires_at > transaction_timestamp()
            )
          )
      ) src
      WHERE p_cursor IS NULL OR src.id > p_cursor::uuid
      ORDER BY src.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    ),
    src AS (
      SELECT
        m.id,
        m.created_at,
        NULL::timestamptz AS accepted_at,
        u.email,
        m.role,
        u.name AS display_name,
        'member'::text AS kind
      FROM public.memberships m
      JOIN public."user" u ON u.id = m.user_id
      WHERE m.workspace_id = v_ws
        AND m.state = 'active'
      UNION ALL
      SELECT
        i.id,
        i.created_at,
        i.accepted_at,
        i.email,
        i.role,
        i.portable_display_name,
        CASE WHEN i.accepted_at IS NULL THEN 'open' ELSE 'accepted' END
      FROM public.invitations i
      WHERE i.workspace_id = v_ws
        AND (
          i.accepted_at IS NOT NULL
          OR (i.accepted_at IS NULL AND i.expires_at > transaction_timestamp())
        )
    )
    SELECT
      src.id::text,
      v_ws,
      public.portability_export_timestamp(src.created_at),
      NULL::text,
      CASE
        WHEN src.kind = 'member' THEN jsonb_build_object(
          'id', src.id,
          'workspace_id', v_ws,
          'state', 'active',
          'created_at', public.portability_export_timestamp(src.created_at)
        )
        WHEN src.kind = 'accepted' THEN jsonb_build_object(
          'id', src.id,
          'workspace_id', v_ws,
          'accepted_at', public.portability_export_timestamp(src.accepted_at),
          'created_at', public.portability_export_timestamp(src.created_at)
        )
        ELSE jsonb_build_object(
          'id', src.id,
          'workspace_id', v_ws,
          'email', src.email,
          'portable_display_name', src.display_name,
          'role', src.role,
          'accepted_at', 'null'::jsonb,
          'created_at', public.portability_export_timestamp(src.created_at)
        )
      END,
      NULL::text,
      CASE WHEN src.kind = 'member' THEN src.email ELSE NULL::text END,
      CASE WHEN src.kind = 'member' THEN src.role ELSE NULL::text END,
      CASE WHEN src.kind = 'member' THEN src.display_name ELSE NULL::text END,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN src ON src.id = n.id
    WHERE n.n <= 200
    ORDER BY src.id;
    RETURN;
  END IF;

  IF p_entity = 'tags' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT t.id
      FROM public.tags t
      WHERE t.workspace_id = v_ws
        AND (
          -- Meaningful empty: the tag has no conversation link in this workspace.
          NOT EXISTS (
            SELECT 1
            FROM public.conversation_tags ct
            WHERE ct.workspace_id = t.workspace_id
              AND ct.tag_id = t.id
          )
          -- Or it labels at least one conversation on a selected active or disabled site
          -- whose visitor is still present. Links that exist only on other sites do not qualify.
          OR EXISTS (
            SELECT 1
            FROM public.conversation_tags ct
            JOIN public.conversations c
              ON c.id = ct.conversation_id AND c.workspace_id = ct.workspace_id
            JOIN public.visitors v
              ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
            JOIN public.sites s
              ON s.id = c.site_id AND s.workspace_id = c.workspace_id
            WHERE ct.workspace_id = t.workspace_id
              AND ct.tag_id = t.id
              AND s.state IN ('active', 'disabled')
              AND s.id = ANY (v_job.site_ids)
          )
        )
        AND (p_cursor IS NULL OR t.id > p_cursor::uuid)
      ORDER BY t.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      t.id::text,
      v_ws,
      NULL::text,
      NULL::text,
      jsonb_build_object(
        'id', t.id,
        'workspace_id', t.workspace_id,
        'name', t.name,
        'color', t.color
      ),
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.tags t ON t.id = n.id AND t.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY t.id;
    RETURN;
  END IF;

  IF p_entity = 'conversation_tags' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT ct.conversation_id, ct.tag_id
      FROM public.conversation_tags ct
      JOIN public.conversations c
        ON c.id = ct.conversation_id AND c.workspace_id = ct.workspace_id
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      JOIN public.sites s
        ON s.id = c.site_id AND s.workspace_id = c.workspace_id
      WHERE ct.workspace_id = v_ws
        AND s.state IN ('active', 'disabled')
        AND s.id = ANY (v_job.site_ids)
        AND (
          p_cursor IS NULL
          OR (ct.conversation_id, ct.tag_id) > (
            split_part(p_cursor, '/', 1)::uuid,
            split_part(p_cursor, '/', 2)::uuid
          )
        )
      ORDER BY ct.conversation_id, ct.tag_id
      LIMIT 201
    ),
    numbered AS (
      SELECT
        e.conversation_id,
        e.tag_id,
        row_number() OVER (ORDER BY e.conversation_id, e.tag_id) AS n
      FROM eligible e
    )
    SELECT
      (ct.conversation_id::text || '/' || ct.tag_id::text),
      c.site_id,
      NULL::text,
      NULL::text,
      jsonb_build_object(
        'workspace_id', ct.workspace_id,
        'conversation_id', ct.conversation_id,
        'tag_id', ct.tag_id,
        'site_id', c.site_id
      ),
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.conversation_tags ct
      ON ct.conversation_id = n.conversation_id
     AND ct.tag_id = n.tag_id
     AND ct.workspace_id = v_ws
    JOIN public.conversations c
      ON c.id = ct.conversation_id AND c.workspace_id = ct.workspace_id
    WHERE n.n <= 200
    ORDER BY ct.conversation_id, ct.tag_id;
    RETURN;
  END IF;

  IF p_entity = 'canned_replies' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT r.id
      FROM public.canned_replies r
      WHERE r.workspace_id = v_ws
        AND (
          r.site_id IS NULL
          OR (
            r.site_id = ANY (v_job.site_ids)
            AND EXISTS (
              SELECT 1
              FROM public.sites s
              WHERE s.id = r.site_id
                AND s.workspace_id = r.workspace_id
                AND s.state IN ('active', 'disabled')
            )
          )
        )
        AND (p_cursor IS NULL OR r.id > p_cursor::uuid)
      ORDER BY r.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      r.id::text,
      CASE WHEN r.site_id IS NULL THEN v_ws ELSE r.site_id END,
      public.portability_export_timestamp(r.created_at),
      NULL::text,
      jsonb_build_object(
        'id', r.id,
        'workspace_id', r.workspace_id,
        'site_id', CASE WHEN r.site_id IS NULL THEN 'null'::jsonb ELSE to_jsonb(r.site_id) END,
        'title', r.title,
        'shortcut', r.shortcut,
        'body', r.body,
        'created_at', public.portability_export_timestamp(r.created_at),
        'updated_at', public.portability_export_timestamp(r.updated_at)
      ),
      NULL::text,
      NULL::text,
      NULL::text,
      NULL::text,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.canned_replies r ON r.id = n.id AND r.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY r.id;
    RETURN;
  END IF;

  RETURN QUERY
  WITH eligible AS (
    SELECT e.id
    FROM public.audit_events e
    WHERE e.workspace_id = v_ws
      AND (p_cursor IS NULL OR e.id > p_cursor::uuid)
    ORDER BY e.id
    LIMIT 201
  ),
  numbered AS (
    SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
  )
  SELECT
    e.id::text,
    v_ws,
    public.portability_export_timestamp(e.created_at),
    NULL::text,
    jsonb_build_object(
      'id', e.id,
      'workspace_id', e.workspace_id,
      'action', e.action,
      'resource_id', CASE WHEN e.resource_id IS NULL THEN 'null'::jsonb ELSE to_jsonb(e.resource_id) END,
      'actor_ref', CASE
        WHEN jsonb_typeof(e.actor_ref) IS DISTINCT FROM 'object' THEN to_jsonb('withheld'::text)
        WHEN EXISTS (
          SELECT 1
          FROM jsonb_object_keys(e.actor_ref) AS k(key)
          WHERE k.key NOT IN ('membership_id', 'user_id')
        ) THEN to_jsonb('withheld'::text)
        WHEN NOT (e.actor_ref ? 'membership_id') THEN to_jsonb('withheld'::text)
        ELSE jsonb_build_object('membership_id', e.actor_ref->'membership_id')
      END,
      'safe_metadata', CASE
        WHEN e.action = 'ai.usage.anonymous_resolved' THEN '{}'::jsonb
        WHEN e.safe_metadata IS NULL OR e.safe_metadata = '{}'::jsonb THEN '{}'::jsonb
        ELSE jsonb_build_object('withheld', true)
      END,
      'created_at', public.portability_export_timestamp(e.created_at)
    ),
    NULL::text,
    NULL::text,
    NULL::text,
    NULL::text,
    EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
  FROM numbered n
  JOIN public.audit_events e ON e.id = n.id AND e.workspace_id = v_ws
  WHERE n.n <= 200
  ORDER BY e.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_export_knowledge_page(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_cursor text,
  p_statement_timeout_ms integer
)
RETURNS TABLE (
  source_id text,
  source_scope uuid,
  created_at text,
  sequence text,
  payload jsonb,
  engagement jsonb,
  ready_key text,
  file_bytes bigint,
  has_more boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_job public.portability_jobs%ROWTYPE;
  v_missing integer;
  v_head uuid;
  v_ord integer;
  v_num text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'export reader owner invariant' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export reader is job-only' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'repeatable read' THEN
    RAISE EXCEPTION 'export snapshot requires one repeatable read transaction' USING ERRCODE = '25001';
  END IF;
  IF p_statement_timeout_ms IS NULL
     OR p_statement_timeout_ms < 1
     OR p_statement_timeout_ms > 10000
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_entity IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  IF p_entity NOT IN (
    'knowledge_sources',
    'knowledge_source_versions',
    'knowledge_chunks',
    'business_schedules',
    'service_cycles',
    'csat_ratings',
    'ai_confirmed_resolutions'
  ) THEN
    RAISE EXCEPTION 'invalid export entity' USING ERRCODE = '22023';
  END IF;

  IF p_entity IN ('business_schedules', 'csat_ratings', 'ai_confirmed_resolutions') THEN
    IF p_cursor IS NOT NULL THEN
      IF p_cursor !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/[0-9]{10}$' THEN
        RAISE EXCEPTION 'invalid export cursor' USING ERRCODE = '22023';
      END IF;
      v_num := split_part(p_cursor, '/', 2);
      IF v_num::numeric < 1 OR v_num::numeric > 2147483647 THEN
        RAISE EXCEPTION 'invalid export cursor' USING ERRCODE = '22023';
      END IF;
      v_head := split_part(p_cursor, '/', 1)::uuid;
      v_ord := v_num::integer;
    END IF;
  ELSIF p_cursor IS NOT NULL
     AND p_cursor !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid export cursor' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_job
  FROM public.portability_jobs j
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
    AND j.fence = p_fence
    AND j.kind = 'export'
    AND j.state = 'running'
    AND j.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = v_job.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  IF (SELECT count(DISTINCT site_id) FROM unnest(v_job.site_ids) AS site_id) <> cardinality(v_job.site_ids)
     OR cardinality(v_job.site_ids) < 1 THEN
    RAISE EXCEPTION 'invalid export site scope' USING ERRCODE = '22023';
  END IF;
  SELECT count(*)::integer INTO v_missing
  FROM unnest(v_job.site_ids) AS requested(id)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.sites s
    WHERE s.id = requested.id
      AND s.workspace_id = v_ws
      AND s.state IN ('active', 'disabled')
  );
  IF v_missing <> 0 THEN
    RAISE EXCEPTION 'export site is missing or deleting' USING ERRCODE = '42501';
  END IF;

  IF p_entity = 'knowledge_sources' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT s.id
      FROM public.knowledge_sources s
      JOIN public.sites site ON site.id = s.site_id AND site.workspace_id = s.workspace_id
      WHERE s.workspace_id = v_ws
        AND site.state IN ('active', 'disabled')
        AND site.id = ANY (v_job.site_ids)
        AND s.state IN ('ready', 'archived')
        AND (p_cursor IS NULL OR s.id > p_cursor::uuid)
      ORDER BY s.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      s.id::text,
      s.site_id,
      public.portability_export_timestamp(s.created_at),
      '0'::text,
      jsonb_build_object(
        'id', s.id,
        'workspace_id', s.workspace_id,
        'site_id', s.site_id,
        'title', s.title,
        'body', s.body,
        'published', s.published,
        'version', s.version,
        'kind', s.kind,
        'locale', s.locale,
        'state', s.state,
        'current_version_id', s.current_version_id,
        'draft_version_id', s.draft_version_id,
        'url', s.url,
        'public_url_allowed', s.public_url_allowed,
        'created_at', public.portability_export_timestamp(s.created_at),
        'updated_at', public.portability_export_timestamp(s.updated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.knowledge_sources s ON s.id = n.id AND s.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY s.id;
    RETURN;
  END IF;

  IF p_entity = 'knowledge_source_versions' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT v.id
      FROM public.knowledge_source_versions v
      JOIN public.knowledge_sources src
        ON src.workspace_id = v.workspace_id
       AND src.site_id = v.site_id
       AND src.id = v.source_id
      JOIN public.sites site ON site.id = v.site_id AND site.workspace_id = v.workspace_id
      WHERE v.workspace_id = v_ws
        AND site.state IN ('active', 'disabled')
        AND site.id = ANY (v_job.site_ids)
        AND src.state IN ('ready', 'archived')
        AND v.state IN ('indexing', 'ready')
        AND (p_cursor IS NULL OR v.id > p_cursor::uuid)
      ORDER BY v.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      v.id::text,
      v.site_id,
      public.portability_export_timestamp(v.created_at),
      '0'::text,
      jsonb_build_object(
        'id', v.id,
        'workspace_id', v.workspace_id,
        'site_id', v.site_id,
        'source_id', v.source_id,
        'version', v.version,
        'title', v.title,
        'body', v.body,
        'locale', v.locale,
        'content_hash', v.content_hash,
        'state', v.state,
        'created_at', public.portability_export_timestamp(v.created_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.knowledge_source_versions v ON v.id = n.id AND v.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY v.id;
    RETURN;
  END IF;

  IF p_entity = 'knowledge_chunks' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT c.id
      FROM public.knowledge_chunks c
      JOIN public.knowledge_source_versions v
        ON v.workspace_id = c.workspace_id
       AND v.site_id = c.site_id
       AND v.source_id = c.source_id
       AND v.id = c.source_version_id
      JOIN public.sites site ON site.id = c.site_id AND site.workspace_id = c.workspace_id
      WHERE c.workspace_id = v_ws
        AND c.source_version_id IS NOT NULL
        AND site.state IN ('active', 'disabled')
        AND site.id = ANY (v_job.site_ids)
        AND v.state IN ('indexing', 'ready')
        AND (p_cursor IS NULL OR c.id > p_cursor::uuid)
      ORDER BY c.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      c.id::text,
      c.site_id,
      NULL::text,
      '0'::text,
      jsonb_build_object(
        'id', c.id,
        'workspace_id', c.workspace_id,
        'site_id', c.site_id,
        'source_id', c.source_id,
        'source_version_id', c.source_version_id,
        'source_version', c.source_version,
        'ordinal', c.ordinal,
        'body', c.body,
        'locale', c.locale
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.knowledge_chunks c ON c.id = n.id AND c.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY c.id;
    RETURN;
  END IF;

  IF p_entity = 'business_schedules' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT b.site_id, b.version
      FROM public.business_schedules b
      JOIN public.sites site ON site.id = b.site_id AND site.workspace_id = b.workspace_id
      WHERE b.workspace_id = v_ws
        AND site.state IN ('active', 'disabled')
        AND site.id = ANY (v_job.site_ids)
        AND b.version > 0
        AND (
          p_cursor IS NULL
          OR (b.site_id, b.version) > (v_head, v_ord)
        )
      ORDER BY b.site_id, b.version
      LIMIT 201
    ),
    numbered AS (
      SELECT e.site_id, e.version, row_number() OVER (ORDER BY e.site_id, e.version) AS n
      FROM eligible e
    )
    SELECT
      (b.site_id::text || '/' || lpad(b.version::text, 10, '0')),
      b.site_id,
      public.portability_export_timestamp(b.created_at),
      '0'::text,
      jsonb_build_object(
        'workspace_id', b.workspace_id,
        'site_id', b.site_id,
        'version', b.version,
        'timezone', b.timezone,
        'weekly', b.weekly,
        'exceptions', b.exceptions,
        'created_at', public.portability_export_timestamp(b.created_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.business_schedules b
      ON b.site_id = n.site_id AND b.version = n.version AND b.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY b.site_id, b.version;
    RETURN;
  END IF;

  IF p_entity = 'service_cycles' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT c.id
      FROM public.service_cycles c
      JOIN public.conversations conv
        ON conv.id = c.conversation_id
       AND conv.workspace_id = c.workspace_id
       AND conv.site_id = c.site_id
      JOIN public.visitors visitor
        ON visitor.id = conv.visitor_id
       AND visitor.workspace_id = conv.workspace_id
       AND visitor.deleted_at IS NULL
      JOIN public.sites site ON site.id = c.site_id AND site.workspace_id = c.workspace_id
      WHERE c.workspace_id = v_ws
        AND site.state IN ('active', 'disabled')
        AND site.id = ANY (v_job.site_ids)
        AND c.state IN ('pending', 'answered', 'closed_without_reply')
        AND NOT (
          c.state IN ('answered', 'closed_without_reply')
          AND EXISTS (
            SELECT 1
            FROM public.privacy_jobs barrier
            WHERE barrier.workspace_id = c.workspace_id
              AND barrier.subject_kind = 'range'
              AND barrier.subject_id = c.conversation_id
              AND c.opened_at < barrier.cutoff
          )
        )
        AND (p_cursor IS NULL OR c.id > p_cursor::uuid)
      ORDER BY c.id
      LIMIT 201
    ),
    numbered AS (
      SELECT e.id, row_number() OVER (ORDER BY e.id) AS n FROM eligible e
    )
    SELECT
      c.id::text,
      c.site_id,
      public.portability_export_timestamp(c.opened_at),
      '0'::text,
      jsonb_build_object(
        'id', c.id,
        'workspace_id', c.workspace_id,
        'site_id', c.site_id,
        'conversation_id', c.conversation_id,
        'cycle_no', c.cycle_no,
        'opened_at', public.portability_export_timestamp(c.opened_at),
        'schedule_version', c.schedule_version,
        'schedule_snapshot', c.schedule_snapshot,
        'due_at', public.portability_export_timestamp(c.due_at),
        'escalation_due_at', public.portability_export_timestamp(c.escalation_due_at),
        'scheduling_reason', c.scheduling_reason,
        'state', c.state,
        'answered_at', public.portability_export_timestamp(c.answered_at),
        'closed_at', public.portability_export_timestamp(c.closed_at),
        'business_seconds', c.business_seconds,
        'breached_at', public.portability_export_timestamp(c.breached_at),
        'escalated_at', public.portability_export_timestamp(c.escalated_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.service_cycles c ON c.id = n.id AND c.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY c.id;
    RETURN;
  END IF;

  IF p_entity = 'csat_ratings' THEN
    RETURN QUERY
    WITH eligible AS (
      SELECT r.conversation_id, r.resolution_no
      FROM public.csat_ratings r
      JOIN public.conversations conv
        ON conv.id = r.conversation_id
       AND conv.workspace_id = r.workspace_id
       AND conv.site_id = r.site_id
      JOIN public.visitors visitor
        ON visitor.id = conv.visitor_id
       AND visitor.workspace_id = conv.workspace_id
       AND visitor.deleted_at IS NULL
      JOIN public.sites site ON site.id = r.site_id AND site.workspace_id = r.workspace_id
      WHERE r.workspace_id = v_ws
        AND site.state IN ('active', 'disabled')
        AND site.id = ANY (v_job.site_ids)
        AND r.resolution_no > 0
        AND NOT EXISTS (
          SELECT 1
          FROM public.privacy_jobs barrier
          WHERE barrier.workspace_id = r.workspace_id
            AND barrier.subject_kind = 'range'
            AND barrier.subject_id = r.conversation_id
            AND r.created_at < barrier.cutoff
        )
        AND (
          p_cursor IS NULL
          OR (r.conversation_id, r.resolution_no) > (v_head, v_ord)
        )
      ORDER BY r.conversation_id, r.resolution_no
      LIMIT 201
    ),
    numbered AS (
      SELECT e.conversation_id, e.resolution_no,
             row_number() OVER (ORDER BY e.conversation_id, e.resolution_no) AS n
      FROM eligible e
    )
    SELECT
      (r.conversation_id::text || '/' || lpad(r.resolution_no::text, 10, '0')),
      r.site_id,
      public.portability_export_timestamp(r.created_at),
      '0'::text,
      jsonb_build_object(
        'workspace_id', r.workspace_id,
        'site_id', r.site_id,
        'conversation_id', r.conversation_id,
        'resolution_no', r.resolution_no,
        'rating', r.rating,
        'created_at', public.portability_export_timestamp(r.created_at)
      ),
      NULL::jsonb,
      NULL::text,
      0::bigint,
      EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
    FROM numbered n
    JOIN public.csat_ratings r
      ON r.conversation_id = n.conversation_id
     AND r.resolution_no = n.resolution_no
     AND r.workspace_id = v_ws
    WHERE n.n <= 200
    ORDER BY r.conversation_id, r.resolution_no;
    RETURN;
  END IF;

  RETURN QUERY
  WITH eligible AS (
    SELECT r.conversation_id, r.resolution_no
    FROM public.ai_confirmed_resolutions r
    JOIN public.conversations conv
      ON conv.id = r.conversation_id
     AND conv.workspace_id = r.workspace_id
     AND conv.site_id = r.site_id
    JOIN public.visitors visitor
      ON visitor.id = conv.visitor_id
     AND visitor.workspace_id = conv.workspace_id
     AND visitor.deleted_at IS NULL
    JOIN public.sites site ON site.id = r.site_id AND site.workspace_id = r.workspace_id
    WHERE r.workspace_id = v_ws
      AND site.state IN ('active', 'disabled')
      AND site.id = ANY (v_job.site_ids)
      AND r.resolution_no > 0
      AND NOT EXISTS (
        SELECT 1
        FROM public.privacy_jobs barrier
        WHERE barrier.workspace_id = r.workspace_id
          AND barrier.subject_kind = 'range'
          AND barrier.subject_id = r.conversation_id
          AND r.trigger_seq <= barrier.through_seq
          AND (
            EXISTS (
              SELECT 1
              FROM public.messages m
              WHERE m.workspace_id = r.workspace_id
                AND m.conversation_id = r.conversation_id
                AND m.seq = r.trigger_seq
                AND m.created_at < barrier.cutoff
            )
            OR NOT EXISTS (
              SELECT 1
              FROM public.messages m
              WHERE m.workspace_id = r.workspace_id
                AND m.conversation_id = r.conversation_id
                AND m.seq = r.trigger_seq
            )
          )
      )
      AND (
        p_cursor IS NULL
        OR (r.conversation_id, r.resolution_no) > (v_head, v_ord)
      )
    ORDER BY r.conversation_id, r.resolution_no
    LIMIT 201
  ),
  numbered AS (
    SELECT e.conversation_id, e.resolution_no,
           row_number() OVER (ORDER BY e.conversation_id, e.resolution_no) AS n
    FROM eligible e
  )
  SELECT
    (r.conversation_id::text || '/' || lpad(r.resolution_no::text, 10, '0')),
    r.site_id,
    public.portability_export_timestamp(r.confirmed_at),
    '0'::text,
    jsonb_build_object(
      'workspace_id', r.workspace_id,
      'site_id', r.site_id,
      'conversation_id', r.conversation_id,
      'resolution_no', r.resolution_no,
      'trigger_seq', r.trigger_seq::text,
      'confirmed_at', public.portability_export_timestamp(r.confirmed_at)
    ),
    NULL::jsonb,
    NULL::text,
    0::bigint,
    EXISTS (SELECT 1 FROM numbered extra WHERE extra.n = 201)
  FROM numbered n
  JOIN public.ai_confirmed_resolutions r
    ON r.conversation_id = n.conversation_id
   AND r.resolution_no = n.resolution_no
   AND r.workspace_id = v_ws
  WHERE n.n <= 200
  ORDER BY r.conversation_id, r.resolution_no;
END;
$$;

CREATE OR REPLACE FUNCTION public.portability_export_bind_source(
  p_ws uuid,
  p_entity text,
  p_source_id text,
  p_source_scope uuid,
  p_created_at text,
  p_seq bigint,
  p_payload jsonb,
  p_source_object_key text,
  p_site_ids uuid[]
)
RETURNS TABLE (
  site_id uuid,
  visitor_id uuid,
  conversation_id uuid,
  message_created_at timestamptz,
  tombstone_seq bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_site uuid;
  v_visitor uuid;
  v_conversation uuid;
  v_created timestamptz;
  v_seq bigint;
  v_header_at timestamptz;
  v_header_seq bigint;
  v_head uuid;
  v_ord integer;
  v_text text;
  v_uuid text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
  v_composite text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/[0-9]{10}$';
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF p_entity = 'attachments' THEN
    IF p_source_object_key IS NULL OR p_source_id !~ v_uuid THEN
      RAISE EXCEPTION 'attachment source rejected' USING ERRCODE = '42501';
    END IF;
    SELECT a.site_id, a.visitor_id, a.conversation_id, m.created_at, m.seq, a.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.attachments a
    JOIN public.messages m
      ON m.id = a.message_id
     AND m.workspace_id = a.workspace_id
     AND m.conversation_id = a.conversation_id
     AND m.site_id = a.site_id
    JOIN public.conversations c
      ON c.id = a.conversation_id AND c.workspace_id = a.workspace_id AND c.site_id = a.site_id
    JOIN public.sites s
      ON s.id = a.site_id AND s.workspace_id = a.workspace_id AND s.state IN ('active', 'disabled')
    JOIN public.visitors v
      ON v.id = a.visitor_id AND v.workspace_id = a.workspace_id AND v.deleted_at IS NULL
    WHERE a.id = p_source_id::uuid
      AND a.workspace_id = p_ws
      AND a.site_id = p_source_scope
      AND a.conversation_id IS NOT NULL
      AND a.message_id IS NOT NULL
      AND a.state = 'ready'
      AND a.ready_key = p_source_object_key
      AND a.sha256 = p_payload->>'sha256'
      AND a.byte_size::bigint = (p_payload->>'byte_size')::bigint
      AND a.site_id = ANY (p_site_ids)
      AND m.seq > c.retention_floor
      AND (
        m.visibility = 'private'
        OR (m.public_seq IS NOT NULL AND m.public_seq > c.public_retention_floor)
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.privacy_jobs barrier
        WHERE barrier.workspace_id = a.workspace_id
          AND barrier.subject_kind = 'range'
          AND barrier.subject_id = a.conversation_id
          AND m.created_at < barrier.cutoff
          AND m.seq <= barrier.through_seq
      );
  ELSIF p_entity = 'messages' THEN
    SELECT m.site_id, c.visitor_id, m.conversation_id, m.created_at, m.seq, m.created_at, m.seq
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.messages m
    JOIN public.conversations c
      ON c.id = m.conversation_id AND c.workspace_id = m.workspace_id
    JOIN public.sites s
      ON s.id = m.site_id AND s.workspace_id = m.workspace_id AND s.state IN ('active', 'disabled')
    JOIN public.visitors v
      ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
    WHERE m.id = p_source_id::uuid
      AND m.workspace_id = p_ws
      AND m.site_id = p_source_scope
      AND m.site_id = ANY (p_site_ids)
      AND m.seq > c.retention_floor
      AND (
        m.visibility = 'private'
        OR (m.public_seq IS NOT NULL AND m.public_seq > c.public_retention_floor)
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.privacy_jobs barrier
        WHERE barrier.workspace_id = m.workspace_id
          AND barrier.subject_kind = 'range'
          AND barrier.subject_id = m.conversation_id
          AND m.created_at < barrier.cutoff
          AND m.seq <= barrier.through_seq
      );
  ELSIF p_entity = 'conversation_events' THEN
    SELECT e.site_id, c.visitor_id, e.conversation_id, e.created_at, e.seq, e.created_at, e.seq
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.conversation_events e
    JOIN public.sites s
      ON s.id = e.site_id AND s.workspace_id = e.workspace_id AND s.state IN ('active', 'disabled')
    JOIN public.conversations c
      ON c.id = e.conversation_id AND c.workspace_id = e.workspace_id
    JOIN public.visitors v
      ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
    WHERE e.id = p_source_id::uuid
      AND e.workspace_id = p_ws
      AND e.site_id = p_source_scope
      AND e.site_id = ANY (p_site_ids)
      AND NOT EXISTS (
        SELECT 1 FROM public.privacy_jobs barrier
        WHERE barrier.workspace_id = e.workspace_id
          AND barrier.subject_kind = 'range'
          AND barrier.subject_id = e.conversation_id
          AND e.created_at < barrier.cutoff
          AND e.seq <= barrier.through_seq
      )
      AND (
        e.type NOT IN ('message.created', 'note.created')
        OR EXISTS (
          SELECT 1
          FROM public.messages m
          JOIN public.conversations mc
            ON mc.id = m.conversation_id AND mc.workspace_id = m.workspace_id
          WHERE CASE
                  WHEN (e.payload #>> '{message,id}') ~ v_uuid
                  THEN m.id = (e.payload #>> '{message,id}')::uuid
                  ELSE false
                END
            AND m.workspace_id = e.workspace_id
            AND m.conversation_id = e.conversation_id
            AND m.site_id = e.site_id
            AND m.seq > mc.retention_floor
            AND (
              m.visibility = 'private'
              OR (m.public_seq IS NOT NULL AND m.public_seq > mc.public_retention_floor)
            )
            AND NOT EXISTS (
              SELECT 1 FROM public.privacy_jobs barrier
              WHERE barrier.workspace_id = m.workspace_id
                AND barrier.subject_kind = 'range'
                AND barrier.subject_id = m.conversation_id
                AND m.created_at < barrier.cutoff
                AND m.seq <= barrier.through_seq
            )
        )
      );
  ELSIF p_entity = 'conversations' THEN
    SELECT c.site_id, c.visitor_id, c.id, NULL::timestamptz, NULL::bigint, c.created_at, c.next_seq
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.conversations c
    JOIN public.sites s
      ON s.id = c.site_id AND s.workspace_id = c.workspace_id AND s.state IN ('active', 'disabled')
    JOIN public.visitors v
      ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
    WHERE c.id = p_source_id::uuid
      AND c.workspace_id = p_ws
      AND c.site_id = p_source_scope
      AND c.site_id = ANY (p_site_ids);
  ELSIF p_entity = 'visitors' THEN
    SELECT vi.site_id, vi.id, NULL::uuid, NULL::timestamptz, NULL::bigint, vi.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.visitors vi
    JOIN public.sites s
      ON s.id = vi.site_id AND s.workspace_id = vi.workspace_id AND s.state IN ('active', 'disabled')
    WHERE vi.id = p_source_id::uuid
      AND vi.workspace_id = p_ws
      AND vi.site_id = p_source_scope
      AND vi.deleted_at IS NULL
      AND vi.site_id = ANY (p_site_ids);
  ELSIF p_entity = 'sites' THEN
    SELECT s.id, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::bigint, s.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.sites s
    WHERE s.id = p_source_id::uuid
      AND s.workspace_id = p_ws
      AND s.id = p_source_scope
      AND s.state IN ('active', 'disabled')
      AND s.id = ANY (p_site_ids);
  ELSIF p_entity = 'site_origins' THEN
    SELECT o.site_id, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::bigint, o.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.site_origins o
    JOIN public.sites s ON s.id = o.site_id AND s.workspace_id = o.workspace_id
    WHERE o.id = p_source_id::uuid
      AND o.workspace_id = p_ws
      AND o.site_id = p_source_scope
      AND s.state IN ('active', 'disabled')
      AND o.site_id = ANY (p_site_ids);
  ELSIF p_entity = 'contacts' THEN
    SELECT c.site_id, c.visitor_id, NULL::uuid, NULL::timestamptz, NULL::bigint, c.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.contacts c
    JOIN public.visitors vi
      ON vi.id = c.visitor_id AND vi.workspace_id = c.workspace_id AND vi.deleted_at IS NULL
    JOIN public.sites s
      ON s.id = c.site_id AND s.workspace_id = c.workspace_id AND s.state IN ('active', 'disabled')
    WHERE c.id = p_source_id::uuid
      AND c.workspace_id = p_ws
      AND c.site_id = p_source_scope
      AND s.state IN ('active', 'disabled')
      AND c.site_id = ANY (p_site_ids);
  ELSIF p_entity = 'workspace' THEN
    IF p_source_id::uuid IS DISTINCT FROM p_ws OR p_source_scope IS DISTINCT FROM p_ws THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    SELECT w.created_at, 0::bigint INTO v_header_at, v_header_seq
    FROM public.workspaces w
    WHERE w.id = p_ws AND w.lifecycle = 'active';
  ELSIF p_entity = 'historical_actors' THEN
    IF p_source_scope IS DISTINCT FROM p_ws THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    PERFORM 1
    FROM public.memberships m
    WHERE m.id = p_source_id::uuid AND m.workspace_id = p_ws
    UNION ALL
    SELECT 1
    FROM public.portable_actors p
    WHERE p.id = p_source_id::uuid AND p.workspace_id = p_ws;
  ELSIF p_entity = 'invitation_intents' THEN
    IF p_source_scope IS DISTINCT FROM p_ws THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    SELECT src.created_at, NULL::bigint INTO v_header_at, v_header_seq
    FROM (
      SELECT m.created_at
      FROM public.memberships m
      WHERE m.id = p_source_id::uuid AND m.workspace_id = p_ws AND m.state = 'active'
      UNION ALL
      SELECT i.created_at
      FROM public.invitations i
      WHERE i.id = p_source_id::uuid
        AND i.workspace_id = p_ws
        AND (
          i.accepted_at IS NOT NULL
          OR (i.accepted_at IS NULL AND i.expires_at > pg_catalog.transaction_timestamp())
        )
    ) src;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
  ELSIF p_entity = 'business_schedules' THEN
    IF p_source_id !~ v_composite THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    v_head := split_part(p_source_id, '/', 1)::uuid;
    v_ord := split_part(p_source_id, '/', 2)::integer;
    SELECT b.site_id, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::bigint, b.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.business_schedules b
    JOIN public.sites s
      ON s.id = b.site_id AND s.workspace_id = b.workspace_id AND s.state IN ('active', 'disabled')
    WHERE b.workspace_id = p_ws
      AND b.site_id = v_head
      AND b.version = v_ord
      AND b.site_id = p_source_scope
      AND b.site_id = ANY (p_site_ids);
  ELSIF p_entity IN ('csat_ratings', 'ai_confirmed_resolutions') THEN
    IF p_source_id !~ v_composite THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    v_head := split_part(p_source_id, '/', 1)::uuid;
    v_ord := split_part(p_source_id, '/', 2)::integer;
    IF p_entity = 'csat_ratings' THEN
      SELECT r.site_id, c.visitor_id, r.conversation_id, NULL::timestamptz, NULL::bigint, r.created_at, 0::bigint
      INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
      FROM public.csat_ratings r
      JOIN public.conversations c
        ON c.id = r.conversation_id AND c.workspace_id = r.workspace_id
      JOIN public.sites s
        ON s.id = r.site_id AND s.workspace_id = r.workspace_id AND s.state IN ('active', 'disabled')
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      WHERE r.workspace_id = p_ws
        AND r.conversation_id = v_head
        AND r.resolution_no = v_ord
        AND r.site_id = p_source_scope
        AND r.site_id = ANY (p_site_ids);
    ELSE
      SELECT r.site_id, c.visitor_id, r.conversation_id, NULL::timestamptz, NULL::bigint, r.confirmed_at, 0::bigint
      INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
      FROM public.ai_confirmed_resolutions r
      JOIN public.conversations c
        ON c.id = r.conversation_id AND c.workspace_id = r.workspace_id
      JOIN public.sites s
        ON s.id = r.site_id AND s.workspace_id = r.workspace_id AND s.state IN ('active', 'disabled')
      JOIN public.visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
      WHERE r.workspace_id = p_ws
        AND r.conversation_id = v_head
        AND r.resolution_no = v_ord
        AND r.site_id = p_source_scope
        AND r.site_id = ANY (p_site_ids);
    END IF;
  ELSIF p_entity = 'knowledge_sources' THEN
    SELECT s.site_id, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::bigint, s.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.knowledge_sources s
    JOIN public.sites site
      ON site.id = s.site_id AND site.workspace_id = s.workspace_id AND site.state IN ('active', 'disabled')
    WHERE s.id = p_source_id::uuid
      AND s.workspace_id = p_ws
      AND s.site_id = p_source_scope
      AND s.site_id = ANY (p_site_ids)
      AND s.state IN ('ready', 'archived');
  ELSIF p_entity = 'knowledge_source_versions' THEN
    SELECT ver.site_id, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::bigint, ver.created_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.knowledge_source_versions ver
    JOIN public.knowledge_sources src
      ON src.workspace_id = ver.workspace_id
     AND src.site_id = ver.site_id
     AND src.id = ver.source_id
    JOIN public.sites site
      ON site.id = ver.site_id AND site.workspace_id = ver.workspace_id AND site.state IN ('active', 'disabled')
    WHERE ver.id = p_source_id::uuid
      AND ver.workspace_id = p_ws
      AND ver.site_id = p_source_scope
      AND ver.site_id = ANY (p_site_ids)
      AND src.state IN ('ready', 'archived')
      AND ver.state IN ('indexing', 'ready');
  ELSIF p_entity = 'knowledge_chunks' THEN
    SELECT c.site_id, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::bigint, NULL::timestamptz, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.knowledge_chunks c
    JOIN public.knowledge_source_versions ver
      ON ver.workspace_id = c.workspace_id
     AND ver.site_id = c.site_id
     AND ver.source_id = c.source_id
     AND ver.id = c.source_version_id
    JOIN public.sites site
      ON site.id = c.site_id AND site.workspace_id = c.workspace_id AND site.state IN ('active', 'disabled')
    WHERE c.id = p_source_id::uuid
      AND c.workspace_id = p_ws
      AND c.site_id = p_source_scope
      AND c.site_id = ANY (p_site_ids)
      AND c.source_version_id IS NOT NULL
      AND ver.state IN ('indexing', 'ready');
  ELSIF p_entity = 'service_cycles' THEN
    SELECT c.site_id, conv.visitor_id, c.conversation_id, NULL::timestamptz, NULL::bigint, c.opened_at, 0::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq, v_header_at, v_header_seq
    FROM public.service_cycles c
    JOIN public.conversations conv
      ON conv.id = c.conversation_id AND conv.workspace_id = c.workspace_id AND conv.site_id = c.site_id
    JOIN public.visitors visitor
      ON visitor.id = conv.visitor_id AND visitor.workspace_id = conv.workspace_id AND visitor.deleted_at IS NULL
    JOIN public.sites site
      ON site.id = c.site_id AND site.workspace_id = c.workspace_id AND site.state IN ('active', 'disabled')
    WHERE c.id = p_source_id::uuid
      AND c.workspace_id = p_ws
      AND c.site_id = p_source_scope
      AND c.site_id = ANY (p_site_ids)
      AND NOT (
        c.state IN ('answered', 'closed_without_reply')
        AND EXISTS (
          SELECT 1 FROM public.privacy_jobs barrier
          WHERE barrier.workspace_id = c.workspace_id
            AND barrier.subject_kind = 'range'
            AND barrier.subject_id = c.conversation_id
            AND c.opened_at < barrier.cutoff
        )
      );
  ELSIF p_entity = 'tags' THEN
    IF p_source_scope IS DISTINCT FROM p_ws THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM public.tags t
    WHERE t.id = p_source_id::uuid
      AND t.workspace_id = p_ws
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.conversation_tags ct
          WHERE ct.workspace_id = t.workspace_id AND ct.tag_id = t.id
        )
        OR EXISTS (
          SELECT 1
          FROM public.conversation_tags ct
          JOIN public.conversations c
            ON c.id = ct.conversation_id AND c.workspace_id = ct.workspace_id
          JOIN public.visitors v
            ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
          JOIN public.sites s
            ON s.id = c.site_id AND s.workspace_id = c.workspace_id
          WHERE ct.workspace_id = t.workspace_id
            AND ct.tag_id = t.id
            AND s.state IN ('active', 'disabled')
            AND s.id = ANY (p_site_ids)
        )
      );
  ELSIF p_entity = 'conversation_tags' THEN
    IF split_part(p_source_id, '/', 1) !~ v_uuid
       OR split_part(p_source_id, '/', 2) !~ v_uuid
       OR split_part(p_source_id, '/', 3) <> '' THEN
      RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
    END IF;
    SELECT c.site_id, c.visitor_id, ct.conversation_id, NULL::timestamptz, NULL::bigint
    INTO v_site, v_visitor, v_conversation, v_created, v_seq
    FROM public.conversation_tags ct
    JOIN public.conversations c
      ON c.id = ct.conversation_id AND c.workspace_id = ct.workspace_id
    JOIN public.visitors v
      ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id AND v.deleted_at IS NULL
    JOIN public.sites s
      ON s.id = c.site_id AND s.workspace_id = c.workspace_id AND s.state IN ('active', 'disabled')
    WHERE ct.workspace_id = p_ws
      AND ct.conversation_id = split_part(p_source_id, '/', 1)::uuid
      AND ct.tag_id = split_part(p_source_id, '/', 2)::uuid
      AND c.site_id = p_source_scope
      AND c.site_id = ANY (p_site_ids);
  ELSIF p_entity = 'canned_replies' THEN
    SELECT CASE WHEN r.site_id IS NULL THEN NULL::uuid ELSE r.site_id END,
           r.created_at, NULL::bigint
    INTO v_site, v_header_at, v_header_seq
    FROM public.canned_replies r
    LEFT JOIN public.sites s
      ON s.id = r.site_id AND s.workspace_id = r.workspace_id
    WHERE r.id = p_source_id::uuid
      AND r.workspace_id = p_ws
      AND (
        (r.site_id IS NULL AND p_source_scope = p_ws)
        OR (
          r.site_id = p_source_scope
          AND r.site_id = ANY (p_site_ids)
          AND s.state IN ('active', 'disabled')
        )
      );
  ELSIF p_entity = 'audit_events' THEN
    SELECT e.created_at, NULL::bigint INTO v_header_at, v_header_seq
    FROM public.audit_events e
    WHERE e.id = p_source_id::uuid AND e.workspace_id = p_ws AND p_source_scope = p_ws;
  ELSE
    RAISE EXCEPTION 'invalid export entity' USING ERRCODE = '22023';
  END IF;
  IF p_entity NOT IN ('workspace', 'historical_actors', 'invitation_intents', 'tags', 'canned_replies', 'audit_events')
     AND NOT FOUND THEN
    RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
  END IF;
  IF p_entity IN ('historical_actors', 'invitation_intents', 'tags', 'canned_replies', 'audit_events', 'workspace')
     AND NOT FOUND THEN
    RAISE EXCEPTION 'export source rejected' USING ERRCODE = '42501';
  END IF;
  v_text := CASE
    WHEN v_header_at IS NULL THEN NULL
    ELSE public.portability_export_timestamp(v_header_at)
  END;
  IF p_created_at IS DISTINCT FROM v_text OR p_seq IS DISTINCT FROM v_header_seq THEN
    RAISE EXCEPTION 'export source meta conflict' USING ERRCODE = '23505';
  END IF;
  site_id := v_site;
  visitor_id := v_visitor;
  conversation_id := v_conversation;
  message_created_at := CASE WHEN p_entity IN ('messages', 'attachments', 'conversation_events') THEN v_created ELSE NULL END;
  tombstone_seq := CASE WHEN p_entity IN ('messages', 'attachments', 'conversation_events') THEN v_seq ELSE NULL END;
  RETURN NEXT;
END;
$$;


-- Section: import-capacity.sql
-- Import physical staging uses dimensions.materializedBytes.
-- Uploaded ZIP bytes stay in dimensions.temporaryBytes and are already held.
-- Replaces portability_selfhost_quota_reserve. Signature unchanged.

CREATE OR REPLACE FUNCTION public.portability_selfhost_quota_reserve(
  p_job uuid,
  p_dimensions jsonb,
  p_hash text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_dimensions jsonb;
  v_kind text;
  v_dim_hash text;
  v_ws uuid;
  v_mode text;
  v_life text;
  v_limit bigint;
  v_held numeric;
  v_needed bigint;
  v_selected text;
  j public.portability_jobs%ROWTYPE;
  v_id uuid;
  v_same boolean;
  v_base boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR (p_hash IS NOT NULL AND p_hash !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;
  v_dimensions := public.portability_quota_dimensions(p_dimensions);
  v_kind := v_dimensions->>'kind';
  v_dim_hash := encode(sha256(convert_to(v_dimensions::text, 'UTF8')), 'hex');
  IF v_kind = 'import' THEN
    v_selected := v_dimensions->>'materializedBytes';
    IF v_selected IS NULL OR v_selected !~ '^(0|[1-9][0-9]{0,18})$' THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_selected := v_dimensions->>'temporaryBytes';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted'
     OR v_life NOT IN ('active', 'importing')
     OR (v_life = 'importing' AND v_kind IS DISTINCT FROM 'import') THEN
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
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  IF j.kind IS DISTINCT FROM v_kind THEN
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
    v_base := j.protocol_quota IS NOT NULL
      AND j.protocol_quota->>'mode' = 'exact'
      AND j.protocol_quota->>'state' IN ('reserved', 'committed')
      AND j.protocol_quota->>'kind' = v_kind
      AND j.protocol_quota->>'dimensionsHash' = v_dim_hash
      AND encode(sha256(convert_to((j.protocol_quota->'dimensions')::text, 'UTF8')), 'hex') = v_dim_hash
      AND j.protocol_quota->>'initialArchiveHash' IS NOT DISTINCT FROM p_hash
      AND j.protocol_quota->>'selectedCap' = v_selected
      AND j.protocol_quota->>'requestedMaximum' = v_selected
      AND j.quota_reservation_id IS NOT NULL
      AND j.protocol_quota->>'reservationId' = j.quota_reservation_id::text;
    IF v_kind = 'import' THEN
      IF v_selected = '0' THEN
        v_same := v_base AND j.temporary_byte_cap IS NULL;
      ELSE
        v_same := v_base
          AND j.temporary_byte_cap IS NOT NULL
          AND j.temporary_byte_cap::text = v_selected;
      END IF;
    ELSE
      v_same := v_base
        AND j.temporary_byte_cap IS NOT NULL
        AND j.temporary_byte_cap::text = v_selected;
    END IF;
    IF v_same THEN
      RETURN j.quota_reservation_id;
    END IF;
    IF v_kind = 'import'
       AND v_base
       AND j.temporary_byte_cap IS NULL
       AND j.state = 'completed'
       AND j.phase = 'done'
       AND j.protocol_quota->>'state' = 'committed'
       AND j.archive_hash IS NOT DISTINCT FROM p_hash
       AND j.import_activation_receipt IS NOT NULL
       AND j.import_activation_receipt->>'jobId' = p_job::text
       AND j.import_activation_receipt->>'reservationId' = j.quota_reservation_id::text
       AND j.import_activation_receipt->>'fence' = j.fence::text
       AND j.import_activation_receipt->>'archiveHash' IS NOT DISTINCT FROM p_hash
       AND j.import_activation_receipt->>'archiveHash' IS NOT DISTINCT FROM j.archive_hash
       AND j.import_activation_receipt->>'actualBytes' IS NOT NULL
       AND j.protocol_quota->>'actualBytes' = j.import_activation_receipt->>'actualBytes'
       AND NOT EXISTS (
         SELECT 1
         FROM public.portability_objects AS o
         WHERE o.job_id = p_job
           AND o.workspace_id = v_ws
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.portability_writers AS w
         WHERE w.job_id = p_job
           AND w.workspace_id = v_ws
       ) THEN
      RETURN j.quota_reservation_id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  IF j.state IS DISTINCT FROM 'queued' OR j.phase IS DISTINCT FROM 'admit' THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  v_id := gen_random_uuid();
  v_needed := v_selected::bigint;
  IF v_needed > 0 THEN
    SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_held
    FROM public.portability_jobs q
    WHERE q.temporary_byte_cap IS NOT NULL
      AND q.temporary_byte_cap > 0;
    IF v_needed::numeric > v_limit::numeric - v_held THEN
      RAISE EXCEPTION 'insufficient_capacity' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_kind = 'import' THEN
    UPDATE public.portability_jobs q
    SET quota_reservation_id = v_id,
        temporary_byte_cap = CASE WHEN v_needed = 0 THEN NULL ELSE v_needed END,
        protocol_quota = jsonb_build_object(
          'reservationId', v_id,
          'kind', v_kind,
          'state', 'reserved',
          'dimensions', v_dimensions,
          'dimensionsHash', v_dim_hash,
          'initialArchiveHash', p_hash,
          'selectedCap', v_selected,
          'requestedMaximum', v_selected,
          'mode', 'exact'
        )
    WHERE q.id = p_job
      AND q.workspace_id = v_ws
      AND q.quota_reservation_id IS NULL
      AND q.temporary_byte_cap IS NULL
      AND q.protocol_quota IS NULL
      AND q.state = 'queued'
      AND q.phase = 'admit';
  ELSE
    UPDATE public.portability_jobs q
    SET quota_reservation_id = v_id,
        temporary_byte_cap = v_needed,
        protocol_quota = jsonb_build_object(
          'reservationId', v_id,
          'kind', v_kind,
          'state', 'reserved',
          'dimensions', v_dimensions,
          'dimensionsHash', v_dim_hash,
          'initialArchiveHash', p_hash,
          'selectedCap', v_selected,
          'requestedMaximum', v_selected,
          'mode', 'exact'
        )
    WHERE q.id = p_job
      AND q.workspace_id = v_ws
      AND q.quota_reservation_id IS NULL
      AND q.temporary_byte_cap IS NULL
      AND q.protocol_quota IS NULL
      AND q.state = 'queued'
      AND q.phase = 'admit';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  RETURN v_id;
END;
$$;


-- Section: worker.sql
-- Job-only import worker seam. Internal payloads, not a public job DTO.

ALTER TABLE public.portability_jobs
  ADD COLUMN import_stage_receipt jsonb;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_import_stage_receipt_check
  CHECK (
    import_stage_receipt IS NULL
    OR (
      jsonb_typeof(import_stage_receipt) = 'object'
      AND pg_catalog.octet_length(import_stage_receipt::text) <= 65536
    )
  );

CREATE FUNCTION public.portability_import_context(
  p_job uuid,
  p_fence integer
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_life text;
  j public.portability_jobs%ROWTYPE;
  v_user text;
  v_owner text;
  v_key text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0 THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;

  SELECT probe.workspace_id INTO v_ws
  FROM public.portability_jobs AS probe
  WHERE probe.id = p_job AND probe.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces AS w
  WHERE w.id = v_ws;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' OR v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = v_ws;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'running'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;

  SELECT m.user_id INTO v_user
  FROM public.memberships AS m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;

  SELECT u.email
    INTO v_owner
  FROM public.memberships AS owner_m
  JOIN public."user" AS u ON u.id = owner_m.user_id
  WHERE owner_m.workspace_id = v_ws
    AND owner_m.state = 'active'
    AND owner_m.role = 'owner'
  ORDER BY owner_m.id
  LIMIT 1;
  IF NOT FOUND OR v_owner IS NULL OR v_owner = '' THEN
    RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
  END IF;

  IF j.phase IN ('admit', 'staging') THEN
    SELECT o.object_key INTO v_key
    FROM public.portability_jobs AS u
    JOIN public.portability_objects AS o
      ON o.job_id = u.id
     AND o.workspace_id = u.workspace_id
     AND o.object_id = u.archive_ref
    WHERE u.id = j.source_upload_job_id
      AND u.workspace_id = v_ws
      AND u.kind = 'upload'
      AND u.state = 'completed'
      AND u.phase = 'done'
      AND u.archive_hash = j.archive_hash
      AND u.expires_at IS NOT NULL
      AND u.expires_at > pg_catalog.clock_timestamp()
      AND o.kind = 'upload'
      AND o.state = 'ready'
      AND o.sha256 = j.archive_hash
      AND o.object_key = 'portability-spool/' || u.id::text || '/' || o.object_id::text;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'portability_import_context denied' USING ERRCODE = '42501';
    END IF;
  ELSE
    v_key := NULL;
  END IF;

  RETURN jsonb_build_object(
    'id', j.id,
    'workspace_id', j.workspace_id,
    'fence', j.fence,
    'phase', j.phase,
    'archive_ref', j.archive_ref,
    'archive_hash', j.archive_hash,
    'object_key', v_key,
    'validation_manifest', j.validation_manifest,
    'validation_result', j.validation_result,
    'requester_membership_id', j.requester_membership_id,
    'requester_user_id', v_user,
    'target_owner_email', v_owner,
    'quota_reservation_id', j.quota_reservation_id,
    'requested_at', public.portability_export_timestamp(j.created_at),
    'import_authority', j.import_authority,
    'import_stage_receipt', j.import_stage_receipt
  );
END;
$$;

CREATE FUNCTION public.portability_import_finish_stage(
  p_job uuid,
  p_fence integer,
  p_archive_hash text
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  j public.portability_jobs%ROWTYPE;
  v_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ];
  v_keys text[];
  v_entity text;
  v_limit text;
  v_have bigint;
  v_bytes bigint;
  v_bound bigint;
  v_file text;
  v_receipt jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_archive_hash IS NULL OR p_archive_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  SELECT q.workspace_id INTO v_ws
  FROM public.portability_jobs AS q
  WHERE q.id = p_job AND q.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'importing'
  FOR UPDATE;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.portability_temp_budget WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'running'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.archive_hash IS DISTINCT FROM p_archive_hash
     OR j.validation_result IS NULL THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships AS m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
  ) THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  IF j.import_stage_receipt IS NOT NULL THEN
    IF j.phase IN ('objects', 'apply')
       AND j.import_stage_receipt->>'jobId' = p_job::text
       AND j.import_stage_receipt->>'archiveHash' = p_archive_hash
       AND j.import_stage_receipt->'counts' = j.validation_result->'counts' THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'import stage receipt is immutable' USING ERRCODE = '23505';
  END IF;

  IF j.phase IS DISTINCT FROM 'staging' THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(j.validation_result->'counts') IS DISTINCT FROM 'object'
     OR (j.validation_result->'counts'->>'workspace') IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(j.validation_result->'counts') AS k;
  IF v_keys IS DISTINCT FROM (
    SELECT pg_catalog.array_agg(e ORDER BY e) FROM pg_catalog.unnest(v_entities) AS e
  ) THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  FOREACH v_entity IN ARRAY v_entities
  LOOP
    v_limit := j.validation_result->'counts'->>v_entity;
    IF v_limit IS NULL OR v_limit !~ '^(0|[1-9][0-9]{0,18})$' THEN
      RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
    END IF;
    SELECT pg_catalog.count(*) INTO v_have
    FROM public.portability_rows AS r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws AND r.entity = v_entity;
    IF v_have IS DISTINCT FROM v_limit::bigint THEN
      RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  SELECT COALESCE(SUM((a.payload->>'byte_size')::bigint), 0), count(*) INTO v_bytes, v_bound
  FROM public.portability_rows AS a
  JOIN public.portability_objects AS o
    ON o.job_id = a.job_id
   AND o.workspace_id = a.workspace_id
   AND o.object_id = a.import_object_id
  WHERE a.job_id = p_job
    AND a.workspace_id = v_ws
    AND a.entity = 'attachments'
    AND o.kind = 'attachment'
    AND o.state = 'ready'
    AND o.sha256 = a.payload->>'sha256'
    AND o.bytes = (a.payload->>'byte_size')::bigint
    AND o.object_key = v_ws::text || '/portability/' || p_job::text || '/' || o.object_id::text
    AND EXISTS (
      SELECT 1 FROM public.portability_writers AS w
      WHERE w.job_id = o.job_id AND w.object_key = o.object_key
        AND w.state = 'settled' AND w.storage_kind IN ('local', 'remote')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.portability_writers AS w
      WHERE w.job_id = o.job_id AND w.object_key = o.object_key
        AND (w.state IN ('writing', 'unknown') OR w.storage_kind = 'unknown')
    );

  IF v_bound IS DISTINCT FROM (SELECT count(*) FROM public.portability_rows WHERE job_id=p_job AND workspace_id=v_ws AND entity='attachments') THEN
    RAISE EXCEPTION 'attachment object is not bound' USING ERRCODE = '42501';
  END IF;

  IF v_bytes IS DISTINCT FROM (
    SELECT COALESCE(SUM((a.payload->>'byte_size')::bigint), 0)
    FROM public.portability_rows AS a
    WHERE a.job_id = p_job AND a.workspace_id = v_ws AND a.entity = 'attachments'
  ) THEN
    RAISE EXCEPTION 'attachment object is not bound' USING ERRCODE = '42501';
  END IF;

  v_file := j.validation_result->>'materialized_file_bytes';
  IF v_file IS NULL OR v_file !~ '^(0|[1-9][0-9]{0,18})$' OR v_bytes IS DISTINCT FROM v_file::bigint THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  v_receipt := jsonb_build_object(
    'jobId', p_job::text,
    'archiveHash', p_archive_hash,
    'counts', j.validation_result->'counts',
    'materializedBytes', v_bytes::text
  );
  IF pg_catalog.octet_length(v_receipt::text) > 65536 THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs
  SET import_stage_receipt = v_receipt,
      phase = 'objects',
      validation_job_id = NULL,
      source_upload_job_id = NULL
  WHERE id = p_job
    AND workspace_id = v_ws
    AND fence = p_fence
    AND phase = 'staging'
    AND import_stage_receipt IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_finish_stage denied' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_import_rows(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_after bigint,
  p_limit integer
) RETURNS TABLE (
  ordinal bigint,
  payload jsonb,
  target_id uuid,
  import_object_id uuid,
  object_key text,
  object_state text,
  object_sha256 text,
  object_bytes bigint,
  writer_pending boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_entities constant text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ];
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_rows denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_entity IS NULL OR p_entity <> ALL (v_entities)
     OR p_after IS NULL OR p_after < -1
     OR p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'portability_import_rows denied' USING ERRCODE = '42501';
  END IF;

  SELECT q.workspace_id INTO v_ws
  FROM public.portability_jobs AS q
  WHERE q.id = p_job AND q.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_rows denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.workspaces AS w
    WHERE w.id = v_ws AND w.mode = 'selfhosted' AND w.lifecycle IN ('active', 'importing')
  ) THEN
    RAISE EXCEPTION 'portability_import_rows denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.portability_jobs AS j
    JOIN public.memberships AS m
      ON m.id = j.requester_membership_id
     AND m.workspace_id = j.workspace_id
     AND m.state = 'active'
     AND m.role IN ('admin', 'owner')
    WHERE j.id = p_job
      AND j.workspace_id = v_ws
      AND j.kind = 'import'
      AND j.state = 'running'
      AND j.phase IN ('staging', 'objects', 'apply')
      AND j.fence = p_fence
      AND j.lease_until IS NOT NULL
      AND j.lease_until > pg_catalog.clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'portability_import_rows denied' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    r.ordinal,
    r.payload,
    r.target_id,
    r.import_object_id,
    o.object_key,
    o.state,
    o.sha256,
    o.bytes,
    CASE
      WHEN o.object_id IS NULL THEN false
      ELSE EXISTS (
        SELECT 1 FROM public.portability_writers AS w
        WHERE w.job_id = o.job_id
          AND w.object_key = o.object_key
          AND w.state IN ('writing', 'unknown')
      )
    END
  FROM public.portability_rows AS r
  LEFT JOIN public.portability_objects AS o
    ON o.job_id = r.job_id
   AND o.workspace_id = r.workspace_id
   AND o.object_id = r.import_object_id
  WHERE r.job_id = p_job
    AND r.workspace_id = v_ws
    AND r.entity = p_entity
    AND r.ordinal > p_after
  ORDER BY r.ordinal
  LIMIT p_limit;
END;
$$;

CREATE FUNCTION public.portability_import_register_attachment(
  p_job uuid,
  p_fence integer,
  p_source_attachment_id text,
  p_writer uuid,
  p_object uuid,
  p_origin uuid,
  p_storage_kind text
) RETURNS TABLE (writer_id uuid, object_key text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  j public.portability_jobs%ROWTYPE;
  v_row public.portability_rows%ROWTYPE;
  v_need text;
  v_writer uuid;
  v_key text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_source_attachment_id IS NULL
     OR pg_catalog.char_length(p_source_attachment_id) < 1
     OR pg_catalog.char_length(p_source_attachment_id) > 512
     OR p_writer IS NULL OR p_object IS NULL OR p_origin IS NULL
     OR p_storage_kind IS NULL OR p_storage_kind NOT IN ('local', 'remote') THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  SELECT q.workspace_id INTO v_ws
  FROM public.portability_jobs AS q
  WHERE q.id = p_job AND q.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'importing'
  FOR UPDATE;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.portability_temp_budget WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'running'
     OR j.phase NOT IN ('staging', 'objects')
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.source_workspace_id IS NULL THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships AS m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
  ) THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  v_need := j.protocol_quota #>> '{dimensions,materializedBytes}';
  IF v_need IS NULL OR v_need !~ '^(0|[1-9][0-9]{0,18})$'
     OR COALESCE(j.temporary_byte_cap, 0) < v_need::bigint THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row
  FROM public.portability_rows AS r
  WHERE r.job_id = p_job
    AND r.workspace_id = v_ws
    AND r.entity = 'attachments'
    AND r.source_scope = j.source_workspace_id
    AND r.source_id = p_source_attachment_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;
  IF v_row.import_object_id IS NOT NULL AND v_row.import_object_id IS DISTINCT FROM p_object THEN
    RAISE EXCEPTION 'attachment binding changed' USING ERRCODE = '23505';
  END IF;

  SELECT registered.writer_id, registered.object_key
    INTO v_writer, v_key
  FROM public.portability_register_writer(
    p_job, p_fence, p_writer, p_object, 'attachment', p_origin, p_storage_kind
  ) AS registered;

  UPDATE public.portability_objects AS o
  SET site_id = v_row.site_id,
      visitor_id = v_row.visitor_id,
      conversation_id = v_row.conversation_id,
      message_created_at = v_row.message_created_at,
      tombstone_seq = v_row.tombstone_seq
  WHERE o.job_id = p_job
    AND o.workspace_id = v_ws
    AND o.object_id = p_object
    AND o.object_key = v_key
    AND o.kind = 'attachment';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_register_attachment denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_rows AS r
  SET import_object_id = p_object
  WHERE r.job_id = p_job
    AND r.workspace_id = v_ws
    AND r.entity = 'attachments'
    AND r.source_id = p_source_attachment_id
    AND (r.import_object_id IS NULL OR r.import_object_id = p_object);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'attachment binding changed' USING ERRCODE = '23505';
  END IF;

  writer_id := v_writer;
  object_key := v_key;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.portability_import_refresh_authority(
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
  v_ws uuid;
  v_mode text;
  j public.portability_jobs%ROWTYPE;
  v_old jsonb;
  v_through jsonb;
  v_keys text[];
  v_cursor_re constant text := '^(0|[1-9][0-9]{0,39})$';
  v_hash_re constant text := '^[0-9a-f]{64}$';
  v_old_cursor text;
  v_new_cursor text;
  v_old_digest text;
  v_new_digest text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0 OR p_proof IS NULL
     OR jsonb_typeof(p_proof) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(p_proof::text) > 16384 THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;

  SELECT q.workspace_id INTO v_ws
  FROM public.portability_jobs AS q
  WHERE q.id = p_job AND q.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'importing'
  FOR UPDATE;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.portability_temp_budget WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'running'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.import_authority IS NULL
     OR j.phase NOT IN ('staging', 'objects', 'apply') THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships AS m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
  ) THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;

  v_old := j.import_authority;
  IF (v_old - 'through') IS DISTINCT FROM (p_proof - 'through') THEN
    RAISE EXCEPTION 'import authority is immutable' USING ERRCODE = '23505';
  END IF;

  v_through := p_proof->'through';
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_through) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor', 'digest']::text[]
     OR jsonb_typeof(v_through->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_through->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  v_old_cursor := v_old->'through'->>'cursor';
  v_old_digest := v_old->'through'->>'digest';
  v_new_cursor := v_through->>'cursor';
  v_new_digest := v_through->>'digest';
  IF v_new_cursor !~ v_cursor_re OR v_new_digest !~ v_hash_re
     OR v_old_cursor !~ v_cursor_re OR v_old_digest !~ v_hash_re THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  IF v_new_cursor::numeric < v_old_cursor::numeric
     OR (v_new_cursor::numeric = v_old_cursor::numeric AND v_new_digest IS DISTINCT FROM v_old_digest) THEN
    RAISE EXCEPTION 'portability_import_refresh_authority denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs
  SET import_authority = jsonb_set(import_authority, '{through}', v_through, true),
      through_cursor = v_new_cursor::numeric,
      through_digest = v_new_digest
  WHERE id = p_job
    AND workspace_id = v_ws
    AND fence = p_fence;
END;
$$;

ALTER FUNCTION public.portability_import_context(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_finish_stage(uuid, integer, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_rows(uuid, integer, text, bigint, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_register_attachment(uuid, integer, text, uuid, uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_refresh_authority(uuid, integer, jsonb) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_import_context(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_finish_stage(uuid, integer, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_rows(uuid, integer, text, bigint, integer)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_register_attachment(uuid, integer, text, uuid, uuid, uuid, text)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_refresh_authority(uuid, integer, jsonb)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_import_context(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_finish_stage(uuid, integer, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_rows(uuid, integer, text, bigint, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_register_attachment(uuid, integer, text, uuid, uuid, uuid, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_refresh_authority(uuid, integer, jsonb) TO osc_job;

COMMENT ON COLUMN public.portability_jobs.import_stage_receipt IS
  'Private frozen stage counts and file bytes. Not a customer job field.';


-- Section: replay.sql
-- Job-only mapped tombstone association. Persisted before the external append.

ALTER TABLE public.portability_mapped_intents
  ADD COLUMN target_subject jsonb,
  ADD COLUMN source_requested_at timestamptz,
  ADD COLUMN replay_completed boolean NOT NULL DEFAULT false;

ALTER TABLE public.portability_mapped_intents
  ADD CONSTRAINT portability_mapped_intents_target_subject_check
  CHECK (
    target_subject IS NULL
    OR (
      jsonb_typeof(target_subject) = 'object'
      AND pg_catalog.octet_length(target_subject::text) <= 1024
    )
  );

CREATE FUNCTION public.portability_import_mapped_intent_id(
  p_job uuid,
  p_source uuid,
  p_workspace uuid
) RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH raw AS (
    SELECT pg_catalog.substring(
      pg_catalog.sha256(
        pg_catalog.convert_to('opensitechat.portability.mapped-tombstone.v1', 'UTF8')
        || '\x00'::bytea
        || pg_catalog.convert_to(p_job::text, 'UTF8')
        || '\x00'::bytea
        || pg_catalog.convert_to(p_source::text, 'UTF8')
        || '\x00'::bytea
        || pg_catalog.convert_to(p_workspace::text, 'UTF8')
      )
      , 1, 16
    ) AS b
  ),
  marked AS (
    SELECT pg_catalog.set_byte(
      pg_catalog.set_byte(b, 6, (pg_catalog.get_byte(b, 6) & 15) | 128),
      8,
      (pg_catalog.get_byte(b, 8) & 63) | 128
    ) AS b
    FROM raw
  )
  SELECT (
    pg_catalog.substring(hex, 1, 8) || '-' ||
    pg_catalog.substring(hex, 9, 4) || '-' ||
    pg_catalog.substring(hex, 13, 4) || '-' ||
    pg_catalog.substring(hex, 17, 4) || '-' ||
    pg_catalog.substring(hex, 21, 12)
  )::uuid
  FROM (
    SELECT pg_catalog.encode(b, 'hex') AS hex FROM marked
  ) AS shaped;
$$;

CREATE FUNCTION public.portability_import_associate_intent(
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
  v_mode text;
  j public.portability_jobs%ROWTYPE;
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
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0
     OR p_source_record IS NULL OR p_target_intent IS NULL
     OR jsonb_typeof(p_source_record) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_target_intent) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(p_source_record::text) > 65536
     OR pg_catalog.octet_length(p_target_intent::text) > 8192 THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  SELECT probe.workspace_id INTO v_ws
  FROM public.portability_jobs AS probe
  WHERE probe.id = p_job AND probe.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'importing'
  FOR UPDATE;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.portability_temp_budget WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'running'
     OR j.phase NOT IN ('objects', 'apply')
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.import_stage_receipt IS NULL
     OR j.import_authority IS NULL
     OR j.source_workspace_id IS NULL
     OR j.through_cursor IS NULL
     OR j.through_digest IS NULL THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships AS m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
  ) THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_source_record) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['intent', 'receipt']::text[] THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  v_intent := p_source_record->'intent';
  v_receipt := p_source_record->'receipt';
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_intent) AS k;
  IF v_keys IS DISTINCT FROM ARRAY[
    'command_key_id', 'deleted_command_hashes', 'id', 'origin_id',
    'requested_at', 'subject', 'version', 'workspace_id'
  ]::text[] OR v_intent->>'version' IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_receipt) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor', 'digest', 'ledger_id']::text[] THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  IF (v_intent->>'id') !~ v_uuid_re
     OR (v_intent->>'origin_id') !~ v_uuid_re
     OR (v_intent->>'workspace_id') !~ v_uuid_re
     OR (v_intent->>'command_key_id') !~ v_uuid_re
     OR (v_receipt->>'ledger_id') !~ v_uuid_re
     OR (v_receipt->>'cursor') !~ v_cursor_re
     OR (v_receipt->>'digest') !~ v_hash_re
     OR jsonb_typeof(v_intent->'deleted_command_hashes') IS DISTINCT FROM 'array'
     OR jsonb_array_length(v_intent->'deleted_command_hashes') > 1000 THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(v_intent->'deleted_command_hashes') AS h(item)
    GROUP BY h.item
    HAVING pg_catalog.count(*) > 1 OR h.item !~ v_hash_re
  ) THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  IF (v_intent->>'origin_id')::uuid IS DISTINCT FROM (j.import_authority->>'sourceOriginId')::uuid
     OR (v_intent->>'workspace_id')::uuid IS DISTINCT FROM j.source_workspace_id
     OR (v_intent->>'workspace_id')::uuid IS DISTINCT FROM (j.import_authority->>'sourceWorkspaceId')::uuid
     OR (v_receipt->>'ledger_id')::uuid IS DISTINCT FROM (j.import_authority->>'sourceLedgerId')::uuid
     OR (v_receipt->>'ledger_id')::uuid IS DISTINCT FROM j.source_ledger_id THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  IF (v_receipt->>'cursor')::numeric > j.through_cursor
     OR (
       (v_receipt->>'cursor')::numeric = j.through_cursor
       AND v_receipt->>'digest' IS DISTINCT FROM j.through_digest
     ) THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  v_subject := v_intent->'subject';
  IF jsonb_typeof(v_subject) IS DISTINCT FROM 'object' OR v_subject->>'kind' IS NULL THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;
  IF v_subject->>'kind' = 'workspace' THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  ELSIF v_subject->>'kind' = 'visitor' THEN
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['kind', 'visitor_id']::text[]
       OR (v_subject->>'visitor_id') !~ v_uuid_re THEN
      RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
    END IF;
    v_entity := 'visitors';
    v_source_id := v_subject->>'visitor_id';
  ELSIF v_subject->>'kind' = 'range' THEN
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['conversation_id', 'cutoff', 'kind', 'through_seq']::text[]
       OR (v_subject->>'conversation_id') !~ v_uuid_re
       OR (v_subject->>'through_seq') !~ v_seq_re
       OR ((v_subject->>'through_seq')::numeric > 9223372036854775807) THEN
      RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
    END IF;
    PERFORM public.portability_import_timestamp(v_subject->>'cutoff');
    v_entity := 'conversations';
    v_source_id := v_subject->>'conversation_id';
  ELSE
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  SELECT m.target_id INTO v_target_id
  FROM public.portability_idmaps AS m
  WHERE m.job_id = p_job
    AND m.workspace_id = v_ws
    AND m.entity = v_entity
    AND m.source_scope = j.source_workspace_id
    AND m.source_id = v_source_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_target_intent) AS k;
  IF v_keys IS DISTINCT FROM ARRAY[
    'command_key_id', 'deleted_command_hashes', 'id', 'origin_id',
    'requested_at', 'subject', 'version', 'workspace_id'
  ]::text[]
     OR p_target_intent->>'version' IS DISTINCT FROM '1'
     OR (p_target_intent->>'id') !~ v_uuid_re
     OR (p_target_intent->>'origin_id') !~ v_uuid_re
     OR (p_target_intent->>'command_key_id') !~ v_uuid_re
     OR (p_target_intent->>'workspace_id')::uuid IS DISTINCT FROM v_ws
     OR jsonb_typeof(p_target_intent->'deleted_command_hashes') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_target_intent->'deleted_command_hashes') IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'invalid import proof' USING ERRCODE = '22023';
  END IF;

  v_requested := pg_catalog.to_char(
    pg_catalog.date_trunc('milliseconds', j.created_at AT TIME ZONE 'UTC'),
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  );
  IF p_target_intent->>'requested_at' IS DISTINCT FROM v_requested THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  v_target_subject := p_target_intent->'subject';
  IF v_entity = 'visitors' THEN
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_target_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['kind', 'visitor_id']::text[]
       OR v_target_subject->>'kind' IS DISTINCT FROM 'visitor'
       OR (v_target_subject->>'visitor_id')::uuid IS DISTINCT FROM v_target_id THEN
      RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(v_target_subject) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['conversation_id', 'cutoff', 'kind', 'through_seq']::text[]
       OR v_target_subject->>'kind' IS DISTINCT FROM 'range'
       OR (v_target_subject->>'conversation_id')::uuid IS DISTINCT FROM v_target_id
       OR v_target_subject->>'cutoff' IS DISTINCT FROM v_subject->>'cutoff'
       OR v_target_subject->>'through_seq' IS DISTINCT FROM v_subject->>'through_seq' THEN
      RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_source_intent := (v_intent->>'id')::uuid;
  v_source_at := public.portability_import_timestamp(v_intent->>'requested_at');
  v_expected := public.portability_import_mapped_intent_id(p_job, v_source_intent, v_ws);
  IF (p_target_intent->>'id')::uuid IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'portability_import_associate_intent denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.portability_mapped_intents
  WHERE job_id = p_job AND source_intent = v_source_intent
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.workspace_id = v_ws
       AND v_existing.target_intent = v_expected
       AND v_existing.source_receipt_cursor = (v_receipt->>'cursor')::numeric
       AND v_existing.source_receipt_digest = v_receipt->>'digest'
       AND v_existing.target_subject = v_target_subject
       AND v_existing.source_requested_at IS NOT DISTINCT FROM v_source_at THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'mapped intent changed' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.portability_mapped_intents (
    job_id, workspace_id, source_intent, target_intent,
    source_receipt_cursor, source_receipt_digest,
    target_subject, source_requested_at, replay_completed
  ) VALUES (
    p_job, v_ws, v_source_intent, v_expected,
    (v_receipt->>'cursor')::numeric, v_receipt->>'digest',
    v_target_subject, v_source_at, false
  );
END;
$$;

CREATE FUNCTION public.portability_import_replayed(
  p_job uuid,
  p_fence integer,
  p_target_intent uuid
) RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  j public.portability_jobs%ROWTYPE;
  v_map public.portability_mapped_intents%ROWTYPE;
  v_row public.portability_rows%ROWTYPE;
  v_floor bigint;
  v_public bigint;
  v_min bigint;
  v_min_public bigint;
  v_epoch integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_fence < 0 OR p_target_intent IS NULL THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  SELECT probe.workspace_id INTO v_ws
  FROM public.portability_jobs AS probe
  WHERE probe.id = p_job AND probe.workspace_id = public.tenant_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'importing'
  FOR UPDATE;
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted' THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.portability_temp_budget WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'running'
     OR j.phase NOT IN ('objects', 'apply')
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.import_stage_receipt IS NULL THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships AS m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
  ) THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_map
  FROM public.portability_mapped_intents
  WHERE job_id = p_job
    AND workspace_id = v_ws
    AND target_intent = p_target_intent
  FOR UPDATE;
  IF NOT FOUND OR v_map.target_subject IS NULL THEN
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  IF v_map.target_subject->>'kind' = 'visitor' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.privacy_jobs AS pj
      WHERE pj.id = p_target_intent
        AND pj.workspace_id = v_ws
        AND pj.state = 'completed'
        AND pj.receipt IS NOT NULL
        AND pj.subject_kind = 'visitor'
        AND pj.subject_id = (v_map.target_subject->>'visitor_id')::uuid
    ) THEN
      RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
    END IF;
  ELSIF v_map.target_subject->>'kind' = 'range' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.privacy_jobs AS pj
      WHERE pj.id = p_target_intent
        AND pj.workspace_id = v_ws
        AND pj.state = 'completed'
        AND pj.receipt IS NOT NULL
        AND pj.subject_kind = 'range'
        AND pj.subject_id = (v_map.target_subject->>'conversation_id')::uuid
        AND pj.cutoff IS NOT DISTINCT FROM public.portability_import_timestamp(v_map.target_subject->>'cutoff')
        AND pj.through_seq = (v_map.target_subject->>'through_seq')::bigint
    ) THEN
      RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
    END IF;

    IF v_map.replay_completed IS NOT TRUE THEN
      SELECT * INTO v_row
      FROM public.portability_rows AS r
      WHERE r.job_id = p_job
        AND r.workspace_id = v_ws
        AND r.entity = 'conversations'
        AND r.target_id = (v_map.target_subject->>'conversation_id')::uuid
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
      END IF;

      SELECT pg_catalog.min((m.payload->>'seq')::bigint) INTO v_min
      FROM public.portability_rows AS m
      WHERE m.job_id = p_job
        AND m.workspace_id = v_ws
        AND m.entity = 'messages'
        AND m.conversation_id = v_row.target_id;

      IF v_min IS NULL THEN
        v_floor := (v_row.payload->>'next_seq')::bigint - 1;
      ELSE
        v_floor := v_min - 1;
      END IF;
      v_floor := GREATEST((v_row.payload->>'retention_floor')::bigint, v_floor);

      SELECT pg_catalog.min((m.payload->>'public_seq')::bigint) INTO v_min_public
      FROM public.portability_rows AS m
      WHERE m.job_id = p_job
        AND m.workspace_id = v_ws
        AND m.entity = 'messages'
        AND m.conversation_id = v_row.target_id
        AND m.payload->>'public_seq' IS NOT NULL
        AND jsonb_typeof(m.payload->'public_seq') IS DISTINCT FROM 'null';

      IF v_min_public IS NULL THEN
        v_public := (v_row.payload->>'last_public_seq')::bigint;
      ELSE
        v_public := v_min_public - 1;
      END IF;
      v_public := GREATEST((v_row.payload->>'public_retention_floor')::bigint, v_public);
      v_epoch := (v_row.payload->>'visibility_epoch')::integer + 1;

      UPDATE public.portability_rows
      SET payload = jsonb_set(
        jsonb_set(
          jsonb_set(payload, '{retention_floor}', pg_catalog.to_jsonb(v_floor::text), true),
          '{public_retention_floor}', pg_catalog.to_jsonb(v_public::text), true
        ),
        '{visibility_epoch}', pg_catalog.to_jsonb(v_epoch), true
      )
      WHERE job_id = p_job
        AND workspace_id = v_ws
        AND entity = 'conversations'
        AND target_id = v_row.target_id;
    END IF;
  ELSE
    RAISE EXCEPTION 'portability_import_replayed denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_mapped_intents
  SET replay_completed = true
  WHERE job_id = p_job
    AND workspace_id = v_ws
    AND target_intent = p_target_intent;
END;
$$;

ALTER FUNCTION public.portability_import_mapped_intent_id(uuid, uuid, uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_associate_intent(uuid, integer, jsonb, jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_replayed(uuid, integer, uuid) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_import_mapped_intent_id(uuid, uuid, uuid)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_associate_intent(uuid, integer, jsonb, jsonb)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_replayed(uuid, integer, uuid)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_import_associate_intent(uuid, integer, jsonb, jsonb) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_import_replayed(uuid, integer, uuid) TO osc_job;


-- Section: privacy-progress.sql
-- Literal additive replacement of 0044 purge wrapper: report actual bounded deletions.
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
      AND pj.kind = 'import'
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


-- Section: export-revocation-context.sql
CREATE OR REPLACE FUNCTION public.portability_revoke_exports()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_previous_workspace text := pg_catalog.current_setting('app.workspace_id', true);
BEGIN
  -- This fixed trigger can run during global job claims. Scope its existing
  -- object-deletion writes to the trusted triggering row, then restore caller context.
  PERFORM pg_catalog.set_config('app.workspace_id', NEW.workspace_id::text, true);
  UPDATE public.portability_jobs pj
  SET state = 'revoked',
      phase = 'cleanup',
      lease_until = NULL,
      due_at = pg_catalog.clock_timestamp(),
      finished_at = NULL
  WHERE pj.workspace_id = NEW.workspace_id
    AND pj.kind = 'export'
    AND NOT (pj.state = 'revoked' AND pj.phase = 'done');

  UPDATE public.portability_objects o
  SET state = 'deleting'
  FROM public.portability_jobs pj
  WHERE o.workspace_id = NEW.workspace_id
    AND o.job_id = pj.id
    AND o.workspace_id = pj.workspace_id
    AND pj.kind = 'export'
    AND pj.state = 'revoked'
    AND pj.phase = 'cleanup'
    AND o.state IN ('registered', 'ready');

  INSERT INTO public.privacy_object_deletions (job_id, workspace_id, object_key, done)
  SELECT NEW.id, NEW.workspace_id, o.object_key, false
  FROM public.portability_objects o
  JOIN public.portability_jobs pj
    ON pj.id = o.job_id AND pj.workspace_id = o.workspace_id
  WHERE o.workspace_id = NEW.workspace_id
    AND pj.kind = 'export'
    AND pj.state = 'revoked'
    AND o.state <> 'deleted'
    AND NOT EXISTS (
      SELECT 1 FROM public.privacy_object_deletions d
      WHERE d.job_id = NEW.id AND d.workspace_id = NEW.workspace_id AND d.object_key = o.object_key
    )
  LIMIT 500;
  PERFORM pg_catalog.set_config('app.workspace_id', COALESCE(v_previous_workspace, ''), true);
  RETURN NEW;
END;
$$;
