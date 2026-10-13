-- Task14 portability: bounded self-hosted archive jobs, snapshots and publication.
-- Cloud admission remains unavailable until the Free quota extension.

-- Private composed 0044 candidate. Foundation and bounded export fragments; not shared/released.

-- BEGIN 0044-portability.sql
-- 0044 portability foundation. Private, unexecuted, unreleased.
-- Does not alter 0001-0042 bytes. Does not publish import activation.
-- Search path for every function: pg_catalog, public, pg_temp.
-- app.workspace_id is tenant scope only. It is not a privilege.

DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_roles WHERE rolname = 'osc_privacy';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'osc_privacy missing' USING ERRCODE = '42501';
  END IF;
  IF r.rolcanlogin OR r.rolinherit OR r.rolsuper OR r.rolbypassrls
     OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication THEN
    RAISE EXCEPTION 'osc_privacy attributes are not fail-closed' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE roleid = 'osc_privacy'::regrole OR member = 'osc_privacy'::regrole
  ) THEN
    RAISE EXCEPTION 'Unsafe privacy role memberships' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE TABLE public.portability_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  kind text NOT NULL CHECK (kind IN ('upload', 'export', 'validate', 'import')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued', 'running', 'retrying', 'completed', 'failed', 'cancelled', 'revoked', 'cleaning'
  )),
  phase text NOT NULL DEFAULT 'admit' CHECK (phase IN (
    'admit', 'staging', 'objects', 'validate', 'apply', 'cleanup', 'done'
  )),
  requester_membership_id uuid NOT NULL,
  requester_hash text NOT NULL CHECK (requester_hash ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key uuid NOT NULL,
  site_ids uuid[] NOT NULL DEFAULT '{}',
  archive_ref uuid,
  archive_hash text CHECK (archive_hash IS NULL OR archive_hash ~ '^[0-9a-f]{64}$'),
  validation_job_id uuid,
  quota_reservation_id uuid,
  retirement_id uuid,
  source_workspace_id uuid,
  source_origin_id uuid,
  source_ledger_id uuid,
  required_from timestamptz,
  through_cursor numeric CHECK (through_cursor IS NULL OR through_cursor >= 0),
  through_digest text CHECK (through_digest IS NULL OR through_digest ~ '^[0-9a-f]{64}$'),
  lease_until timestamptz,
  fence integer NOT NULL DEFAULT 0 CHECK (fence >= 0),
  due_at timestamptz NOT NULL DEFAULT now(),
  processed_rows bigint NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  processed_bytes bigint NOT NULL DEFAULT 0 CHECK (processed_bytes >= 0),
  safe_error text CHECK (safe_error IS NULL OR safe_error ~ '^[A-Z0-9_]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  expires_at timestamptz,
  temporary_byte_cap bigint,
  CONSTRAINT portability_jobs_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT portability_jobs_idempotency_key UNIQUE (workspace_id, requester_membership_id, kind, idempotency_key),
  CONSTRAINT portability_jobs_validation_fk
    FOREIGN KEY (workspace_id, validation_job_id)
    REFERENCES public.portability_jobs (workspace_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT portability_jobs_validation_not_self CHECK (validation_job_id IS NULL OR validation_job_id <> id),
  CONSTRAINT portability_jobs_site_ids_no_null CHECK (array_position(site_ids, NULL) IS NULL),
  CONSTRAINT portability_jobs_source_tuple CHECK (
    (source_workspace_id IS NULL AND source_origin_id IS NULL AND source_ledger_id IS NULL)
    OR (source_workspace_id IS NOT NULL AND source_origin_id IS NOT NULL AND source_ledger_id IS NOT NULL)
  ),
  CONSTRAINT portability_jobs_temporary_byte_cap_check CHECK (
    temporary_byte_cap IS NULL
    OR (temporary_byte_cap > 0 AND temporary_byte_cap <= 10804527104)
  )
);

CREATE INDEX portability_jobs_claim_idx
  ON public.portability_jobs (due_at, id)
  WHERE state IN ('queued', 'running', 'retrying', 'cleaning', 'revoked');

CREATE INDEX portability_jobs_workspace_kind_idx
  ON public.portability_jobs (workspace_id, kind, state);

CREATE TABLE public.portability_workspace_turns (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces (id),
  last_claimed_at timestamptz
);

CREATE TABLE public.portability_rows (
  job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  entity text NOT NULL CHECK (entity IN (
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  )),
  ordinal bigint NOT NULL CHECK (ordinal >= 0),
  source_scope uuid NOT NULL,
  source_id text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 512),
  target_id uuid,
  site_id uuid,
  visitor_id uuid,
  conversation_id uuid,
  message_created_at timestamptz,
  tombstone_seq bigint CHECK (tombstone_seq IS NULL OR tombstone_seq >= 0),
  payload jsonb NOT NULL,
  applied boolean NOT NULL DEFAULT false,
  PRIMARY KEY (job_id, entity, ordinal),
  FOREIGN KEY (workspace_id, job_id)
    REFERENCES public.portability_jobs (workspace_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT portability_rows_payload_bound CHECK (octet_length(payload::text) <= 1048576)
);

CREATE INDEX portability_rows_scope_idx
  ON public.portability_rows (job_id, entity, source_scope, source_id);

CREATE INDEX portability_rows_visitor_idx
  ON public.portability_rows (workspace_id, job_id, visitor_id)
  WHERE visitor_id IS NOT NULL;

CREATE INDEX portability_rows_conversation_idx
  ON public.portability_rows (workspace_id, job_id, conversation_id, message_created_at, tombstone_seq);

CREATE TABLE public.portability_idmaps (
  job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  entity text NOT NULL CHECK (entity IN (
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  )),
  source_scope uuid NOT NULL,
  source_id text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 512),
  target_id uuid NOT NULL,
  PRIMARY KEY (job_id, entity, source_scope, source_id),
  FOREIGN KEY (workspace_id, job_id)
    REFERENCES public.portability_jobs (workspace_id, id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX portability_idmaps_target_idx
  ON public.portability_idmaps (job_id, entity, target_id);

CREATE TABLE public.portability_objects (
  object_id uuid NOT NULL,
  job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  object_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('upload', 'export', 'spool', 'attachment')),
  state text NOT NULL DEFAULT 'registered' CHECK (state IN ('registered', 'ready', 'deleting', 'deleted')),
  sha256 text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  site_id uuid,
  visitor_id uuid,
  conversation_id uuid,
  message_created_at timestamptz,
  tombstone_seq bigint CHECK (tombstone_seq IS NULL OR tombstone_seq >= 0),
  PRIMARY KEY (job_id, object_key),
  UNIQUE (job_id, object_id),
  FOREIGN KEY (workspace_id, job_id)
    REFERENCES public.portability_jobs (workspace_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT portability_objects_key_namespace CHECK (
    (kind IN ('upload', 'export', 'spool')
      AND object_key = 'portability-spool/' || job_id::text || '/' || object_id::text)
    OR
    (kind = 'attachment'
      AND object_key = workspace_id::text || '/portability/' || job_id::text || '/' || object_id::text)
  )
);

CREATE INDEX portability_objects_workspace_state_idx
  ON public.portability_objects (workspace_id, job_id, state);

CREATE INDEX portability_objects_visitor_idx
  ON public.portability_objects (workspace_id, job_id, visitor_id)
  WHERE visitor_id IS NOT NULL;

CREATE INDEX portability_objects_conversation_idx
  ON public.portability_objects (workspace_id, job_id, conversation_id, message_created_at, tombstone_seq);

CREATE TABLE public.portability_writers (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  object_key text NOT NULL,
  object_kind text NOT NULL CHECK (object_kind IN ('upload', 'export', 'spool', 'attachment')),
  admitted_fence integer NOT NULL CHECK (admitted_fence >= 0),
  state text NOT NULL DEFAULT 'writing' CHECK (state IN ('writing', 'settled', 'unknown')),
  origin_id uuid NOT NULL,
  storage_kind text NOT NULL CHECK (storage_kind IN ('local', 'remote', 'unknown')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, job_id)
    REFERENCES public.portability_jobs (workspace_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (job_id, object_key)
    REFERENCES public.portability_objects (job_id, object_key)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT portability_writers_binding_key UNIQUE (job_id, object_key, origin_id, object_kind, admitted_fence),
  CONSTRAINT portability_writers_spool_local CHECK (
    object_key NOT LIKE 'portability-spool/%' OR storage_kind = 'local'
  )
);

CREATE INDEX portability_writers_open_idx
  ON public.portability_writers (workspace_id, origin_id, id)
  WHERE state IN ('writing', 'unknown');

CREATE TABLE public.portability_mapped_intents (
  job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  source_intent uuid NOT NULL,
  target_intent uuid NOT NULL UNIQUE,
  source_receipt_cursor numeric NOT NULL CHECK (source_receipt_cursor >= 0),
  source_receipt_digest text NOT NULL CHECK (source_receipt_digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (job_id, source_intent),
  FOREIGN KEY (workspace_id, job_id)
    REFERENCES public.portability_jobs (workspace_id, id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX portability_mapped_intents_target_idx
  ON public.portability_mapped_intents (workspace_id, target_intent);

CREATE TABLE public.portable_actors (
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  id uuid NOT NULL,
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  PRIMARY KEY (workspace_id, id)
);

ALTER TABLE public.portability_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_workspace_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_workspace_turns FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_rows FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_idmaps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_idmaps FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_objects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_writers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_writers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portability_mapped_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_mapped_intents FORCE ROW LEVEL SECURITY;
ALTER TABLE public.portable_actors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portable_actors FORCE ROW LEVEL SECURITY;

REVOKE ALL ON
  public.portability_jobs,
  public.portability_workspace_turns,
  public.portability_rows,
  public.portability_idmaps,
  public.portability_objects,
  public.portability_writers,
  public.portability_mapped_intents,
  public.portable_actors
FROM PUBLIC, osc_tenant, osc_auth, osc_job, osc_realtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.portability_jobs,
  public.portability_workspace_turns,
  public.portability_rows,
  public.portability_idmaps,
  public.portability_objects,
  public.portability_writers,
  public.portability_mapped_intents,
  public.portable_actors
TO osc_privacy;

-- Claim reads every workspace. Payload tables stay inside tenant_id().
CREATE POLICY portability_jobs_privacy_discover ON public.portability_jobs
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY portability_turns_privacy_discover ON public.portability_workspace_turns
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY portability_rows_privacy ON public.portability_rows
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY portability_idmaps_privacy ON public.portability_idmaps
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY portability_objects_privacy ON public.portability_objects
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

-- Barrier trigger reads export keys without changing app.workspace_id.
CREATE POLICY portability_objects_privacy_barrier ON public.portability_objects
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY portability_writers_privacy ON public.portability_writers
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

-- Origin settlement runs without a tenant GUC, same as attachment writer restore.
CREATE POLICY portability_writers_origin_settle ON public.portability_writers
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY portability_mapped_intents_privacy ON public.portability_mapped_intents
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY portable_actors_privacy ON public.portable_actors
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE FUNCTION public.portability_job_current(p_id uuid, p_fence integer)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- Owner invariant. SECURITY DEFINER makes current_user the owner, not the caller.
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.portability_jobs j
    WHERE j.id = p_id
      AND j.fence = p_fence
      AND j.workspace_id = public.tenant_id()
      AND j.lease_until > pg_catalog.clock_timestamp()
      AND (
        j.state = 'running'
        OR (j.state = 'revoked' AND j.phase = 'cleanup')
      )
  );
END;
$$;

CREATE FUNCTION public.claim_portability_job()
RETURNS TABLE (workspace_id uuid, id uuid, fence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_ws uuid;
  v_id uuid;
  v_fence integer;
  v_new_fence integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  -- Advisory then the job row. Do not lock workspaces: admit holds that row
  -- before this same advisory key.
  PERFORM pg_catalog.pg_advisory_xact_lock(8420044);
  v_now := pg_catalog.clock_timestamp();
  SELECT j.workspace_id, j.id, j.fence
  INTO v_ws, v_id, v_fence
  FROM public.portability_jobs j
  LEFT JOIN public.portability_workspace_turns t
    ON t.workspace_id = j.workspace_id
  WHERE j.due_at <= v_now
    AND (j.lease_until IS NULL OR j.lease_until <= v_now)
    AND j.state IS DISTINCT FROM 'completed'
    AND j.phase IS DISTINCT FROM 'done'
    AND (
      (
        j.kind IS DISTINCT FROM 'upload'
        AND (
          j.state IN ('queued', 'retrying', 'cleaning')
          OR j.state = 'running'
          OR (j.state = 'revoked' AND j.phase = 'cleanup')
        )
      )
      OR (
        j.kind = 'upload'
        AND j.state = 'running'
        AND j.phase = 'staging'
        AND j.lease_until IS NOT NULL
        AND j.lease_until <= v_now
      )
      OR (
        j.kind = 'upload'
        AND (
          j.state = 'cleaning'
          OR (j.state = 'revoked' AND j.phase = 'cleanup')
        )
      )
    )
    AND (
      SELECT count(*)::integer
      FROM public.portability_jobs live
      WHERE live.lease_until > v_now
        AND (
          live.state = 'running'
          OR (live.state = 'revoked' AND live.phase = 'cleanup')
        )
    ) < 2
    AND NOT EXISTS (
      SELECT 1
      FROM public.portability_jobs live
      WHERE live.workspace_id = j.workspace_id
        AND live.id <> j.id
        AND live.lease_until > v_now
        AND (
          live.state = 'running'
          OR (live.state = 'revoked' AND live.phase = 'cleanup')
        )
    )
    AND (
      EXISTS (
        SELECT 1
        FROM public.portability_writers w
        WHERE w.job_id = j.id
          AND w.workspace_id = j.workspace_id
          AND w.state IN ('writing', 'unknown')
      )
      OR (
        (
          SELECT count(DISTINCT slot.id)::integer
          FROM (
            SELECT live.id
            FROM public.portability_jobs live
            WHERE live.lease_until > v_now
              AND (
                live.state = 'running'
                OR (live.state = 'revoked' AND live.phase = 'cleanup')
              )
            UNION
            SELECT w.job_id
            FROM public.portability_writers w
            WHERE w.state IN ('writing', 'unknown')
          ) slot
        ) < 2
        AND NOT EXISTS (
          SELECT 1
          FROM public.portability_jobs other
          WHERE other.workspace_id = j.workspace_id
            AND other.id <> j.id
            AND (
              (
                other.lease_until > v_now
                AND (
                  other.state = 'running'
                  OR (other.state = 'revoked' AND other.phase = 'cleanup')
                )
              )
              OR EXISTS (
                SELECT 1
                FROM public.portability_writers w
                WHERE w.job_id = other.id
                  AND w.workspace_id = other.workspace_id
                  AND w.state IN ('writing', 'unknown')
              )
            )
        )
      )
    )
  ORDER BY t.last_claimed_at NULLS FIRST, j.due_at, j.id
  LIMIT 1
  FOR UPDATE OF j SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Re-check the locked row. A completion that committed completed/done with
  -- lease NULL on this fence must not match. A queued upload is not a claim:
  -- prepare, quota, and admit are one transaction, so a lone prepare is not a request.
  -- Matched uploads become revoked/cleanup and do not become running.
  UPDATE public.portability_jobs j
  SET state = CASE
        WHEN j.kind = 'upload' THEN 'revoked'
        WHEN j.state = 'revoked' THEN 'revoked'
        ELSE 'running'
      END,
      phase = CASE
        WHEN j.kind = 'upload' THEN 'cleanup'
        ELSE j.phase
      END,
      lease_until = v_now + interval '15 seconds',
      fence = j.fence + 1
  WHERE j.id = v_id
    AND j.workspace_id = v_ws
    AND j.fence = v_fence
    AND j.state IS DISTINCT FROM 'completed'
    AND j.phase IS DISTINCT FROM 'done'
    AND (j.lease_until IS NULL OR j.lease_until <= v_now)
    AND (
      (
        j.kind = 'upload'
        AND j.state = 'running'
        AND j.phase = 'staging'
        AND j.lease_until IS NOT NULL
      )
      OR (
        j.kind = 'upload'
        AND (
          j.state = 'cleaning'
          OR (j.state = 'revoked' AND j.phase = 'cleanup')
        )
      )
      OR (
        j.kind IS DISTINCT FROM 'upload'
        AND (
          j.state IN ('queued', 'retrying', 'cleaning', 'running')
          OR (j.state = 'revoked' AND j.phase = 'cleanup')
        )
      )
    )
  RETURNING j.fence INTO v_new_fence;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  INSERT INTO public.portability_workspace_turns AS turns (workspace_id, last_claimed_at)
  VALUES (v_ws, v_now)
  ON CONFLICT ON CONSTRAINT portability_workspace_turns_pkey DO UPDATE
    SET last_claimed_at = EXCLUDED.last_claimed_at;
  workspace_id := v_ws;
  id := v_id;
  fence := v_new_fence;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.portability_heartbeat(p_id uuid, p_fence integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
BEGIN
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR NOT public.portability_job_current(p_id, p_fence) THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  UPDATE public.portability_jobs j
  SET lease_until = pg_catalog.clock_timestamp() + interval '15 seconds'
  WHERE j.id = p_id
    AND j.fence = p_fence
    AND j.workspace_id = v_ws
    AND j.lease_until > pg_catalog.clock_timestamp()
    AND (
      j.state = 'running'
      OR (j.state = 'revoked' AND j.phase = 'cleanup')
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_request_job(
  p_kind text,
  p_request_hash text,
  p_requester_hash text,
  p_idempotency_key uuid,
  p_member uuid,
  p_user text,
  p_site_ids uuid[]
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_role text;
  v_existing public.portability_jobs%ROWTYPE;
  v_id uuid;
  v_distinct integer;
BEGIN
  IF v_ws IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_user = ''
     OR char_length(p_user) > 256
     OR p_kind NOT IN ('upload', 'export', 'validate', 'import')
     OR p_request_hash IS NULL
     OR p_request_hash !~ '^[0-9a-f]{64}$'
     OR p_requester_hash IS NULL
     OR p_requester_hash !~ '^[0-9a-f]{64}$'
     OR p_idempotency_key IS NULL
     OR p_site_ids IS NULL
     OR array_position(p_site_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid portability request' USING ERRCODE = '22023';
  END IF;
  SELECT count(*)::integer INTO v_distinct FROM (SELECT DISTINCT unnest(p_site_ids)) s;
  IF v_distinct <> cardinality(p_site_ids) THEN
    RAISE EXCEPTION 'duplicate site id' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role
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
    AND j.kind = p_kind
    AND j.idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.request_hash = p_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.site_ids = p_site_ids THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  v_id := gen_random_uuid();
  INSERT INTO public.portability_jobs (
    id, workspace_id, kind, state, phase,
    requester_membership_id, requester_hash, request_hash,
    idempotency_key, site_ids
  ) VALUES (
    v_id, v_ws, p_kind, 'queued', 'admit',
    p_member, p_requester_hash, p_request_hash,
    p_idempotency_key, p_site_ids
  );
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.portability_jobs j
    WHERE j.workspace_id = v_ws
      AND j.requester_membership_id = p_member
      AND j.kind = p_kind
      AND j.idempotency_key = p_idempotency_key;
    IF FOUND
       AND v_existing.request_hash = p_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.site_ids = p_site_ids THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
END;
$$;

CREATE FUNCTION public.portability_job_status(p_id uuid, p_member uuid, p_user text)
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
  IF j.kind = 'export' AND v_life IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  IF j.kind IN ('validate', 'import') AND v_life NOT IN ('active', 'importing') THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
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
END;
$$;

CREATE FUNCTION public.portability_register_writer(
  p_job uuid,
  p_fence integer,
  p_writer uuid,
  p_object uuid,
  p_kind text,
  p_origin uuid,
  p_storage_kind text
)
RETURNS TABLE (writer_id uuid, object_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  j public.portability_jobs%ROWTYPE;
  v_key text;
  w public.portability_writers%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_writer IS NULL OR p_object IS NULL
     OR p_origin IS NULL OR p_kind IS NULL OR p_storage_kind IS NULL
     OR p_kind NOT IN ('upload', 'export', 'spool', 'attachment')
     OR p_storage_kind NOT IN ('local', 'remote', 'unknown') THEN
    RAISE EXCEPTION 'invalid writer' USING ERRCODE = '22023';
  END IF;
  IF p_kind IN ('upload', 'export', 'spool') AND p_storage_kind IS DISTINCT FROM 'local' THEN
    RAISE EXCEPTION 'spool namespace is local only' USING ERRCODE = '22023';
  END IF;
  IF NOT public.portability_job_current(p_job, p_fence) THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j
  FROM public.portability_jobs
  WHERE id = p_job AND workspace_id = public.tenant_id()
  FOR UPDATE;
  IF j.id IS NULL OR j.fence <> p_fence OR j.state IS DISTINCT FROM 'running' OR j.phase = 'cleanup'
     OR j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  IF p_kind IN ('upload', 'export', 'spool') THEN
    v_key := 'portability-spool/' || j.id::text || '/' || p_object::text;
  ELSE
    v_key := j.workspace_id::text || '/portability/' || j.id::text || '/' || p_object::text;
  END IF;
  INSERT INTO public.portability_objects (
    object_id, job_id, workspace_id, object_key, kind, state, bytes
  ) VALUES (
    p_object, j.id, j.workspace_id, v_key, p_kind, 'registered', 0
  )
  ON CONFLICT ON CONSTRAINT portability_objects_pkey DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM public.portability_objects o
    WHERE o.job_id = j.id
      AND o.workspace_id = j.workspace_id
      AND o.object_id = p_object
      AND o.object_key = v_key
      AND o.kind = p_kind
      AND o.state IN ('registered', 'ready')
  ) THEN
    RAISE EXCEPTION 'object identity conflict' USING ERRCODE = '23505';
  END IF;
  SELECT * INTO w FROM public.portability_writers WHERE id = p_writer;
  IF FOUND THEN
    IF w.job_id IS DISTINCT FROM j.id
       OR w.workspace_id IS DISTINCT FROM j.workspace_id
       OR w.object_key IS DISTINCT FROM v_key
       OR w.origin_id IS DISTINCT FROM p_origin
       OR w.object_kind IS DISTINCT FROM p_kind
       OR w.admitted_fence IS DISTINCT FROM p_fence
       OR w.storage_kind IS DISTINCT FROM p_storage_kind THEN
      RAISE EXCEPTION 'writer binding conflict' USING ERRCODE = '23505';
    END IF;
    -- Settled and unknown are terminal for this fence. Returning them would
    -- be a new write after the service has already stopped retrying storage.
    IF w.state IS DISTINCT FROM 'writing' THEN
      RAISE EXCEPTION 'writer is not a live write' USING ERRCODE = '42501';
    END IF;
    writer_id := w.id;
    object_key := w.object_key;
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT * INTO w
  FROM public.portability_writers existing
  WHERE existing.job_id = j.id
    AND existing.object_key = v_key
    AND existing.origin_id = p_origin
    AND existing.object_kind = p_kind
    AND existing.admitted_fence = p_fence;
  IF FOUND THEN
    IF w.state IS DISTINCT FROM 'writing' THEN
      RAISE EXCEPTION 'writer is not a live write' USING ERRCODE = '42501';
    END IF;
    writer_id := w.id;
    object_key := w.object_key;
    RETURN NEXT;
    RETURN;
  END IF;
  INSERT INTO public.portability_writers (
    id, job_id, workspace_id, object_key, object_kind, admitted_fence, state, origin_id, storage_kind
  ) VALUES (
    p_writer, j.id, j.workspace_id, v_key, p_kind, p_fence, 'writing', p_origin, p_storage_kind
  );
  writer_id := p_writer;
  object_key := v_key;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.portability_writer_terminal(
  p_job uuid,
  p_fence integer,
  p_writer uuid,
  p_origin uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
BEGIN
  IF public.tenant_id() IS NULL OR p_job IS NULL OR p_fence IS NULL
     OR p_writer IS NULL OR p_origin IS NULL THEN
    RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
  END IF;
  UPDATE public.portability_writers w
  SET state = 'settled'
  WHERE w.id = p_writer
    AND w.job_id = p_job
    AND w.workspace_id = public.tenant_id()
    AND w.admitted_fence = p_fence
    AND w.origin_id = p_origin
    AND w.state IN ('writing', 'unknown', 'settled');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_writer_unknown(
  p_job uuid,
  p_fence integer,
  p_writer uuid,
  p_origin uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
BEGIN
  IF public.tenant_id() IS NULL OR p_job IS NULL OR p_fence IS NULL
     OR p_writer IS NULL OR p_origin IS NULL THEN
    RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
  END IF;
  UPDATE public.portability_writers w
  SET state = 'unknown'
  WHERE w.id = p_writer
    AND w.job_id = p_job
    AND w.workspace_id = public.tenant_id()
    AND w.admitted_fence = p_fence
    AND w.origin_id = p_origin
    AND w.state IN ('writing', 'unknown');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_pending_objects(p_job uuid, p_fence integer)
RETURNS TABLE (object_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT public.portability_job_current(p_job, p_fence) THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT o.object_key
  FROM public.portability_objects o
  JOIN public.portability_jobs j
    ON j.id = o.job_id AND j.workspace_id = o.workspace_id
  WHERE o.job_id = p_job
    AND o.workspace_id = public.tenant_id()
    AND o.state = 'deleting'
    AND j.fence = p_fence
    AND j.lease_until > pg_catalog.clock_timestamp()
    AND NOT EXISTS (
      SELECT 1 FROM public.portability_writers w
      WHERE w.job_id = o.job_id
        AND w.workspace_id = o.workspace_id
        AND w.object_key = o.object_key
        AND w.state IN ('writing', 'unknown')
    )
  ORDER BY o.object_key
  LIMIT 500;
END;
$$;

CREATE FUNCTION public.portability_object_done(p_job uuid, p_fence integer, p_key text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
  v_ws uuid := public.tenant_id();
BEGIN
  IF v_ws IS NULL OR p_key IS NULL OR NOT public.portability_job_current(p_job, p_fence) THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  UPDATE public.portability_objects o
  SET state = 'deleted'
  FROM public.portability_jobs j
  WHERE o.job_id = p_job
    AND o.workspace_id = v_ws
    AND o.object_key = p_key
    AND o.state = 'deleting'
    AND j.id = p_job
    AND j.workspace_id = v_ws
    AND j.fence = p_fence
    AND j.lease_until > pg_catalog.clock_timestamp()
    AND NOT EXISTS (
      SELECT 1 FROM public.portability_writers w
      WHERE w.job_id = o.job_id
        AND w.workspace_id = o.workspace_id
        AND w.object_key = o.object_key
        AND w.state IN ('writing', 'unknown')
    )
    AND (
      (o.kind IN ('upload', 'export', 'spool')
        AND o.object_key = 'portability-spool/' || o.job_id::text || '/' || o.object_id::text)
      OR
      (o.kind = 'attachment'
        AND o.object_key = o.workspace_id::text || '/portability/' || o.job_id::text || '/' || o.object_id::text)
    );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'object key missing' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.portability_jobs j
  SET state = 'revoked',
      phase = 'done',
      finished_at = pg_catalog.clock_timestamp(),
      lease_until = NULL
  WHERE j.id = p_job
    AND j.workspace_id = v_ws
    AND j.fence = p_fence
    AND j.state = 'revoked'
    AND j.phase = 'cleanup'
    AND NOT EXISTS (
      SELECT 1 FROM public.portability_objects o
      WHERE o.job_id = j.id AND o.workspace_id = j.workspace_id AND o.state <> 'deleted'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.portability_writers w
      WHERE w.job_id = j.id AND w.workspace_id = j.workspace_id AND w.state IN ('writing', 'unknown')
    );
END;
$$;

CREATE FUNCTION public.portability_revoke_exports()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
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
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.portability_validation_ref_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_kind text;
  v_seen uuid[];
  v_next uuid;
BEGIN
  IF NEW.validation_job_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.validation_job_id = NEW.id THEN
    RAISE EXCEPTION 'validation cycle' USING ERRCODE = '23514';
  END IF;
  SELECT j.kind INTO v_kind
  FROM public.portability_jobs j
  WHERE j.id = NEW.validation_job_id AND j.workspace_id = NEW.workspace_id;
  IF NOT FOUND OR v_kind IS DISTINCT FROM 'validate' THEN
    RAISE EXCEPTION 'validation job kind' USING ERRCODE = '23514';
  END IF;
  v_seen := ARRAY[NEW.id, NEW.validation_job_id];
  SELECT j.validation_job_id INTO v_next
  FROM public.portability_jobs j
  WHERE j.id = NEW.validation_job_id AND j.workspace_id = NEW.workspace_id;
  WHILE v_next IS NOT NULL LOOP
    IF v_next = ANY (v_seen) THEN
      RAISE EXCEPTION 'validation cycle' USING ERRCODE = '23514';
    END IF;
    v_seen := v_seen || v_next;
    SELECT j.validation_job_id INTO v_next
    FROM public.portability_jobs j
    WHERE j.id = v_next AND j.workspace_id = NEW.workspace_id;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER portability_validation_ref_guard
  BEFORE INSERT OR UPDATE OF validation_job_id ON public.portability_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_validation_ref_guard();

CREATE TRIGGER portability_revoke_exports_at_barrier
  AFTER INSERT OR UPDATE OF state ON public.privacy_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_revoke_exports();

ALTER FUNCTION public.privacy_purge_step(uuid, integer) RENAME TO privacy_purge_core42;
ALTER FUNCTION public.privacy_settle_quiesced_writers(uuid) RENAME TO privacy_settle_quiesced_writers_core42;

REVOKE ALL ON FUNCTION public.privacy_purge_core42(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.privacy_settle_quiesced_writers_core42(uuid)
  FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

CREATE FUNCTION public.privacy_purge_step(p_id uuid, p_fence integer)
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

CREATE FUNCTION public.privacy_settle_quiesced_writers(p_origin uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
  m integer;
BEGIN
  IF p_origin IS NULL THEN
    RAISE EXCEPTION 'origin required' USING ERRCODE = '22023';
  END IF;
  n := public.privacy_settle_quiesced_writers_core42(p_origin);
  UPDATE public.portability_writers
  SET state = 'settled'
  WHERE id IN (
    SELECT w.id
    FROM public.portability_writers w
    WHERE w.state IN ('writing', 'unknown')
      AND w.storage_kind = 'local'
      AND w.origin_id = p_origin
    ORDER BY w.id
    LIMIT 500
  );
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN n + m;
END;
$$;

CREATE FUNCTION public.portability_quota_admitted(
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
  IF v_mode IS DISTINCT FROM 'selfhosted' OR v_life IS DISTINCT FROM 'active' THEN
    RETURN false;
  END IF;
  SELECT j.kind, j.quota_reservation_id, j.temporary_byte_cap
  INTO v_kind, v_reservation, v_cap
  FROM public.portability_jobs j
  WHERE j.id = p_job AND j.workspace_id = v_ws;
  IF NOT FOUND OR v_kind IS DISTINCT FROM 'upload'
     OR v_reservation IS DISTINCT FROM p_reservation
     OR v_cap IS DISTINCT FROM p_bytes THEN
    RETURN false;
  END IF;
  RETURN true;
END;
$$;

CREATE FUNCTION public.portability_prepare_upload(
  p_job uuid,
  p_member uuid,
  p_user text,
  p_request_hash text,
  p_requester_hash text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_existing public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_member IS NULL OR p_user IS NULL OR p_user = ''
     OR char_length(p_user) > 256
     OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$'
     OR p_requester_hash IS NULL OR p_requester_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid upload prepare' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_existing FROM public.portability_jobs j WHERE j.id = p_job FOR UPDATE;
  IF FOUND THEN
    IF v_existing.workspace_id IS DISTINCT FROM v_ws THEN
      RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
    END IF;
    IF v_existing.kind = 'upload'
       AND v_existing.requester_membership_id = p_member
       AND v_existing.idempotency_key = p_job
       AND v_existing.request_hash = p_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.site_ids = '{}'::uuid[] THEN
      RETURN p_job;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.portability_jobs (
    id, workspace_id, kind, state, phase,
    requester_membership_id, requester_hash, request_hash,
    idempotency_key, site_ids
  ) VALUES (
    p_job, v_ws, 'upload', 'queued', 'admit',
    p_member, p_requester_hash, p_request_hash,
    p_job, '{}'::uuid[]
  );
  RETURN p_job;
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing FROM public.portability_jobs j WHERE j.id = p_job;
    IF FOUND AND v_existing.workspace_id IS DISTINCT FROM v_ws THEN
      RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
    END IF;
    IF FOUND
       AND v_existing.kind = 'upload'
       AND v_existing.workspace_id = v_ws
       AND v_existing.requester_membership_id = p_member
       AND v_existing.idempotency_key = p_job
       AND v_existing.request_hash = p_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.site_ids = '{}'::uuid[] THEN
      RETURN p_job;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
END;
$$;

CREATE FUNCTION public.portability_admit_upload(
  p_job uuid,
  p_member uuid,
  p_user text,
  p_reservation uuid,
  p_bytes bigint,
  p_writer uuid,
  p_object uuid,
  p_origin uuid
)
RETURNS TABLE (
  job_id uuid,
  workspace_id uuid,
  fence integer,
  writer_id uuid,
  object_id uuid,
  object_key text,
  reservation_id uuid,
  temporary_byte_cap bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  w public.portability_writers%ROWTYPE;
  v_key text;
  v_fence integer;
  v_slots integer;
  v_workspace_slots integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_member IS NULL OR p_user IS NULL OR p_user = ''
     OR p_reservation IS NULL OR p_writer IS NULL OR p_object IS NULL OR p_origin IS NULL
     OR p_bytes IS NULL OR p_bytes <= 0 OR p_bytes > 10804527104 THEN
    RAISE EXCEPTION 'invalid upload admit' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces ws
  WHERE ws.id = v_ws AND ws.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(8420044);
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR j.kind IS DISTINCT FROM 'upload'
     OR j.requester_membership_id IS DISTINCT FROM p_member THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  IF j.state = 'running'
     AND j.phase = 'staging'
     AND j.lease_until > pg_catalog.clock_timestamp()
     AND (
       j.quota_reservation_id IS DISTINCT FROM p_reservation
       OR j.temporary_byte_cap IS DISTINCT FROM p_bytes
     ) THEN
    RAISE EXCEPTION 'reservation conflict' USING ERRCODE = '23505';
  END IF;
  IF j.state = 'running'
     AND j.phase = 'staging'
     AND j.lease_until > pg_catalog.clock_timestamp()
     AND j.quota_reservation_id IS NOT DISTINCT FROM p_reservation
     AND j.temporary_byte_cap IS NOT DISTINCT FROM p_bytes THEN
    v_key := 'portability-spool/' || j.id::text || '/' || p_object::text;
    SELECT * INTO w
    FROM public.portability_writers existing
    WHERE existing.id = p_writer
      AND existing.job_id = j.id
      AND existing.workspace_id = v_ws
      AND existing.object_key = v_key
      AND existing.origin_id = p_origin
      AND existing.object_kind = 'upload'
      AND existing.storage_kind = 'local'
      AND existing.admitted_fence = j.fence;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'expired upload is not revived' USING ERRCODE = '42501';
    END IF;
    -- Only a still-writing row is a live replay. The service does not retry
    -- storage after the write has begun, so settled or unknown is not a new admit.
    IF w.state IS DISTINCT FROM 'writing' THEN
      RAISE EXCEPTION 'writer is not a live write' USING ERRCODE = '42501';
    END IF;
    job_id := j.id;
    workspace_id := v_ws;
    fence := j.fence;
    writer_id := w.id;
    object_id := p_object;
    object_key := w.object_key;
    reservation_id := j.quota_reservation_id;
    temporary_byte_cap := j.temporary_byte_cap;
    RETURN NEXT;
    RETURN;
  END IF;
  IF j.state IS DISTINCT FROM 'queued' OR j.phase IS DISTINCT FROM 'admit' THEN
    RAISE EXCEPTION 'expired upload is not revived' USING ERRCODE = '42501';
  END IF;
  IF j.quota_reservation_id IS NULL AND j.temporary_byte_cap IS NULL THEN
    UPDATE public.portability_jobs q
    SET quota_reservation_id = p_reservation,
        temporary_byte_cap = p_bytes
    WHERE q.id = j.id AND q.workspace_id = v_ws
      AND q.quota_reservation_id IS NULL
      AND q.temporary_byte_cap IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'reservation conflict' USING ERRCODE = '23505';
    END IF;
  ELSIF j.quota_reservation_id IS DISTINCT FROM p_reservation
        OR j.temporary_byte_cap IS DISTINCT FROM p_bytes THEN
    RAISE EXCEPTION 'reservation conflict' USING ERRCODE = '23505';
  END IF;
  SELECT count(DISTINCT slot.id)::integer INTO v_slots
  FROM (
    SELECT live.id
    FROM public.portability_jobs live
    WHERE live.id <> p_job
      AND live.lease_until > pg_catalog.clock_timestamp()
      AND (
        live.state = 'running'
        OR (live.state = 'revoked' AND live.phase = 'cleanup')
      )
    UNION
    SELECT wr.job_id
    FROM public.portability_writers wr
    WHERE wr.job_id <> p_job
      AND wr.state IN ('writing', 'unknown')
  ) slot;
  SELECT count(DISTINCT slot.id)::integer INTO v_workspace_slots
  FROM (
    SELECT live.id
    FROM public.portability_jobs live
    WHERE live.id <> p_job
      AND live.workspace_id = v_ws
      AND live.lease_until > pg_catalog.clock_timestamp()
      AND (
        live.state = 'running'
        OR (live.state = 'revoked' AND live.phase = 'cleanup')
      )
    UNION
    SELECT wr.job_id
    FROM public.portability_writers wr
    WHERE wr.job_id <> p_job
      AND wr.workspace_id = v_ws
      AND wr.state IN ('writing', 'unknown')
  ) slot;
  -- Upload-only gate. A later export admit must apply this same 2/1 rule
  -- before it creates a writer. This function does not admit export.
  IF v_slots >= 2 OR v_workspace_slots >= 1 THEN
    RAISE EXCEPTION 'upload capacity' USING ERRCODE = '55000';
  END IF;
  IF NOT public.portability_quota_admitted(p_job, p_reservation, p_bytes) THEN
    RAISE EXCEPTION 'quota not admitted' USING ERRCODE = '42501';
  END IF;
  v_fence := j.fence + 1;
  UPDATE public.portability_jobs q
  SET state = 'running',
      phase = 'staging',
      fence = v_fence,
      lease_until = pg_catalog.clock_timestamp() + interval '15 seconds'
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.fence = j.fence AND q.state = 'queued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  SELECT admitted.writer_id, admitted.object_key
  INTO writer_id, object_key
  FROM public.portability_register_writer(
    p_job, v_fence, p_writer, p_object, 'upload', p_origin, 'local'
  ) AS admitted;
  job_id := p_job;
  workspace_id := v_ws;
  fence := v_fence;
  object_id := p_object;
  reservation_id := p_reservation;
  temporary_byte_cap := p_bytes;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.portability_complete_upload(
  p_job uuid,
  p_fence integer,
  p_member uuid,
  p_user text,
  p_object uuid,
  p_sha256 text,
  p_bytes bigint
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_key text;
  n integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL OR p_member IS NULL
     OR p_user IS NULL OR p_user = '' OR p_object IS NULL
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_bytes IS NULL OR p_bytes < 0 THEN
    RAISE EXCEPTION 'invalid upload complete' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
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
  WHERE q.id = p_job AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR j.kind IS DISTINCT FROM 'upload'
     OR j.requester_membership_id IS DISTINCT FROM p_member THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  v_key := 'portability-spool/' || j.id::text || '/' || p_object::text;
  IF j.state = 'completed' AND j.phase = 'done' THEN
    IF j.archive_ref IS NOT DISTINCT FROM p_object
       AND j.archive_hash IS NOT DISTINCT FROM p_sha256
       AND j.processed_bytes IS NOT DISTINCT FROM p_bytes THEN
      RETURN json_build_object(
        'id', p_object,
        'sha256', p_sha256,
        'compressed_bytes', p_bytes::text
      );
    END IF;
    RAISE EXCEPTION 'object identity conflict' USING ERRCODE = '23505';
  END IF;
  IF j.state IS DISTINCT FROM 'running' OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.temporary_byte_cap IS NULL OR p_bytes > j.temporary_byte_cap THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.portability_writers w
    WHERE w.job_id = j.id AND w.workspace_id = v_ws AND w.object_key = v_key
      AND w.state IN ('writing', 'unknown')
  ) OR NOT EXISTS (
    SELECT 1 FROM public.portability_writers w
    WHERE w.job_id = j.id AND w.workspace_id = v_ws AND w.object_key = v_key
      AND w.object_kind = 'upload' AND w.storage_kind = 'local' AND w.state = 'settled'
  ) THEN
    RAISE EXCEPTION 'writer not settled' USING ERRCODE = '42501';
  END IF;
  UPDATE public.portability_objects o
  SET state = 'ready', sha256 = p_sha256, bytes = p_bytes
  WHERE o.job_id = j.id
    AND o.workspace_id = v_ws
    AND o.object_id = p_object
    AND o.object_key = v_key
    AND o.kind = 'upload'
    AND (
      (o.state = 'registered' AND o.sha256 IS NULL)
      OR (o.state = 'ready' AND o.sha256 = p_sha256 AND o.bytes = p_bytes)
    );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'object identity conflict' USING ERRCODE = '23505';
  END IF;
  UPDATE public.portability_jobs q
  SET archive_ref = p_object,
      archive_hash = p_sha256,
      processed_bytes = p_bytes,
      state = 'completed',
      phase = 'done',
      finished_at = pg_catalog.clock_timestamp(),
      expires_at = pg_catalog.clock_timestamp() + interval '24 hours',
      lease_until = NULL
  WHERE q.id = j.id AND q.workspace_id = v_ws AND q.fence = p_fence AND q.state = 'running';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = '42501';
  END IF;
  RETURN json_build_object(
    'id', p_object,
    'sha256', p_sha256,
    'compressed_bytes', p_bytes::text
  );
END;
$$;

CREATE FUNCTION public.portability_abort_upload(
  p_job uuid,
  p_fence integer,
  p_writer uuid,
  p_origin uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_job_ws uuid;
  w public.portability_writers%ROWTYPE;
  j public.portability_jobs%ROWTYPE;
  v_object_state text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL OR p_writer IS NULL OR p_origin IS NULL THEN
    RAISE EXCEPTION 'invalid upload abort' USING ERRCODE = '22023';
  END IF;
  -- Global read uses the osc_privacy policies that are already USING (true):
  -- portability_jobs_privacy_discover, portability_writers_origin_settle,
  -- portability_objects_privacy_barrier. This is not a tenant-scoped miss.
  SELECT q.workspace_id INTO v_job_ws
  FROM public.portability_jobs q
  WHERE q.id = p_job;
  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1 FROM public.portability_writers wr WHERE wr.job_id = p_job
    ) OR EXISTS (
      SELECT 1 FROM public.portability_objects ob WHERE ob.job_id = p_job
    ) THEN
      RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
    END IF;
    -- Absence ack only. No writer settle, no deleted mark, no quota change.
    RETURN;
  END IF;
  IF v_job_ws IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.workspaces ws WHERE ws.id = v_ws FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO w
  FROM public.portability_writers existing
  WHERE existing.id = p_writer
    AND existing.job_id = p_job
    AND existing.workspace_id = v_ws
    AND existing.admitted_fence = p_fence
    AND existing.origin_id = p_origin
    AND existing.object_kind = 'upload'
    AND existing.storage_kind = 'local';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.kind = 'upload'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'writer receipt rejected' USING ERRCODE = '42501';
  END IF;
  -- Decide before any object write. A later raise must not roll back a deleting mark.
  -- Normal object_done sets revoked/done only when every object is deleted.
  -- The branches below also close a stored contradiction; they do not say the happy path writes one.
  IF j.state = 'revoked' AND j.phase = 'done' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.portability_objects o
      WHERE o.job_id = p_job
        AND o.workspace_id = v_ws
        AND o.state <> 'deleted'
    ) THEN
      RETURN;
    END IF;
    UPDATE public.portability_jobs q
    SET phase = 'cleanup',
        lease_until = NULL,
        due_at = pg_catalog.clock_timestamp()
    WHERE q.id = p_job
      AND q.workspace_id = v_ws
      AND q.kind = 'upload'
      AND q.state = 'revoked'
      AND q.phase = 'done';
    UPDATE public.portability_objects o
    SET state = 'deleting'
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
      AND o.kind = 'upload'
      AND o.state IN ('registered', 'ready');
    RETURN;
  END IF;
  SELECT o.state INTO v_object_state
  FROM public.portability_objects o
  WHERE o.job_id = p_job
    AND o.workspace_id = v_ws
    AND o.object_key = w.object_key
    AND o.kind = 'upload';
  IF v_object_state = 'deleted' THEN
    UPDATE public.portability_jobs q
    SET state = 'revoked',
        phase = 'cleanup',
        lease_until = NULL,
        due_at = pg_catalog.clock_timestamp()
    WHERE q.id = p_job
      AND q.workspace_id = v_ws
      AND q.kind = 'upload'
      AND NOT (q.state = 'revoked' AND q.phase = 'done');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'upload is finished' USING ERRCODE = '42501';
    END IF;
    RETURN;
  END IF;
  IF j.state = 'completed'
     OR j.state IN ('queued', 'running', 'retrying', 'cleaning', 'revoked') THEN
    UPDATE public.portability_jobs q
    SET state = 'revoked',
        phase = 'cleanup',
        lease_until = NULL,
        due_at = pg_catalog.clock_timestamp()
    WHERE q.id = p_job
      AND q.workspace_id = v_ws
      AND q.kind = 'upload'
      AND (
        q.state = 'completed'
        OR q.state IN ('queued', 'running', 'retrying', 'cleaning', 'revoked')
      )
      AND NOT (q.state = 'revoked' AND q.phase = 'done');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'upload is finished' USING ERRCODE = '42501';
    END IF;
    UPDATE public.portability_objects o
    SET state = 'deleting'
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
      AND o.object_key = w.object_key
      AND o.kind = 'upload'
      AND o.state IN ('registered', 'ready');
    RETURN;
  END IF;
  RAISE EXCEPTION 'upload is finished' USING ERRCODE = '42501';
END;
$$;

ALTER FUNCTION public.privacy_purge_core42(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_purge_step(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_settle_quiesced_writers_core42(uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_settle_quiesced_writers(uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_revoke_exports() OWNER TO osc_privacy;
ALTER FUNCTION public.portability_job_current(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.claim_portability_job() OWNER TO osc_privacy;
ALTER FUNCTION public.portability_heartbeat(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_request_job(text, text, text, uuid, uuid, text, uuid[]) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_job_status(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_validation_ref_guard() OWNER TO osc_privacy;
ALTER FUNCTION public.portability_register_writer(uuid, integer, uuid, uuid, text, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_writer_terminal(uuid, integer, uuid, uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_writer_unknown(uuid, integer, uuid, uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_pending_objects(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_object_done(uuid, integer, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_quota_admitted(uuid, uuid, bigint) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_prepare_upload(uuid, uuid, text, text, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_admit_upload(uuid, uuid, text, uuid, bigint, uuid, uuid, uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_complete_upload(uuid, integer, uuid, text, uuid, text, bigint) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_abort_upload(uuid, integer, uuid, uuid) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_revoke_exports() FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_job_current(uuid, integer) FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.claim_portability_job() FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_heartbeat(uuid, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_request_job(text, text, text, uuid, uuid, text, uuid[]) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_job_status(uuid, uuid, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_validation_ref_guard() FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_register_writer(uuid, integer, uuid, uuid, text, uuid, text) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_writer_terminal(uuid, integer, uuid, uuid) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_writer_unknown(uuid, integer, uuid, uuid) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_pending_objects(uuid, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_object_done(uuid, integer, text) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_quota_admitted(uuid, uuid, bigint) FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_prepare_upload(uuid, uuid, text, text, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_admit_upload(uuid, uuid, text, uuid, bigint, uuid, uuid, uuid) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_complete_upload(uuid, integer, uuid, text, uuid, text, bigint) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_abort_upload(uuid, integer, uuid, uuid) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.privacy_purge_step(uuid, integer) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.privacy_settle_quiesced_writers(uuid) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.claim_portability_job() TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_heartbeat(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_register_writer(uuid, integer, uuid, uuid, text, uuid, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_writer_terminal(uuid, integer, uuid, uuid) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_writer_unknown(uuid, integer, uuid, uuid) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_pending_objects(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_object_done(uuid, integer, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.privacy_settle_quiesced_writers(uuid) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_request_job(text, text, text, uuid, uuid, text, uuid[]) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_job_status(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_purge_step(uuid, integer) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_prepare_upload(uuid, uuid, text, text, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_admit_upload(uuid, uuid, text, uuid, bigint, uuid, uuid, uuid) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_complete_upload(uuid, integer, uuid, text, uuid, text, bigint) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_abort_upload(uuid, integer, uuid, uuid) TO osc_job;

-- END 0044-portability.sql

-- BEGIN export-core-functions.sql
-- Private fragment for a later splice into 0044-portability.sql.
-- Another author owns 0044. Do not apply this file by itself and do not edit 0044 here.
-- No public HTTP endpoint. No INSERT into portability_rows: the atomic stager is a later
-- osc_privacy function that must copy this same fixed projection. It must not accept an
-- archive manifest, journal head, ledger id, or origin id as authority.
--
-- First batch is the eight core entities. The other fourteen names raise 0A000.
-- One REPEATABLE READ transaction, opened by the job before the first call, pages every
-- entity. This function refuses any other isolation level. It does not open a second
-- transaction and it does not read files, sockets, or the journal.

GRANT SELECT ON public.memberships TO osc_privacy;
GRANT SELECT ON public.site_origins TO osc_privacy;
GRANT SELECT ON public.site_engagement TO osc_privacy;
GRANT SELECT ON public.contacts TO osc_privacy;
GRANT SELECT ON public.messages TO osc_privacy;
GRANT SELECT ON public.attachments TO osc_privacy;

CREATE POLICY export_core_memberships_read ON public.memberships
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_core_site_origins_read ON public.site_origins
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_core_site_engagement_read ON public.site_engagement
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_core_contacts_read ON public.contacts
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_core_messages_read ON public.messages
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_core_attachments_read ON public.attachments
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE FUNCTION public.portability_export_core_page(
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
      to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'id', w.id,
        'name', w.name,
        'retention_days', w.retention_days,
        'pending_retention_days', w.pending_retention_days,
        'retention_delete_after', to_char(w.retention_delete_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'created_at', to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(w.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'id', s.id,
        'workspace_id', s.workspace_id,
        'name', s.name,
        'default_locale', s.default_locale,
        'timezone', s.timezone,
        'settings', s.settings,
        'created_at', to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'id', o.id,
        'workspace_id', o.workspace_id,
        'site_id', o.site_id,
        'origin', o.origin,
        'created_at', to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(o.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'id', v.id,
        'workspace_id', v.workspace_id,
        'site_id', v.site_id,
        'external_user_id', v.external_user_id,
        'blocked_at', to_char(v.blocked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'created_at', to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(v.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'id', c.id,
        'workspace_id', c.workspace_id,
        'site_id', c.site_id,
        'visitor_id', c.visitor_id,
        'display_name', c.display_name,
        'email', c.email,
        'phone', c.phone,
        'created_at', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
        'assignee_id', c.assignee_id,
        'opened_at', to_char(c.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'resolved_at', to_char(c.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'created_at', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
        'created_at', to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
    to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
      'created_at', to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'updated_at', to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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

ALTER FUNCTION public.portability_export_core_page(uuid, integer, text, uuid, integer) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_core_page(uuid, integer, text, uuid, integer)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_export_core_page(uuid, integer, text, uuid, integer) TO osc_job;

-- END export-core-functions.sql

-- BEGIN export-history-functions.sql
-- Private fragment for a later splice into 0044-portability.sql.
-- Another author owns 0044 and db/export-core-functions.sql. Do not apply this file
-- by itself and do not edit those files here.
-- No public HTTP endpoint. No INSERT into portability_rows. The later stager must
-- copy this fixed projection. It must not accept an archive manifest, a journal head,
-- a ledger id, or an origin id as authority, and it must not take a table name or SQL text.
--
-- Seven history entities. One REPEATABLE READ transaction, opened by the job before
-- the first call, pages every entity. This function refuses any other isolation level.
-- It does not open a second transaction and it does not read files, sockets, or the journal.
--
-- "user" is not tenant-scoped. osc_privacy (NOLOGIN, NOINHERIT) may read only id, name,
-- and email, and only through the fixed membership workspace join below. osc_job receives
-- EXECUTE on this function and no grant on "user", session, account, or invitations.token_hash.

GRANT SELECT (id, name, email) ON TABLE public."user" TO osc_privacy;

GRANT SELECT ON public.conversation_events TO osc_privacy;
GRANT SELECT ON public.invitations TO osc_privacy;
GRANT SELECT ON public.tags TO osc_privacy;
GRANT SELECT ON public.conversation_tags TO osc_privacy;
GRANT SELECT ON public.canned_replies TO osc_privacy;
GRANT SELECT ON public.audit_events TO osc_privacy;
GRANT SELECT ON public.portable_actors TO osc_privacy;

CREATE POLICY export_history_events_read ON public.conversation_events
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_history_invitations_read ON public.invitations
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_history_tags_read ON public.tags
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_history_conversation_tags_read ON public.conversation_tags
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_history_canned_read ON public.canned_replies
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_history_audit_read ON public.audit_events
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_history_actors_read ON public.portable_actors
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE FUNCTION public.portability_export_history_page(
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
      to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
        'created_at', to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
        NULL::text,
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
      to_char(src.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      NULL::text,
      CASE
        WHEN src.kind = 'member' THEN jsonb_build_object(
          'id', src.id,
          'workspace_id', v_ws,
          'state', 'active',
          'created_at', to_char(src.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        )
        WHEN src.kind = 'accepted' THEN jsonb_build_object(
          'id', src.id,
          'workspace_id', v_ws,
          'accepted_at', to_char(src.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'created_at', to_char(src.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        )
        ELSE jsonb_build_object(
          'id', src.id,
          'workspace_id', v_ws,
          'email', src.email,
          'role', src.role,
          'accepted_at', 'null'::jsonb,
          'created_at', to_char(src.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      NULL::text,
      jsonb_build_object(
        'id', r.id,
        'workspace_id', r.workspace_id,
        'site_id', CASE WHEN r.site_id IS NULL THEN 'null'::jsonb ELSE to_jsonb(r.site_id) END,
        'title', r.title,
        'shortcut', r.shortcut,
        'body', r.body,
        'created_at', to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
    to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
      'created_at', to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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

ALTER FUNCTION public.portability_export_history_page(uuid, integer, text, text, integer) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_history_page(uuid, integer, text, text, integer)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime, osc_job;

GRANT EXECUTE ON FUNCTION public.portability_export_history_page(uuid, integer, text, text, integer) TO osc_job;

-- END export-history-functions.sql

-- BEGIN export-knowledge-functions.sql
-- Private fragment for a later splice into 0044-portability.sql.
-- Another author owns 0044, export-core-functions.sql, and history SQL.
-- Do not apply this file by itself. No INSERT into portability_rows.
-- No files, sockets, or journal reads. The page is a fixed projection.

GRANT SELECT ON public.knowledge_sources TO osc_privacy;
GRANT SELECT ON public.knowledge_source_versions TO osc_privacy;
GRANT SELECT ON public.knowledge_chunks TO osc_privacy;
GRANT SELECT ON public.business_schedules TO osc_privacy;
GRANT SELECT ON public.service_cycles TO osc_privacy;
GRANT SELECT ON public.csat_ratings TO osc_privacy;
GRANT SELECT ON public.ai_confirmed_resolutions TO osc_privacy;
GRANT SELECT ON public.conversations TO osc_privacy;
GRANT SELECT ON public.visitors TO osc_privacy;
GRANT SELECT ON public.messages TO osc_privacy;
GRANT SELECT ON public.sites TO osc_privacy;
GRANT SELECT ON public.privacy_jobs TO osc_privacy;

CREATE POLICY export_knowledge_sources_read ON public.knowledge_sources
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_knowledge_versions_read ON public.knowledge_source_versions
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_knowledge_chunks_read ON public.knowledge_chunks
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_knowledge_schedules_read ON public.business_schedules
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_knowledge_cycles_read ON public.service_cycles
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_knowledge_csat_read ON public.csat_ratings
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY export_knowledge_confirmed_read ON public.ai_confirmed_resolutions
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE FUNCTION public.portability_export_knowledge_page(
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
      to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
        'created_at', to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'updated_at', to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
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
        'created_at', to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'workspace_id', b.workspace_id,
        'site_id', b.site_id,
        'version', b.version,
        'timezone', b.timezone,
        'weekly', b.weekly,
        'exceptions', b.exceptions,
        'created_at', to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(c.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'id', c.id,
        'workspace_id', c.workspace_id,
        'site_id', c.site_id,
        'conversation_id', c.conversation_id,
        'cycle_no', c.cycle_no,
        'opened_at', to_char(c.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'schedule_version', c.schedule_version,
        'schedule_snapshot', c.schedule_snapshot,
        'due_at', to_char(c.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'escalation_due_at', to_char(c.escalation_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'scheduling_reason', c.scheduling_reason,
        'state', c.state,
        'answered_at', to_char(c.answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'closed_at', to_char(c.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'business_seconds', c.business_seconds,
        'breached_at', to_char(c.breached_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'escalated_at', to_char(c.escalated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '0'::text,
      jsonb_build_object(
        'workspace_id', r.workspace_id,
        'site_id', r.site_id,
        'conversation_id', r.conversation_id,
        'resolution_no', r.resolution_no,
        'rating', r.rating,
        'created_at', to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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
    to_char(r.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    '0'::text,
    jsonb_build_object(
      'workspace_id', r.workspace_id,
      'site_id', r.site_id,
      'conversation_id', r.conversation_id,
      'resolution_no', r.resolution_no,
      'trigger_seq', r.trigger_seq::text,
      'confirmed_at', to_char(r.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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

ALTER FUNCTION public.portability_export_knowledge_page(uuid, integer, text, text, integer)
  OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_knowledge_page(uuid, integer, text, text, integer)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_export_knowledge_page(uuid, integer, text, text, integer)
  TO osc_job;

-- Catalog names for this fragment only. Not a scan of every function.
DO $$
DECLARE
  v_owner name;
  v_oid oid;
BEGIN
  SELECT p.oid, r.rolname
    INTO v_oid, v_owner
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE n.nspname = 'public'
    AND p.proname = 'portability_export_knowledge_page'
    AND pg_get_function_identity_arguments(p.oid) = 'p_job uuid, p_fence integer, p_entity text, p_cursor text, p_statement_timeout_ms integer';
  IF v_owner IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'knowledge export owner' USING ERRCODE = '42501';
  END IF;
  IF NOT has_function_privilege('osc_job', v_oid, 'EXECUTE')
     OR has_function_privilege('public', v_oid, 'EXECUTE')
     OR has_function_privilege('osc_tenant', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'knowledge export grants' USING ERRCODE = '42501';
  END IF;
END $$;

-- END export-knowledge-functions.sql

-- BEGIN export-stage-functions.sql
-- Private splice fragment for a later 0044. Do not apply this file alone.
-- Do not edit db/0044-portability.sql. That file stays byte-identical.
-- No filesystem, network, journal read, writer, quota account, or new export admit.
-- The caller already holds a finite quota admission and a running export job.
-- The caller SET LOCAL statement_timeout before the query. This file does not.
--
-- There is no workspace privacy epoch. settings_version is not one and is not read.
-- operator.privacyEpoch is untrusted archive metadata. Freshness is the export job
-- row: kind export, state running, the caller's fence, and phase staging or objects.
-- portability_revoke_exports runs in the same transaction as the privacy_jobs state
-- change and sets that job to revoked/cleanup. These functions lock workspaces before
-- the job row, so a snapshot sees barriers that committed before the lock, and a new
-- barrier waits, then revokes the job before a later publish can treat it as current.

ALTER TABLE public.portability_rows
  ADD COLUMN source_object_key text,
  ADD COLUMN row_sha256 text,
  ADD COLUMN row_bytes integer,
  ADD COLUMN created_at_text text,
  ADD COLUMN staged_seq bigint;

ALTER TABLE public.portability_rows
  ADD CONSTRAINT portability_rows_source_object_key_shape CHECK (
    source_object_key IS NULL
    OR (
      char_length(source_object_key) BETWEEN 1 AND 512
      AND source_object_key ~ '^[A-Za-z0-9][A-Za-z0-9_./-]*$'
      AND source_object_key !~ '(^|/)\.\.(/|$)'
    )
  ),
  ADD CONSTRAINT portability_rows_source_object_key_role CHECK (
    row_sha256 IS NULL
    OR (
      (entity = 'attachments' AND source_object_key IS NOT NULL)
      OR (entity <> 'attachments' AND source_object_key IS NULL)
    )
  ),
  ADD CONSTRAINT portability_rows_row_sha256_check CHECK (
    row_sha256 IS NULL OR row_sha256 ~ '^[0-9a-f]{64}$'
  ),
  ADD CONSTRAINT portability_rows_row_bytes_check CHECK (
    row_bytes IS NULL OR (row_bytes >= 2 AND row_bytes <= 1048576)
  ),
  ADD CONSTRAINT portability_rows_created_at_text_check CHECK (
    created_at_text IS NULL
    OR created_at_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$'
  ),
  ADD CONSTRAINT portability_rows_staged_seq_check CHECK (
    staged_seq IS NULL OR staged_seq >= 0
  );

CREATE UNIQUE INDEX portability_rows_source_identity
  ON public.portability_rows (job_id, entity, source_scope, source_id);

ALTER TABLE public.portability_jobs
  ADD COLUMN snapshot_receipt jsonb,
  ADD CONSTRAINT portability_jobs_snapshot_receipt_bound CHECK (
    snapshot_receipt IS NULL
    OR octet_length(snapshot_receipt::text) <= 67108864
  );

COMMENT ON COLUMN public.portability_rows.source_object_key IS
  'Original attachment ready_key. Read reference only. Not a portability_objects key and not a privacy deletion key.';

CREATE FUNCTION public.portability_json_canonical(p_value jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_kind text;
  v_text text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF p_value IS NULL THEN
    RETURN 'null';
  END IF;
  v_kind := pg_catalog.jsonb_typeof(p_value);
  IF v_kind = 'object' THEN
    SELECT '{' || coalesce(pg_catalog.string_agg(
      pg_catalog.to_json(e.key)::text || ':' || public.portability_json_canonical(e.value),
      ',' ORDER BY e.key COLLATE "C"
    ), '') || '}'
    INTO v_text
    FROM pg_catalog.jsonb_each(p_value) AS e;
    RETURN v_text;
  END IF;
  IF v_kind = 'array' THEN
    SELECT '[' || coalesce(pg_catalog.string_agg(
      public.portability_json_canonical(e.value),
      ',' ORDER BY e.ordinality
    ), '') || ']'
    INTO v_text
    FROM pg_catalog.jsonb_array_elements(p_value) WITH ORDINALITY AS e(value, ordinality);
    RETURN v_text;
  END IF;
  IF v_kind = 'string' THEN
    RETURN pg_catalog.to_json(p_value #>> '{}')::text;
  END IF;
  RETURN p_value::text;
END;
$$;

CREATE FUNCTION public.portability_export_bind_source(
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
    ELSE to_char(v_header_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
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

CREATE FUNCTION public.portability_export_stage_row(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_ordinal bigint,
  p_source_id text,
  p_source_scope uuid,
  p_created_at text,
  p_seq bigint,
  p_payload jsonb,
  p_sha256 text,
  p_bytes integer,
  p_source_object_key text,
  p_statement_timeout_ms integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_line text;
  v_hash text;
  v_bytes integer;
  v_next bigint;
  v_site uuid;
  v_visitor uuid;
  v_conversation uuid;
  v_created timestamptz;
  v_seq bigint;
  existing public.portability_rows%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export stager is job-only' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'repeatable read' THEN
    RAISE EXCEPTION 'export snapshot requires one repeatable read transaction' USING ERRCODE = '25001';
  END IF;
  IF p_statement_timeout_ms IS NULL OR p_statement_timeout_ms < 1 OR p_statement_timeout_ms > 10000
     OR p_job IS NULL OR p_fence IS NULL OR p_entity IS NULL OR p_ordinal IS NULL
     OR p_ordinal < 0 OR p_source_id IS NULL OR char_length(p_source_id) > 512
     OR p_source_scope IS NULL OR p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_bytes IS NULL OR p_bytes < 2 OR p_bytes > 1048576 THEN
    RAISE EXCEPTION 'invalid export stage' USING ERRCODE = '22023';
  END IF;
  IF p_entity NOT IN (
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ) THEN
    RAISE EXCEPTION 'invalid export entity' USING ERRCODE = '22023';
  END IF;
  IF (p_entity = 'attachments' AND p_source_object_key IS NULL)
     OR (p_entity <> 'attachments' AND p_source_object_key IS NOT NULL) THEN
    RAISE EXCEPTION 'export source key rejected' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export stage' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.fence = p_fence
    AND q.kind = 'export' AND q.state = 'running' AND q.phase = 'staging'
    AND q.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
  WHERE m.id = j.requester_membership_id AND m.workspace_id = v_ws
    AND m.state = 'active' AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;
  v_line := public.portability_json_canonical(p_payload) || E'\n';
  v_bytes := octet_length(v_line);
  v_hash := encode(public.digest(convert_to(v_line, 'UTF8'), 'sha256'), 'hex');
  IF v_hash IS DISTINCT FROM p_sha256 OR v_bytes IS DISTINCT FROM p_bytes
     OR octet_length(p_payload::text) > 1048576 THEN
    RAISE EXCEPTION 'export payload conflict' USING ERRCODE = '23505';
  END IF;
  SELECT b.site_id, b.visitor_id, b.conversation_id, b.message_created_at, b.tombstone_seq
  INTO v_site, v_visitor, v_conversation, v_created, v_seq
  FROM public.portability_export_bind_source(
    v_ws, p_entity, p_source_id, p_source_scope, p_created_at, p_seq,
    p_payload, p_source_object_key, j.site_ids
  ) AS b;
  SELECT * INTO existing
  FROM public.portability_rows r
  WHERE r.job_id = p_job AND r.workspace_id = v_ws
    AND r.entity = p_entity AND r.source_scope = p_source_scope AND r.source_id = p_source_id;
  IF FOUND THEN
    IF existing.ordinal = p_ordinal
       AND existing.payload = p_payload
       AND existing.row_sha256 = p_sha256
       AND existing.row_bytes = p_bytes
       AND existing.created_at_text IS NOT DISTINCT FROM p_created_at
       AND existing.staged_seq IS NOT DISTINCT FROM p_seq
       AND existing.source_object_key IS NOT DISTINCT FROM p_source_object_key
       AND existing.site_id IS NOT DISTINCT FROM v_site
       AND existing.visitor_id IS NOT DISTINCT FROM v_visitor
       AND existing.conversation_id IS NOT DISTINCT FROM v_conversation THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'export row conflict' USING ERRCODE = '23505';
  END IF;
  SELECT coalesce(max(r.ordinal), -1) + 1 INTO v_next
  FROM public.portability_rows r
  WHERE r.job_id = p_job AND r.workspace_id = v_ws AND r.entity = p_entity;
  IF p_ordinal IS DISTINCT FROM v_next THEN
    RAISE EXCEPTION 'export ordinal gap' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.portability_rows (
    job_id, workspace_id, entity, ordinal, source_scope, source_id,
    site_id, visitor_id, conversation_id, message_created_at, tombstone_seq,
    payload, source_object_key, row_sha256, row_bytes, created_at_text, staged_seq
  ) VALUES (
    p_job, v_ws, p_entity, p_ordinal, p_source_scope, p_source_id,
    v_site, v_visitor, v_conversation, v_created, v_seq,
    p_payload, p_source_object_key, p_sha256, p_bytes, p_created_at, p_seq
  );
END;
$$;

CREATE FUNCTION public.portability_export_snapshot_finish(
  p_job uuid,
  p_fence integer,
  p_receipt jsonb,
  p_statement_timeout_ms integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_rows bigint;
  v_bytes bigint;
  v_files bigint := 0;
  v_scanned bigint := 0;
  v_counts bigint := 0;
  v_stored jsonb;
  v_entities jsonb := '[]'::jsonb;
  v_item jsonb;
  v_name text;
  v_key text;
  v_bytes_text text;
  v_sha text;
  v_count bigint;
  v_scan bigint;
  v_seen text[] := ARRAY[]::text[];
  v_order text[] := ARRAY[
    'workspace', 'sites', 'site_origins', 'visitors', 'contacts', 'conversations',
    'messages', 'conversation_events', 'attachments', 'historical_actors',
    'invitation_intents', 'tags', 'conversation_tags', 'canned_replies',
    'knowledge_sources', 'knowledge_source_versions', 'knowledge_chunks',
    'business_schedules', 'service_cycles', 'csat_ratings',
    'ai_confirmed_resolutions', 'audit_events'
  ];
  v_pos integer := 0;
  v_idx integer;
  v_have bigint;
  v_sum bigint;
  v_min bigint;
  v_max bigint;
  v_distinct bigint;
  v_nulls bigint;
  v_empty_sha constant text := 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export stager is job-only' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'repeatable read' THEN
    RAISE EXCEPTION 'export snapshot requires one repeatable read transaction' USING ERRCODE = '25001';
  END IF;
  IF p_statement_timeout_ms IS NULL OR p_statement_timeout_ms < 1 OR p_statement_timeout_ms > 10000
     OR p_job IS NULL OR p_fence IS NULL OR p_receipt IS NULL
     OR pg_catalog.jsonb_typeof(p_receipt) IS DISTINCT FROM 'object'
     OR octet_length(p_receipt::text) > 67108864
     OR p_receipt ? 'source_ids' OR p_receipt ? 'sourceIds' THEN
    RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.fence = p_fence
    AND q.kind = 'export' AND q.state = 'running'
    AND q.phase IN ('staging', 'objects')
    AND q.lease_until > pg_catalog.clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
  WHERE m.id = j.requester_membership_id AND m.workspace_id = v_ws
    AND m.state = 'active' AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_object_keys(p_receipt) AS k(key)
    WHERE k.key NOT IN (
      'jobId', 'fence', 'workspaceId', 'siteIds', 'entities', 'totalRows', 'scannedRows',
      'totalBytes', 'manifestAllowance', 'omissions', 'fieldOmissions', 'droppedMetadata',
      'journalClaim', 'operator', 'singleTransaction'
    )
  ) OR NOT (
    p_receipt ? 'jobId' AND p_receipt ? 'fence' AND p_receipt ? 'workspaceId'
    AND p_receipt ? 'siteIds' AND p_receipt ? 'entities' AND p_receipt ? 'totalRows'
    AND p_receipt ? 'scannedRows' AND p_receipt ? 'totalBytes' AND p_receipt ? 'manifestAllowance'
    AND p_receipt ? 'omissions' AND p_receipt ? 'fieldOmissions' AND p_receipt ? 'droppedMetadata'
    AND p_receipt ? 'journalClaim' AND p_receipt ? 'operator' AND p_receipt ? 'singleTransaction'
  ) THEN
    RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_typeof(p_receipt->'entities') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_typeof(p_receipt->'siteIds') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_typeof(p_receipt->'omissions') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_typeof(p_receipt->'fieldOmissions') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_typeof(p_receipt->'droppedMetadata') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_typeof(p_receipt->'journalClaim') IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(p_receipt->'operator') IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(p_receipt->'singleTransaction') IS DISTINCT FROM 'boolean'
     OR p_receipt->'singleTransaction' IS DISTINCT FROM 'true'::jsonb
     OR pg_catalog.jsonb_array_length(p_receipt->'entities') > 22
     OR pg_catalog.jsonb_array_length(p_receipt->'omissions') > 64
     OR pg_catalog.jsonb_array_length(p_receipt->'fieldOmissions') > 64
     OR pg_catalog.jsonb_array_length(p_receipt->'droppedMetadata') > 32
     OR octet_length((p_receipt->'journalClaim')::text) > 2048
     OR octet_length((p_receipt->'operator')::text) > 2048
     OR p_receipt->>'jobId' IS DISTINCT FROM p_job::text
     OR p_receipt->>'workspaceId' IS DISTINCT FROM v_ws::text
     OR p_receipt->'siteIds' IS DISTINCT FROM to_jsonb(j.site_ids)
     OR p_receipt->>'manifestAllowance' IS DISTINCT FROM '67108864'
     OR coalesce(p_receipt->>'totalRows', '') !~ '^(0|[1-9][0-9]*)$'
     OR coalesce(p_receipt->>'scannedRows', '') !~ '^(0|[1-9][0-9]*)$'
     OR coalesce(p_receipt->>'totalBytes', '') !~ '^(0|[1-9][0-9]*)$'
     OR coalesce(p_receipt->>'fence', '') !~ '^(0|[1-9][0-9]*)$'
     OR (p_receipt->>'fence')::bigint IS DISTINCT FROM p_fence::bigint
     OR (p_receipt->>'totalRows')::bigint > 9007199254740991
     OR (p_receipt->>'scannedRows')::bigint > 9007199254740991
     OR (p_receipt->>'totalBytes')::bigint > 10737418240 THEN
    RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
  END IF;
  SELECT count(*)::bigint, coalesce(sum(r.row_bytes), 0)::bigint
  INTO v_rows, v_bytes
  FROM public.portability_rows r
  WHERE r.job_id = p_job AND r.workspace_id = v_ws;
  IF EXISTS (
    SELECT 1 FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws
      AND (r.row_sha256 IS NULL OR r.row_bytes IS NULL)
  ) THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws AND r.entity = 'attachments'
    GROUP BY r.payload->>'sha256'
    HAVING count(DISTINCT r.payload->>'byte_size') > 1
  ) THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
  SELECT coalesce(sum(one.bytes), 0)::bigint INTO v_files
  FROM (
    SELECT DISTINCT r.payload->>'sha256' AS sha, (r.payload->>'byte_size')::bigint AS bytes
    FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws AND r.entity = 'attachments'
  ) one;
  FOR v_item IN
    SELECT value FROM pg_catalog.jsonb_array_elements(p_receipt->'entities')
  LOOP
    IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
    END IF;
    FOR v_key IN SELECT k.key FROM pg_catalog.jsonb_object_keys(v_item) AS k(key) LOOP
      IF v_key NOT IN ('name', 'count', 'scanned', 'bytes', 'sha256') THEN
        RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    v_name := v_item->>'name';
    v_bytes_text := v_item->>'bytes';
    v_sha := v_item->>'sha256';
    IF v_name IS NULL OR v_name <> ALL (v_order) OR v_name = ANY (v_seen)
       OR v_bytes_text IS NULL OR v_bytes_text !~ '^(0|[1-9][0-9]*)$'
       OR v_sha IS NULL OR v_sha !~ '^[0-9a-f]{64}$'
       OR coalesce(v_item->>'count', '') !~ '^(0|[1-9][0-9]*)$'
       OR coalesce(v_item->>'scanned', '') !~ '^(0|[1-9][0-9]*)$' THEN
      RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
    END IF;
    v_count := (v_item->>'count')::bigint;
    v_scan := (v_item->>'scanned')::bigint;
    IF v_count > 2147483647 OR v_scan > 2147483647 OR v_scan < v_count THEN
      RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
    END IF;
    v_idx := pg_catalog.array_position(v_order, v_name);
    IF v_idx IS NULL OR v_idx <= v_pos THEN
      RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
    END IF;
    v_pos := v_idx;
    v_seen := v_seen || v_name;
    SELECT count(*)::bigint,
           coalesce(sum(r.row_bytes), 0)::bigint,
           coalesce(min(r.ordinal), 0)::bigint,
           coalesce(max(r.ordinal), -1)::bigint,
           count(DISTINCT r.ordinal)::bigint,
           count(*) FILTER (WHERE r.row_sha256 IS NULL OR r.row_bytes IS NULL)::bigint
    INTO v_have, v_sum, v_min, v_max, v_distinct, v_nulls
    FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws AND r.entity = v_name;
    IF v_nulls <> 0 OR v_have IS DISTINCT FROM v_count OR v_sum::text IS DISTINCT FROM v_bytes_text THEN
      RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
    END IF;
    IF v_count = 0 THEN
      IF v_bytes_text IS DISTINCT FROM '0' OR v_sha IS DISTINCT FROM v_empty_sha OR v_have <> 0 THEN
        RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
      END IF;
    ELSIF v_min IS DISTINCT FROM 0 OR v_max IS DISTINCT FROM v_count - 1 OR v_distinct IS DISTINCT FROM v_count THEN
      RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
    END IF;
    v_counts := v_counts + v_count;
    v_scanned := v_scanned + v_scan;
    v_entities := v_entities || jsonb_build_array(jsonb_build_object(
      'name', v_name,
      'count', v_count,
      'scanned', v_scan,
      'bytes', v_bytes_text,
      'sha256', v_sha
    ));
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws
      AND r.entity <> ALL (v_seen)
  ) THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
  IF (p_receipt->>'totalRows')::bigint IS DISTINCT FROM v_rows
     OR (p_receipt->>'totalRows')::bigint IS DISTINCT FROM v_counts
     OR (p_receipt->>'scannedRows')::bigint IS DISTINCT FROM v_scanned
     OR (p_receipt->>'totalBytes')::bigint IS DISTINCT FROM v_bytes + v_files + 67108864 THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
  v_stored := jsonb_build_object(
    'job_id', p_job,
    'fence', p_fence,
    'state', 'running',
    'freshness', 'job_fence_state',
    'entities', v_entities,
    'total_rows', v_rows,
    'scanned_rows', v_scanned,
    'total_line_bytes', v_bytes::text,
    'total_unique_file_bytes', v_files::text,
    'manifest_allowance_bytes', '67108864',
    'total_archive_budget_bytes', (v_bytes + v_files + 67108864)::text,
    'journal_claim', p_receipt->'journalClaim',
    'operator', p_receipt->'operator',
    'single_transaction', true
  );
  IF octet_length(v_stored::text) > 65536 THEN
    RAISE EXCEPTION 'export receipt too large' USING ERRCODE = '54000';
  END IF;
  IF j.phase = 'objects' THEN
    IF j.snapshot_receipt = v_stored THEN
      RETURN j.snapshot_receipt;
    END IF;
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
  UPDATE public.portability_jobs q
  SET phase = 'objects',
      processed_rows = v_rows,
      processed_bytes = v_bytes,
      snapshot_receipt = v_stored
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.fence = p_fence
    AND q.kind = 'export' AND q.state = 'running' AND q.phase = 'staging'
    AND q.lease_until > pg_catalog.clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  RETURN v_stored;
END;
$$;

CREATE FUNCTION public.portability_export_staged_page(
  p_job uuid,
  p_fence integer,
  p_entity text,
  p_after_ordinal bigint,
  p_member uuid,
  p_user text,
  p_statement_timeout_ms integer
)
RETURNS TABLE (
  entity text,
  ordinal bigint,
  source_id text,
  source_scope uuid,
  created_at text,
  seq bigint,
  payload jsonb,
  sha256 text,
  bytes integer,
  source_object_key text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export stager is job-only' USING ERRCODE = '42501';
  END IF;
  IF p_statement_timeout_ms IS NULL OR p_statement_timeout_ms < 1 OR p_statement_timeout_ms > 10000
     OR p_job IS NULL OR p_fence IS NULL OR p_entity IS NULL OR p_member IS NULL
     OR p_user IS NULL OR p_user = '' OR p_after_ordinal IS NOT NULL AND p_after_ordinal < -1 THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export page' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.fence = p_fence
    AND q.kind = 'export' AND q.state = 'running' AND q.phase = 'objects'
    AND q.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
  WHERE m.id = p_member AND m.id = j.requester_membership_id AND m.workspace_id = v_ws
    AND m.user_id = p_user AND m.state = 'active' AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT r.entity, r.ordinal, r.source_id, r.source_scope, r.created_at_text, r.staged_seq,
         r.payload, r.row_sha256, r.row_bytes, r.source_object_key
  FROM public.portability_rows r
  WHERE r.job_id = p_job AND r.workspace_id = v_ws AND r.entity = p_entity
    AND (p_after_ordinal IS NULL OR r.ordinal > p_after_ordinal)
  ORDER BY r.ordinal
  LIMIT 200;
END;
$$;

CREATE FUNCTION public.portability_export_job_metadata(
  p_job uuid,
  p_fence integer,
  p_member uuid,
  p_user text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_entities jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export stager is job-only' USING ERRCODE = '42501';
  END IF;
  IF p_job IS NULL OR p_fence IS NULL OR p_member IS NULL OR p_user IS NULL OR p_user = '' THEN
    RAISE EXCEPTION 'invalid export metadata' USING ERRCODE = '22023';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid export metadata' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job AND q.workspace_id = v_ws AND q.fence = p_fence
    AND q.kind = 'export' AND q.state = 'running'
    AND q.phase IN ('staging', 'objects')
    AND q.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.memberships m
  WHERE m.id = p_member AND m.id = j.requester_membership_id AND m.workspace_id = v_ws
    AND m.user_id = p_user AND m.state = 'active' AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'name', s.entity, 'count', s.n, 'bytes', s.b::text
  ) ORDER BY s.entity), '[]'::jsonb)
  INTO v_entities
  FROM (
    SELECT r.entity, count(*)::integer AS n, coalesce(sum(r.row_bytes), 0)::bigint AS b
    FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws
    GROUP BY r.entity
  ) s;
  RETURN jsonb_build_object(
    'id', j.id,
    'kind', j.kind,
    'state', j.state,
    'phase', j.phase,
    'fence', j.fence,
    'processed_rows', j.processed_rows,
    'processed_bytes', j.processed_bytes::text,
    'entities', v_entities
  );
END;
$$;

ALTER FUNCTION public.portability_json_canonical(jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_bind_source(uuid, text, text, uuid, text, bigint, jsonb, text, uuid[]) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_stage_row(uuid, integer, text, bigint, text, uuid, text, bigint, jsonb, text, integer, text, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_snapshot_finish(uuid, integer, jsonb, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_staged_page(uuid, integer, text, bigint, uuid, text, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_job_metadata(uuid, integer, uuid, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_json_canonical(jsonb) FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_bind_source(uuid, text, text, uuid, text, bigint, jsonb, text, uuid[]) FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_stage_row(uuid, integer, text, bigint, text, uuid, text, bigint, jsonb, text, integer, text, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_snapshot_finish(uuid, integer, jsonb, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_staged_page(uuid, integer, text, bigint, uuid, text, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_job_metadata(uuid, integer, uuid, text) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_json_canonical(jsonb) TO osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_export_bind_source(uuid, text, text, uuid, text, bigint, jsonb, text, uuid[]) TO osc_privacy;
GRANT EXECUTE ON FUNCTION public.portability_export_stage_row(uuid, integer, text, bigint, text, uuid, text, bigint, jsonb, text, integer, text, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_snapshot_finish(uuid, integer, jsonb, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_staged_page(uuid, integer, text, bigint, uuid, text, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_job_metadata(uuid, integer, uuid, text) TO osc_job;

-- END export-stage-functions.sql


-- Self-host protocol quota, part 1 of the seven public helpers.
-- Applies after 0044. Does not replace foundation SQL.
-- Later parts add preview, reserve, bind, commit, release, and the admitted guard.
-- Migration 0045 must adopt this singleton row, existing temporary_byte_cap holds,
-- reservation ids, and protocol_quota before it activates. No second global budget.

CREATE TABLE public.portability_temp_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  byte_limit bigint NOT NULL DEFAULT 10737418240 CHECK (byte_limit > 0)
);

ALTER TABLE public.portability_temp_budget OWNER TO osc_privacy;
REVOKE ALL ON public.portability_temp_budget FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
GRANT SELECT, UPDATE ON public.portability_temp_budget TO osc_privacy;
ALTER TABLE public.portability_temp_budget ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_temp_budget FORCE ROW LEVEL SECURITY;

CREATE POLICY portability_temp_budget_privacy ON public.portability_temp_budget
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

INSERT INTO public.portability_temp_budget (singleton, byte_limit)
VALUES (true, 10737418240);

ALTER TABLE public.portability_jobs
  ADD COLUMN protocol_quota jsonb,
  ADD CONSTRAINT portability_jobs_protocol_quota_object CHECK (
    protocol_quota IS NULL
    OR (
      jsonb_typeof(protocol_quota) = 'object'
      AND octet_length(protocol_quota::text) <= 8388608
    )
  );

CREATE FUNCTION public.portability_configure_temp_budget(p_limit bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'job role required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit <= 0 THEN
    RAISE EXCEPTION 'invalid temporary budget' USING ERRCODE = '22023';
  END IF;
  PERFORM 1
  FROM public.portability_temp_budget
  WHERE singleton
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary budget is missing' USING ERRCODE = '55000';
  END IF;
  UPDATE public.portability_temp_budget
  SET byte_limit = p_limit
  WHERE singleton
    AND byte_limit IS DISTINCT FROM p_limit;
END;
$$;

CREATE FUNCTION public.portability_selfhost_quota_up_to(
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
      AND j.protocol_quota->>'selectedCap' = j.temporary_byte_cap::text;
    IF v_match THEN
      id := j.quota_reservation_id;
      reserved_bytes := j.temporary_byte_cap;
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

ALTER FUNCTION public.portability_configure_temp_budget(bigint) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_selfhost_quota_up_to(uuid, text, bigint, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_configure_temp_budget(bigint) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_selfhost_quota_up_to(uuid, text, bigint, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_configure_temp_budget(bigint) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_selfhost_quota_up_to(uuid, text, bigint, text) TO osc_tenant;


-- Self-host protocol quota settle helpers: bind, commit, release.
-- Applies after the part-1 singleton budget, temporary_byte_cap holds,
-- reservation ids, and protocol_quota object. Does not reserve, preview,
-- or write portability_jobs.archive_hash (upload completion owns that column).
-- Import reservations keep temporary_byte_cap NULL, selectedCap '0', and the
-- held measure at protocol_quota.dimensions.materializedBytes.

CREATE FUNCTION public.portability_selfhost_quota_bind(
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
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted'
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

CREATE FUNCTION public.portability_selfhost_quota_commit(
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
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted'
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

CREATE FUNCTION public.portability_selfhost_quota_release(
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
     OR v_mode IS DISTINCT FROM 'selfhosted'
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

ALTER FUNCTION public.portability_selfhost_quota_bind(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_selfhost_quota_commit(uuid, uuid, bigint) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_selfhost_quota_release(uuid, uuid) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_selfhost_quota_bind(uuid, uuid, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_selfhost_quota_commit(uuid, uuid, bigint) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_selfhost_quota_release(uuid, uuid) FROM PUBLIC, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_selfhost_quota_bind(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_selfhost_quota_commit(uuid, uuid, bigint) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_selfhost_quota_release(uuid, uuid) TO osc_tenant;


-- Self-host protocol quota completion: closed dimension checks, preview,
-- exact reserve, and the upload admission guard. Applies after the singleton
-- budget and the settle helpers. Same global temporary sum. No second counter.
-- 100000 is not a staff, dialog, or row cap. Count dimensions are safe integers.
-- Full month lists are stored, bounded by the 8MiB protocol_quota check.

CREATE FUNCTION public.portability_quota_dimensions(p_dimensions jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_kind text;
  v_keys text;
  v_bytes text;
  v_number numeric;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF p_dimensions IS NULL OR jsonb_typeof(p_dimensions) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  SELECT string_agg(key, ',' ORDER BY key COLLATE "C") INTO v_keys
  FROM jsonb_object_keys(p_dimensions) AS key;
  v_kind := p_dimensions->>'kind';
  IF v_kind IN ('upload', 'export') THEN
    IF v_keys IS DISTINCT FROM 'invitations,kind,materializedBytes,sites,temporaryBytes' THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
  ELSIF v_kind = 'import' THEN
    IF v_keys IS DISTINCT FROM 'dialogsByUtcMonth,invitations,kind,knowledgeChunks,knowledgeSources,materializedBytes,sites,temporaryBytes' THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_dimensions->'temporaryBytes') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_dimensions->'materializedBytes') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  v_bytes := p_dimensions->>'temporaryBytes';
  IF v_kind = 'import' THEN
    IF v_bytes IS DISTINCT FROM '0' THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
  ELSIF v_bytes !~ '^[1-9][0-9]{0,10}$'
        OR v_bytes::numeric < 1
        OR v_bytes::numeric > 10804527104 THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  v_bytes := p_dimensions->>'materializedBytes';
  IF v_kind = 'import' THEN
    IF v_bytes !~ '^(0|[1-9][0-9]{0,10})$' OR v_bytes::numeric > 10737418240 THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
  ELSIF v_bytes IS DISTINCT FROM '0' THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  IF v_kind IN ('upload', 'export') THEN
    IF jsonb_typeof(p_dimensions->'sites') IS DISTINCT FROM 'number'
       OR jsonb_typeof(p_dimensions->'invitations') IS DISTINCT FROM 'number'
       OR p_dimensions->>'sites' IS DISTINCT FROM '0'
       OR p_dimensions->>'invitations' IS DISTINCT FROM '0' THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
    RETURN p_dimensions;
  END IF;

  FOREACH v_bytes IN ARRAY ARRAY['sites', 'invitations', 'knowledgeSources', 'knowledgeChunks'] LOOP
    IF jsonb_typeof(p_dimensions->v_bytes) IS DISTINCT FROM 'number'
       OR p_dimensions->>v_bytes !~ '^(0|[1-9][0-9]{0,15})$' THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
    v_number := (p_dimensions->>v_bytes)::numeric;
    IF v_number > 9007199254740991 THEN
      RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  IF jsonb_typeof(p_dimensions->'dialogsByUtcMonth') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_dimensions->'dialogsByUtcMonth') > 120000 THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_dimensions->'dialogsByUtcMonth') AS item
    WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(item) AS object_key) <> 2
       OR NOT (item ? 'month' AND item ? 'count')
       OR jsonb_typeof(item->'month') IS DISTINCT FROM 'string'
       OR item->>'month' !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
       OR jsonb_typeof(item->'count') IS DISTINCT FROM 'number'
       OR item->>'count' !~ '^(0|[1-9][0-9]{0,15})$'
       OR (item->>'count')::numeric > 9007199254740991
  ) OR EXISTS (
    SELECT 1
    FROM (
      SELECT item->>'month' AS month,
             lag(item->>'month') OVER (ORDER BY ordinality) AS previous_month
      FROM jsonb_array_elements(p_dimensions->'dialogsByUtcMonth') WITH ORDINALITY AS listed(item, ordinality)
    ) ordered
    WHERE ordered.previous_month IS NOT NULL
      AND ordered.month COLLATE "C" <= ordered.previous_month COLLATE "C"
  ) THEN
    RAISE EXCEPTION 'invalid quota request' USING ERRCODE = '22023';
  END IF;

  RETURN p_dimensions;
END;
$$;

CREATE FUNCTION public.portability_selfhost_quota_preview(p_dimensions jsonb)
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
  IF NOT FOUND OR v_mode IS DISTINCT FROM 'selfhosted'
     OR v_life NOT IN ('active', 'importing')
     OR (v_life = 'importing' AND v_kind IS DISTINCT FROM 'import') THEN
    RAISE EXCEPTION 'workspace is not selfhosted' USING ERRCODE = '42501';
  END IF;

  IF v_kind = 'import' THEN
    RETURN jsonb_build_object('allowed', true, 'violations', jsonb_build_array());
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
  IF v_needed > v_limit::numeric - v_held THEN
    RETURN jsonb_build_object('allowed', false, 'violations', jsonb_build_array('TEMPORARY_CAPACITY'));
  END IF;
  RETURN jsonb_build_object('allowed', true, 'violations', jsonb_build_array());
END;
$$;

CREATE FUNCTION public.portability_selfhost_quota_reserve(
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
  v_selected := CASE WHEN v_kind = 'import' THEN '0' ELSE v_dimensions->>'temporaryBytes' END;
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
    v_same := j.protocol_quota IS NOT NULL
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
      v_same := v_same AND j.temporary_byte_cap IS NULL;
    ELSE
      v_same := v_same
        AND j.temporary_byte_cap IS NOT NULL
        AND j.temporary_byte_cap::text = v_selected;
    END IF;
    IF v_same THEN
      RETURN j.quota_reservation_id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  IF j.state IS DISTINCT FROM 'queued' OR j.phase IS DISTINCT FROM 'admit' THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  v_id := gen_random_uuid();
  IF v_kind = 'import' THEN
    UPDATE public.portability_jobs q
    SET quota_reservation_id = v_id,
        temporary_byte_cap = NULL,
        protocol_quota = jsonb_build_object(
          'reservationId', v_id,
          'kind', v_kind,
          'state', 'reserved',
          'dimensions', v_dimensions,
          'dimensionsHash', v_dim_hash,
          'initialArchiveHash', p_hash,
          'selectedCap', '0',
          'requestedMaximum', '0',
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
    v_needed := v_selected::bigint;
    SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_held
    FROM public.portability_jobs q
    WHERE q.temporary_byte_cap IS NOT NULL
      AND q.temporary_byte_cap > 0;
    IF v_needed::numeric > v_limit::numeric - v_held THEN
      RAISE EXCEPTION 'insufficient_capacity' USING ERRCODE = 'P0001';
    END IF;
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
  IF v_mode IS DISTINCT FROM 'selfhosted' OR v_life IS DISTINCT FROM 'active' THEN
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

ALTER FUNCTION public.portability_quota_dimensions(jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_selfhost_quota_preview(jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_selfhost_quota_reserve(uuid, jsonb, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_quota_admitted(uuid, uuid, bigint) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_quota_dimensions(jsonb) FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_selfhost_quota_preview(jsonb) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_selfhost_quota_reserve(uuid, jsonb, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_quota_admitted(uuid, uuid, bigint) FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_selfhost_quota_preview(jsonb) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_selfhost_quota_reserve(uuid, jsonb, text) TO osc_tenant;


-- Export publication. Applies after 0044 and the three self-host quota fragments.
-- Ordinary exports only. A non-NULL source gate is not authority: transfer
-- activation waits for a later fixed gate row that matches this workspace,
-- this job, and the current gate. This fragment does not claim transfer is ready.
-- The worker replays the ZIP before record_verified. SQL stores that receipt
-- and does not read the archive.

ALTER TABLE public.portability_jobs
  ADD COLUMN snapshot_at timestamptz,
  ADD COLUMN source_gate_id uuid,
  ADD COLUMN export_verified jsonb;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_export_verified_shape CHECK (
    export_verified IS NULL
    OR (
      jsonb_typeof(export_verified) = 'object'
      AND octet_length(export_verified::text) <= 400
      AND export_verified ? 'object_id'
      AND export_verified ? 'writer_id'
      AND export_verified ? 'origin_id'
      AND export_verified ? 'hash'
      AND export_verified ? 'bytes'
      AND export_verified ? 'fence'
      AND NOT export_verified ? 'requester'
      AND NOT export_verified ? 'payload'
      AND NOT export_verified ? 'secret'
      AND coalesce(export_verified->>'object_id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND coalesce(export_verified->>'writer_id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND coalesce(export_verified->>'origin_id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND coalesce(export_verified->>'hash', '') ~ '^[0-9a-f]{64}$'
      AND coalesce(export_verified->>'bytes', '') ~ '^[1-9][0-9]*$'
      AND coalesce(export_verified->>'fence', '') ~ '^(0|[1-9][0-9]*)$'
      AND export_verified - ARRAY['object_id', 'writer_id', 'origin_id', 'hash', 'bytes', 'fence']::text[] = '{}'::jsonb
    )
  );

CREATE TABLE public.portability_export_provenance (
  artifact_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  archive_hash text NOT NULL CHECK (archive_hash ~ '^[0-9a-f]{64}$'),
  archive_bytes bigint NOT NULL CHECK (archive_bytes > 0 AND archive_bytes <= 10804527104),
  source_origin_id uuid NOT NULL,
  source_ledger_id uuid NOT NULL,
  required_from timestamptz NOT NULL,
  through_cursor numeric NOT NULL CHECK (
    through_cursor >= 0
    AND through_cursor <= 18446744073709551615
    AND through_cursor = trunc(through_cursor)
  ),
  through_digest text NOT NULL CHECK (through_digest ~ '^[0-9a-f]{64}$'),
  snapshot_at timestamptz NOT NULL,
  source_gate_id uuid
);

ALTER TABLE public.portability_export_provenance OWNER TO osc_privacy;
REVOKE ALL ON public.portability_export_provenance FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
ALTER TABLE public.portability_export_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_export_provenance FORCE ROW LEVEL SECURITY;

CREATE POLICY portability_export_provenance_select ON public.portability_export_provenance
  FOR SELECT TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY portability_export_provenance_insert ON public.portability_export_provenance
  FOR INSERT TO osc_privacy
  WITH CHECK (workspace_id = public.tenant_id());

-- privacy_restore_intent sets the tenant GUC before it writes privacy_jobs.
-- Provenance deletes stay on this workspace row. Do not widen the policy for an unscoped fixture.
CREATE POLICY portability_export_provenance_barrier_delete ON public.portability_export_provenance
  FOR DELETE TO osc_privacy
  USING (true);

CREATE FUNCTION public.portability_export_capture_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF NEW.kind IS DISTINCT FROM 'export' THEN
    RETURN NEW;
  END IF;

  IF OLD.phase = 'staging' AND NEW.phase = 'objects' THEN
    IF NEW.state IS DISTINCT FROM 'running'
       OR OLD.snapshot_at IS NOT NULL
       OR NEW.snapshot_receipt IS NULL
       OR OLD.source_origin_id IS NULL
       OR OLD.source_ledger_id IS NULL
       OR OLD.source_workspace_id IS NULL
       OR OLD.required_from IS NULL
       OR OLD.through_cursor IS NULL
       OR OLD.through_digest IS NULL
       OR NEW.source_origin_id IS DISTINCT FROM OLD.source_origin_id
       OR NEW.source_ledger_id IS DISTINCT FROM OLD.source_ledger_id
       OR NEW.source_workspace_id IS DISTINCT FROM OLD.source_workspace_id
       OR NEW.required_from IS DISTINCT FROM OLD.required_from
       OR NEW.through_cursor IS DISTINCT FROM OLD.through_cursor
       OR NEW.through_digest IS DISTINCT FROM OLD.through_digest
       OR NEW.source_gate_id IS DISTINCT FROM OLD.source_gate_id THEN
      RAISE EXCEPTION 'export source is not pinned' USING ERRCODE = '42501';
    END IF;
    NEW.snapshot_at := pg_catalog.transaction_timestamp();
  ELSIF NEW.phase = 'objects' AND OLD.phase IS DISTINCT FROM 'objects' THEN
    RAISE EXCEPTION 'export source is not pinned' USING ERRCODE = '42501';
  END IF;

  IF OLD.source_origin_id IS NOT NULL AND (
       NEW.source_origin_id IS DISTINCT FROM OLD.source_origin_id
       OR NEW.source_ledger_id IS DISTINCT FROM OLD.source_ledger_id
       OR NEW.source_workspace_id IS DISTINCT FROM OLD.source_workspace_id
       OR NEW.required_from IS DISTINCT FROM OLD.required_from
       OR NEW.through_cursor IS DISTINCT FROM OLD.through_cursor
       OR NEW.through_digest IS DISTINCT FROM OLD.through_digest
       OR NEW.source_gate_id IS DISTINCT FROM OLD.source_gate_id
     ) THEN
    RAISE EXCEPTION 'export pin is immutable' USING ERRCODE = '23505';
  END IF;

  IF NEW.snapshot_at IS DISTINCT FROM OLD.snapshot_at
     AND NOT (
       OLD.snapshot_at IS NULL
       AND NEW.snapshot_at = pg_catalog.transaction_timestamp()
       AND OLD.phase = 'staging'
       AND NEW.phase = 'objects'
     ) THEN
    RAISE EXCEPTION 'export snapshot is immutable' USING ERRCODE = '23505';
  END IF;

  IF NEW.export_verified IS DISTINCT FROM OLD.export_verified
     AND session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export receipt is job-only' USING ERRCODE = '42501';
  END IF;

  IF (
       NEW.source_origin_id IS DISTINCT FROM OLD.source_origin_id
       OR NEW.source_ledger_id IS DISTINCT FROM OLD.source_ledger_id
       OR NEW.source_workspace_id IS DISTINCT FROM OLD.source_workspace_id
       OR NEW.required_from IS DISTINCT FROM OLD.required_from
       OR NEW.through_cursor IS DISTINCT FROM OLD.through_cursor
       OR NEW.through_digest IS DISTINCT FROM OLD.through_digest
       OR NEW.source_gate_id IS DISTINCT FROM OLD.source_gate_id
     )
     AND session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export pin is job-only' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER portability_jobs_export_capture_stamp
  BEFORE UPDATE ON public.portability_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_export_capture_stamp();

CREATE FUNCTION public.portability_export_drop_workspace_provenance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF NEW.subject_kind = 'workspace' THEN
    DELETE FROM public.portability_export_provenance
    WHERE workspace_id = NEW.workspace_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER portability_export_provenance_workspace_barrier
  AFTER INSERT OR UPDATE OF subject_kind, workspace_id, state ON public.privacy_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_export_drop_workspace_provenance();

CREATE FUNCTION public.portability_export_pin_source(
  p_job uuid,
  p_fence integer,
  p_origin uuid,
  p_ledger uuid,
  p_required_from timestamptz,
  p_cursor numeric,
  p_digest text,
  p_source_gate uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export pin is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_origin IS NULL
     OR p_ledger IS NULL
     OR p_required_from IS NULL
     OR NOT pg_catalog.isfinite(p_required_from)
     OR p_required_from > pg_catalog.clock_timestamp()
     OR p_cursor IS NULL
     OR p_cursor < 0
     OR p_cursor > 18446744073709551615
     OR p_cursor <> trunc(p_cursor)
     OR p_digest IS NULL
     OR p_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid export pin' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'export'
     OR j.state IS DISTINCT FROM 'running'
     OR j.phase NOT IN ('staging', 'admit')
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  -- portability_quota_admitted is the upload guard and is false for export.
  -- The durable export reservation is the cap written by the quota reserve.
  IF j.quota_reservation_id IS NULL
     OR j.temporary_byte_cap IS NULL
     OR j.temporary_byte_cap <= 0
     OR j.protocol_quota IS NULL
     OR j.protocol_quota->>'state' NOT IN ('reserved', 'committed')
     OR j.protocol_quota->>'kind' IS DISTINCT FROM 'export'
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     OR j.protocol_quota->>'selectedCap' IS DISTINCT FROM j.temporary_byte_cap::text THEN
    RAISE EXCEPTION 'export quota is not reserved' USING ERRCODE = '42501';
  END IF;

  IF j.source_origin_id IS NOT NULL THEN
    IF j.source_origin_id = p_origin
       AND j.source_ledger_id = p_ledger
       AND j.source_workspace_id = v_ws
       AND j.required_from = p_required_from
       AND j.through_cursor = p_cursor
       AND j.through_digest = p_digest
       AND j.source_gate_id IS NOT DISTINCT FROM p_source_gate THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'export pin is immutable' USING ERRCODE = '23505';
  END IF;

  IF j.snapshot_at IS NOT NULL OR j.snapshot_receipt IS NOT NULL OR j.phase = 'objects' THEN
    RAISE EXCEPTION 'export is already captured' USING ERRCODE = '42501';
  END IF;

  -- No trusted gate table in this stage. Any non-NULL gate is refused.
  -- A later stage must match the gate to this workspace, job, and current state.
  IF p_source_gate IS NOT NULL THEN
    RAISE EXCEPTION 'export gate is not active' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET source_workspace_id = v_ws,
      source_origin_id = p_origin,
      source_ledger_id = p_ledger,
      required_from = p_required_from,
      through_cursor = p_cursor,
      through_digest = p_digest,
      source_gate_id = NULL,
      phase = 'staging'
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.kind = 'export'
    AND q.state = 'running'
    AND q.phase IN ('staging', 'admit')
    AND q.source_origin_id IS NULL
    AND q.snapshot_at IS NULL
    AND q.snapshot_receipt IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export pin conflict' USING ERRCODE = '23505';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_export_record_verified(
  p_job uuid,
  p_fence integer,
  p_object uuid,
  p_writer uuid,
  p_origin uuid,
  p_hash text,
  p_bytes bigint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  w public.portability_writers%ROWTYPE;
  o public.portability_objects%ROWTYPE;
  v_key text;
  v_receipt jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export verifier is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_job IS NULL
     OR p_fence IS NULL
     OR p_object IS NULL
     OR p_writer IS NULL
     OR p_origin IS NULL
     OR p_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$'
     OR p_bytes IS NULL
     OR p_bytes <= 0
     OR p_bytes > 10804527104 THEN
    RAISE EXCEPTION 'invalid export receipt' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces ws
  WHERE ws.id = v_ws
    AND ws.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'export'
     OR j.state IS DISTINCT FROM 'running'
     OR j.phase IS DISTINCT FROM 'objects'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.snapshot_at IS NULL
     OR j.snapshot_receipt IS NULL
     OR j.source_origin_id IS NULL
     OR j.source_ledger_id IS NULL
     OR j.source_workspace_id IS DISTINCT FROM v_ws
     OR j.required_from IS NULL
     OR j.through_cursor IS NULL
     OR j.through_digest IS NULL
     OR j.temporary_byte_cap IS NULL
     OR p_bytes > j.temporary_byte_cap THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  v_key := 'portability-spool/' || j.id::text || '/' || p_object::text;
  SELECT * INTO w
  FROM public.portability_writers writer
  WHERE writer.id = p_writer
    AND writer.job_id = j.id
    AND writer.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR w.origin_id IS DISTINCT FROM p_origin
     OR w.admitted_fence IS DISTINCT FROM p_fence
     OR w.object_kind IS DISTINCT FROM 'export'
     OR w.storage_kind IS DISTINCT FROM 'local'
     OR w.object_key IS DISTINCT FROM v_key
     OR w.state IS DISTINCT FROM 'settled' THEN
    RAISE EXCEPTION 'export writer is not settled' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO o
  FROM public.portability_objects object
  WHERE object.job_id = j.id
    AND object.workspace_id = v_ws
    AND object.object_id = p_object
    AND object.object_key = v_key
  FOR UPDATE;
  IF NOT FOUND OR o.kind IS DISTINCT FROM 'export' OR o.state NOT IN ('registered', 'ready') THEN
    RAISE EXCEPTION 'export object is not current' USING ERRCODE = '42501';
  END IF;

  v_receipt := pg_catalog.jsonb_build_object(
    'object_id', p_object,
    'writer_id', p_writer,
    'origin_id', p_origin,
    'hash', p_hash,
    'bytes', p_bytes::text,
    'fence', p_fence
  );

  IF j.export_verified IS NOT NULL THEN
    IF j.export_verified = v_receipt
       AND o.state = 'ready'
       AND o.sha256 = p_hash
       AND o.bytes = p_bytes THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;

  IF o.sha256 IS NOT NULL AND o.sha256 IS DISTINCT FROM p_hash THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
  IF o.bytes <> 0 AND o.bytes IS DISTINCT FROM p_bytes THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;

  UPDATE public.portability_objects object
  SET state = 'ready',
      sha256 = p_hash,
      bytes = p_bytes
  WHERE object.job_id = j.id
    AND object.workspace_id = v_ws
    AND object.object_id = p_object
    AND object.object_key = v_key
    AND object.kind = 'export'
    AND object.state IN ('registered', 'ready');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export object is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET export_verified = v_receipt
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.state = 'running'
    AND q.phase = 'objects'
    AND q.export_verified IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_export_publish(
  p_job uuid,
  p_fence integer,
  p_member uuid,
  p_user text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  w public.portability_writers%ROWTYPE;
  o public.portability_objects%ROWTYPE;
  v_existing public.portability_export_provenance%ROWTYPE;
  v_object uuid;
  v_writer uuid;
  v_origin uuid;
  v_hash text;
  v_bytes bigint;
  v_fence integer;
  v_key text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'export publish is tenant-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL OR p_member IS NULL
     OR p_user IS NULL OR p_user = '' OR char_length(p_user) > 256 THEN
    RAISE EXCEPTION 'invalid export publish' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces ws
  WHERE ws.id = v_ws
    AND ws.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.privacy_jobs barrier
    WHERE barrier.workspace_id = v_ws
      AND barrier.subject_kind = 'workspace'
  ) THEN
    RAISE EXCEPTION 'export workspace is deleting' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR j.kind IS DISTINCT FROM 'export' THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.user_id::text = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  IF j.export_verified IS NULL
     OR j.snapshot_at IS NULL
     OR j.source_origin_id IS NULL
     OR j.source_ledger_id IS NULL
     OR j.source_workspace_id IS DISTINCT FROM v_ws
     OR j.required_from IS NULL
     OR j.through_cursor IS NULL
     OR j.through_digest IS NULL
     OR j.fence IS DISTINCT FROM p_fence THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  v_object := (j.export_verified->>'object_id')::uuid;
  v_writer := (j.export_verified->>'writer_id')::uuid;
  v_origin := (j.export_verified->>'origin_id')::uuid;
  v_hash := j.export_verified->>'hash';
  v_bytes := (j.export_verified->>'bytes')::bigint;
  v_fence := (j.export_verified->>'fence')::integer;
  IF v_fence IS NULL
     OR v_fence < 0
     OR v_fence > p_fence
     OR v_hash IS NULL
     OR v_bytes IS NULL
     OR v_bytes <= 0
     OR j.temporary_byte_cap IS NULL
     OR v_bytes > j.temporary_byte_cap THEN
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;

  IF j.state = 'completed' AND j.phase = 'done' THEN
    SELECT * INTO v_existing
    FROM public.portability_export_provenance p
    WHERE p.artifact_id = j.id
      AND p.workspace_id = v_ws;
    IF FOUND
       AND j.archive_hash = v_hash
       AND j.archive_ref = v_object
       AND v_existing.archive_hash = v_hash
       AND v_existing.archive_bytes = v_bytes
       AND v_existing.source_origin_id = j.source_origin_id
       AND v_existing.source_ledger_id = j.source_ledger_id
       AND v_existing.required_from = j.required_from
       AND v_existing.through_cursor = j.through_cursor
       AND v_existing.through_digest = j.through_digest
       AND v_existing.snapshot_at = j.snapshot_at
       AND v_existing.source_gate_id IS NOT DISTINCT FROM j.source_gate_id THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'export receipt conflict' USING ERRCODE = '23505';
  END IF;

  IF j.state IS DISTINCT FROM 'running'
     OR j.phase IS DISTINCT FROM 'objects'
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  IF j.quota_reservation_id IS NULL
     OR j.protocol_quota IS NULL
     OR j.protocol_quota->>'state' IS DISTINCT FROM 'committed'
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     OR j.protocol_quota->>'boundArchiveHash' IS DISTINCT FROM v_hash
     OR j.protocol_quota->>'actualBytes' IS DISTINCT FROM v_bytes::text THEN
    RAISE EXCEPTION 'export quota is not committed' USING ERRCODE = '42501';
  END IF;

  v_key := 'portability-spool/' || j.id::text || '/' || v_object::text;
  SELECT * INTO w
  FROM public.portability_writers writer
  WHERE writer.id = v_writer
    AND writer.job_id = j.id
    AND writer.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR w.state IS DISTINCT FROM 'settled'
     OR w.origin_id IS DISTINCT FROM v_origin
     OR w.admitted_fence IS DISTINCT FROM v_fence
     OR w.object_kind IS DISTINCT FROM 'export'
     OR w.storage_kind IS DISTINCT FROM 'local'
     OR w.object_key IS DISTINCT FROM v_key THEN
    RAISE EXCEPTION 'export writer is not settled' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO o
  FROM public.portability_objects object
  WHERE object.job_id = j.id
    AND object.workspace_id = v_ws
    AND object.object_id = v_object
    AND object.object_key = v_key
  FOR UPDATE;
  IF NOT FOUND
     OR o.kind IS DISTINCT FROM 'export'
     OR o.state IS DISTINCT FROM 'ready'
     OR o.sha256 IS DISTINCT FROM v_hash
     OR o.bytes IS DISTINCT FROM v_bytes THEN
    RAISE EXCEPTION 'export object is not ready' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.portability_export_provenance (
    artifact_id, workspace_id, archive_hash, archive_bytes,
    source_origin_id, source_ledger_id, required_from, through_cursor,
    through_digest, snapshot_at, source_gate_id
  ) VALUES (
    j.id, v_ws, v_hash, v_bytes,
    j.source_origin_id, j.source_ledger_id, j.required_from, j.through_cursor,
    j.through_digest, j.snapshot_at, j.source_gate_id
  )
  ON CONFLICT ON CONSTRAINT portability_export_provenance_pkey DO NOTHING;

  SELECT * INTO v_existing
  FROM public.portability_export_provenance p
  WHERE p.artifact_id = j.id
    AND p.workspace_id = v_ws;
  IF NOT FOUND
     OR v_existing.archive_hash IS DISTINCT FROM v_hash
     OR v_existing.archive_bytes IS DISTINCT FROM v_bytes
     OR v_existing.source_origin_id IS DISTINCT FROM j.source_origin_id
     OR v_existing.source_ledger_id IS DISTINCT FROM j.source_ledger_id
     OR v_existing.required_from IS DISTINCT FROM j.required_from
     OR v_existing.through_cursor IS DISTINCT FROM j.through_cursor
     OR v_existing.through_digest IS DISTINCT FROM j.through_digest
     OR v_existing.snapshot_at IS DISTINCT FROM j.snapshot_at
     OR v_existing.source_gate_id IS DISTINCT FROM j.source_gate_id THEN
    RAISE EXCEPTION 'export provenance conflict' USING ERRCODE = '23505';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'completed',
      phase = 'done',
      archive_ref = v_object,
      archive_hash = v_hash,
      finished_at = pg_catalog.now(),
      expires_at = pg_catalog.now() + interval '24 hours',
      lease_until = NULL
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.state = 'running'
    AND q.phase = 'objects';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_completed_export_proof(
  p_workspace uuid,
  p_artifact uuid,
  p_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  p public.portability_export_provenance%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export proof is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_workspace IS NULL
     OR p_artifact IS NULL
     OR p_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$'
     OR v_ws IS DISTINCT FROM p_workspace THEN
    RAISE EXCEPTION 'export proof is outside the workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.privacy_jobs barrier
    WHERE barrier.workspace_id = v_ws
      AND barrier.subject_kind = 'workspace'
  ) THEN
    RAISE EXCEPTION 'export workspace is deleting' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p
  FROM public.portability_export_provenance provenance
  WHERE provenance.artifact_id = p_artifact
    AND provenance.workspace_id = v_ws
    AND provenance.archive_hash = p_hash;
  IF NOT FOUND
     OR p.archive_bytes IS NULL
     OR p.source_origin_id IS NULL
     OR p.source_ledger_id IS NULL
     OR p.required_from IS NULL
     OR p.through_cursor IS NULL
     OR p.through_digest IS NULL
     OR p.snapshot_at IS NULL THEN
    RAISE EXCEPTION 'export proof is missing' USING ERRCODE = '42501';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'archive_bytes', p.archive_bytes::text,
    'archive_hash', p.archive_hash,
    'artifact_id', p.artifact_id,
    'required_from', p.required_from,
    'snapshot_at', p.snapshot_at,
    'source_gate_id', p.source_gate_id,
    'source_ledger_id', p.source_ledger_id,
    'source_origin_id', p.source_origin_id,
    'through_cursor', p.through_cursor::text,
    'through_digest', p.through_digest,
    'workspace_id', p.workspace_id
  );
END;
$$;

CREATE FUNCTION public.portability_export_download(
  p_job uuid,
  p_member uuid,
  p_user text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  o public.portability_objects%ROWTYPE;
  v_key text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'export download is tenant-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_member IS NULL
     OR p_user IS NULL OR p_user = '' OR char_length(p_user) > 256 THEN
    RAISE EXCEPTION 'invalid export download' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.privacy_jobs barrier
    WHERE barrier.workspace_id = v_ws
      AND barrier.subject_kind = 'workspace'
  ) THEN
    RAISE EXCEPTION 'export workspace is deleting' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR SHARE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'export'
     OR j.state IS DISTINCT FROM 'completed'
     OR j.phase IS DISTINCT FROM 'done'
     OR j.expires_at IS NULL
     OR j.expires_at <= pg_catalog.clock_timestamp()
     OR j.archive_hash IS NULL
     OR j.archive_ref IS NULL
     OR j.fence IS NULL THEN
    RAISE EXCEPTION 'export download is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.user_id::text = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  v_key := 'portability-spool/' || j.id::text || '/' || j.archive_ref::text;
  SELECT * INTO o
  FROM public.portability_objects object
  WHERE object.job_id = j.id
    AND object.workspace_id = v_ws
    AND object.object_id = j.archive_ref
    AND object.object_key = v_key
    AND object.kind = 'export'
    AND object.state = 'ready'
    AND object.sha256 = j.archive_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export object is not ready' USING ERRCODE = '42501';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'object_key', o.object_key,
    'sha256', o.sha256,
    'bytes', o.bytes::text,
    'expires_at', j.expires_at,
    'fence', j.fence
  );
END;
$$;

ALTER FUNCTION public.portability_export_capture_stamp() OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_drop_workspace_provenance() OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_pin_source(uuid, integer, uuid, uuid, timestamptz, numeric, text, uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_record_verified(uuid, integer, uuid, uuid, uuid, text, bigint) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_publish(uuid, integer, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_completed_export_proof(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_download(uuid, uuid, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_capture_stamp() FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_drop_workspace_provenance() FROM PUBLIC, osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_pin_source(uuid, integer, uuid, uuid, timestamptz, numeric, text, uuid) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_record_verified(uuid, integer, uuid, uuid, uuid, text, bigint) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_publish(uuid, integer, uuid, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_completed_export_proof(uuid, uuid, text) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_download(uuid, uuid, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_export_pin_source(uuid, integer, uuid, uuid, timestamptz, numeric, text, uuid) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_record_verified(uuid, integer, uuid, uuid, uuid, text, bigint) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_completed_export_proof(uuid, uuid, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_publish(uuid, integer, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_export_download(uuid, uuid, text) TO osc_tenant;

-- Job-scoped publication context. Snapshot receipt is capture metadata, not a public payload.
-- Pins and the snapshot clock come from the job columns. user_id is for the tenant publish call.
CREATE FUNCTION public.portability_export_publication_context(
  p_job uuid,
  p_fence integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_user text;
  v_cursor text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export publication context is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid export publication context' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.kind = 'export'
    AND q.state = 'running'
    AND q.phase = 'objects'
    AND q.fence = p_fence
    AND q.lease_until > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND
     OR j.snapshot_at IS NULL
     OR j.snapshot_receipt IS NULL
     OR j.source_workspace_id IS DISTINCT FROM v_ws
     OR j.source_origin_id IS NULL
     OR j.source_ledger_id IS NULL
     OR j.required_from IS NULL
     OR j.through_cursor IS NULL
     OR j.through_digest IS NULL
     OR j.quota_reservation_id IS NULL
     OR j.temporary_byte_cap IS NULL
     OR j.temporary_byte_cap <= 0
     OR j.requester_membership_id IS NULL THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  IF j.through_cursor <> trunc(j.through_cursor)
     OR j.through_cursor > 18446744073709551615 THEN
    RAISE EXCEPTION 'invalid export publication context' USING ERRCODE = '22023';
  END IF;
  v_cursor := trunc(j.through_cursor)::text;

  SELECT m.user_id::text INTO v_user
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND OR v_user IS NULL OR v_user = '' OR char_length(v_user) > 256 THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'job_id', j.id,
    'workspace_id', j.workspace_id,
    'fence', j.fence,
    'site_ids', to_jsonb(j.site_ids),
    'requester_membership_id', j.requester_membership_id,
    'user_id', v_user,
    'quota_reservation_id', j.quota_reservation_id,
    'temporary_byte_cap', j.temporary_byte_cap::text,
    'source_workspace_id', j.source_workspace_id,
    'source_origin_id', j.source_origin_id,
    'source_ledger_id', j.source_ledger_id,
    'required_from', j.required_from,
    'through_cursor', v_cursor,
    'through_digest', j.through_digest,
    'snapshot_at', j.snapshot_at,
    'source_gate_id', j.source_gate_id,
    'snapshot_receipt', j.snapshot_receipt,
    'export_verified', j.export_verified
  );
END;
$$;

-- Moves the current export to cleanup and queues owned spool objects for deletion.
-- Quota, staged rows, writer receipts, and object rows stay until a later GC worker.
CREATE FUNCTION public.portability_export_fail(
  p_job uuid,
  p_fence integer,
  p_code text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export fail is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL OR p_code IS NULL
     OR p_code NOT IN ('EXPORT_INTEGRITY', 'EXPORT_CANCELLED', 'EXPORT_IO_FAILED', 'EXPORT_LEASE_LOST') THEN
    RAISE EXCEPTION 'invalid export failure' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
  FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1 FROM public.portability_writers w WHERE w.job_id = p_job
    ) OR EXISTS (
      SELECT 1 FROM public.portability_objects o WHERE o.job_id = p_job
    ) THEN
      RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
    END IF;
    RETURN;
  END IF;
  IF j.workspace_id IS DISTINCT FROM v_ws OR j.kind IS DISTINCT FROM 'export' OR j.fence IS DISTINCT FROM p_fence THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  IF (j.state = 'cleaning' AND j.phase = 'cleanup')
     OR (j.state = 'revoked' AND j.phase = 'cleanup') THEN
    RETURN;
  END IF;
  IF j.state IS DISTINCT FROM 'running' THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'cleaning',
      phase = 'cleanup',
      safe_error = p_code,
      lease_until = NULL,
      due_at = pg_catalog.clock_timestamp()
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.kind = 'export'
    AND q.state = 'running';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_objects object
  SET state = 'deleting'
  WHERE object.job_id = j.id
    AND object.workspace_id = v_ws
    AND object.state IN ('registered', 'ready');
END;
$$;

ALTER FUNCTION public.portability_export_publication_context(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_fail(uuid, integer, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_publication_context(uuid, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_fail(uuid, integer, text) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_export_publication_context(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_fail(uuid, integer, text) TO osc_job;


-- Ordinary export service helpers. Apply after 0044, the self-host quota
-- fragments, and db/export-publication.sql. Does not change earlier files.
-- Download authority stays on job state. Archive columns and provenance stay.
-- Quota release is the later job-delete hook, not a tenant release here.

CREATE FUNCTION public.portability_export_worker_context(p_job uuid, p_fence integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_user text;
  v_cursor text;
  v_live boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export worker context is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid export worker context' USING ERRCODE = '22023';
  END IF;

  -- Workspace before the job, same order as cancel. A deleted workspace may
  -- still have a cleanup row; that absence is not a context failure.
  SELECT w.lifecycle = 'active' INTO v_live
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.lease_until > pg_catalog.clock_timestamp()
    AND (
      q.state = 'running'
      OR (q.state = 'revoked' AND q.phase = 'cleanup')
    )
  FOR UPDATE;
  IF NOT FOUND OR j.kind IS DISTINCT FROM 'export' THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  IF j.phase IS DISTINCT FROM 'cleanup' THEN
    IF v_live IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
    END IF;
    SELECT m.user_id::text INTO v_user
    FROM public.memberships m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
    FOR SHARE;
    IF NOT FOUND OR v_user IS NULL OR v_user = '' OR char_length(v_user) > 256 THEN
      RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT m.user_id::text INTO v_user
    FROM public.memberships m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND char_length(m.user_id::text) <= 256;
  END IF;

  v_cursor := CASE
    WHEN j.through_cursor IS NULL THEN NULL
    ELSE trunc(j.through_cursor)::text
  END;
  RETURN pg_catalog.jsonb_build_object(
    'job_id', j.id,
    'workspace_id', j.workspace_id,
    'fence', j.fence,
    'kind', j.kind,
    'phase', j.phase,
    'state', j.state,
    'requester_membership_id', j.requester_membership_id,
    'user_id', v_user,
    'site_ids', to_jsonb(j.site_ids),
    'temporary_byte_cap', CASE WHEN j.temporary_byte_cap IS NULL THEN NULL ELSE j.temporary_byte_cap::text END,
    'quota_reservation_id', j.quota_reservation_id,
    'source_workspace_id', j.source_workspace_id,
    'source_origin_id', j.source_origin_id,
    'source_ledger_id', j.source_ledger_id,
    'required_from', j.required_from,
    'through_cursor', v_cursor,
    'through_digest', j.through_digest,
    'source_gate_id', j.source_gate_id
  );
END;
$$;

CREATE FUNCTION public.portability_export_start(p_job uuid, p_fence integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export start is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid export start' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'export'
     OR j.state IS DISTINCT FROM 'running'
     OR j.fence IS DISTINCT FROM p_fence
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp()
     OR j.phase NOT IN ('admit', 'staging') THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  IF j.quota_reservation_id IS NULL
     OR j.temporary_byte_cap IS NULL
     OR j.temporary_byte_cap <= 0
     OR j.protocol_quota IS NULL
     OR j.protocol_quota->>'state' NOT IN ('reserved', 'committed')
     OR j.protocol_quota->>'kind' IS DISTINCT FROM 'export'
     OR j.protocol_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     OR j.protocol_quota->>'selectedCap' IS DISTINCT FROM j.temporary_byte_cap::text THEN
    RAISE EXCEPTION 'export quota is not reserved' USING ERRCODE = '42501';
  END IF;

  IF j.phase = 'staging' THEN
    RETURN;
  END IF;

  UPDATE public.portability_jobs q
  SET phase = 'staging'
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.kind = 'export'
    AND q.state = 'running'
    AND q.phase = 'admit';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.portability_cancel_export(p_job uuid, p_member uuid, p_user text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_status jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'export cancel is tenant-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_member IS NULL
     OR p_user IS NULL OR p_user = '' OR char_length(p_user) > 256 THEN
    RAISE EXCEPTION 'invalid export cancel' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND OR j.kind IS DISTINCT FROM 'export' THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  IF j.state IS DISTINCT FROM 'cleaning' OR j.phase IS DISTINCT FROM 'cleanup' THEN
    UPDATE public.portability_jobs q
    SET state = 'cleaning',
        phase = 'cleanup',
        fence = q.fence + 1,
        lease_until = NULL,
        due_at = pg_catalog.clock_timestamp()
    WHERE q.id = p_job
      AND q.workspace_id = v_ws
      AND q.kind = 'export'
      AND q.fence = j.fence;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
    END IF;

    UPDATE public.portability_objects o
    SET state = 'deleting'
    WHERE o.job_id = p_job
      AND o.workspace_id = v_ws
      AND o.state IS DISTINCT FROM 'deleted';
  END IF;

  v_status := public.portability_job_status(p_job, p_member, p_user);
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  RETURN v_status;
END;
$$;

CREATE FUNCTION public.portability_expired_exports(p_limit integer)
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
    RAISE EXCEPTION 'export expiry scan is job-only' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'invalid export expiry limit' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT j.workspace_id, j.id
  FROM public.portability_jobs j
  WHERE j.kind = 'export'
    AND j.state = 'completed'
    AND j.expires_at IS NOT NULL
    AND j.expires_at <= pg_catalog.clock_timestamp()
  ORDER BY j.expires_at, j.id
  LIMIT p_limit;
END;
$$;

CREATE FUNCTION public.portability_expire_export(p_job uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_owner uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export expiry is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'invalid export expiry' USING ERRCODE = '22023';
  END IF;

  SELECT q.workspace_id INTO v_owner
  FROM public.portability_jobs q
  WHERE q.id = p_job;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_owner IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'export'
     OR j.state IS DISTINCT FROM 'completed'
     OR j.expires_at IS NULL
     OR j.expires_at > pg_catalog.clock_timestamp() THEN
    RETURN;
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'cleaning',
      phase = 'cleanup',
      fence = q.fence + 1,
      lease_until = NULL,
      due_at = pg_catalog.clock_timestamp()
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = j.fence
    AND q.kind = 'export'
    AND q.state = 'completed';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.portability_objects o
  SET state = 'deleting'
  WHERE o.job_id = p_job
    AND o.workspace_id = v_ws
    AND o.state IS DISTINCT FROM 'deleted';
END;
$$;

CREATE FUNCTION public.portability_export_cleanup(p_job uuid, p_fence integer)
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
    RAISE EXCEPTION 'export cleanup is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid export cleanup' USING ERRCODE = '22023';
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
      RAISE EXCEPTION 'export cleanup residue' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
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
      RAISE EXCEPTION 'export cleanup residue' USING ERRCODE = '42501';
    END IF;
    RETURN true;
  END IF;
  IF j.kind IS DISTINCT FROM 'export' OR j.fence IS DISTINCT FROM p_fence THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    (j.state = 'running' AND j.phase = 'cleanup' AND j.lease_until > pg_catalog.clock_timestamp())
    OR (j.state = 'revoked' AND j.phase = 'cleanup' AND j.lease_until > pg_catalog.clock_timestamp())
    OR (j.state = 'revoked' AND j.phase = 'done' AND j.lease_until IS NULL)
  ) THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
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
  ) THEN
    RAISE EXCEPTION 'export cleanup is not terminal' USING ERRCODE = '42501';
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

  IF EXISTS (
    SELECT 1 FROM public.portability_rows r
    WHERE r.job_id = p_job AND r.workspace_id = v_ws
  ) OR EXISTS (
    SELECT 1 FROM public.portability_idmaps m
    WHERE m.job_id = p_job AND m.workspace_id = v_ws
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
    RAISE EXCEPTION 'export cleanup residue' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.kind = 'export';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;
  RETURN true;
END;
$$;

-- Tenant admission. Looks up an existing idempotent export before site checks.
-- Default (p_explicit false) replays on the stored hash and does not reselect sites.
CREATE FUNCTION public.portability_request_export(
  p_request_hash text,
  p_requester_hash text,
  p_idempotency_key uuid,
  p_member uuid,
  p_user text,
  p_site_ids uuid[],
  p_explicit boolean
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_existing public.portability_jobs%ROWTYPE;
  v_sites uuid[];
  v_id uuid;
  v_have integer;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'export request is tenant-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_user = ''
     OR char_length(p_user) > 256
     OR p_request_hash IS NULL
     OR p_request_hash !~ '^[0-9a-f]{64}$'
     OR p_requester_hash IS NULL
     OR p_requester_hash !~ '^[0-9a-f]{64}$'
     OR p_idempotency_key IS NULL
     OR p_explicit IS NULL
     OR (p_explicit AND p_site_ids IS NULL)
     OR (p_explicit AND array_position(p_site_ids, NULL) IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid portability request' USING ERRCODE = '22023';
  END IF;
  IF p_explicit THEN
    SELECT count(*)::integer INTO v_have FROM (SELECT DISTINCT unnest(p_site_ids)) s;
    IF v_have <> cardinality(p_site_ids) THEN
      RAISE EXCEPTION 'duplicate site id' USING ERRCODE = '22023';
    END IF;
    SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') INTO v_sites
    FROM unnest(p_site_ids) AS s(id);
  END IF;

  PERFORM 1 FROM public.workspaces w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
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
    AND j.kind = 'export'
    AND j.idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.request_hash = p_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND (NOT p_explicit OR v_existing.site_ids = v_sites) THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  IF p_explicit THEN
    SELECT count(*)::integer INTO v_have
    FROM public.sites s
    WHERE s.workspace_id = v_ws
      AND s.state = 'active'
      AND s.id = ANY(v_sites);
    IF v_have IS DISTINCT FROM cardinality(v_sites) THEN
      RAISE EXCEPTION 'portability actor is not allowed' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') INTO v_sites
    FROM public.sites s
    WHERE s.workspace_id = v_ws
      AND s.state = 'active';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO public.portability_jobs (
    id, workspace_id, kind, state, phase,
    requester_membership_id, requester_hash, request_hash,
    idempotency_key, site_ids
  ) VALUES (
    v_id, v_ws, 'export', 'queued', 'admit',
    p_member, p_requester_hash, p_request_hash,
    p_idempotency_key, v_sites
  );
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.portability_jobs j
    WHERE j.workspace_id = v_ws
      AND j.requester_membership_id = p_member
      AND j.kind = 'export'
      AND j.idempotency_key = p_idempotency_key;
    IF FOUND
       AND v_existing.request_hash = p_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND (NOT p_explicit OR v_existing.site_ids = v_sites) THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
END;
$$;

ALTER FUNCTION public.portability_export_worker_context(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_request_export(text, text, uuid, uuid, text, uuid[], boolean) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_start(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_cancel_export(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_expired_exports(integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_expire_export(uuid) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_export_cleanup(uuid, integer) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_worker_context(uuid, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_request_export(text, text, uuid, uuid, text, uuid[], boolean) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_start(uuid, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_cancel_export(uuid, uuid, text) FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_expired_exports(integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_expire_export(uuid) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_cleanup(uuid, integer) FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_export_worker_context(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_request_export(text, text, uuid, uuid, text, uuid[], boolean) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_export_start(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_cancel_export(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_expired_exports(integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_expire_export(uuid) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_export_cleanup(uuid, integer) TO osc_job;

-- Validation admission and measured results.
-- Validation jobs. Completing validation does not activate an import.
-- Manifest source claims stay stored and untrusted. No source pins and no id maps.

ALTER TABLE public.portability_jobs
  ADD COLUMN source_upload_job_id uuid,
  ADD COLUMN validation_manifest jsonb,
  ADD COLUMN validation_result jsonb;

ALTER TABLE public.portability_jobs
  ADD CONSTRAINT portability_jobs_validation_manifest_bound CHECK (
    validation_manifest IS NULL
    OR (
      jsonb_typeof(validation_manifest) = 'object'
      AND octet_length(validation_manifest::text) <= 67108864
    )
  ),
  ADD CONSTRAINT portability_jobs_validation_result_bound CHECK (
    validation_result IS NULL
    OR (
      jsonb_typeof(validation_result) = 'object'
      AND octet_length(validation_result::text) <= 8388608
    )
  );

CREATE FUNCTION public.portability_request_validation(
  p_upload uuid,
  p_archive_hash text,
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
  v_existing public.portability_jobs%ROWTYPE;
  v_upload public.portability_jobs%ROWTYPE;
  v_matches integer;
  v_object_id uuid;
  v_bytes bigint;
  v_request_hash text;
  v_id uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'validation request is tenant-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL
     OR p_upload IS NULL
     OR p_archive_hash IS NULL
     OR p_archive_hash !~ '^[0-9a-f]{64}$'
     OR p_idempotency IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_user = ''
     OR char_length(p_user) > 256
     OR p_requester_hash IS NULL
     OR p_requester_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid validation request' USING ERRCODE = '22023';
  END IF;

  v_request_hash := encode(sha256(convert_to(jsonb_build_array(p_upload::text, p_archive_hash)::text, 'UTF8')), 'hex');

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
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
    AND j.kind = 'validate'
    AND j.idempotency_key = p_idempotency
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.request_hash = v_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.archive_ref = p_upload
       AND v_existing.archive_hash = p_archive_hash THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
  END IF;

  SELECT count(*)::integer INTO v_matches
  FROM public.portability_jobs j
  WHERE j.workspace_id = v_ws
    AND j.kind = 'upload'
    AND j.archive_ref = p_upload;
  IF v_matches IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'upload is not a live archive' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_upload
  FROM public.portability_jobs j
  WHERE j.workspace_id = v_ws
    AND j.kind = 'upload'
    AND j.archive_ref = p_upload
  FOR UPDATE;
  IF NOT FOUND
     OR v_upload.state IS DISTINCT FROM 'completed'
     OR v_upload.phase IS DISTINCT FROM 'done'
     OR v_upload.archive_hash IS DISTINCT FROM p_archive_hash
     OR v_upload.archive_ref IS NULL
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
    AND o.sha256 = p_archive_hash
    AND o.bytes >= 0
    AND o.bytes <= 10737418240;
  IF NOT FOUND OR v_object_id IS DISTINCT FROM v_upload.archive_ref THEN
    RAISE EXCEPTION 'upload object is not ready' USING ERRCODE = '42501';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO public.portability_jobs (
    id, workspace_id, kind, state, phase,
    requester_membership_id, requester_hash, request_hash,
    idempotency_key, site_ids,
    archive_ref, archive_hash, source_upload_job_id,
    processed_bytes, expires_at, due_at
  ) VALUES (
    v_id, v_ws, 'validate', 'queued', 'validate',
    p_member, p_requester_hash, v_request_hash,
    p_idempotency, '{}',
    v_object_id, p_archive_hash, v_upload.id,
    v_bytes, v_upload.expires_at, pg_catalog.clock_timestamp()
  );
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.portability_jobs j
    WHERE j.workspace_id = v_ws
      AND j.requester_membership_id = p_member
      AND j.kind = 'validate'
      AND j.idempotency_key = p_idempotency;
    IF FOUND
       AND v_existing.request_hash = v_request_hash
       AND v_existing.requester_hash = p_requester_hash
       AND v_existing.archive_ref = p_upload
       AND v_existing.archive_hash = p_archive_hash THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE = '23505';
END;
$$;

CREATE FUNCTION public.portability_import_worker_context(p_job uuid, p_fence integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  j public.portability_jobs%ROWTYPE;
  v_email text;
  v_key text;
  v_bytes text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'validation context is job-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid validation context' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.kind = 'validate'
    AND q.state = 'running'
    AND q.phase IS DISTINCT FROM 'done'
    AND q.fence = p_fence
    AND q.lease_until IS NOT NULL
    AND q.lease_until > pg_catalog.clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND OR j.source_upload_job_id IS NULL OR j.archive_ref IS NULL THEN
    RAISE EXCEPTION 'validation job is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  SELECT u.email INTO v_email
  FROM public.memberships m
  JOIN public."user" u ON u.id = m.user_id
  WHERE m.workspace_id = v_ws
    AND m.role = 'owner'
    AND m.state = 'active'
    AND u.email IS NOT NULL
    AND u.email <> ''
    AND char_length(u.email) <= 320
  ORDER BY m.created_at, m.id
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace owner is not active' USING ERRCODE = '42501';
  END IF;

  SELECT o.object_key, o.bytes::text INTO v_key, v_bytes
  FROM public.portability_objects o
  JOIN public.portability_jobs upload
    ON upload.id = o.job_id
   AND upload.workspace_id = o.workspace_id
  WHERE o.workspace_id = v_ws
    AND o.job_id = j.source_upload_job_id
    AND o.object_id = j.archive_ref
    AND upload.kind = 'upload'
    AND upload.state = 'completed'
    AND upload.phase = 'done'
    AND upload.archive_hash = j.archive_hash
    AND upload.archive_ref = j.archive_ref
    AND upload.expires_at IS NOT NULL
    AND upload.expires_at > pg_catalog.clock_timestamp()
    AND o.kind = 'upload'
    AND o.state = 'ready'
    AND o.sha256 = j.archive_hash;
  IF NOT FOUND OR v_key IS NULL OR v_bytes IS NULL THEN
    RAISE EXCEPTION 'upload object is not ready' USING ERRCODE = '42501';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', j.id,
    'workspace_id', j.workspace_id,
    'kind', j.kind,
    'state', j.state,
    'phase', j.phase,
    'archive_ref', j.archive_ref,
    'archive_hash', j.archive_hash,
    'object_key', v_key,
    'bytes', v_bytes,
    'requester_membership_id', j.requester_membership_id,
    'target_owner_email', v_email
  );
END;
$$;

CREATE FUNCTION public.portability_complete_validation(
  p_job uuid,
  p_fence integer,
  p_manifest jsonb,
  p_result jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  j public.portability_jobs%ROWTYPE;
  v_keys text[];
  v_count_keys text[];
  v_item jsonb;
  v_key text;
  v_text text;
  v_month text;
  v_prev text := '';
  v_entry text;
  v_expected text[] := ARRAY[
    'archive_hash', 'counts', 'dialogsByUtcMonth', 'errors', 'expanded_bytes',
    'invitations', 'knowledgeChunks', 'knowledgeSources', 'materialized_file_bytes',
    'schema_version', 'sites', 'valid', 'warnings'
  ];
  v_entities text[] := ARRAY[
    'ai_confirmed_resolutions', 'attachments', 'audit_events', 'business_schedules',
    'canned_replies', 'contacts', 'conversation_events', 'conversation_tags',
    'conversations', 'csat_ratings', 'historical_actors', 'invitation_intents',
    'knowledge_chunks', 'knowledge_source_versions', 'knowledge_sources', 'messages',
    'service_cycles', 'site_origins', 'sites', 'tags', 'visitors', 'workspace'
  ];
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'validation complete is job-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL OR p_manifest IS NULL OR p_result IS NULL THEN
    RAISE EXCEPTION 'invalid validation complete' USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_manifest::text) > 67108864
     OR octet_length(p_result::text) > 8388608
     OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_result) IS DISTINCT FROM 'object'
     OR p_manifest->>'schema_version' IS DISTINCT FROM '1.0'
     OR p_result->>'schema_version' IS DISTINCT FROM '1.0' THEN
    RAISE EXCEPTION 'invalid validation document' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), '{}') INTO v_keys
  FROM jsonb_object_keys(p_result) AS k;
  IF v_keys IS DISTINCT FROM v_expected
     OR p_result->>'archive_hash' !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(p_result->'valid') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(p_result->'counts') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_result->'dialogsByUtcMonth') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_result->'warnings') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_result->'errors') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_result->'dialogsByUtcMonth') > 120000
     OR jsonb_array_length(p_result->'warnings') > 100
     OR jsonb_array_length(p_result->'errors') > 100 THEN
    RAISE EXCEPTION 'invalid validation result' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), '{}') INTO v_count_keys
  FROM jsonb_object_keys(p_result->'counts') AS k;
  IF v_count_keys IS DISTINCT FROM v_entities THEN
    RAISE EXCEPTION 'invalid validation counts' USING ERRCODE = '22023';
  END IF;

  FOREACH v_key IN ARRAY v_entities LOOP
    IF jsonb_typeof(p_result->'counts'->v_key) IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'invalid validation count' USING ERRCODE = '22023';
    END IF;
    v_text := p_result->'counts'->>v_key;
    IF v_text IS NULL
       OR v_text !~ '^(0|[1-9][0-9]*)$'
       OR char_length(v_text) > 16
       OR v_text::numeric > 9007199254740991 THEN
      RAISE EXCEPTION 'invalid validation count' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  FOREACH v_key IN ARRAY ARRAY['sites', 'invitations', 'knowledgeSources', 'knowledgeChunks'] LOOP
    IF jsonb_typeof(p_result->v_key) IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'invalid validation scalar' USING ERRCODE = '22023';
    END IF;
    v_text := p_result->>v_key;
    IF v_text !~ '^(0|[1-9][0-9]*)$'
       OR char_length(v_text) > 16
       OR v_text::numeric > 9007199254740991 THEN
      RAISE EXCEPTION 'invalid validation scalar' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  FOREACH v_key IN ARRAY ARRAY['expanded_bytes', 'materialized_file_bytes'] LOOP
    IF jsonb_typeof(p_result->v_key) IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'invalid validation bytes' USING ERRCODE = '22023';
    END IF;
    v_text := p_result->>v_key;
    IF v_text !~ '^(0|[1-9][0-9]*)$'
       OR char_length(v_text) > 11
       OR v_text::numeric > 10737418240 THEN
      RAISE EXCEPTION 'invalid validation bytes' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(p_result->'dialogsByUtcMonth')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid dialog month' USING ERRCODE = '22023';
    END IF;
    SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), '{}') INTO v_keys
    FROM jsonb_object_keys(v_item) AS k;
    v_month := v_item->>'month';
    v_text := v_item->>'count';
    IF v_keys IS DISTINCT FROM ARRAY['count', 'month']
       OR jsonb_typeof(v_item->'month') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_item->'count') IS DISTINCT FROM 'number'
       OR v_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
       OR v_text !~ '^(0|[1-9][0-9]*)$'
       OR char_length(v_text) > 16
       OR v_text::numeric > 9007199254740991
       OR v_month COLLATE "C" <= v_prev COLLATE "C" THEN
      RAISE EXCEPTION 'invalid dialog month' USING ERRCODE = '22023';
    END IF;
    v_prev := v_month;
  END LOOP;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(p_result->'warnings')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'string'
       OR v_item #>> '{}' !~ '^[a-z0-9_]{1,64}$' THEN
      RAISE EXCEPTION 'invalid validation warning' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  IF (p_result->>'valid')::boolean AND jsonb_array_length(p_result->'errors') <> 0 THEN
    RAISE EXCEPTION 'valid result cannot carry errors' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(p_result->'errors')
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid validation issue' USING ERRCODE = '22023';
    END IF;
    SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), '{}') INTO v_keys
    FROM jsonb_object_keys(v_item) AS k;
    IF NOT (v_keys <@ ARRAY['code', 'entry', 'line'])
       OR NOT (v_keys @> ARRAY['code'])
       OR jsonb_typeof(v_item->'code') IS DISTINCT FROM 'string'
       OR v_item->>'code' !~ '^[a-z0-9_]{1,64}$' THEN
      RAISE EXCEPTION 'invalid validation issue' USING ERRCODE = '22023';
    END IF;
    IF v_item ? 'entry' THEN
      v_entry := v_item->>'entry';
      IF jsonb_typeof(v_item->'entry') IS DISTINCT FROM 'string'
         OR char_length(v_entry) > 512
         OR v_entry !~ '^(entities/(workspace|sites|site_origins|visitors|contacts|conversations|messages|conversation_events|attachments|historical_actors|invitation_intents|tags|conversation_tags|canned_replies|knowledge_sources|knowledge_source_versions|knowledge_chunks|business_schedules|service_cycles|csat_ratings|ai_confirmed_resolutions|audit_events)\.ndjson|files/[0-9a-f]{64})$' THEN
        RAISE EXCEPTION 'invalid validation issue entry' USING ERRCODE = '22023';
      END IF;
    END IF;
    IF v_item ? 'line' THEN
      IF jsonb_typeof(v_item->'line') IS DISTINCT FROM 'number' THEN
        RAISE EXCEPTION 'invalid validation issue line' USING ERRCODE = '22023';
      END IF;
      v_text := v_item->>'line';
      IF v_text !~ '^[1-9][0-9]*$'
         OR char_length(v_text) > 16
         OR v_text::numeric > 9007199254740991 THEN
        RAISE EXCEPTION 'invalid validation issue line' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.kind = 'validate'
  FOR UPDATE;
  IF NOT FOUND OR j.fence IS DISTINCT FROM p_fence OR j.source_upload_job_id IS NULL THEN
    RAISE EXCEPTION 'validation fence is not current' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.memberships m
  WHERE m.id = j.requester_membership_id
    AND m.workspace_id = v_ws
    AND m.state = 'active'
    AND m.role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation requester is not an active admin' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_jobs upload
  JOIN public.portability_objects o
    ON o.job_id = upload.id
   AND o.workspace_id = upload.workspace_id
   AND o.object_id = upload.archive_ref
  WHERE upload.id = j.source_upload_job_id
    AND upload.workspace_id = v_ws
    AND upload.kind = 'upload'
    AND upload.state = 'completed'
    AND upload.phase = 'done'
    AND upload.archive_hash = j.archive_hash
    AND upload.archive_ref = j.archive_ref
    AND upload.expires_at IS NOT NULL
    AND upload.expires_at > pg_catalog.clock_timestamp()
    AND o.kind = 'upload'
    AND o.state = 'ready'
    AND o.sha256 = j.archive_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'upload is not a live archive' USING ERRCODE = '42501';
  END IF;

  IF p_result->>'archive_hash' IS DISTINCT FROM j.archive_hash THEN
    RAISE EXCEPTION 'result archive hash is not the upload' USING ERRCODE = '22023';
  END IF;

  IF j.state = 'completed' AND j.phase = 'done' THEN
    IF j.validation_manifest IS NOT DISTINCT FROM p_manifest
       AND j.validation_result IS NOT DISTINCT FROM p_result
       AND j.lease_until IS NULL
       AND j.safe_error IS NULL THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'validation result conflict' USING ERRCODE = '23505';
  END IF;

  IF j.state IS DISTINCT FROM 'running'
     OR j.phase IS DISTINCT FROM 'validate'
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'validation fence is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'completed',
      phase = 'done',
      finished_at = pg_catalog.clock_timestamp(),
      lease_until = NULL,
      validation_manifest = p_manifest,
      validation_result = p_result,
      safe_error = NULL
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.state = 'running';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation fence is not current' USING ERRCODE = '42501';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_request_validation(uuid, text, uuid, uuid, text, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_import_worker_context(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_complete_validation(uuid, integer, jsonb, jsonb) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_request_validation(uuid, text, uuid, uuid, text, text)
  FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_import_worker_context(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_complete_validation(uuid, integer, jsonb, jsonb)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_request_validation(uuid, text, uuid, uuid, text, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_import_worker_context(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_complete_validation(uuid, integer, jsonb, jsonb) TO osc_job;

-- Validation service dispatch and safe status.
-- Validation service seam. Applies after shared 0044 and import-validation.sql.
-- Replaces worker context and job status. Adds cancel and terminal archive failure.
-- A failed validation does not delete the upload or release its hold.

CREATE OR REPLACE FUNCTION public.portability_export_worker_context(p_job uuid, p_fence integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  j public.portability_jobs%ROWTYPE;
  v_user text;
  v_cursor text;
  v_live boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'export worker context is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL THEN
    RAISE EXCEPTION 'invalid export worker context' USING ERRCODE = '22023';
  END IF;

  SELECT w.lifecycle = 'active' INTO v_live
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.lease_until > pg_catalog.clock_timestamp()
    AND (
      q.state = 'running'
      OR (q.state = 'revoked' AND q.phase = 'cleanup')
    )
  FOR UPDATE;
  IF NOT FOUND OR j.kind NOT IN ('export', 'validate') THEN
    RAISE EXCEPTION 'export job is not current' USING ERRCODE = '42501';
  END IF;

  IF j.phase IS DISTINCT FROM 'cleanup' THEN
    IF v_live IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
    END IF;
    SELECT m.user_id::text INTO v_user
    FROM public.memberships m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND m.state = 'active'
      AND m.role IN ('admin', 'owner')
    FOR SHARE;
    IF NOT FOUND OR v_user IS NULL OR v_user = '' OR char_length(v_user) > 256 THEN
      RAISE EXCEPTION 'export requester is not an active admin' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT m.user_id::text INTO v_user
    FROM public.memberships m
    WHERE m.id = j.requester_membership_id
      AND m.workspace_id = v_ws
      AND char_length(m.user_id::text) <= 256;
  END IF;

  v_cursor := CASE
    WHEN j.through_cursor IS NULL THEN NULL
    ELSE trunc(j.through_cursor)::text
  END;
  RETURN pg_catalog.jsonb_build_object(
    'job_id', j.id,
    'workspace_id', j.workspace_id,
    'fence', j.fence,
    'kind', j.kind,
    'phase', j.phase,
    'state', j.state,
    'requester_membership_id', j.requester_membership_id,
    'user_id', v_user,
    'site_ids', to_jsonb(j.site_ids),
    'temporary_byte_cap', CASE WHEN j.temporary_byte_cap IS NULL THEN NULL ELSE j.temporary_byte_cap::text END,
    'quota_reservation_id', j.quota_reservation_id,
    'source_workspace_id', j.source_workspace_id,
    'source_origin_id', j.source_origin_id,
    'source_ledger_id', j.source_ledger_id,
    'required_from', j.required_from,
    'through_cursor', v_cursor,
    'through_digest', j.through_digest,
    'source_gate_id', j.source_gate_id
  );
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
  IF j.kind = 'export' AND v_life IS DISTINCT FROM 'active' THEN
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

CREATE FUNCTION public.portability_cancel_validation(p_job uuid, p_member uuid, p_user text)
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
    RAISE EXCEPTION 'validation cancel is tenant-only' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR p_job IS NULL OR p_member IS NULL OR p_user IS NULL OR p_user = '' OR char_length(p_user) > 256 THEN
    RAISE EXCEPTION 'invalid validation cancel' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active' USING ERRCODE = '42501';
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
    AND q.kind = 'validate'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation job is not current' USING ERRCODE = '42501';
  END IF;
  IF j.state = 'cancelled' AND j.phase = 'done' AND j.lease_until IS NULL THEN
    RETURN public.portability_job_status(p_job, p_member, p_user);
  END IF;
  IF j.state NOT IN ('queued', 'running', 'retrying') OR j.phase = 'done' THEN
    RAISE EXCEPTION 'validation job is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'cancelled',
      phase = 'done',
      lease_until = NULL,
      fence = q.fence + 1,
      finished_at = pg_catalog.clock_timestamp()
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = j.fence
    AND q.kind = 'validate';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation job is not current' USING ERRCODE = '42501';
  END IF;
  RETURN public.portability_job_status(p_job, p_member, p_user);
END;
$$;

CREATE FUNCTION public.portability_validation_fail(p_job uuid, p_fence integer, p_code text)
RETURNS void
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
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'validation fail is job-only' USING ERRCODE = '42501';
  END IF;
  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_job IS NULL OR p_fence IS NULL OR p_code IS DISTINCT FROM 'IMPORT_ARCHIVE_INVALID' THEN
    RAISE EXCEPTION 'invalid validation failure' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.workspaces w
  WHERE w.id = v_ws
  FOR UPDATE;

  SELECT * INTO j
  FROM public.portability_jobs q
  WHERE q.id = p_job
    AND q.workspace_id = v_ws
    AND q.kind = 'validate'
  FOR UPDATE;
  IF NOT FOUND OR j.fence IS DISTINCT FROM p_fence THEN
    RAISE EXCEPTION 'validation fence is not current' USING ERRCODE = '42501';
  END IF;
  IF j.state = 'failed'
     AND j.phase = 'done'
     AND j.safe_error = 'IMPORT_ARCHIVE_INVALID'
     AND j.lease_until IS NULL THEN
    RETURN;
  END IF;
  IF j.state IS DISTINCT FROM 'running'
     OR j.lease_until IS NULL
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'validation fence is not current' USING ERRCODE = '42501';
  END IF;

  UPDATE public.portability_jobs q
  SET state = 'failed',
      phase = 'done',
      lease_until = NULL,
      safe_error = 'IMPORT_ARCHIVE_INVALID',
      finished_at = pg_catalog.clock_timestamp(),
      validation_manifest = NULL,
      validation_result = NULL
  WHERE q.id = j.id
    AND q.workspace_id = v_ws
    AND q.fence = p_fence
    AND q.state = 'running'
    AND q.kind = 'validate';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation fence is not current' USING ERRCODE = '42501';
  END IF;
END;
$$;

ALTER FUNCTION public.portability_export_worker_context(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_job_status(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_cancel_validation(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.portability_validation_fail(uuid, integer, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.portability_export_worker_context(uuid, integer)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_job_status(uuid, uuid, text)
  FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_cancel_validation(uuid, uuid, text)
  FROM PUBLIC, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION public.portability_validation_fail(uuid, integer, text)
  FROM PUBLIC, osc_tenant, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION public.portability_export_worker_context(uuid, integer) TO osc_job;
GRANT EXECUTE ON FUNCTION public.portability_job_status(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_cancel_validation(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.portability_validation_fail(uuid, integer, text) TO osc_job;
