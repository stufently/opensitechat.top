-- 0048-free-quotas
-- Static copies of the current portability functions whose authoritative
-- workspace mode rejected SaaS. Replay, fences, and ledger proof are unchanged.
-- SaaS upload and export spool room is 1 GiB per workspace. Global temp budget stays shared.

CREATE OR REPLACE FUNCTION public.portability_quota_admitted(
  p_job uuid,
  p_reservation uuid,
  p_bytes bigint
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_mode text;
  v_life text;
  v_kind text;
  v_reservation uuid;
  v_cap bigint;
  v_protocol jsonb;
  v_initial text;
  v_bound text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RETURN false;
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_reservation IS NULL OR p_bytes IS NULL
     OR p_bytes <= 0 OR p_bytes > 10804527104 THEN
    RETURN false;
  END IF;
  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws;
  IF v_mode NOT IN ('selfhosted', 'saas') OR v_life IS DISTINCT FROM 'active' THEN
    RETURN false;
  END IF;
  SELECT j.kind, j.quota_reservation_id, j.temporary_byte_cap, j.protocol_quota
  INTO v_kind, v_reservation, v_cap, v_protocol
  FROM public.portability_jobs j
  WHERE j.id = p_job AND j.workspace_id = v_ws;
  IF NOT FOUND OR v_kind IS DISTINCT FROM 'upload'
     OR v_reservation IS DISTINCT FROM p_reservation
     OR v_cap IS DISTINCT FROM p_bytes
     OR v_protocol IS NULL
     OR jsonb_typeof(v_protocol) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;
  v_initial := v_protocol->>'initialArchiveHash';
  v_bound := v_protocol->>'boundArchiveHash';
  IF v_protocol->>'state' IS DISTINCT FROM 'reserved'
     OR v_protocol->>'kind' IS DISTINCT FROM 'upload'
     OR v_protocol->>'reservationId' IS DISTINCT FROM p_reservation::text
     OR v_protocol->>'selectedCap' IS DISTINCT FROM p_bytes::text
     OR (v_initial IS NOT NULL AND v_initial !~ '^[0-9a-f]{64}$')
     OR (v_bound IS NOT NULL AND v_bound !~ '^[0-9a-f]{64}$') THEN
    RETURN false;
  END IF;
  RETURN true;
END;
$$;

ALTER FUNCTION public.portability_quota_admitted(uuid, uuid, bigint) OWNER TO osc_privacy;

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
  v_w_held numeric;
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
  IF NOT FOUND OR v_life IS DISTINCT FROM 'active' OR v_mode NOT IN ('selfhosted', 'saas') THEN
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
  IF v_mode = 'saas' THEN
    SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_w_held
    FROM public.portability_jobs q
    WHERE q.workspace_id = v_ws
      AND q.kind IN ('upload', 'export')
      AND q.temporary_byte_cap IS NOT NULL
      AND q.temporary_byte_cap > 0;
    v_room := least(v_room, 1073741824::numeric - v_w_held);
  END IF;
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

ALTER FUNCTION public.portability_selfhost_quota_up_to(uuid, text, bigint, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_selfhost_quota_bind(
  p_job uuid,
  p_reservation uuid,
  p_hash text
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
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_reservation IS NULL
     OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas')
     OR v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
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
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  IF j.kind NOT IN ('upload', 'export', 'import') THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_life = 'importing' AND j.kind IS DISTINCT FROM 'import' THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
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
  IF j.protocol_quota IS NULL
     OR j.quota_reservation_id IS NULL
     OR j.quota_reservation_id IS DISTINCT FROM p_reservation
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM p_reservation::text THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;
  IF j.protocol_quota->>'state' = 'released' THEN
    RAISE EXCEPTION 'released reservation' USING ERRCODE = '42501';
  END IF;
  IF j.protocol_quota->>'state' NOT IN ('reserved', 'committed') THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;
  IF j.protocol_quota->>'initialArchiveHash' IS NOT NULL
     AND j.protocol_quota->>'initialArchiveHash' IS DISTINCT FROM p_hash THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF j.protocol_quota->>'boundArchiveHash' IS NOT NULL THEN
    IF j.protocol_quota->>'boundArchiveHash' = p_hash THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF j.protocol_quota->>'state' IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET protocol_quota = jsonb_set(q.protocol_quota, '{boundArchiveHash}', to_jsonb(p_hash), true)
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.quota_reservation_id = p_reservation
    AND q.protocol_quota->>'state' = 'reserved'
    AND q.protocol_quota->>'reservationId' = p_reservation::text
    AND q.protocol_quota->>'boundArchiveHash' IS NULL
    AND (
      q.protocol_quota->>'initialArchiveHash' IS NULL
      OR q.protocol_quota->>'initialArchiveHash' = p_hash
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_selfhost_quota_bind(uuid, uuid, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_selfhost_quota_commit(
  p_job uuid,
  p_reservation uuid,
  p_actual bigint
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
  j public.portability_jobs%ROWTYPE;
  v_dim text;
  v_cap bigint;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_reservation IS NULL
     OR p_actual IS NULL OR p_actual < 0 THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas')
     OR v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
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
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  IF j.kind NOT IN ('upload', 'export', 'import') THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_life = 'importing' AND j.kind IS DISTINCT FROM 'import' THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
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
  IF j.protocol_quota IS NULL
     OR j.quota_reservation_id IS NULL
     OR j.quota_reservation_id IS DISTINCT FROM p_reservation
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM p_reservation::text THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;

  IF j.protocol_quota->>'state' = 'committed' THEN
    IF j.protocol_quota->>'actualBytes' = p_actual::text THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF j.protocol_quota->>'state' IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;
  IF j.protocol_quota->>'boundArchiveHash' IS NULL
     OR j.protocol_quota->>'boundArchiveHash' !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;

  IF j.kind = 'import' AND j.temporary_byte_cap IS NULL THEN
    v_dim := j.protocol_quota #>> '{dimensions,materializedBytes}';
    IF v_dim IS NULL OR v_dim !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
    END IF;
    BEGIN
      v_cap := v_dim::bigint;
    EXCEPTION
      WHEN numeric_value_out_of_range THEN
        RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
    END;
  ELSIF j.temporary_byte_cap IS NOT NULL THEN
    v_cap := j.temporary_byte_cap;
  ELSE
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;
  IF p_actual > v_cap THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  UPDATE public.portability_jobs q
  SET protocol_quota = jsonb_set(
        jsonb_set(q.protocol_quota, '{actualBytes}', to_jsonb(p_actual::text), true),
        '{state}', to_jsonb('committed'::text), true
      )
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.quota_reservation_id = p_reservation
    AND q.temporary_byte_cap IS NOT DISTINCT FROM j.temporary_byte_cap
    AND q.protocol_quota->>'state' = 'reserved'
    AND q.protocol_quota->>'boundArchiveHash' ~ '^[0-9a-f]{64}$';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_selfhost_quota_commit(uuid, uuid, bigint) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_selfhost_quota_release(
  p_job uuid,
  p_reservation uuid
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
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_reservation IS NULL THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR v_mode NOT IN ('selfhosted', 'saas')
     OR v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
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
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  IF j.kind NOT IN ('upload', 'export', 'import') THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_life = 'importing' AND j.kind IS DISTINCT FROM 'import' THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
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
  IF j.protocol_quota IS NULL
     OR j.quota_reservation_id IS NULL
     OR j.quota_reservation_id IS DISTINCT FROM p_reservation
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM p_reservation::text THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;
  IF j.phase NOT IN ('cleanup', 'done')
     OR j.state NOT IN ('completed', 'failed', 'cancelled', 'revoked', 'cleaning') THEN
    RAISE EXCEPTION 'portability cleanup refused' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.portability_objects o
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
      AND o.state <> 'deleted'
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_writers w
    WHERE w.job_id = p_job
      AND w.workspace_id = v_ws
      AND w.state IN ('writing', 'unknown')
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_mapped_intents i
    WHERE i.job_id = p_job
      AND i.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_rows r
    WHERE r.job_id = p_job
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_idmaps d
    WHERE d.job_id = p_job
  ) THEN
    RAISE EXCEPTION 'portability cleanup refused' USING ERRCODE = '42501';
  END IF;

  IF j.protocol_quota->>'state' = 'released' AND j.temporary_byte_cap IS NULL THEN
    RETURN;
  END IF;
  IF j.protocol_quota->>'state' NOT IN ('reserved', 'committed', 'released') THEN
    RAISE EXCEPTION 'foreign reservation' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET temporary_byte_cap = NULL,
      protocol_quota = jsonb_set(q.protocol_quota, '{state}', to_jsonb('released'::text), true)
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.quota_reservation_id = p_reservation
    AND q.phase IN ('cleanup', 'done')
    AND q.state IN ('completed', 'failed', 'cancelled', 'revoked', 'cleaning')
    AND q.protocol_quota->>'reservationId' = p_reservation::text
    AND q.protocol_quota->>'state' IN ('reserved', 'committed', 'released')
    AND (
      q.protocol_quota->>'state' IS DISTINCT FROM 'released'
      OR q.temporary_byte_cap IS NOT NULL
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_selfhost_quota_release(uuid, uuid) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_selfhost_quota_preview(p_dimensions jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_dimensions jsonb;
  v_kind text;
  v_ws uuid;
  v_mode text;
  v_life text;
  v_limit bigint;
  v_held numeric;
  v_w_held numeric;
  v_needed numeric;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'tenant role required' USING ERRCODE = '42501';
  END IF;
  v_dimensions := public.portability_quota_dimensions(p_dimensions);
  v_kind := v_dimensions->>'kind';
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
  END IF;

  SELECT w.mode, w.lifecycle INTO v_mode, v_life
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas')
     OR v_life NOT IN ('active', 'importing')
     OR (v_life = 'importing' AND v_kind IS DISTINCT FROM 'import') THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
  END IF;

  IF v_kind = 'import' THEN
    RETURN jsonb_build_object('allowed', cardinality(public.quota_dimensions_violations(v_dimensions))=0, 'violations', to_jsonb(public.quota_dimensions_violations(v_dimensions)));
  END IF;

  SELECT b.byte_limit INTO v_limit
  FROM public.portability_temp_budget b
  WHERE b.singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;
  SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_held
  FROM public.portability_jobs q
  WHERE q.temporary_byte_cap IS NOT NULL
    AND q.temporary_byte_cap > 0;
  v_needed := (v_dimensions->>'temporaryBytes')::numeric;
  IF v_mode = 'saas' AND v_kind IN ('upload', 'export') THEN
    SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_w_held
    FROM public.portability_jobs q
    WHERE q.workspace_id = v_ws
      AND q.kind IN ('upload', 'export')
      AND q.temporary_byte_cap IS NOT NULL
      AND q.temporary_byte_cap > 0;
    IF v_needed > least(v_limit::numeric - v_held, 1073741824::numeric - v_w_held) THEN
      RETURN jsonb_build_object('allowed', false, 'violations', jsonb_build_array('TEMPORARY_CAPACITY'));
    END IF;
  ELSIF v_needed > v_limit::numeric - v_held THEN
    RETURN jsonb_build_object('allowed', false, 'violations', jsonb_build_array('TEMPORARY_CAPACITY'));
  END IF;
  RETURN jsonb_build_object('allowed', true, 'violations', jsonb_build_array());
END;
$$;

ALTER FUNCTION public.portability_selfhost_quota_preview(jsonb) OWNER TO osc_privacy;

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
  v_violations text[];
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas')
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

  v_violations := public.quota_dimensions_violations(v_dimensions);
  IF cardinality(v_violations)>0 THEN
    RAISE EXCEPTION 'quota_exceeded:%',v_violations[1] USING ERRCODE='P0001';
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

ALTER FUNCTION public.portability_selfhost_quota_reserve(uuid, jsonb, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_admit(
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

  IF v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_admit(uuid, integer, jsonb) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_stage(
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

  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_stage(uuid, integer, text, bigint, jsonb) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_seal(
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

  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_seal(uuid, integer, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_activate(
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

  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_activate(uuid, integer, uuid, uuid, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_quota_committed(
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

  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_quota_committed(uuid, uuid, bigint) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_bind_attachment(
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

  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

CREATE OR REPLACE FUNCTION public.portability_import_context(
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') OR v_life NOT IN ('active', 'importing') THEN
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

ALTER FUNCTION public.portability_import_context(uuid, integer) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_finish_stage(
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_finish_stage(uuid, integer, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_rows(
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
    WHERE w.id = v_ws AND w.mode IN ('selfhosted', 'saas') AND w.lifecycle IN ('active', 'importing')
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

ALTER FUNCTION public.portability_import_rows(uuid, integer, text, bigint, integer) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_register_attachment(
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_register_attachment(uuid, integer, text, uuid, uuid, uuid, text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_refresh_authority(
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_refresh_authority(uuid, integer, jsonb) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_associate_intent(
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_associate_intent(uuid, integer, jsonb, jsonb) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.portability_import_replayed(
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
  IF NOT FOUND OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_import_replayed(uuid, integer, uuid) OWNER TO osc_privacy;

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
     OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_request_replay(uuid,uuid,uuid,text,text) OWNER TO osc_privacy;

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
     OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_replay_context(uuid,integer) OWNER TO osc_privacy;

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
  IF NOT FOUND OR v_life IS DISTINCT FROM 'active' OR v_mode NOT IN ('selfhosted', 'saas') THEN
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

ALTER FUNCTION public.portability_settle_temporary_hold(uuid,integer) OWNER TO osc_privacy;


-- Anonymous monthly totals survive physical conversation and workspace deletion.
CREATE TABLE public.quota_dialog_months (
 workspace_id uuid NOT NULL, month text NOT NULL CHECK(month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
 count bigint NOT NULL CHECK(count>=0), PRIMARY KEY(workspace_id,month)
);
ALTER TABLE public.quota_dialog_months OWNER TO osc_privacy;
ALTER TABLE public.quota_dialog_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quota_dialog_months FORCE ROW LEVEL SECURITY;
CREATE POLICY quota_month_scope ON public.quota_dialog_months TO osc_privacy
 USING(workspace_id=public.tenant_id()) WITH CHECK(workspace_id=public.tenant_id());
REVOKE ALL ON public.quota_dialog_months FROM PUBLIC,osc_tenant,osc_auth,osc_job,osc_realtime;
GRANT SELECT(id,email) ON public."user" TO osc_privacy;

CREATE FUNCTION public.quota_utc_month(p_at timestamptz) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE y integer; m integer;
BEGIN
 y:=extract(year FROM p_at AT TIME ZONE 'UTC')::integer;
 IF y<0 THEN y:=y+1; END IF;
 m:=extract(month FROM p_at AT TIME ZONE 'UTC')::integer;
 IF y IS NULL OR y<0 OR y>9999 THEN RAISE EXCEPTION 'unsupported quota month' USING ERRCODE='22023'; END IF;
 RETURN lpad(y::text,4,'0')||'-'||lpad(m::text,2,'0');
END;$$;
ALTER FUNCTION public.quota_utc_month(timestamptz) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_utc_month(timestamptz) FROM PUBLIC,osc_auth,osc_realtime;
GRANT EXECUTE ON FUNCTION public.quota_utc_month(timestamptz) TO osc_tenant,osc_job;
INSERT INTO public.quota_dialog_months(workspace_id,month,count)
 SELECT workspace_id,public.quota_utc_month(created_at),count(*) FROM public.conversations GROUP BY 1,2;

CREATE FUNCTION public.quota_usage_snapshot(p_exclude_job uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE w uuid:=public.tenant_id(); mode text; life text; v_month text:=public.quota_utc_month(now());
 sites bigint; staff bigint; files numeric; sources bigint; chunks bigint; dialogs bigint; held jsonb;
BEGIN
 IF current_user IS DISTINCT FROM 'osc_privacy' OR w IS NULL THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
 SELECT x.mode,x.lifecycle INTO mode,life FROM public.workspaces x WHERE x.id=w;
 IF NOT FOUND OR life NOT IN ('active','importing') THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
 IF p_exclude_job IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM public.portability_jobs j JOIN public.memberships m ON m.id=j.requester_membership_id AND m.workspace_id=w AND m.state='active' AND m.role IN('owner','admin')
  WHERE j.id=p_exclude_job AND j.workspace_id=w AND life='importing' AND j.kind='import' AND j.state='running'
   AND j.phase IN('objects','apply') AND j.lease_until>clock_timestamp() AND j.import_stage_receipt IS NOT NULL
   AND j.import_authority IS NOT NULL AND j.protocol_quota->>'state' IN('reserved','committed')
   AND j.protocol_quota->>'reservationId'=j.quota_reservation_id::text AND j.protocol_quota->>'kind'='import'
 ) THEN RAISE EXCEPTION 'quota exclusion denied' USING ERRCODE='42501'; END IF;
 SELECT count(*) INTO sites FROM public.sites WHERE workspace_id=w;
 SELECT (SELECT count(*) FROM public.memberships WHERE workspace_id=w AND state='active')+
  (SELECT count(DISTINCT lower(i.email)) FROM public.invitations i WHERE i.workspace_id=w AND i.accepted_at IS NULL AND i.expires_at>now()
   AND NOT EXISTS(SELECT 1 FROM public.memberships m JOIN public."user" u ON u.id=m.user_id WHERE m.workspace_id=w AND m.state='active' AND lower(u.email)=lower(i.email))) INTO staff;
 SELECT coalesce(sum(used_bytes+reserved_bytes),0) INTO files FROM public.storage_accounts WHERE workspace_id=w;
 SELECT count(*) INTO sources FROM public.knowledge_sources WHERE workspace_id=w;
 SELECT count(*) INTO chunks FROM public.knowledge_chunks WHERE workspace_id=w;
 SELECT greatest(coalesce((SELECT count FROM public.quota_dialog_months WHERE workspace_id=w AND quota_dialog_months.month=v_month),0),
  (SELECT count(*) FROM public.conversations WHERE workspace_id=w AND public.quota_utc_month(created_at)=v_month)) INTO dialogs;
 SELECT jsonb_build_object(
  'sites',coalesce(sum((j.protocol_quota->'dimensions'->>'sites')::bigint),0),
  'staff',coalesce(sum((j.protocol_quota->'dimensions'->>'invitations')::bigint),0),
  'storageBytes',coalesce(sum((j.protocol_quota->'dimensions'->>'materializedBytes')::numeric),0),
  'knowledgeSources',coalesce(sum((j.protocol_quota->'dimensions'->>'knowledgeSources')::bigint),0),
  'knowledgeChunks',coalesce(sum((j.protocol_quota->'dimensions'->>'knowledgeChunks')::bigint),0),
  'monthlyDialogs',coalesce(sum((SELECT coalesce(sum((d->>'count')::bigint),0) FROM jsonb_array_elements(j.protocol_quota->'dimensions'->'dialogsByUtcMonth') d WHERE d->>'month'=v_month)),0)
 ) INTO held FROM public.portability_jobs j WHERE j.workspace_id=w AND j.kind='import' AND j.protocol_quota->>'state'='reserved'
  AND (p_exclude_job IS NULL OR j.id<>p_exclude_job);
 RETURN jsonb_build_object('mode',mode,'month',v_month,'sites',(sites+(held->>'sites')::bigint)::text,
  'staff',(staff+(held->>'staff')::bigint)::text,'storageBytes',(files+(held->>'storageBytes')::numeric)::text,
  'knowledgeSources',(sources+(held->>'knowledgeSources')::bigint)::text,'knowledgeChunks',(chunks+(held->>'knowledgeChunks')::bigint)::text,
  'monthlyDialogs',(dialogs+(held->>'monthlyDialogs')::bigint)::text);
END;$$;
ALTER FUNCTION public.quota_usage_snapshot(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_usage_snapshot(uuid) FROM PUBLIC,osc_auth,osc_job,osc_realtime;
GRANT EXECUTE ON FUNCTION public.quota_usage_snapshot(uuid) TO osc_tenant;

CREATE FUNCTION public.quota_dimensions_violations(p_dimensions jsonb) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE d jsonb:=public.portability_quota_dimensions(p_dimensions); u jsonb; bad text[]:='{}'; k text; add numeric; cap numeric;
BEGIN
 u:=public.quota_usage_snapshot(NULL);
 IF u->>'mode'='selfhosted' OR d->>'kind'<>'import' THEN RETURN bad; END IF;
 FOREACH k IN ARRAY ARRAY['sites','staff','storageBytes','knowledgeSources','knowledgeChunks','monthlyDialogs'] LOOP
  add:=CASE k WHEN 'staff' THEN (d->>'invitations')::numeric WHEN 'storageBytes' THEN (d->>'materializedBytes')::numeric
   WHEN 'monthlyDialogs' THEN (SELECT coalesce(sum((v->>'count')::numeric),0) FROM jsonb_array_elements(d->'dialogsByUtcMonth') v WHERE v->>'month'=u->>'month')
   ELSE (d->>k)::numeric END;
  cap:=CASE k WHEN 'sites' THEN 1 WHEN 'staff' THEN 2 WHEN 'storageBytes' THEN 524288000 WHEN 'knowledgeSources' THEN 50 WHEN 'knowledgeChunks' THEN 8000 ELSE 500 END;
  IF add>0 AND (u->>k)::numeric+add>cap THEN bad:=array_append(bad,k); END IF;
 END LOOP;
 RETURN bad;
END;$$;
ALTER FUNCTION public.quota_dimensions_violations(jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_dimensions_violations(jsonb) FROM PUBLIC,osc_auth,osc_job,osc_realtime,osc_tenant;

CREATE FUNCTION public.quota_resource_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE w uuid:=NEW.workspace_id; mode text; life text; excluded uuid; u jsonb; k text; delta numeric:=0; cap numeric;
 mon text; n bigint; current_month text:=public.quota_utc_month(now()); existing boolean;
BEGIN
 -- Privileged migration/restore fixtures retain their existing authority; workload roles never gain an unscoped write.
 IF public.tenant_id() IS DISTINCT FROM w THEN
  IF session_user IN('osc_tenant','osc_auth','osc_job','osc_realtime') THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
  RETURN NEW;
 END IF;
 SELECT x.mode,x.lifecycle INTO mode,life FROM public.workspaces x WHERE x.id=w FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
 IF life='importing' THEN
  SELECT j.id INTO excluded FROM public.portability_jobs j WHERE j.workspace_id=w AND j.kind='import' AND j.state='running'
   AND j.phase IN('objects','apply') AND j.lease_until>clock_timestamp() AND j.import_stage_receipt IS NOT NULL
   AND j.import_authority IS NOT NULL AND j.protocol_quota->>'state' IN('reserved','committed') ORDER BY j.id LIMIT 1;
 END IF;
 IF TG_TABLE_NAME='conversations' THEN
  IF TG_OP='INSERT' THEN
   mon:=public.quota_utc_month(NEW.created_at);
   SELECT greatest(coalesce((SELECT count FROM public.quota_dialog_months q WHERE q.workspace_id=w AND q.month=mon),0),
    (SELECT count(*) FROM public.conversations c WHERE c.workspace_id=w AND public.quota_utc_month(c.created_at)=mon)) INTO n;
   IF mode='saas' AND mon=current_month THEN
    u:=public.quota_usage_snapshot(excluded);
    IF (u->>'monthlyDialogs')::bigint>=500 THEN RAISE EXCEPTION 'quota_exceeded:monthlyDialogs' USING ERRCODE='P0001'; END IF;
   END IF;
   INSERT INTO public.quota_dialog_months(workspace_id,month,count) VALUES(w,mon,n+1)
    ON CONFLICT(workspace_id,month) DO UPDATE SET count=EXCLUDED.count;
  ELSIF mode='saas' AND OLD.status IN('resolved','spam') AND NEW.status IN('open','pending') THEN
   u:=public.quota_usage_snapshot(excluded);
   IF (u->>'monthlyDialogs')::bigint>=500 THEN RAISE EXCEPTION 'quota_exceeded:monthlyDialogs' USING ERRCODE='P0001'; END IF;
  END IF;
  RETURN NEW;
 END IF;
 IF mode<>'saas' THEN RETURN NEW; END IF;
 CASE TG_TABLE_NAME
 WHEN 'sites' THEN k:='sites';delta:=1;cap:=1;
 WHEN 'knowledge_sources' THEN k:='knowledgeSources';delta:=1;cap:=50;
 WHEN 'knowledge_chunks' THEN k:='knowledgeChunks';delta:=1;cap:=8000;
 WHEN 'storage_accounts' THEN
  k:='storageBytes';cap:=524288000;
  delta:=NEW.used_bytes::numeric+NEW.reserved_bytes::numeric;
  IF TG_OP='UPDATE' THEN delta:=delta-OLD.used_bytes::numeric-OLD.reserved_bytes::numeric; END IF;
 WHEN 'memberships' THEN
  k:='staff';cap:=2;
  IF NEW.state='active' AND (TG_OP='INSERT' OR OLD.state<>'active') THEN
   SELECT EXISTS(SELECT 1 FROM public.memberships m WHERE m.workspace_id=w AND m.user_id=NEW.user_id AND m.state='active')
    OR EXISTS(SELECT 1 FROM public.invitations i JOIN public."user" v ON lower(v.email)=lower(i.email) WHERE v.id=NEW.user_id AND i.workspace_id=w AND i.accepted_at IS NULL AND i.expires_at>now()) INTO existing;
   IF NOT existing THEN delta:=1; END IF;
  END IF;
 WHEN 'invitations' THEN
  k:='staff';cap:=2;
  IF NEW.accepted_at IS NULL AND NEW.expires_at>now() THEN
   SELECT EXISTS(SELECT 1 FROM public.invitations i WHERE i.workspace_id=w AND i.id<>NEW.id AND lower(i.email)=lower(NEW.email) AND i.accepted_at IS NULL AND i.expires_at>now())
    OR EXISTS(SELECT 1 FROM public.memberships m JOIN public."user" v ON v.id=m.user_id WHERE m.workspace_id=w AND m.state='active' AND lower(v.email)=lower(NEW.email)) INTO existing;
   IF NOT existing AND (TG_OP='INSERT' OR OLD.accepted_at IS NOT NULL OR OLD.expires_at<=now() OR lower(OLD.email)<>lower(NEW.email)) THEN delta:=1; END IF;
  END IF;
 ELSE RETURN NEW;
 END CASE;
 IF delta>0 THEN
  u:=public.quota_usage_snapshot(excluded);
  IF (u->>k)::numeric+delta>cap THEN RAISE EXCEPTION 'quota_exceeded:%',k USING ERRCODE='P0001'; END IF;
 END IF;
 RETURN NEW;
END;$$;
ALTER FUNCTION public.quota_resource_guard() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_resource_guard() FROM PUBLIC,osc_tenant,osc_auth,osc_job,osc_realtime;
CREATE TRIGGER quota_sites BEFORE INSERT ON public.sites FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();
CREATE TRIGGER quota_memberships BEFORE INSERT OR UPDATE ON public.memberships FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();
CREATE TRIGGER quota_invitations BEFORE INSERT OR UPDATE ON public.invitations FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();
CREATE TRIGGER quota_sources BEFORE INSERT ON public.knowledge_sources FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();
CREATE TRIGGER quota_chunks BEFORE INSERT ON public.knowledge_chunks FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();
CREATE TRIGGER quota_files BEFORE INSERT OR UPDATE ON public.storage_accounts FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();
CREATE TRIGGER quota_dialogs BEFORE INSERT OR UPDATE OF status ON public.conversations FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();

-- Bootstrap supplies only the newly server-generated workspace scope, restoring the previous local context.
CREATE OR REPLACE FUNCTION public.create_workspace(p_user text,p_name text,p_mode text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE w uuid; prior text:=current_setting('app.workspace_id',true);
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public."user" WHERE id=p_user) THEN RAISE EXCEPTION 'Invalid user'; END IF;
 IF p_mode NOT IN('selfhosted','saas') THEN RAISE EXCEPTION 'Invalid mode'; END IF;
 INSERT INTO public.workspaces(name,mode,retention_days) VALUES(p_name,p_mode,CASE WHEN p_mode='saas' THEN 90 ELSE 365 END) RETURNING id INTO w;
 PERFORM set_config('app.workspace_id',w::text,true);
 INSERT INTO public.memberships(workspace_id,user_id,role) VALUES(w,p_user,'owner');
 PERFORM set_config('app.workspace_id',coalesce(prior,''),true);
 RETURN w;
END;$$;

CREATE FUNCTION public.quota_staff_email_occupied(p_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.memberships m JOIN public."user" u ON u.id=m.user_id
 WHERE m.workspace_id=public.tenant_id() AND m.state='active' AND lower(u.email)=lower(p_email));
$$;
ALTER FUNCTION public.quota_staff_email_occupied(text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_staff_email_occupied(text) FROM PUBLIC,osc_auth,osc_job,osc_realtime;
GRANT EXECUTE ON FUNCTION public.quota_staff_email_occupied(text) TO osc_tenant;

GRANT SELECT("emailVerified") ON public."user" TO osc_privacy;
CREATE FUNCTION public.quota_authenticated_invitee(p_user text,p_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public."user" u JOIN public.workspaces w ON w.id=public.tenant_id()
 WHERE u.id=p_user AND lower(u.email)=lower(p_email) AND w.lifecycle='active' AND (w.mode='selfhosted' OR u."emailVerified"));
$$;
ALTER FUNCTION public.quota_authenticated_invitee(text,text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_authenticated_invitee(text,text) FROM PUBLIC,osc_auth,osc_job,osc_realtime;
GRANT EXECUTE ON FUNCTION public.quota_authenticated_invitee(text,text) TO osc_tenant;

-- Private Task15 retention guard. Root appends this into 0048.
-- Registry signature: public.quota_retention_guard()
-- SECURITY INVOKER. Owner osc_privacy. Trigger-only EXECUTE.

CREATE FUNCTION public.quota_retention_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.mode = 'saas' AND NEW.retention_days > 90 THEN
      NEW.retention_days := 90;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.mode = 'saas' AND NEW.retention_days > 90
     AND (NEW.pending_retention_days IS NULL OR NEW.pending_retention_days > 90) THEN
    NEW.pending_retention_days := 90;
    NEW.retention_delete_after := pg_catalog.now() + interval '14 days';
    NEW.settings_version := OLD.settings_version + 1;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.quota_retention_guard() OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.quota_retention_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.quota_retention_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.quota_retention_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.quota_retention_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.quota_retention_guard() FROM osc_realtime;

DROP TRIGGER IF EXISTS quota_retention_guard ON public.workspaces;
CREATE TRIGGER quota_retention_guard
  BEFORE INSERT OR UPDATE OF mode, retention_days, pending_retention_days, retention_delete_after
  ON public.workspaces
  FOR EACH ROW
  EXECUTE FUNCTION public.quota_retention_guard();

UPDATE public.workspaces
   SET retention_days = retention_days
 WHERE mode = 'saas'
   AND retention_days > 90
   AND (pending_retention_days IS NULL OR pending_retention_days > 90);
