-- Privacy schema and fixed metadata functions. Purge workers are later hooks.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'osc_privacy') THEN
    CREATE ROLE osc_privacy NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

ALTER ROLE osc_privacy NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
-- osc_privacy is never granted to osc_tenant, osc_auth, osc_job, osc_realtime, or PUBLIC.
DO $$BEGIN IF EXISTS(SELECT 1 FROM pg_auth_members WHERE roleid='osc_privacy'::regrole OR member='osc_privacy'::regrole) THEN RAISE EXCEPTION 'Unsafe privacy role memberships'; END IF; END $$;

GRANT USAGE ON SCHEMA public TO osc_privacy;
GRANT EXECUTE ON FUNCTION public.tenant_id() TO osc_privacy;

ALTER TABLE public.workspaces
  ADD COLUMN pending_retention_days integer,
  ADD COLUMN retention_delete_after timestamptz;

ALTER TABLE public.workspaces
  ADD CONSTRAINT workspaces_pending_retention_days_check
  CHECK (pending_retention_days IS NULL OR pending_retention_days >= 0);

REVOKE UPDATE (pending_retention_days, retention_delete_after) ON public.workspaces FROM osc_tenant;

ALTER TABLE public.conversations
  ADD COLUMN retention_floor bigint NOT NULL DEFAULT 0,
  ADD COLUMN public_retention_floor bigint NOT NULL DEFAULT 0,
  ADD COLUMN visibility_epoch integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT conversations_retention_floor_check CHECK (retention_floor >= 0),
  ADD CONSTRAINT conversations_public_retention_floor_check CHECK (public_retention_floor >= 0),
  ADD CONSTRAINT conversations_visibility_epoch_check CHECK (visibility_epoch >= 0);

REVOKE UPDATE (retention_floor, public_retention_floor, visibility_epoch) ON public.conversations FROM osc_tenant;

CREATE TABLE public.privacy_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  subject_kind text NOT NULL CHECK (subject_kind IN ('visitor', 'workspace', 'range')),
  subject_id uuid,
  cutoff timestamptz,
  through_seq bigint CHECK (through_seq >= 0),
  intent jsonb NOT NULL,
  requester_hash text,
  state text NOT NULL DEFAULT 'preparing' CHECK (state IN ('preparing', 'queued', 'purging', 'retrying', 'completed')),
  phase text NOT NULL DEFAULT 'journal' CHECK (phase IN ('journal', 'drain', 'objects', 'queue', 'rows', 'done')),
  processed integer NOT NULL DEFAULT 0 CHECK (processed >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  receipt jsonb,
  error_code text,
  due_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  fence integer NOT NULL DEFAULT 0 CHECK (fence >= 0)
);

CREATE INDEX privacy_jobs_preparing_idx
  ON public.privacy_jobs (due_at, id)
  WHERE state = 'preparing';

CREATE INDEX privacy_jobs_claim_idx
  ON public.privacy_jobs (due_at, id)
  WHERE state IN ('queued', 'purging', 'retrying');

ALTER TABLE public.privacy_jobs
  ADD CONSTRAINT privacy_jobs_workspace_id_key UNIQUE (workspace_id, id);

CREATE TABLE public.privacy_object_deletions (
  job_id uuid NOT NULL REFERENCES public.privacy_jobs (id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  object_key text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  PRIMARY KEY (job_id, object_key),
  FOREIGN KEY (workspace_id, job_id) REFERENCES public.privacy_jobs (workspace_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE public.privacy_queue_deletions (
  job_id uuid NOT NULL REFERENCES public.privacy_jobs (id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  event_id uuid NOT NULL,
  done boolean NOT NULL DEFAULT false,
  PRIMARY KEY (job_id, event_id),
  FOREIGN KEY (workspace_id, job_id) REFERENCES public.privacy_jobs (workspace_id, id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE public.privacy_queue_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_queue_deletions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.privacy_queue_deletions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.privacy_queue_deletions TO osc_privacy;
CREATE POLICY privacy_queue_deletions_privacy ON public.privacy_queue_deletions
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE TABLE public.privacy_workspace_turns (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces (id),
  last_claimed_at timestamptz
);

CREATE TABLE public.deleted_command_keys (
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  command_key_id uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (workspace_id, command_key_id, digest)
);

CREATE TABLE public.privacy_replay_receipts (
  ledger_id uuid PRIMARY KEY,
  origin_id uuid NOT NULL,
  cursor numeric NOT NULL,
  digest text NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.attachment_writers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  attachment_id uuid NOT NULL,
  object_key text NOT NULL,
  storage_kind text NOT NULL DEFAULT 'unknown' CHECK(storage_kind IN('local','remote','unknown')),
  writer_origin_id uuid,
  state text NOT NULL DEFAULT 'writing' CHECK (state IN ('writing', 'settled', 'unknown')),
  deadline timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX attachment_writers_workspace_idx
  ON public.attachment_writers (workspace_id, deadline);

CREATE TABLE public.privacy_execution_context (
  backend_pid integer PRIMARY KEY,
  xid bigint NOT NULL,
  job_id uuid NOT NULL,
  fence integer NOT NULL CHECK (fence >= 0)
);

CREATE TABLE public.privacy_financial_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  state text NOT NULL CHECK (state IN ('reserved', 'unknown', 'settled', 'released')),
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  settled_micros bigint NOT NULL DEFAULT 0 CHECK (settled_micros>=0),
  funding text NOT NULL DEFAULT 'selfhosted' CHECK (funding IN('selfhosted','byok','platform')),
  currency text NOT NULL DEFAULT 'USD' CHECK(currency='USD'),
  provider text NOT NULL,
  external_usage_id text CHECK (external_usage_id IS NULL OR length(external_usage_id) <= 256),
  price jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CONSTRAINT privacy_financial_records_price_object CHECK (price IS NULL OR jsonb_typeof(price) = 'object')
);

CREATE TABLE public.privacy_financial_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  financial_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  account_id uuid,
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  FOREIGN KEY (workspace_id, financial_id) REFERENCES public.privacy_financial_records (workspace_id, id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES public.budget_accounts (workspace_id, id)
);

CREATE UNIQUE INDEX privacy_financial_accounts_named_uidx
  ON public.privacy_financial_accounts (financial_id, account_id)
  WHERE account_id IS NOT NULL;

-- Live buckets are unique per workspace/site/period, including NULLs.
-- Detached unresolved rows (both identifiers NULL) stay as separate random ids.
CREATE TABLE public.privacy_call_totals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES public.workspaces (id),
  site_id uuid REFERENCES public.sites (id),
  period date NOT NULL,
  used_calls bigint NOT NULL CHECK (used_calls >= 0),
  pending_calls bigint NOT NULL CHECK (pending_calls >= 0 AND pending_calls <= used_calls)
);

CREATE UNIQUE INDEX privacy_call_totals_scope_uidx
  ON public.privacy_call_totals (workspace_id, site_id, period) NULLS NOT DISTINCT
  WHERE workspace_id IS NOT NULL;

ALTER TABLE public.privacy_financial_records
  ADD COLUMN call_bucket_id uuid REFERENCES public.privacy_call_totals (id),
  ADD COLUMN call_pending boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT privacy_financial_pending_bucket CHECK(NOT call_pending OR call_bucket_id IS NOT NULL),
  ADD COLUMN resolution_kind text,
  ADD COLUMN resolution_proof text,
  ADD CONSTRAINT privacy_financial_records_resolution_chk CHECK (
    (resolution_kind IS NULL AND resolution_proof IS NULL)
    OR (resolution_kind = 'settle' AND resolution_proof IS NULL)
    OR (resolution_kind = 'release' AND resolution_proof IN ('NOT_STARTED', 'PROVIDER_CONFIRMED_ZERO'))
    OR (resolution_kind = 'used' AND resolution_proof IS NULL)
  );

CREATE INDEX privacy_financial_records_bucket_idx
  ON public.privacy_financial_records (call_bucket_id)
  WHERE call_bucket_id IS NOT NULL;

ALTER TABLE public.privacy_call_totals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_call_totals FORCE ROW LEVEL SECURITY;

CREATE POLICY privacy_call_totals_tenant_select ON public.privacy_call_totals
  FOR SELECT TO osc_tenant
  USING (workspace_id = public.tenant_id());

CREATE POLICY privacy_call_totals_privacy ON public.privacy_call_totals
  FOR ALL TO osc_privacy
  USING (workspace_id IS NULL OR workspace_id = public.tenant_id())
  WITH CHECK (workspace_id IS NULL OR workspace_id = public.tenant_id());

REVOKE ALL ON public.privacy_call_totals FROM PUBLIC;
GRANT SELECT ON public.privacy_call_totals TO osc_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.privacy_call_totals TO osc_privacy;


CREATE FUNCTION public.privacy_price_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  pair record;
BEGIN
  IF NEW.price IS NULL THEN
    RETURN NEW;
  END IF;
  IF jsonb_typeof(NEW.price) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'unsafe price';
  END IF;
  FOR pair IN SELECT key, value FROM jsonb_each(NEW.price)
  LOOP
    IF pair.key NOT IN ('input_micros_per_million','output_micros_per_million','reasoning_micros_per_million','max_input_tokens','max_output_tokens','max_reasoning_tokens','max_attempts') OR jsonb_typeof(pair.value) IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'unsafe price';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER privacy_financial_price_guard
  BEFORE INSERT OR UPDATE ON public.privacy_financial_records
  FOR EACH ROW EXECUTE FUNCTION public.privacy_price_guard();

ALTER TABLE public.privacy_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_object_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_object_deletions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_workspace_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_workspace_turns FORCE ROW LEVEL SECURITY;
ALTER TABLE public.deleted_command_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deleted_command_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_replay_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_replay_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_writers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_writers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_execution_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_execution_context FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_financial_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_financial_records FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_financial_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_financial_accounts FORCE ROW LEVEL SECURITY;

CREATE POLICY privacy_jobs_tenant_select ON public.privacy_jobs
  FOR SELECT TO osc_tenant
  USING (workspace_id = public.tenant_id());

CREATE POLICY privacy_jobs_privacy_discover ON public.privacy_jobs
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY privacy_object_deletions_privacy ON public.privacy_object_deletions
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY privacy_workspace_turns_privacy ON public.privacy_workspace_turns
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY deleted_command_keys_privacy ON public.deleted_command_keys
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY privacy_replay_receipts_privacy ON public.privacy_replay_receipts
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY attachment_writers_tenant ON public.attachment_writers
  FOR ALL TO osc_tenant
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY attachment_writers_privacy ON public.attachment_writers
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY privacy_execution_context_privacy ON public.privacy_execution_context
  FOR ALL TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE POLICY privacy_financial_records_privacy ON public.privacy_financial_records
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY privacy_financial_accounts_privacy ON public.privacy_financial_accounts
  FOR ALL TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY workspaces_privacy_scope ON public.workspaces
  FOR SELECT TO osc_privacy
  USING (true);

CREATE POLICY sites_privacy_scope ON public.sites
  FOR SELECT TO osc_privacy
  USING (true);

CREATE POLICY visitors_privacy_scope ON public.visitors
  FOR SELECT TO osc_privacy
  USING (true);

CREATE POLICY conversations_privacy_scope ON public.conversations
  FOR SELECT TO osc_privacy
  USING (true);

GRANT SELECT, UPDATE ON public.privacy_jobs TO osc_privacy;
GRANT SELECT ON public.privacy_jobs TO osc_tenant;
GRANT SELECT, INSERT, UPDATE ON public.privacy_workspace_turns TO osc_privacy;
GRANT SELECT, INSERT, UPDATE ON public.privacy_execution_context TO osc_privacy;
GRANT SELECT ON public.workspaces TO osc_privacy;
GRANT SELECT ON public.sites TO osc_privacy;
GRANT SELECT ON public.visitors TO osc_privacy;
GRANT SELECT ON public.conversations TO osc_privacy;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.attachment_writers TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_price_guard() TO osc_privacy;

REVOKE ALL ON FUNCTION public.privacy_price_guard() FROM PUBLIC;
ALTER FUNCTION public.privacy_price_guard() OWNER TO osc_privacy;

CREATE FUNCTION public.privacy_live_scopes(p_scopes jsonb)
RETURNS TABLE (
  scope_index integer,
  alive boolean,
  retention_floor bigint,
  public_retention_floor bigint,
  visibility_epoch integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
  i integer;
  elem jsonb;
  key_name text;
  ws uuid;
  sid uuid;
  vid uuid;
  cid uuid;
  has_site boolean;
  has_visitor boolean;
  has_conv boolean;
  row_alive boolean;
  row_floor bigint;
  row_public bigint;
  row_epoch integer;
BEGIN
  IF jsonb_typeof(p_scopes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'malformed scope';
  END IF;
  n := jsonb_array_length(p_scopes);
  IF n > 2000 THEN
    RAISE EXCEPTION 'malformed scope';
  END IF;
  FOR i IN 0..n - 1 LOOP
    elem := p_scopes -> i;
    IF jsonb_typeof(elem) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'malformed scope';
    END IF;
    has_site := false;
    has_visitor := false;
    has_conv := false;
    sid := NULL;
    vid := NULL;
    cid := NULL;
    FOR key_name IN SELECT jsonb_object_keys(elem) LOOP
      IF key_name NOT IN ('workspace_id', 'site_id', 'visitor_id', 'conversation_id') THEN
        RAISE EXCEPTION 'malformed scope';
      END IF;
    END LOOP;
    IF NOT (elem ? 'workspace_id') THEN
      RAISE EXCEPTION 'malformed scope';
    END IF;
    BEGIN
      ws := (elem ->> 'workspace_id')::uuid;
      IF elem ? 'site_id' THEN
        has_site := true;
        sid := (elem ->> 'site_id')::uuid;
      END IF;
      IF elem ? 'visitor_id' THEN
        has_visitor := true;
        vid := (elem ->> 'visitor_id')::uuid;
      END IF;
      IF elem ? 'conversation_id' THEN
        has_conv := true;
        cid := (elem ->> 'conversation_id')::uuid;
      END IF;
    EXCEPTION
      WHEN invalid_text_representation OR datatype_mismatch THEN
        RAISE EXCEPTION 'malformed scope';
    END;
    IF ws IS NULL OR (has_site AND sid IS NULL) OR (has_visitor AND vid IS NULL) OR (has_conv AND cid IS NULL) THEN
      RAISE EXCEPTION 'malformed scope';
    END IF;
    row_floor := NULL;
    row_public := NULL;
    row_epoch := NULL;
    SELECT EXISTS (
      SELECT 1
      FROM public.workspaces w
      WHERE w.id = ws
        AND w.lifecycle = 'active'
    ) INTO row_alive;
    IF has_site AND NOT EXISTS (
      SELECT 1
      FROM public.sites s
      WHERE s.id = sid
        AND s.workspace_id = ws
        AND s.state = 'active'
    ) THEN
      row_alive := false;
    END IF;
    IF has_visitor AND NOT EXISTS (
      SELECT 1
      FROM public.visitors v
      JOIN public.sites s
        ON s.id = v.site_id
       AND s.workspace_id = v.workspace_id
       AND s.state = 'active'
      WHERE v.id = vid
        AND v.workspace_id = ws
        AND v.deleted_at IS NULL
        AND (NOT has_site OR v.site_id = sid)
    ) THEN
      row_alive := false;
    END IF;
    IF has_conv THEN
      SELECT c.retention_floor, c.public_retention_floor, c.visibility_epoch
      INTO row_floor, row_public, row_epoch
      FROM public.conversations c
      WHERE c.id = cid
        AND c.workspace_id = ws;
      IF NOT FOUND THEN
        row_floor := NULL;
        row_public := NULL;
        row_epoch := NULL;
        row_alive := false;
      ELSIF NOT EXISTS (
        SELECT 1
        FROM public.conversations c
        JOIN public.workspaces w
          ON w.id = c.workspace_id
         AND w.lifecycle = 'active'
        JOIN public.sites s
          ON s.id = c.site_id
         AND s.workspace_id = c.workspace_id
         AND s.state = 'active'
        JOIN public.visitors v
          ON v.id = c.visitor_id
         AND v.workspace_id = c.workspace_id
         AND v.site_id = c.site_id
         AND v.deleted_at IS NULL
        WHERE c.id = cid
          AND c.workspace_id = ws
          AND (NOT has_site OR c.site_id = sid)
          AND (NOT has_visitor OR c.visitor_id = vid)
      ) THEN
        row_alive := false;
      END IF;
    END IF;
    IF NOT row_alive THEN row_floor := NULL; row_public := NULL; row_epoch := NULL; END IF;
    scope_index := i;
    alive := row_alive;
    retention_floor := row_floor;
    public_retention_floor := row_public;
    visibility_epoch := row_epoch;
    RETURN NEXT;
  END LOOP;
END;
$$;

CREATE FUNCTION public.claim_privacy_job()
RETURNS TABLE (workspace_id uuid, id uuid, fence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  live_total integer;
  v_ws uuid;
  v_id uuid;
  v_fence integer;
  v_new_fence integer;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(8420042);
  v_now := clock_timestamp();
  SELECT count(*)::integer
  INTO live_total
  FROM public.privacy_jobs j
  WHERE j.state = 'purging'
    AND j.lease_until > v_now;
  IF live_total >= 2 THEN
    RETURN;
  END IF;
  SELECT j.workspace_id, j.id, j.fence
  INTO v_ws, v_id, v_fence
  FROM public.privacy_jobs j
  LEFT JOIN public.privacy_workspace_turns t
    ON t.workspace_id = j.workspace_id
  WHERE j.state IN ('queued', 'purging', 'retrying')
    AND j.receipt IS NOT NULL
    AND j.due_at <= v_now
    AND (j.lease_until IS NULL OR j.lease_until <= v_now)
    AND NOT EXISTS (
      SELECT 1
      FROM public.privacy_jobs live
      WHERE live.workspace_id = j.workspace_id
        AND live.state = 'purging'
        AND live.lease_until > v_now
    )
  ORDER BY t.last_claimed_at NULLS FIRST, j.due_at, j.id
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.privacy_jobs j
  SET state = 'purging',
      lease_until = v_now + interval '15 seconds',
      fence = j.fence + 1
  WHERE j.id = v_id
    AND j.fence = v_fence
  RETURNING j.fence INTO v_new_fence;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  INSERT INTO public.privacy_workspace_turns AS turns (workspace_id, last_claimed_at)
  VALUES (v_ws, v_now)
  ON CONFLICT ON CONSTRAINT privacy_workspace_turns_pkey DO UPDATE
    SET last_claimed_at = EXCLUDED.last_claimed_at;
  INSERT INTO public.privacy_execution_context AS ctx (backend_pid, xid, job_id, fence)
  VALUES (pg_catalog.pg_backend_pid(), pg_catalog.txid_current(), v_id, v_new_fence)
  ON CONFLICT (backend_pid) DO UPDATE
    SET xid = EXCLUDED.xid,
        job_id = EXCLUDED.job_id,
        fence = EXCLUDED.fence;
  workspace_id := v_ws;
  id := v_id;
  fence := v_new_fence;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.privacy_job_current(p_id uuid, p_fence integer)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.privacy_jobs j
    WHERE j.id = p_id
      AND j.fence = p_fence
      AND j.workspace_id = public.tenant_id()
      AND j.lease_until > clock_timestamp()
      AND j.receipt IS NOT NULL
      AND j.state <> 'completed'
  );
$$;

CREATE FUNCTION public.privacy_job_status(p_id uuid, p_requester_hash text)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', j.id,
    'state', j.state,
    'created_at', j.created_at,
    'completed_at', j.completed_at,
    'progress', jsonb_build_object('phase', j.phase, 'processed', j.processed),
    'error_code', j.error_code
  )
  FROM public.privacy_jobs j
  WHERE p_requester_hash IS NOT NULL
    AND j.requester_hash IS NOT NULL
    AND j.id = p_id
    AND j.requester_hash = p_requester_hash;
$$;

CREATE FUNCTION public.due_privacy_jobs(p_limit integer)
RETURNS TABLE (workspace_id uuid, id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'invalid limit';
  END IF;
  RETURN QUERY
  SELECT j.workspace_id, j.id
  FROM public.privacy_jobs j
  WHERE j.state = 'preparing'
    AND j.due_at <= clock_timestamp()
  ORDER BY j.due_at, j.id
  LIMIT p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.privacy_live_scopes(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_privacy_job() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_job_current(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_job_status(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.due_privacy_jobs(integer) FROM PUBLIC;

ALTER FUNCTION public.privacy_live_scopes(jsonb) OWNER TO osc_privacy;
ALTER FUNCTION public.claim_privacy_job() OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_job_current(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_job_status(uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.due_privacy_jobs(integer) OWNER TO osc_privacy;

GRANT EXECUTE ON FUNCTION public.privacy_live_scopes(jsonb) TO osc_realtime;
GRANT EXECUTE ON FUNCTION public.claim_privacy_job() TO osc_job;
GRANT EXECUTE ON FUNCTION public.privacy_job_current(uuid, integer) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_job_status(uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.due_privacy_jobs(integer) TO osc_job;

-- Later purge hooks (no worker stubs in this migration):
-- journal: copy command idempotency digests into deleted_command_keys, set receipt, queue the job.
-- drain: wait out attachment_writers rows still writing until deadline.
-- objects: insert privacy_object_deletions, delete blobs, mark done.
-- rows: delete tenant payloads at or below conversation retention floors.
-- finance: write privacy_financial_records and privacy_financial_accounts with numeric tariffs only.
-- Those rows keep no run, site, visitor, or requester ids and no free-form payload.
-- replay: insert privacy_replay_receipts for a finished ledger cursor.
-- done: set phase done, state completed, completed_at, and clear the lease.
-- Claim stores only backend_pid, xid, job_id, and fence in privacy_execution_context.
-- That context table has no grants for osc_tenant, osc_auth, osc_job, or osc_realtime.
-- Job discovery policies on privacy_jobs and privacy_workspace_turns are role osc_privacy only.
-- They do not open message, visitor, or receipt payloads to other tenants.
-- osc_realtime reads lifecycle through privacy_live_scopes and receives only the requested scope.
-- osc_tenant selects its own privacy_jobs rows and cannot insert, update, or delete them.
-- No function accepts table SQL or sets a privilege GUC.

-- Reviewed Grok-authored durable barrier and exact-range visibility.
GRANT SELECT ON privacy_jobs TO osc_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON privacy_jobs, deleted_command_keys TO osc_privacy;
GRANT SELECT, UPDATE ON workspaces, visitors, visitor_sessions, visitor_email_links, conversations, ai_runs, realtime_heads TO osc_privacy;
GRANT SELECT ON sites, messages, conversation_events TO osc_privacy;
GRANT SELECT, UPDATE ON outbox_events TO osc_privacy;
GRANT UPDATE(event_id) ON outbox_index TO osc_privacy;
GRANT SELECT, DELETE ON scheduler_due TO osc_privacy;
GRANT SELECT, DELETE ON ai_execution_slots TO osc_privacy;
GRANT SELECT, DELETE ON auth_ws_tickets TO osc_privacy;

DO $$DECLARE t text; BEGIN
FOREACH t IN ARRAY ARRAY['memberships','sites','visitors','visitor_sessions','visitor_email_links','conversations','ai_runs','messages','conversation_events','outbox_events','scheduler_due','deleted_command_keys','attachments'] LOOP
 EXECUTE format('CREATE POLICY privacy_barrier_scope ON %I TO osc_privacy USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id())',t);
END LOOP;
CREATE POLICY privacy_barrier_workspace ON workspaces TO osc_privacy USING(id=tenant_id()) WITH CHECK(id=tenant_id());
END $$;
GRANT SELECT,UPDATE ON memberships,sites TO osc_privacy;
CREATE INDEX privacy_jobs_range_barrier_idx ON privacy_jobs(workspace_id,subject_id,through_seq,cutoff) WHERE subject_kind='range';
CREATE INDEX message_retention_barrier_idx ON messages(workspace_id,conversation_id,seq,created_at);
CREATE FUNCTION privacy_require_intent(p_intent jsonb, p_group text)
RETURNS TABLE (
  id uuid,
  origin_id uuid,
  workspace_id uuid,
  requested_at timestamptz,
  subject_kind text,
  subject_id uuid,
  cutoff timestamptz,
  through_seq bigint,
  command_key_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_keys text[];
  v_subject_keys text[];
  v_uuid text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF p_intent IS NULL OR jsonb_typeof(p_intent) <> 'object' THEN
    RAISE EXCEPTION 'invalid privacy intent';
  END IF;
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_intent) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['command_key_id','deleted_command_hashes','id','origin_id','requested_at','subject','version','workspace_id']::text[] THEN
    RAISE EXCEPTION 'invalid privacy intent';
  END IF;
  IF jsonb_typeof(p_intent->'version') <> 'number' OR (p_intent->>'version')::numeric <> 1
     OR jsonb_typeof(p_intent->'requested_at') <> 'string'
     OR jsonb_typeof(p_intent->'subject') <> 'object'
     OR jsonb_typeof(p_intent->'deleted_command_hashes') <> 'array'
     OR jsonb_typeof(p_intent->'id') <> 'string'
     OR jsonb_typeof(p_intent->'origin_id') <> 'string'
     OR jsonb_typeof(p_intent->'workspace_id') <> 'string'
     OR jsonb_typeof(p_intent->'command_key_id') <> 'string' THEN
    RAISE EXCEPTION 'invalid privacy intent';
  END IF;
  IF (p_intent->>'id') !~ v_uuid OR (p_intent->>'origin_id') !~ v_uuid
     OR (p_intent->>'workspace_id') !~ v_uuid OR (p_intent->>'command_key_id') !~ v_uuid THEN
    RAISE EXCEPTION 'invalid privacy intent';
  END IF;
  IF (p_intent->>'requested_at')::timestamptz > clock_timestamp() + interval '1 minute' THEN
    RAISE EXCEPTION 'privacy request time is ahead of the server';
  END IF;
  IF jsonb_array_length(p_intent->'deleted_command_hashes') > 1000
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements_text(p_intent->'deleted_command_hashes') AS h(digest)
       WHERE h.digest !~ '^[a-f0-9]{64}$'
     ) THEN
    RAISE EXCEPTION 'invalid deleted command hashes';
  END IF;
  SELECT array_agg(k ORDER BY k) INTO v_subject_keys FROM jsonb_object_keys(p_intent->'subject') AS k;
  IF p_group = 'fixed' THEN
    IF NOT ((p_intent->'subject'->>'kind'='workspace' AND v_subject_keys=ARRAY['kind']::text[])
       OR (p_intent->'subject'->>'kind'='visitor' AND v_subject_keys=ARRAY['kind','visitor_id']::text[] AND (p_intent->'subject'->>'visitor_id') ~ v_uuid)) THEN
      RAISE EXCEPTION 'invalid privacy subject';
    END IF;
    id := (p_intent->>'id')::uuid;
    origin_id := (p_intent->>'origin_id')::uuid;
    workspace_id := (p_intent->>'workspace_id')::uuid;
    requested_at := (p_intent->>'requested_at')::timestamptz;
    subject_kind := p_intent->'subject'->>'kind';
    subject_id := CASE WHEN subject_kind='workspace' THEN workspace_id ELSE (p_intent->'subject'->>'visitor_id')::uuid END;
    cutoff := NULL;
    through_seq := NULL;
    command_key_id := (p_intent->>'command_key_id')::uuid;
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_subject_keys IS DISTINCT FROM ARRAY['conversation_id','cutoff','kind','through_seq']::text[]
     OR (p_intent->'subject'->>'kind') <> 'range'
     OR jsonb_typeof(p_intent->'subject'->'conversation_id') <> 'string'
     OR jsonb_typeof(p_intent->'subject'->'cutoff') <> 'string'
     OR jsonb_typeof(p_intent->'subject'->'through_seq') NOT IN ('number','string')
     OR (p_intent->'subject'->>'conversation_id') !~ v_uuid THEN
    RAISE EXCEPTION 'invalid privacy range';
  END IF;
  IF (p_intent->'subject'->>'through_seq') !~ '^(0|[1-9][0-9]*)$' THEN
    RAISE EXCEPTION 'invalid privacy range';
  END IF;
  id := (p_intent->>'id')::uuid;
  origin_id := (p_intent->>'origin_id')::uuid;
  workspace_id := (p_intent->>'workspace_id')::uuid;
  requested_at := (p_intent->>'requested_at')::timestamptz;
  subject_kind := 'range';
  subject_id := (p_intent->'subject'->>'conversation_id')::uuid;
  cutoff := (p_intent->'subject'->>'cutoff')::timestamptz;
  through_seq := (p_intent->'subject'->>'through_seq')::bigint;
  command_key_id := (p_intent->>'command_key_id')::uuid;
  RETURN NEXT;
END $$;

CREATE FUNCTION privacy_store_hashes(p_workspace uuid, p_key uuid, p_intent jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO deleted_command_keys (workspace_id, command_key_id, digest)
  SELECT p_workspace, p_key, h.digest
  FROM jsonb_array_elements_text(p_intent->'deleted_command_hashes') AS h(digest)
  ON CONFLICT (workspace_id, command_key_id, digest) DO NOTHING;
$$;

CREATE FUNCTION privacy_apply_barrier(p_job uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := tenant_id();
  v_kind text;
  v_subject uuid;
  v_cutoff timestamptz;
  v_through bigint;
  v_conversations uuid[];
  v_runs uuid[];
  v_events uuid[];
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'privacy barrier requires a workspace';
  END IF;
  SELECT subject_kind, subject_id, cutoff, through_seq
    INTO v_kind, v_subject, v_cutoff, v_through
  FROM privacy_jobs
  WHERE id = p_job AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy job is outside the workspace';
  END IF;
  PERFORM 1 FROM workspaces WHERE id = v_ws FOR UPDATE;

  IF v_kind = 'workspace' THEN
    UPDATE workspaces SET lifecycle = 'deleting' WHERE id = v_ws;
    UPDATE visitors
      SET deleted_at = COALESCE(deleted_at, clock_timestamp()),
          identity_version = identity_version + CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END
      WHERE workspace_id = v_ws;
    UPDATE visitor_sessions
      SET revoked_at = COALESCE(revoked_at, clock_timestamp())
      WHERE workspace_id = v_ws AND revoked_at IS NULL;
    UPDATE visitor_email_links
      SET revoked_at = COALESCE(revoked_at, clock_timestamp())
      WHERE workspace_id = v_ws AND revoked_at IS NULL;
    DELETE FROM auth_ws_tickets WHERE workspace_ref = v_ws;
  ELSIF v_kind = 'visitor' THEN
    UPDATE visitors
      SET deleted_at = COALESCE(deleted_at, clock_timestamp()),
          identity_version = identity_version + CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END
      WHERE workspace_id = v_ws AND id = v_subject;

    UPDATE visitor_sessions
      SET revoked_at = COALESCE(revoked_at, clock_timestamp())
      WHERE workspace_id = v_ws AND visitor_id = v_subject AND revoked_at IS NULL;
    UPDATE visitor_email_links
      SET revoked_at = COALESCE(revoked_at, clock_timestamp())
      WHERE workspace_id = v_ws AND visitor_id = v_subject AND revoked_at IS NULL;
    DELETE FROM auth_ws_tickets WHERE workspace_ref = v_ws AND visitor_ref = v_subject;
  END IF;

  UPDATE conversations c
    SET handling_version = c.handling_version + 1,
        visibility_epoch = c.visibility_epoch + 1
    WHERE c.workspace_id = v_ws
      AND (
        v_kind = 'workspace'
        OR (v_kind = 'visitor' AND c.visitor_id = v_subject)
        OR (v_kind = 'range' AND c.id = v_subject)
      );
  SELECT COALESCE(array_agg(c.id), ARRAY[]::uuid[]) INTO v_conversations
  FROM conversations c
  WHERE c.workspace_id = v_ws
    AND (
      v_kind = 'workspace'
      OR (v_kind = 'visitor' AND c.visitor_id = v_subject)
      OR (v_kind = 'range' AND c.id = v_subject)
    );
  UPDATE realtime_heads h
    SET visibility_epoch = c.visibility_epoch
    FROM conversations c
    WHERE h.conversation_id = c.id
      AND h.workspace_id = v_ws
      AND c.workspace_id = v_ws
      AND c.id = ANY (v_conversations);

  SELECT COALESCE(array_agg(r.id),ARRAY[]::uuid[]) INTO v_runs FROM ai_runs r
  WHERE r.workspace_id=v_ws AND (v_kind='workspace' OR r.conversation_id=ANY(v_conversations));
  UPDATE ai_runs
    SET lease_token = NULL,
        effect_lease = NULL,
        answer = NULL,
        state = CASE WHEN state = 'unknown' THEN 'unknown' ELSE 'suppressed' END
    WHERE workspace_id = v_ws AND id = ANY (v_runs);
  DELETE FROM ai_execution_slots WHERE workspace_id = v_ws AND run_id = ANY (v_runs);
  DELETE FROM scheduler_due WHERE workspace_id = v_ws AND ref_id = ANY (v_runs);

  IF v_kind IN ('visitor','workspace') THEN
    SELECT COALESCE(array_agg(e.id), ARRAY[]::uuid[]) INTO v_events
    FROM outbox_events e
    WHERE e.workspace_id = v_ws
      AND e.state = 'pending'
      AND (
        e.aggregate_id = ANY (v_conversations)
        OR (v_kind = 'visitor' AND e.aggregate_id = v_subject)
        OR v_kind = 'workspace'
      );
    UPDATE notification_deliveries d SET state='suppressed',finished_at=clock_timestamp()
      WHERE d.workspace_id=v_ws AND d.state IN('queued','running') AND (v_kind='workspace' OR d.conversation_id=ANY(v_conversations));
    UPDATE webhook_deliveries d SET state='suppressed',lease_until=NULL,fence=fence+1,finished_at=clock_timestamp()
      WHERE d.workspace_id=v_ws AND d.state IN('queued','running') AND (v_kind='workspace' OR EXISTS(SELECT 1 FROM webhook_events e JOIN conversation_events ce ON ce.id=e.canonical_event_id AND ce.workspace_id=e.workspace_id WHERE e.workspace_id=v_ws AND e.id=d.event_id AND ce.conversation_id=ANY(v_conversations)));
    PERFORM 1 FROM outbox_index i WHERE i.workspace_id=v_ws AND i.event_id=ANY(v_events) ORDER BY i.available_at,i.event_id FOR UPDATE;
    UPDATE outbox_events
      SET state = 'done'
      WHERE workspace_id = v_ws AND id = ANY (v_events);
    DELETE FROM scheduler_due WHERE workspace_id = v_ws AND ref_id = ANY (v_events);
  END IF;
END $$;

CREATE FUNCTION privacy_begin(p_intent jsonb, p_member uuid, p_user text, p_requester_hash text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_intent record;
  v_ws uuid := tenant_id();
  v_existing uuid;
  v_role text;
BEGIN
  IF v_ws IS NULL OR p_requester_hash IS NULL OR p_requester_hash !~ '^[a-f0-9]{64}$' OR p_member IS NULL OR p_user IS NULL OR p_user = '' THEN
    RAISE EXCEPTION 'invalid privacy begin';
  END IF;
  SELECT * INTO v_intent FROM privacy_require_intent(p_intent, 'fixed');
  IF v_intent.workspace_id IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace';
  END IF;
  IF v_intent.subject_kind = 'workspace' AND v_intent.subject_id IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace';
  END IF;
  PERFORM 1 FROM workspaces WHERE id = v_ws AND lifecycle = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active';
  END IF;
  SELECT m.role INTO v_role
  FROM memberships m
  WHERE m.id = p_member
    AND m.workspace_id = v_ws
    AND m.user_id::text = p_user
    AND m.state = 'active'
  FOR UPDATE;
  IF v_intent.subject_kind = 'visitor' AND COALESCE(v_role,'') NOT IN ('admin','owner') THEN
    RAISE EXCEPTION 'privacy actor is not allowed';
  END IF;
  IF v_intent.subject_kind = 'workspace' AND v_role IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'privacy actor is not allowed';
  END IF;
  IF v_intent.subject_kind = 'visitor' THEN
    PERFORM 1 FROM sites WHERE workspace_id=v_ws AND id=(SELECT site_id FROM visitors WHERE id=v_intent.subject_id AND workspace_id=v_ws) FOR UPDATE;
    PERFORM 1 FROM visitors WHERE id = v_intent.subject_id AND workspace_id = v_ws FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'privacy visitor missing';
    END IF;
  END IF;
  SELECT id INTO v_existing
  FROM privacy_jobs
  WHERE workspace_id = v_ws
    AND subject_kind = v_intent.subject_kind
    AND subject_id = v_intent.subject_id
    AND state <> 'completed'
  FOR UPDATE;
  IF FOUND THEN
    RETURN v_existing;
  END IF;
  INSERT INTO privacy_jobs (
    id, workspace_id, subject_kind, subject_id, intent, requester_hash, state, phase
  ) VALUES (
    v_intent.id, v_ws, v_intent.subject_kind, v_intent.subject_id, p_intent, p_requester_hash, 'preparing', 'journal'
  );
  PERFORM privacy_store_hashes(v_ws, v_intent.command_key_id, p_intent);
  PERFORM privacy_apply_barrier(v_intent.id);
  RETURN v_intent.id;
END $$;

CREATE FUNCTION privacy_begin_range(p_intent jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_intent record;
  v_ws uuid := tenant_id();
  v_days integer;
  v_next bigint;
  v_existing uuid;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid privacy range';
  END IF;
  SELECT * INTO v_intent FROM privacy_require_intent(p_intent, 'range');
  IF v_intent.workspace_id IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'foreign workspace';
  END IF;
  PERFORM 1 FROM workspaces WHERE id = v_ws AND lifecycle = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace is not active';
  END IF;
  IF EXISTS (
    SELECT 1 FROM workspaces
    WHERE id = v_ws AND retention_delete_after IS NOT NULL AND retention_delete_after <= clock_timestamp()
  ) THEN
    UPDATE workspaces
      SET retention_days = pending_retention_days,
          pending_retention_days = NULL,
          retention_delete_after = NULL
      WHERE id = v_ws
        AND retention_delete_after IS NOT NULL
        AND retention_delete_after <= clock_timestamp()
        AND pending_retention_days IS NOT NULL;
  END IF;
  SELECT retention_days INTO v_days FROM workspaces WHERE id = v_ws;
  IF v_days IS NULL OR v_intent.cutoff > clock_timestamp() - make_interval(days => v_days) THEN
    RAISE EXCEPTION 'retention cutoff is not eligible';
  END IF;
  SELECT next_seq INTO v_next
  FROM conversations
  WHERE id = v_intent.subject_id AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy conversation missing';
  END IF;
  IF v_intent.through_seq > v_next - 1 THEN
    RAISE EXCEPTION 'privacy range is ahead of the conversation';
  END IF;
  SELECT id INTO v_existing
  FROM privacy_jobs
  WHERE workspace_id = v_ws
    AND subject_kind = 'range'
    AND subject_id = v_intent.subject_id
    AND state <> 'completed'
  FOR UPDATE;
  IF FOUND THEN
    RETURN v_existing;
  END IF;
  INSERT INTO privacy_jobs (
    id, workspace_id, subject_kind, subject_id, cutoff, through_seq, intent, requester_hash, state, phase
  ) VALUES (
    v_intent.id, v_ws, 'range', v_intent.subject_id, v_intent.cutoff, v_intent.through_seq, p_intent, NULL, 'preparing', 'journal'
  );
  PERFORM privacy_store_hashes(v_ws, v_intent.command_key_id, p_intent);
  PERFORM privacy_apply_barrier(v_intent.id);
  RETURN v_intent.id;
END $$;

CREATE FUNCTION privacy_accept_receipt(p_id uuid, p_receipt jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := tenant_id();
  v_state text;
  v_receipt jsonb;
  v_keys text[];
BEGIN
  IF v_ws IS NULL OR p_receipt IS NULL OR jsonb_typeof(p_receipt) <> 'object' THEN
    RAISE EXCEPTION 'invalid privacy receipt';
  END IF;
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_receipt) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor','digest','ledger_id']::text[]
     OR jsonb_typeof(p_receipt->'ledger_id') <> 'string'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]*$'
     OR (p_receipt->>'digest') !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid privacy receipt';
  END IF;
  SELECT state, receipt INTO v_state, v_receipt
  FROM privacy_jobs
  WHERE id = p_id AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy job is outside the workspace';
  END IF;
  IF v_receipt IS NOT NULL THEN
    IF v_receipt = p_receipt THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'privacy receipt conflict';
  END IF;
  IF v_state IS DISTINCT FROM 'preparing' THEN
    RAISE EXCEPTION 'privacy job is not preparing';
  END IF;
  UPDATE privacy_jobs
    SET receipt = p_receipt,
        state = 'queued',
        phase = 'drain',
        due_at = clock_timestamp()
    WHERE id = p_id AND workspace_id = v_ws;
END $$;

CREATE FUNCTION privacy_restore_intent(p_intent jsonb, p_receipt jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_intent record;
  v_keys text[];
  v_lease timestamptz;
  v_exists boolean;
BEGIN
  IF p_receipt IS NULL OR jsonb_typeof(p_receipt) <> 'object' THEN
    RAISE EXCEPTION 'invalid privacy receipt';
  END IF;
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_receipt) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['cursor','digest','ledger_id']::text[]
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]*$'
     OR (p_receipt->>'digest') !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid privacy receipt';
  END IF;
  SELECT * INTO v_intent FROM privacy_require_intent(p_intent, CASE WHEN p_intent->'subject'->>'kind' = 'range' THEN 'range' ELSE 'fixed' END);
  PERFORM set_config('app.workspace_id', v_intent.workspace_id::text, true);
  PERFORM 1 FROM workspaces WHERE id = v_intent.workspace_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN v_intent.id;
  END IF;
  IF v_intent.subject_kind = 'workspace' AND v_intent.subject_id IS DISTINCT FROM v_intent.workspace_id THEN
    RAISE EXCEPTION 'foreign workspace';
  END IF;
  IF EXISTS(SELECT 1 FROM privacy_jobs WHERE id=v_intent.id AND (workspace_id<>v_intent.workspace_id OR intent<>p_intent OR (receipt IS NOT NULL AND receipt<>p_receipt))) THEN RAISE EXCEPTION 'privacy replay intent conflict'; END IF;
  PERFORM privacy_store_hashes(v_intent.workspace_id,v_intent.command_key_id,p_intent);
  IF EXISTS(SELECT 1 FROM privacy_jobs WHERE id=v_intent.id AND state='completed') AND (
    (v_intent.subject_kind='workspace' AND EXISTS(SELECT 1 FROM workspaces WHERE id=v_intent.workspace_id AND lifecycle='deleted'))
    OR (v_intent.subject_kind='visitor' AND NOT EXISTS(SELECT 1 FROM visitors WHERE id=v_intent.subject_id AND workspace_id=v_intent.workspace_id))
    OR (v_intent.subject_kind='range' AND NOT EXISTS(SELECT 1 FROM messages WHERE workspace_id=v_intent.workspace_id AND conversation_id=v_intent.subject_id AND created_at<v_intent.cutoff AND seq<=v_intent.through_seq) AND NOT EXISTS(SELECT 1 FROM conversation_events WHERE workspace_id=v_intent.workspace_id AND conversation_id=v_intent.subject_id AND created_at<v_intent.cutoff AND seq<=v_intent.through_seq))
  ) THEN RETURN v_intent.id; END IF;
  SELECT lease_until IS NOT NULL AND lease_until > clock_timestamp() INTO v_exists
  FROM privacy_jobs WHERE id = v_intent.id AND workspace_id = v_intent.workspace_id;
  IF NOT FOUND THEN
    INSERT INTO privacy_jobs (
      id, workspace_id, subject_kind, subject_id, cutoff, through_seq, intent, requester_hash, state, phase
    ) VALUES (
      v_intent.id, v_intent.workspace_id, v_intent.subject_kind, v_intent.subject_id,
      v_intent.cutoff, v_intent.through_seq, p_intent, NULL, 'preparing', 'journal'
    );
    PERFORM privacy_store_hashes(v_intent.workspace_id, v_intent.command_key_id, p_intent);
    v_lease := NULL;
  ELSE
    SELECT lease_until INTO v_lease
    FROM privacy_jobs
    WHERE id = v_intent.id AND workspace_id = v_intent.workspace_id
    FOR UPDATE;
  END IF;
  PERFORM privacy_apply_barrier(v_intent.id);
  IF v_lease IS NOT NULL AND v_lease > clock_timestamp() THEN
    UPDATE privacy_jobs
      SET receipt = p_receipt
      WHERE id = v_intent.id AND workspace_id = v_intent.workspace_id;
  ELSE
    UPDATE privacy_jobs
      SET receipt = p_receipt,
          state = 'queued',
          phase = 'drain',
          lease_until = NULL,
          due_at = clock_timestamp(),
          error_code = NULL,
          completed_at = NULL
      WHERE id = v_intent.id AND workspace_id = v_intent.workspace_id;
  END IF;
  RETURN v_intent.id;
END $$;

CREATE FUNCTION privacy_message_visible(p_workspace uuid, p_conversation uuid, p_created timestamptz, p_seq bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p_workspace IS NOT DISTINCT FROM tenant_id()
    AND EXISTS(SELECT 1 FROM conversations c JOIN visitors v ON v.id=c.visitor_id AND v.workspace_id=c.workspace_id JOIN sites st ON st.id=c.site_id AND st.workspace_id=c.workspace_id JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=p_conversation AND c.workspace_id=p_workspace AND v.deleted_at IS NULL AND st.state='active' AND w.lifecycle='active')
    AND NOT EXISTS (
      SELECT 1 FROM privacy_jobs j
      WHERE j.workspace_id = p_workspace
        AND j.subject_kind = 'range'
        AND j.subject_id = p_conversation
        AND p_created < j.cutoff
        AND p_seq <= j.through_seq
    );
$$;

CREATE FUNCTION privacy_ai_visible(
  p_execution text,
  p_workspace uuid,
  p_conversation uuid,
  p_selected uuid,
  p_history bigint,
  p_trigger bigint,
  p_created timestamptz
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p_workspace IS NOT DISTINCT FROM tenant_id()
    AND (
      p_execution = 'activation'
      OR (
        p_conversation IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM conversations c
          JOIN visitors v ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id
          JOIN sites s ON s.id = c.site_id AND s.workspace_id = c.workspace_id
          JOIN workspaces w ON w.id = c.workspace_id
          WHERE c.workspace_id = p_workspace
            AND c.id = p_conversation
            AND v.deleted_at IS NULL
            AND s.state = 'active'
            AND w.lifecycle = 'active'
        )
        AND NOT EXISTS (
          SELECT 1 FROM privacy_jobs j
          WHERE j.workspace_id = p_workspace
            AND j.subject_kind = 'range'
            AND j.subject_id = p_conversation
            AND p_created <= j.created_at
            AND (
              (p_history IS NOT NULL AND p_history <= j.through_seq)
              OR (p_trigger IS NOT NULL AND p_trigger <= j.through_seq)
              OR EXISTS (
                SELECT 1 FROM messages m
                WHERE m.id = p_selected
                  AND m.workspace_id = p_workspace
                  AND m.created_at < j.cutoff
                  AND m.seq <= j.through_seq
              )
            )
        )
      )
    );
$$;

CREATE POLICY privacy_ai_read_barrier ON ai_runs AS RESTRICTIVE FOR SELECT TO osc_tenant
USING(privacy_ai_visible(execution_kind,workspace_id,conversation_id,selected_message_id,history_seq,trigger_seq,created_at));
CREATE POLICY privacy_message_barrier ON messages AS RESTRICTIVE FOR SELECT TO osc_tenant
  USING (privacy_message_visible(workspace_id, conversation_id, created_at, seq));
CREATE POLICY privacy_event_barrier ON conversation_events AS RESTRICTIVE FOR SELECT TO osc_tenant
  USING (privacy_message_visible(workspace_id, conversation_id, created_at, seq));

CREATE POLICY privacy_attachment_barrier ON attachments AS RESTRICTIVE FOR SELECT TO osc_tenant
USING(message_id IS NULL OR EXISTS(SELECT 1 FROM messages m WHERE m.id=attachments.message_id AND m.workspace_id=attachments.workspace_id AND privacy_message_visible(m.workspace_id,m.conversation_id,m.created_at,m.seq)));
ALTER FUNCTION privacy_require_intent(jsonb, text) OWNER TO osc_privacy;
ALTER FUNCTION privacy_store_hashes(uuid, uuid, jsonb) OWNER TO osc_privacy;
ALTER FUNCTION privacy_apply_barrier(uuid) OWNER TO osc_privacy;
ALTER FUNCTION privacy_begin(jsonb, uuid, text, text) OWNER TO osc_privacy;
ALTER FUNCTION privacy_begin_range(jsonb) OWNER TO osc_privacy;
ALTER FUNCTION privacy_accept_receipt(uuid, jsonb) OWNER TO osc_privacy;
ALTER FUNCTION privacy_restore_intent(jsonb, jsonb) OWNER TO osc_privacy;
ALTER FUNCTION privacy_message_visible(uuid, uuid, timestamptz, bigint) OWNER TO osc_privacy;
ALTER FUNCTION privacy_ai_visible(text, uuid, uuid, uuid, bigint, bigint, timestamptz) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION privacy_require_intent(jsonb, text), privacy_store_hashes(uuid, uuid, jsonb), privacy_apply_barrier(uuid), privacy_begin(jsonb, uuid, text, text), privacy_begin_range(jsonb), privacy_accept_receipt(uuid, jsonb), privacy_restore_intent(jsonb, jsonb), privacy_message_visible(uuid, uuid, timestamptz, bigint), privacy_ai_visible(text, uuid, uuid, uuid, bigint, bigint, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_apply_barrier(uuid) TO osc_privacy;
GRANT EXECUTE ON FUNCTION privacy_begin(jsonb, uuid, text, text), privacy_begin_range(jsonb), privacy_accept_receipt(uuid, jsonb), privacy_message_visible(uuid, uuid, timestamptz, bigint) TO osc_tenant;
GRANT EXECUTE ON FUNCTION privacy_restore_intent(jsonb, jsonb) TO osc_job;
REVOKE ALL ON TABLE privacy_jobs FROM osc_job;
GRANT SELECT ON privacy_jobs TO osc_tenant;


GRANT EXECUTE ON FUNCTION privacy_ai_visible(text,uuid,uuid,uuid,bigint,bigint,timestamptz) TO osc_tenant;

CREATE POLICY deleted_command_keys_tenant ON deleted_command_keys FOR SELECT TO osc_tenant USING(workspace_id=tenant_id());
GRANT SELECT ON deleted_command_keys TO osc_tenant;
CREATE FUNCTION privacy_pending_count() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$SELECT count(*)::integer FROM public.privacy_jobs WHERE state<>'completed'$$;
ALTER FUNCTION privacy_pending_count() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION privacy_pending_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_pending_count() TO osc_job;

-- Grok-authored fixed conversation purge; verified by the integration suite.
CREATE OR REPLACE FUNCTION privacy_context_current(p_workspace uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT current_user = 'osc_privacy'
     AND p_workspace IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM privacy_execution_context c
       JOIN privacy_jobs j ON j.id = c.job_id
       WHERE c.backend_pid = pg_backend_pid()
         AND c.xid = txid_current()
         AND c.fence = j.fence
         AND j.workspace_id = p_workspace
         AND j.receipt IS NOT NULL
         AND j.state = 'purging'
         AND j.lease_until > clock_timestamp()
     );
$$;

REVOKE ALL ON FUNCTION privacy_context_current(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_context_current(uuid) TO osc_privacy;

-- Ordinary UPDATE/DELETE still raises. DELETE is accepted only for the live
-- purge role, and only after the backend/xid/fence/receipt/lease check.
-- The helper is not called for any other role (PL/pgSQL AND stops early).
CREATE OR REPLACE FUNCTION ai_usage_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user = 'osc_privacy'
     AND privacy_context_current(OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'AI_USAGE_IMMUTABLE';
END;
$$;

REVOKE ALL ON FUNCTION ai_usage_immutable() FROM PUBLIC;

CREATE OR REPLACE FUNCTION privacy_price_number(p_snapshot jsonb, p_key text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_snapshot -> p_key) = 'number' THEN (p_snapshot ->> p_key)::numeric
    WHEN jsonb_typeof(p_snapshot -> p_key) = 'string' AND (p_snapshot ->> p_key) ~ '^[0-9]+$' THEN (p_snapshot ->> p_key)::numeric
    ELSE NULL
  END;
$$;

REVOKE ALL ON FUNCTION privacy_price_number(jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_price_number(jsonb, text) TO osc_privacy;

-- Copies typed money/admission facts, then deletes the run graph.
-- Pending settle/release intents are NOT applied and NOT released: a known
-- numeric settlement is preserved only when the reservation is already
-- settled/released. Otherwise the anonymous row stays state unknown so a
-- suppressed worker cannot turn an unapplied intent into a finance release.
-- budget_accounts aggregates are not updated. No provider call.
CREATE OR REPLACE FUNCTION privacy_anonymize_run(p_run uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_provider text;
  v_res ai_usage_reservations%ROWTYPE;
  v_has_res boolean := false;
  v_state text;
  v_settled bigint := 0;
  v_external text;
  v_price jsonb;
  v_fin uuid;
  v_call ai_call_ledger%ROWTYPE;
  v_bucket uuid;
BEGIN
  IF current_user <> 'osc_privacy' THEN
    RAISE EXCEPTION 'PRIVACY_ROLE_REQUIRED';
  END IF;

  SELECT r.workspace_id, r.provider
    INTO v_ws, v_provider
  FROM ai_runs r
  WHERE r.id = p_run
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RUN_NOT_FOUND';
  END IF;
  IF NOT privacy_context_current(v_ws) THEN
    RAISE EXCEPTION 'PRIVACY_CONTEXT_REQUIRED';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_ws::text, 710042));

  SELECT * INTO v_res
  FROM ai_usage_reservations
  WHERE run_id = p_run AND workspace_id = v_ws
  FOR UPDATE;
  v_has_res := FOUND;

    -- Copy the admission once, before the ledger row is deleted.
    SELECT * INTO v_call
    FROM ai_call_ledger c
    WHERE c.run_id = p_run AND c.workspace_id = v_ws
    FOR UPDATE;

    IF FOUND AND v_call.state IN ('used', 'reserved', 'unknown') THEN
      INSERT INTO privacy_call_totals (workspace_id, site_id, period, used_calls, pending_calls)
      VALUES (
        v_ws,
        v_call.site_id,
        v_call.period,
        1,
        CASE WHEN v_call.state IN ('reserved', 'unknown') THEN 1 ELSE 0 END
      )
      ON CONFLICT (workspace_id, site_id, period) WHERE workspace_id IS NOT NULL
      DO UPDATE SET
        used_calls = privacy_call_totals.used_calls + EXCLUDED.used_calls,
        pending_calls = privacy_call_totals.pending_calls + EXCLUDED.pending_calls
      RETURNING id INTO v_bucket;
    END IF;

  IF v_has_res THEN
    PERFORM 1
    FROM budget_accounts b
    WHERE b.workspace_id = v_ws
      AND b.id IN (
        SELECT a.account_id
        FROM ai_usage_reservation_accounts a
        WHERE a.run_id = p_run AND a.workspace_id = v_ws
      )
    ORDER BY b.id
    FOR UPDATE;

    -- One settle row per account. Day and month both record the same spend;
    -- MAX keeps a single settled figure and does not add the pair.
    SELECT COALESCE(MAX(l.spent_delta), 0)
      INTO v_settled
    FROM usage_ledger l
    WHERE l.run_id = p_run AND l.workspace_id = v_ws AND l.kind = 'settle';

    SELECT l.external_usage_id
      INTO v_external
    FROM usage_ledger l
    WHERE l.run_id = p_run
      AND l.workspace_id = v_ws
      AND l.external_usage_id IS NOT NULL
      AND l.external_usage_id ~ '^[A-Za-z0-9._:/-][A-Za-z0-9._:/-]{0,255}$'
    ORDER BY l.created_at DESC
    LIMIT 1;

    SELECT jsonb_strip_nulls(jsonb_build_object(
      'input_micros_per_million', privacy_price_number(s.snapshot, 'input_micros_per_million'),
      'output_micros_per_million', privacy_price_number(s.snapshot, 'output_micros_per_million'),
      'reasoning_micros_per_million', privacy_price_number(s.snapshot, 'reasoning_micros_per_million'),
      'max_input_tokens', privacy_price_number(s.snapshot, 'max_input_tokens'),
      'max_output_tokens', privacy_price_number(s.snapshot, 'max_output_tokens'),
      'max_reasoning_tokens', privacy_price_number(s.snapshot, 'max_reasoning_tokens'),
      'max_attempts', privacy_price_number(s.snapshot, 'max_attempts')
    ))
      INTO v_price
    FROM ai_price_snapshots s
    WHERE s.id = v_res.price_id AND s.workspace_id = v_ws;

    -- Applied terminal states are copied. reserved/unknown, including a still
    -- pending settle or release intent, stay unknown. Upper cost is kept so
    -- the hold amount is not dropped with the intent row.
    IF v_res.state IN ('settled', 'released') THEN
      v_state := v_res.state;
    ELSE
      v_state := 'unknown';
    END IF;

    INSERT INTO privacy_financial_records (
      workspace_id, state, amount_micros, settled_micros, funding, currency, call_bucket_id, call_pending,
      provider, external_usage_id, price, created_at
    ) VALUES (
      v_ws,
      v_state,
      v_res.upper_cost_micros,
      CASE WHEN v_state = 'settled' THEN v_settled ELSE 0 END,
      v_res.funding,
      'USD',
      v_bucket,
      COALESCE(v_call.state IN ('reserved','unknown'),false),
      CASE WHEN v_provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$' THEN v_provider ELSE 'unknown' END,
      v_external,
      COALESCE(v_price, '{}'::jsonb),
      v_res.created_at
    )
    RETURNING id INTO v_fin;

    INSERT INTO privacy_financial_accounts (financial_id, workspace_id, account_id, amount_micros)
    SELECT v_fin, a.workspace_id, a.account_id, a.amount_micros
    FROM ai_usage_reservation_accounts a
    WHERE a.run_id = p_run AND a.workspace_id = v_ws;
  ELSE

    -- No usage reservation: keep the admission. reserved/unknown remain an
    -- unknown zero-amount hold (pending count). used stays settled so purge
    -- does not refund the call. released is already free and stores nothing.
    IF v_call.state IN ('reserved', 'unknown', 'used') THEN
      INSERT INTO privacy_financial_records (
        workspace_id, state, amount_micros, settled_micros, funding, currency, call_bucket_id, call_pending,
        provider, external_usage_id, price, created_at
      ) VALUES (
        v_ws,
        CASE WHEN v_call.state = 'used' THEN 'settled' ELSE 'unknown' END,
        0,
        0,
        'selfhosted',
        'USD',
        v_bucket,
        COALESCE(v_call.state IN ('reserved','unknown'),false),
        CASE WHEN v_provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$' THEN v_provider ELSE 'unknown' END,
        NULL,
        jsonb_build_object('max_attempts', 1),
        now()
      );
    END IF;
  END IF;

  IF EXISTS(SELECT 1 FROM ai_usage_intents WHERE workspace_id=v_ws AND run_id=p_run AND state='pending' AND kind IN('settle','release')) THEN RAISE EXCEPTION 'PRIVACY_USAGE_RECONCILIATION_REQUIRED'; END IF;
  DELETE FROM audit_events WHERE workspace_id=v_ws AND resource_id=p_run;
  DELETE FROM ai_run_sources WHERE run_id = p_run AND workspace_id = v_ws;
  IF v_has_res THEN
    DELETE FROM usage_ledger WHERE run_id = p_run AND workspace_id = v_ws;
    DELETE FROM ai_usage_intents WHERE run_id = p_run AND workspace_id = v_ws;
    DELETE FROM ai_usage_reservation_accounts WHERE run_id = p_run AND workspace_id = v_ws;
    DELETE FROM ai_usage_reservations WHERE run_id = p_run AND workspace_id = v_ws;
  END IF;
  DELETE FROM ai_call_ledger WHERE run_id = p_run AND workspace_id = v_ws;
  DELETE FROM ai_execution_slots WHERE run_id = p_run AND workspace_id = v_ws;
  DELETE FROM scheduler_due WHERE workspace_id = v_ws AND ref_id = p_run;

  UPDATE ai_activation_cases
  SET run_id = NULL
  WHERE run_id = p_run AND workspace_id = v_ws;

  UPDATE messages
  SET ai_run_id = NULL
  WHERE ai_run_id = p_run AND workspace_id = v_ws;

  DELETE FROM ai_runs WHERE id = p_run AND workspace_id = v_ws;
END;
$$;

REVOKE ALL ON FUNCTION privacy_anonymize_run(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_anonymize_run(uuid) TO osc_privacy;

CREATE OR REPLACE FUNCTION privacy_purge_conversation(p_job uuid, p_fence integer, p_conversation uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_scope text;
  v_subject uuid;
  v_cutoff timestamptz;
  v_through bigint;
  v_msg_ids uuid[] := '{}';
  v_seqs bigint[] := '{}';
  v_public_seqs bigint[] := '{}';
  v_event_seqs bigint[] := '{}';
  v_event_public_seqs bigint[] := '{}';
  v_att_ids uuid[] := '{}';
  v_event_ids uuid[] := '{}';
  v_run_ids uuid[] := '{}';
  v_run uuid;
  v_rows integer := 0;
  v_n integer := 0;
  v_reserved bigint := 0;
  v_used bigint := 0;
  v_more_runs boolean := false;
BEGIN
  IF current_user <> 'osc_privacy' THEN
    RAISE EXCEPTION 'PRIVACY_ROLE_REQUIRED';
  END IF;

  SELECT j.workspace_id, j.subject_kind, j.subject_id, j.cutoff, j.through_seq
    INTO v_ws, v_scope, v_subject, v_cutoff, v_through
  FROM privacy_jobs j
  JOIN privacy_execution_context c ON c.job_id = j.id
  WHERE j.id = p_job
    AND j.fence = p_fence
    AND c.fence = p_fence
    AND c.backend_pid = pg_backend_pid()
    AND c.xid = txid_current();

  IF NOT FOUND OR NOT privacy_context_current(v_ws) THEN
    RAISE EXCEPTION 'PRIVACY_CONTEXT_REQUIRED';
  END IF;
  IF v_scope NOT IN ('workspace', 'visitor', 'range') THEN
    RAISE EXCEPTION 'PRIVACY_SCOPE_INVALID';
  END IF;

  PERFORM 1
  FROM conversations c
  WHERE c.id = p_conversation
    AND c.workspace_id = v_ws
    AND (
      (v_scope = 'workspace')
      OR (v_scope = 'visitor' AND c.visitor_id = v_subject)
      OR (v_scope = 'range' AND c.id = v_subject)
    )
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONVERSATION_NOT_IN_JOB';
  END IF;

  IF v_scope IN ('workspace', 'visitor') THEN
    SELECT COALESCE(array_agg(s.id ORDER BY s.seq), '{}'),
           COALESCE(array_agg(s.seq ORDER BY s.seq), '{}')
      INTO v_msg_ids, v_seqs
    FROM (
      SELECT m.id, m.seq
      FROM messages m
      WHERE m.workspace_id = v_ws AND m.conversation_id = p_conversation
      ORDER BY m.seq
      LIMIT 500
    ) s;
  ELSE
    SELECT COALESCE(array_agg(s.id ORDER BY s.seq), '{}'),
           COALESCE(array_agg(s.seq ORDER BY s.seq), '{}'),
           COALESCE(array_agg(s.public_seq ORDER BY s.seq) FILTER (WHERE s.public_seq IS NOT NULL), '{}')
      INTO v_msg_ids, v_seqs, v_public_seqs
    FROM (
      SELECT m.id, m.seq, m.public_seq
      FROM messages m
      WHERE m.workspace_id = v_ws
        AND m.conversation_id = p_conversation
        AND m.created_at < v_cutoff
        AND m.seq <= v_through
      ORDER BY m.seq
      LIMIT 500
    ) s;
  END IF;

  -- Object barrier is read-only. -1 leaves the surrounding transaction clean
  -- when the caller rolls it back; this function itself writes nothing first.
  IF cardinality(v_msg_ids) > 0 THEN
    SELECT COALESCE(array_agg(a.id), '{}')
      INTO v_att_ids
    FROM attachments a
    WHERE a.workspace_id = v_ws AND a.message_id = ANY (v_msg_ids);

    IF EXISTS (
      SELECT 1
      FROM attachments a
      JOIN attachment_writers w
        ON w.workspace_id = a.workspace_id
       AND (w.attachment_id = a.id OR w.object_key = a.quarantine_key OR (a.ready_key IS NOT NULL AND w.object_key = a.ready_key))
      WHERE a.workspace_id = v_ws
        AND a.id = ANY (v_att_ids)
        AND w.state IN ('writing', 'unknown')
    ) THEN
      RETURN -1;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM attachments a
      WHERE a.workspace_id = v_ws
        AND a.id = ANY (v_att_ids)
        AND (
          NOT EXISTS (
            SELECT 1 FROM privacy_object_deletions d
            WHERE d.job_id = p_job AND d.workspace_id = v_ws
              AND d.object_key = a.quarantine_key AND d.done
          )
          OR (
            a.ready_key IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM privacy_object_deletions d
              WHERE d.job_id = p_job AND d.workspace_id = v_ws
                AND d.object_key = a.ready_key AND d.done
            )
          )
        )
    ) THEN
      RETURN -1;
    END IF;
  END IF;

  IF v_scope IN ('workspace', 'visitor') THEN
    SELECT COALESCE(array_agg(q.id ORDER BY q.id), '{}')
      INTO v_run_ids
    FROM (
      SELECT r.id
      FROM ai_runs r
      WHERE r.workspace_id = v_ws AND r.conversation_id = p_conversation
      ORDER BY r.id
      LIMIT 100
    ) q;
    v_more_runs := EXISTS (
      SELECT 1 FROM ai_runs r
      WHERE r.workspace_id = v_ws AND r.conversation_id = p_conversation
      OFFSET 100
    );
  ELSE
    SELECT COALESCE(array_agg(q.id ORDER BY q.id), '{}')
      INTO v_run_ids
    FROM (
      SELECT r.id
      FROM ai_runs r
      WHERE r.workspace_id = v_ws
        AND r.conversation_id = p_conversation
        AND (
          r.selected_message_id = ANY (v_msg_ids)
          OR (
            r.purpose IN ('draft', 'summary')
            AND EXISTS (
              SELECT 1
              FROM messages m
              WHERE m.workspace_id = v_ws
                AND m.conversation_id = p_conversation
                AND m.created_at < v_cutoff
                AND m.seq <= v_through
                AND m.seq <= COALESCE(r.history_seq, r.trigger_seq)
            )
          )
        )
      ORDER BY r.id
      LIMIT 100
    ) q;
    v_more_runs := (
      SELECT count(*) > 100
      FROM ai_runs r
      WHERE r.workspace_id = v_ws
        AND r.conversation_id = p_conversation
        AND (
          r.selected_message_id = ANY (v_msg_ids)
          OR (
            r.purpose IN ('draft', 'summary')
            AND EXISTS (
              SELECT 1
              FROM messages m
              WHERE m.workspace_id = v_ws
                AND m.conversation_id = p_conversation
                AND m.created_at < v_cutoff
                AND m.seq <= v_through
                AND m.seq <= COALESCE(r.history_seq, r.trigger_seq)
            )
          )
        )
    );
  END IF;

  FOREACH v_run IN ARRAY v_run_ids LOOP
    PERFORM privacy_anonymize_run(v_run);
    v_rows := v_rows + 1;
  END LOOP;

  IF v_more_runs OR cardinality(v_run_ids) = 100 THEN
    RETURN GREATEST(v_rows, 1);
  END IF;

  IF cardinality(v_att_ids) > 0 THEN
    PERFORM 1 FROM storage_accounts WHERE workspace_id = v_ws FOR UPDATE;

    SELECT COALESCE(SUM(r.amount) FILTER (WHERE r.state = 'reserved'), 0),
           COALESCE(SUM(r.amount) FILTER (WHERE r.state = 'settled'), 0)
      INTO v_reserved, v_used
    FROM storage_reservations r
    WHERE r.workspace_id = v_ws AND r.attachment_id = ANY (v_att_ids);

    -- Same effect as the storage settle helper with a null byte count:
    -- reserved quota returns, settled bytes leave used_bytes. amount on the
    -- reservation is the captured actual usage. No second adjustment.
    UPDATE storage_accounts
    SET reserved_bytes = reserved_bytes - v_reserved,
        used_bytes = used_bytes - v_used
    WHERE workspace_id = v_ws;

    DELETE FROM attachment_jobs WHERE workspace_id = v_ws AND attachment_id = ANY (v_att_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM storage_reservations WHERE workspace_id = v_ws AND attachment_id = ANY (v_att_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM attachment_writers
    WHERE workspace_id = v_ws AND state = 'settled' AND attachment_id = ANY (v_att_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM attachment_objects WHERE workspace_id=v_ws AND attachment_id=ANY(v_att_ids);
    DELETE FROM audit_events WHERE workspace_id=v_ws AND resource_id=ANY(v_att_ids);
    DELETE FROM attachments WHERE workspace_id = v_ws AND id = ANY (v_att_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;
  END IF;

  IF v_scope IN ('workspace', 'visitor') THEN
    SELECT COALESCE(array_agg(s.id ORDER BY s.seq), '{}')
      INTO v_event_ids
    FROM (
      SELECT e.id, e.seq
      FROM conversation_events e
      WHERE e.workspace_id = v_ws AND e.conversation_id = p_conversation
      ORDER BY e.seq
      LIMIT 500
    ) s;
  ELSE
    SELECT COALESCE(array_agg(s.id ORDER BY s.seq), '{}'),
           COALESCE(array_agg(s.seq ORDER BY s.seq), '{}'),
           COALESCE(array_agg(s.public_seq ORDER BY s.seq) FILTER (WHERE s.public_seq IS NOT NULL), '{}')
      INTO v_event_ids, v_event_seqs, v_event_public_seqs
    FROM (
      SELECT e.id, e.seq, e.public_seq
      FROM conversation_events e
      WHERE e.workspace_id = v_ws
        AND e.conversation_id = p_conversation
        AND (
          e.seq = ANY (v_seqs)
          OR (e.created_at < v_cutoff AND e.seq <= v_through)
          OR COALESCE(e.payload #>> '{message,id}', '') = ANY (SELECT x::text FROM unnest(v_msg_ids) AS x)
          OR COALESCE(e.payload ->> 'message_id', '') = ANY (SELECT x::text FROM unnest(v_msg_ids) AS x)
        )
      ORDER BY e.seq
      LIMIT 500
    ) s;
  END IF;

  IF cardinality(v_event_ids) > 0 THEN
    INSERT INTO public.privacy_queue_deletions(job_id, workspace_id, event_id, done)
    SELECT p_job, v_ws, x, false FROM pg_catalog.unnest(v_event_ids) AS x
    ON CONFLICT (job_id, event_id) DO NOTHING;
    DELETE FROM public.outbox_index WHERE workspace_id=v_ws AND event_id=ANY(v_event_ids);
    IF EXISTS (
      SELECT 1 FROM public.privacy_queue_deletions q
      WHERE q.job_id = p_job AND q.workspace_id = v_ws
        AND q.event_id = ANY (v_event_ids) AND NOT q.done
    ) THEN
      RETURN GREATEST(v_rows, 1);
    END IF;
  END IF;
  IF v_scope = 'range' THEN
    UPDATE read_positions rp
    SET delivered_seq = d.delivered_seq,
        read_seq = LEAST(d.read_seq, d.delivered_seq),
        delivered_public_seq = d.delivered_public_seq,
        read_public_seq = LEAST(d.read_public_seq, d.delivered_public_seq)
    FROM (
      SELECT conversation_id, reader_kind, reader_id,
        CASE
          WHEN delivered_seq = ANY (v_seqs) OR delivered_seq = ANY (v_event_seqs) THEN 0
          ELSE delivered_seq
        END AS delivered_seq,
        CASE
          WHEN read_seq = ANY (v_seqs) OR read_seq = ANY (v_event_seqs) THEN 0
          ELSE read_seq
        END AS read_seq,
        CASE
          WHEN delivered_public_seq = ANY (v_public_seqs) OR delivered_public_seq = ANY(v_event_public_seqs) THEN 0
          ELSE delivered_public_seq
        END AS delivered_public_seq,
        CASE
          WHEN read_public_seq = ANY (v_public_seqs) OR read_public_seq = ANY(v_event_public_seqs) THEN 0
          ELSE read_public_seq
        END AS read_public_seq
      FROM read_positions
      WHERE workspace_id = v_ws AND conversation_id = p_conversation
    ) d
    WHERE rp.workspace_id = v_ws
      AND rp.conversation_id = d.conversation_id
      AND rp.reader_kind = d.reader_kind
      AND rp.reader_id = d.reader_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

  END IF;

  IF cardinality(v_event_ids) > 0 THEN
    DELETE FROM webhook_journal j
    USING webhook_deliveries d, webhook_events e
    WHERE j.delivery_id = d.id
      AND j.workspace_id = d.workspace_id
      AND d.event_id = e.id
      AND d.workspace_id = e.workspace_id
      AND e.workspace_id = v_ws
      AND e.canonical_event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM webhook_retry_keys k
    USING webhook_deliveries d, webhook_events e
    WHERE k.delivery_id = d.id
      AND k.workspace_id = d.workspace_id
      AND d.event_id = e.id
      AND d.workspace_id = e.workspace_id
      AND e.workspace_id = v_ws
      AND e.canonical_event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM webhook_deliveries d
    USING webhook_events e
    WHERE d.event_id = e.id
      AND d.workspace_id = e.workspace_id
      AND e.workspace_id = v_ws
      AND e.canonical_event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM webhook_events
    WHERE workspace_id = v_ws AND canonical_event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM notification_journal j
    USING notification_deliveries d
    WHERE j.job_id = d.id
      AND j.workspace_id = d.workspace_id
      AND d.workspace_id = v_ws
      AND d.event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM notification_jobs nj
    USING notification_deliveries d
    WHERE nj.job_id = d.id
      AND nj.workspace_id = d.workspace_id
      AND d.workspace_id = v_ws
      AND d.event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM notification_deliveries
    WHERE workspace_id = v_ws AND event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM event_consumptions
    WHERE workspace_id = v_ws AND event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM outbox_index
    WHERE workspace_id = v_ws AND event_id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM outbox_events
    WHERE workspace_id = v_ws AND id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM conversation_events
    WHERE workspace_id = v_ws AND id = ANY (v_event_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;
  END IF;

  -- Keep the message-to-event link until every bounded event batch is gone.
  IF cardinality(v_event_ids)=500 THEN RETURN GREATEST(v_rows,1); END IF;

  IF cardinality(v_msg_ids) > 0 THEN
    DELETE FROM command_idempotency WHERE workspace_id=v_ws AND result_ref->>'message_id'=ANY(ARRAY(SELECT unnest(v_msg_ids)::text));
    DELETE FROM audit_events WHERE workspace_id=v_ws AND resource_id=ANY(v_msg_ids);
    DELETE FROM message_dedup
    WHERE workspace_id = v_ws AND message_id = ANY (v_msg_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM messages
    WHERE workspace_id = v_ws AND id = ANY (v_msg_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;
  END IF;

  IF v_scope = 'range' THEN
    DELETE FROM typing_snapshots
    WHERE workspace_id = v_ws AND conversation_id = p_conversation
      AND (expires_at < v_cutoff OR updated_at < v_cutoff);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;


    DELETE FROM scheduler_due sd
    WHERE sd.workspace_id = v_ws
      AND sd.ref_id IN (
        SELECT c.id
        FROM service_cycles c
        WHERE c.workspace_id = v_ws
          AND c.conversation_id = p_conversation
          AND c.state IN ('answered', 'closed_without_reply')
          AND c.opened_at < v_cutoff
      );
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM service_cycles
    WHERE workspace_id = v_ws
      AND conversation_id = p_conversation
      AND state IN ('answered', 'closed_without_reply')
      AND opened_at < v_cutoff;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM csat_ratings
    WHERE workspace_id = v_ws
      AND conversation_id = p_conversation
      AND created_at < v_cutoff;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    DELETE FROM ai_confirmed_resolutions
    WHERE workspace_id = v_ws
      AND conversation_id = p_conversation
      AND trigger_seq = ANY (v_seqs);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_rows := v_rows + v_n;

    -- Monotonic floors. visibility_epoch is the outer barrier's; this path
    -- does not bump it and does not write a truncation event.
    UPDATE conversations c SET
      retention_floor=GREATEST(c.retention_floor,COALESCE((SELECT min(m.seq)-1 FROM messages m WHERE m.workspace_id=v_ws AND m.conversation_id=p_conversation),c.next_seq-1)),
      public_retention_floor=GREATEST(c.public_retention_floor,COALESCE((SELECT min(m.public_seq)-1 FROM messages m WHERE m.workspace_id=v_ws AND m.conversation_id=p_conversation AND m.public_seq IS NOT NULL),c.last_public_seq))
    WHERE c.id=p_conversation AND c.workspace_id=v_ws;
    RETURN v_rows;
  END IF;

  IF EXISTS (SELECT 1 FROM messages m WHERE m.workspace_id = v_ws AND m.conversation_id = p_conversation)
     OR EXISTS (SELECT 1 FROM conversation_events e WHERE e.workspace_id = v_ws AND e.conversation_id = p_conversation)
     OR EXISTS (SELECT 1 FROM ai_runs r WHERE r.workspace_id = v_ws AND r.conversation_id = p_conversation) THEN
    RETURN v_rows;
  END IF;

  DELETE FROM scheduler_due sd
  WHERE sd.workspace_id = v_ws
    AND (
      sd.ref_id = p_conversation
      OR sd.ref_id IN (SELECT c.id FROM service_cycles c WHERE c.workspace_id = v_ws AND c.conversation_id = p_conversation)
    );
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM conversation_tags WHERE workspace_id = v_ws AND conversation_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM read_positions WHERE workspace_id = v_ws AND conversation_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM typing_snapshots WHERE workspace_id = v_ws AND conversation_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM service_cycles WHERE workspace_id = v_ws AND conversation_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM csat_ratings WHERE workspace_id = v_ws AND conversation_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM ai_confirmed_resolutions WHERE workspace_id = v_ws AND conversation_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM realtime_heads WHERE conversation_id = p_conversation AND workspace_id = v_ws;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  UPDATE conversations
  SET previous_id = NULL
  WHERE workspace_id = v_ws AND previous_id = p_conversation;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  DELETE FROM command_idempotency WHERE workspace_id=v_ws AND result_ref->>'conversation_id'=p_conversation::text;
  DELETE FROM audit_events WHERE workspace_id=v_ws AND resource_id=p_conversation;
  DELETE FROM conversations WHERE id = p_conversation AND workspace_id = v_ws;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION privacy_purge_conversation(uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_purge_conversation(uuid, integer, uuid) TO osc_privacy;

GRANT SELECT, DELETE ON
  audit_events, attachment_objects, command_idempotency, conversations, messages, message_dedup, conversation_events, read_positions,
  outbox_events, event_consumptions, scheduler_due, typing_snapshots, conversation_tags,
  attachments, storage_reservations, ai_runs, ai_call_ledger, ai_run_sources,
  ai_usage_reservations, ai_usage_reservation_accounts, usage_ledger, ai_usage_intents,
  ai_activation_cases, service_cycles, csat_ratings, ai_confirmed_resolutions,
  notification_deliveries, notification_journal, webhook_events, webhook_deliveries,
  webhook_journal, webhook_retry_keys
TO osc_privacy;

GRANT SELECT ON ai_price_snapshots, budget_accounts, privacy_jobs, privacy_execution_context, storage_accounts TO osc_privacy;
GRANT UPDATE ON conversations, messages, storage_accounts, read_positions, realtime_heads, ai_activation_cases TO osc_privacy;
GRANT SELECT, DELETE ON realtime_heads, attachment_jobs, attachment_writers, notification_jobs, outbox_index, ai_execution_slots, privacy_object_deletions TO osc_privacy;
GRANT SELECT, INSERT ON privacy_financial_records, privacy_financial_accounts TO osc_privacy;
GRANT UPDATE ON budget_accounts TO osc_privacy;

GRANT SELECT ON privacy_financial_records, privacy_financial_accounts TO osc_tenant;
REVOKE INSERT, UPDATE, DELETE ON privacy_financial_records, privacy_financial_accounts FROM osc_tenant;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'audit_events','attachment_objects','command_idempotency','conversations','messages','message_dedup','conversation_events','read_positions',
    'outbox_events','event_consumptions','scheduler_due','typing_snapshots','conversation_tags',
    'attachments','storage_reservations','storage_accounts','ai_runs','ai_call_ledger','ai_run_sources',
    'ai_usage_reservations','ai_usage_reservation_accounts','usage_ledger','ai_usage_intents',
    'ai_price_snapshots','budget_accounts','ai_activation_cases','service_cycles','csat_ratings',
    'ai_confirmed_resolutions','notification_deliveries','notification_journal','webhook_events',
    'webhook_deliveries','webhook_journal','webhook_retry_keys','privacy_financial_records',
    'privacy_financial_accounts','privacy_object_deletions','attachment_writers'
  ]
  LOOP
    BEGIN
      EXECUTE format(
        'CREATE POLICY privacy_purge ON %I TO osc_privacy USING (workspace_id IN (SELECT j.workspace_id FROM privacy_execution_context c JOIN privacy_jobs j ON j.id = c.job_id WHERE c.backend_pid = pg_backend_pid() AND c.xid = txid_current() AND c.fence = j.fence AND j.receipt IS NOT NULL AND j.state = ''purging'' AND j.lease_until > clock_timestamp())) WITH CHECK (workspace_id IN (SELECT j.workspace_id FROM privacy_execution_context c JOIN privacy_jobs j ON j.id = c.job_id WHERE c.backend_pid = pg_backend_pid() AND c.xid = txid_current() AND c.fence = j.fence AND j.receipt IS NOT NULL AND j.state = ''purging'' AND j.lease_until > clock_timestamp()))',
        t
      );
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END LOOP;

  BEGIN
    CREATE POLICY privacy_job_context ON privacy_jobs TO osc_privacy
      USING (id IN (SELECT c.job_id FROM privacy_execution_context c WHERE c.backend_pid = pg_backend_pid() AND c.xid = txid_current()))
      WITH CHECK (false);
  EXCEPTION WHEN duplicate_object THEN
    NULL;
  END;

  BEGIN
    CREATE POLICY tenant_isolation ON privacy_financial_records FOR SELECT TO osc_tenant
      USING (workspace_id = tenant_id());
  EXCEPTION WHEN duplicate_object THEN
    NULL;
  END;

  BEGIN
    CREATE POLICY tenant_isolation ON privacy_financial_accounts FOR SELECT TO osc_tenant
      USING (workspace_id = tenant_id());
  EXCEPTION WHEN duplicate_object THEN
    NULL;
  END;
END $$;

-- Fixed file queue reader; callers cannot enumerate another job or provide SQL.
CREATE FUNCTION privacy_pending_objects(p_id uuid,p_fence integer) RETURNS TABLE(object_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
 IF NOT privacy_job_current(p_id,p_fence) THEN RAISE EXCEPTION 'privacy lease lost'; END IF;
 RETURN QUERY SELECT d.object_key FROM privacy_object_deletions d WHERE d.job_id=p_id AND d.workspace_id=tenant_id() AND NOT d.done ORDER BY d.object_key LIMIT 100;
END $$;
ALTER FUNCTION privacy_pending_objects(uuid,integer) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION privacy_pending_objects(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_pending_objects(uuid,integer) TO osc_tenant;

-- Trusted operational restore calls only after actual source process/storage writers stopped.
-- Ordinary timers and expired deadlines never call this capability.
CREATE FUNCTION privacy_settle_quiesced_writers(p_origin uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer;
BEGIN
 UPDATE attachment_writers SET state='settled' WHERE id IN(SELECT id FROM attachment_writers WHERE state IN('writing','unknown') AND storage_kind='local' AND writer_origin_id=p_origin ORDER BY id LIMIT 500);
 GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;
ALTER FUNCTION privacy_settle_quiesced_writers(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION privacy_settle_quiesced_writers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_settle_quiesced_writers(uuid) TO osc_job;
CREATE POLICY privacy_writer_restore ON attachment_writers TO osc_privacy USING(true) WITH CHECK(true);
GRANT SELECT,UPDATE ON attachment_writers TO osc_privacy;

-- 0042 privacy purge orchestration (append). Roles, privacy tables, and prior functions already exist.
-- Queue metadata is removed through fixed durable job/event receipts and the supported external queue adapter before canonical event rows are erased.

ALTER ROLE osc_privacy NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.privacy_jobs, public.privacy_object_deletions, public.privacy_execution_context, public.privacy_replay_receipts,
  public.privacy_financial_accounts, public.privacy_workspace_turns
TO osc_privacy;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.attachment_writers, public.attachments, public.attachment_objects, public.attachment_jobs,
  public.storage_reservations, public.storage_accounts, public.attachment_workspace_turns
TO osc_privacy;
GRANT SELECT, UPDATE, DELETE ON public.conversations TO osc_privacy;
GRANT SELECT, DELETE ON public.messages TO osc_privacy;
GRANT SELECT, DELETE ON
  public.visitors, public.visitor_sessions, public.visitor_email_links, public.contacts, public.audit_events,
  public.message_dedup, public.read_positions, public.conversation_events, public.csat_ratings, public.ai_confirmed_resolutions
TO osc_privacy;
GRANT SELECT, UPDATE, DELETE ON public.workspaces TO osc_privacy;
GRANT SELECT, DELETE ON public.sites, public.memberships TO osc_privacy;
GRANT SELECT, DELETE ON
  public.ai_activation_cases, public.ai_activation_suites, public.ai_run_sources, public.knowledge_import_jobs,
  public.knowledge_chunks, public.knowledge_source_versions, public.knowledge_sources
TO osc_privacy;
GRANT SELECT, UPDATE, DELETE ON public.site_ai_settings, public.knowledge_sources TO osc_privacy;
GRANT SELECT ON public.ai_runs TO osc_privacy;
GRANT SELECT, DELETE ON
  public.notification_journal, public.notification_jobs, public.notification_deliveries, public.notification_preferences,
  public.push_subscriptions, public.notification_workspace_turns
TO osc_privacy;
GRANT SELECT, DELETE ON
  public.webhook_journal, public.webhook_retry_keys, public.webhook_deliveries, public.webhook_events, public.webhook_endpoints,
  public.api_tokens, public.telegram_codes, public.telegram_connections, public.ownership_transfers,
  public.service_cycles, public.business_schedules, public.tags, public.conversation_tags, public.canned_replies,
  public.site_identity_keys, public.identity_nonces, public.site_origins, public.invitations, public.site_engagement
TO osc_privacy;
GRANT SELECT, UPDATE, DELETE ON public.privacy_financial_accounts TO osc_privacy;
GRANT SELECT, DELETE ON
  public.budget_accounts, public.ai_price_snapshots, public.ai_budget_policies, public.ai_credentials,
  public.ai_execution_slots, public.ai_execution_turns
TO osc_privacy;
GRANT SELECT, INSERT, DELETE ON public.outbox_events, public.outbox_index TO osc_privacy;
GRANT SELECT, DELETE ON public.event_consumptions, public.scheduler_due, public.typing_snapshots TO osc_privacy;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.realtime_heads TO osc_privacy;
GRANT SELECT, DELETE ON public.command_idempotency, public.auth_ws_tickets TO osc_privacy;

DROP POLICY IF EXISTS osc_privacy_discover_messages ON public.messages;
CREATE POLICY osc_privacy_discover_messages ON public.messages
  FOR SELECT TO osc_privacy USING (true);

CREATE OR REPLACE FUNCTION public.privacy_heartbeat(p_id uuid, p_fence integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_ok boolean; v_ws uuid;
BEGIN
  v_ws := public.tenant_id();
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RETURN false; END IF;
  UPDATE public.privacy_jobs j SET lease_until = pg_catalog.clock_timestamp() + interval '15 seconds'
  WHERE j.id = p_id AND j.fence = p_fence AND j.workspace_id = v_ws AND j.state = 'purging'
  RETURNING true INTO v_ok;
  RETURN COALESCE(v_ok, false);
END $$;

CREATE OR REPLACE FUNCTION public.privacy_job_fail(p_id uuid, p_fence integer, p_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_ws uuid;
BEGIN
  IF p_code NOT IN ('STORAGE_UNAVAILABLE','RETRY_REQUIRED') THEN RAISE EXCEPTION 'unsafe error code' USING ERRCODE='22023'; END IF;
  v_ws := public.tenant_id();
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  UPDATE public.privacy_jobs j
  SET state='retrying', lease_until=NULL, due_at=pg_catalog.clock_timestamp()+interval '1 second', error_code=p_code
  WHERE j.id=p_id AND j.fence=p_fence AND j.workspace_id=v_ws AND j.state='purging';
  IF NOT FOUND THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.privacy_object_done(p_id uuid, p_fence integer, p_key text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer; v_ws uuid;
BEGIN
  v_ws := public.tenant_id();
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  UPDATE public.privacy_object_deletions d SET done=true
  FROM public.privacy_jobs j
  WHERE d.job_id=p_id AND d.workspace_id=v_ws AND d.object_key=p_key AND d.done=false
    AND j.id=p_id AND j.workspace_id=v_ws AND j.fence=p_fence AND j.state='purging';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'queue key missing' USING ERRCODE='P0002'; END IF;
END $$;

CREATE FUNCTION public.privacy_pending_queue(p_id uuid, p_fence integer)
RETURNS TABLE (event_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  RETURN QUERY
  SELECT d.event_id FROM public.privacy_queue_deletions d
  WHERE d.job_id = p_id AND d.workspace_id = public.tenant_id() AND NOT d.done
  ORDER BY d.event_id
  LIMIT 100;
END $$;
ALTER FUNCTION public.privacy_pending_queue(uuid, integer) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.privacy_pending_queue(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_pending_queue(uuid, integer) TO osc_tenant;

CREATE FUNCTION public.privacy_queue_done(p_id uuid, p_fence integer, p_event uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer; v_ws uuid;
BEGIN
  v_ws := public.tenant_id();
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  UPDATE public.privacy_queue_deletions d SET done = true
  FROM public.privacy_jobs j
  WHERE d.job_id = p_id AND d.workspace_id = v_ws AND d.event_id = p_event AND d.done = false
    AND j.id = p_id AND j.workspace_id = v_ws AND j.fence = p_fence
    AND j.receipt IS NOT NULL AND j.lease_until > pg_catalog.clock_timestamp()
    AND j.state = 'purging';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'queue event missing' USING ERRCODE='P0002'; END IF;
END $$;
ALTER FUNCTION public.privacy_queue_done(uuid, integer, uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.privacy_queue_done(uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_queue_done(uuid, integer, uuid) TO osc_tenant;

CREATE OR REPLACE FUNCTION public.privacy_finish_replay(p_ledger uuid, p_origin uuid, p_cursor text, p_digest text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_old numeric; v_origin uuid; v_digest text; v_new numeric;
BEGIN
  IF p_digest !~ '^[0-9a-f]{64}$' OR p_cursor !~ '^[0-9]+$' THEN RAISE EXCEPTION 'bad replay proof' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_jobs j WHERE j.state<>'completed') THEN
    RAISE EXCEPTION 'pending job' USING ERRCODE='55000'; END IF;
  v_new := p_cursor::numeric;
  SELECT cursor, origin_id, digest INTO v_old, v_origin, v_digest
  FROM public.privacy_replay_receipts WHERE ledger_id=p_ledger FOR UPDATE;
  IF v_old IS NOT NULL AND v_new < v_old THEN RAISE EXCEPTION 'cursor rollback' USING ERRCODE='55000'; END IF;
  IF v_old IS NOT NULL AND v_new = v_old AND (v_origin IS DISTINCT FROM p_origin OR v_digest IS DISTINCT FROM p_digest) THEN
    RAISE EXCEPTION 'replay conflict' USING ERRCODE='55000'; END IF;
  INSERT INTO public.privacy_replay_receipts(ledger_id, origin_id, cursor, digest, completed_at)
  VALUES (p_ledger, p_origin, v_new, p_digest, pg_catalog.clock_timestamp())
  ON CONFLICT (ledger_id) DO UPDATE SET
    origin_id=EXCLUDED.origin_id, cursor=EXCLUDED.cursor, digest=EXCLUDED.digest, completed_at=EXCLUDED.completed_at
  WHERE public.privacy_replay_receipts.cursor < EXCLUDED.cursor
     OR (public.privacy_replay_receipts.cursor = EXCLUDED.cursor
         AND public.privacy_replay_receipts.origin_id = EXCLUDED.origin_id
         AND public.privacy_replay_receipts.digest = EXCLUDED.digest);
END $$;

CREATE OR REPLACE FUNCTION public.privacy_finish_job(p_id uuid, p_fence integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE j public.privacy_jobs%ROWTYPE; v_ws uuid;
BEGIN
  v_ws := public.tenant_id();
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  SELECT * INTO j FROM public.privacy_jobs WHERE id=p_id AND workspace_id=v_ws FOR UPDATE;
  IF j.id IS NULL OR j.fence <> p_fence OR j.workspace_id IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_object_deletions d WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND NOT d.done) THEN
    RAISE EXCEPTION 'queue pending' USING ERRCODE='55000'; END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_queue_deletions d WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND NOT d.done) THEN
    RAISE EXCEPTION 'queue pending' USING ERRCODE='55000'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.attachment_writers w
    JOIN public.attachments a ON a.id=w.attachment_id AND a.workspace_id=w.workspace_id
    WHERE w.workspace_id=j.workspace_id AND w.state IN ('writing','unknown')
      AND (j.subject_kind='workspace'
        OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id)
        OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS(SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
  ) THEN RAISE EXCEPTION 'active writer' USING ERRCODE='55000'; END IF;
  UPDATE public.privacy_jobs
  SET state='completed', phase='done', completed_at=pg_catalog.clock_timestamp(), lease_until=NULL, error_code=NULL
  WHERE id=p_id AND workspace_id=j.workspace_id AND fence=p_fence AND state='purging';
  IF NOT FOUND THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.due_retention_workspaces(p_limit integer, p_excluded uuid[])
RETURNS TABLE (workspace_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN RAISE EXCEPTION 'limit' USING ERRCODE='22023'; END IF;
  RETURN QUERY
  SELECT w.id FROM public.workspaces w
  WHERE w.lifecycle='active'
    AND (p_excluded IS NULL OR NOT (w.id = ANY(p_excluded)))
    AND EXISTS (
      SELECT 1 FROM public.messages m
      WHERE m.workspace_id=w.id
        AND m.created_at < pg_catalog.clock_timestamp() - make_interval(days =>
          CASE WHEN w.pending_retention_days IS NOT NULL AND w.retention_delete_after IS NOT NULL
                    AND w.retention_delete_after <= pg_catalog.clock_timestamp()
               THEN w.pending_retention_days ELSE w.retention_days END))
    AND NOT EXISTS (
      SELECT 1 FROM public.privacy_jobs j
      WHERE j.workspace_id=w.id AND j.subject_kind='range' AND j.state<>'completed')
  ORDER BY (SELECT min(m.created_at) FROM public.messages m WHERE m.workspace_id=w.id), w.id
  LIMIT p_limit;
END $$;

CREATE OR REPLACE FUNCTION public.privacy_purge_step(p_id uuid, p_fence integer)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.privacy_jobs%ROWTYPE; v_tenant uuid; n integer; v_cid uuid; v_ret integer; v_proc integer;
  v_seq bigint; v_pub bigint; v_floor bigint; v_pfloor bigint; v_epoch integer; v_site uuid;
  v_payload jsonb; v_ids uuid[]; v_ins integer; v_event uuid;
BEGIN
  v_tenant := public.tenant_id();
  IF v_tenant IS NULL THEN RAISE EXCEPTION 'tenant missing' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.workspaces w WHERE w.id=v_tenant FOR UPDATE;
  SELECT * INTO j FROM public.privacy_jobs WHERE id=p_id AND workspace_id=v_tenant FOR UPDATE;
  IF j.id IS NULL THEN RAISE EXCEPTION 'job missing' USING ERRCODE='P0002'; END IF;
  IF j.fence <> p_fence OR j.workspace_id IS DISTINCT FROM v_tenant THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  IF j.subject_kind='workspace' AND j.subject_id IS DISTINCT FROM j.workspace_id THEN RAISE EXCEPTION 'workspace subject' USING ERRCODE='55000'; END IF;
  IF j.subject_kind NOT IN ('workspace','visitor','range') THEN RAISE EXCEPTION 'subject kind' USING ERRCODE='55000'; END IF;
  INSERT INTO public.privacy_execution_context(backend_pid, xid, job_id, fence)
  VALUES (pg_catalog.pg_backend_pid(), pg_catalog.txid_current(), p_id, p_fence)
  ON CONFLICT (backend_pid) DO UPDATE SET xid=EXCLUDED.xid, job_id=EXCLUDED.job_id, fence=EXCLUDED.fence;
  IF NOT public.privacy_context_current(j.workspace_id) THEN RAISE EXCEPTION 'privacy context required'; END IF;
  IF NOT public.privacy_job_current(p_id, p_fence) THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='42501'; END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', j.workspace_id::text, true);
  UPDATE public.privacy_jobs SET state='purging', phase='rows', error_code=NULL
  WHERE id=p_id AND workspace_id=j.workspace_id AND state IN ('queued','retrying','purging');
  v_proc := j.processed;

  INSERT INTO public.privacy_object_deletions(job_id, workspace_id, object_key, done)
  SELECT p_id, j.workspace_id, s.k, false FROM (
    SELECT a.quarantine_key AS k FROM public.attachments a
    WHERE a.workspace_id=j.workspace_id AND a.quarantine_key IS NOT NULL
      AND (j.subject_kind='workspace'
        OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id)
        OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS (
            SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id
              AND m.conversation_id=j.subject_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
    UNION SELECT a.ready_key FROM public.attachments a
    WHERE a.workspace_id=j.workspace_id AND a.ready_key IS NOT NULL
      AND (j.subject_kind='workspace'
        OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id)
        OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS (
            SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id
              AND m.conversation_id=j.subject_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
    UNION SELECT o.object_key FROM public.attachment_objects o
    JOIN public.attachments a ON a.id=o.attachment_id AND a.workspace_id=o.workspace_id
    WHERE o.workspace_id=j.workspace_id
      AND (j.subject_kind='workspace'
        OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id)
        OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS (
            SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id
              AND m.conversation_id=j.subject_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
    UNION SELECT w.object_key FROM public.attachment_writers w LEFT JOIN public.attachments a ON a.id=w.attachment_id AND a.workspace_id=w.workspace_id
    WHERE w.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id) OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS(SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
  ) s WHERE s.k IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.privacy_object_deletions d
    WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND d.object_key=s.k)
  LIMIT 500;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF EXISTS (
    SELECT 1 FROM public.attachment_writers w
    JOIN public.attachments a ON a.id=w.attachment_id AND a.workspace_id=w.workspace_id
    WHERE w.workspace_id=j.workspace_id AND w.state IN ('writing','unknown')
      AND (j.subject_kind='workspace'
        OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id)
        OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS (
            SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id
              AND m.conversation_id=j.subject_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
  ) THEN
    UPDATE public.privacy_jobs SET phase='drain' WHERE id=p_id AND workspace_id=j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'drain', 'processed', v_proc);
  END IF;
  IF n > 0 OR EXISTS (SELECT 1 FROM public.privacy_object_deletions d WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND NOT d.done) THEN
    UPDATE public.privacy_jobs SET phase='objects' WHERE id=p_id AND workspace_id=j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'objects', 'processed', v_proc);
  END IF;

  IF EXISTS (SELECT 1 FROM public.privacy_queue_deletions d WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND NOT d.done) THEN
    UPDATE public.privacy_jobs SET phase='queue' WHERE id=p_id AND workspace_id=j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'queue', 'processed', v_proc);
  END IF;

  SELECT c.id INTO v_cid FROM public.conversations c
  WHERE c.workspace_id=j.workspace_id
    AND (j.subject_kind='workspace'
      OR (j.subject_kind='visitor' AND c.visitor_id=j.subject_id)
      OR (j.subject_kind='range' AND c.id=j.subject_id AND (EXISTS (
          SELECT 1 FROM public.messages m WHERE m.workspace_id=j.workspace_id AND m.conversation_id=c.id
            AND m.created_at<j.cutoff AND m.seq<=j.through_seq) OR EXISTS(SELECT 1 FROM public.conversation_events e WHERE e.workspace_id=j.workspace_id AND e.conversation_id=c.id AND e.created_at<j.cutoff AND e.seq<=j.through_seq))))
  ORDER BY c.id LIMIT 1;
  IF v_cid IS NOT NULL THEN
    v_ret := public.privacy_purge_conversation(p_id, p_fence, v_cid);
    IF EXISTS (SELECT 1 FROM public.privacy_queue_deletions d WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND NOT d.done) THEN
      UPDATE public.privacy_jobs SET phase='queue' WHERE id=p_id AND workspace_id=j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'queue', 'processed', v_proc);
    END IF;
    IF v_ret = -1 THEN
      UPDATE public.privacy_jobs SET phase='objects' WHERE id=p_id AND workspace_id=j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'objects', 'processed', v_proc);
    END IF;
    IF v_ret > 0 THEN
      v_proc := v_proc + v_ret;
      UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
    END IF;
    IF j.subject_kind <> 'range' THEN
      UPDATE public.privacy_jobs SET phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
    END IF;
  END IF;

  SELECT COALESCE(array_agg(s.id), '{}') INTO v_ids FROM (
    SELECT a.id FROM public.attachments a
    WHERE a.workspace_id=j.workspace_id
      AND (j.subject_kind='workspace'
        OR (j.subject_kind='visitor' AND a.visitor_id=j.subject_id)
        OR (j.subject_kind='range' AND a.conversation_id=j.subject_id AND EXISTS (
            SELECT 1 FROM public.messages m WHERE m.id=a.message_id AND m.workspace_id=j.workspace_id
              AND m.conversation_id=j.subject_id AND m.created_at<j.cutoff AND m.seq<=j.through_seq)))
    ORDER BY a.id LIMIT 500) s;
  IF cardinality(v_ids) > 0 THEN
    DELETE FROM public.audit_events e
    WHERE e.workspace_id=j.workspace_id AND e.resource_id = ANY(v_ids);
    UPDATE public.storage_accounts sa
    SET reserved_bytes = sa.reserved_bytes - x.r, used_bytes = sa.used_bytes - x.u
    FROM (SELECT COALESCE(sum(r.amount) FILTER (WHERE r.state='reserved'),0) r,
                 COALESCE(sum(r.amount) FILTER (WHERE r.state='settled'),0) u
          FROM public.storage_reservations r
          WHERE r.workspace_id=j.workspace_id AND r.attachment_id = ANY(v_ids)) x
    WHERE sa.workspace_id=j.workspace_id AND (x.r>0 OR x.u>0);
    DELETE FROM public.attachment_jobs aj WHERE aj.workspace_id=j.workspace_id AND aj.attachment_id = ANY(v_ids);
    DELETE FROM public.attachment_objects o WHERE o.workspace_id=j.workspace_id AND o.attachment_id = ANY(v_ids);
    DELETE FROM public.attachment_writers w WHERE w.workspace_id=j.workspace_id AND w.state='settled' AND w.attachment_id = ANY(v_ids);
    DELETE FROM public.storage_reservations r WHERE r.workspace_id=j.workspace_id AND r.attachment_id = ANY(v_ids);
    DELETE FROM public.attachments a WHERE a.workspace_id=j.workspace_id AND a.id = ANY(v_ids);
    v_proc := v_proc + cardinality(v_ids);
    UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;

  IF j.subject_kind IN ('workspace','visitor') THEN
    DELETE FROM public.audit_events e WHERE e.workspace_id=j.workspace_id AND e.ctid IN (
      SELECT e2.ctid FROM public.audit_events e2 WHERE e2.workspace_id=j.workspace_id
        AND (j.subject_kind='workspace' OR e2.resource_id=j.subject_id
          OR e2.resource_id IN (SELECT c.id FROM public.contacts c WHERE c.workspace_id=j.workspace_id AND c.visitor_id=j.subject_id)
          OR e2.resource_id IN (SELECT s.id FROM public.visitor_sessions s WHERE s.workspace_id=j.workspace_id AND s.visitor_id=j.subject_id)
          OR e2.resource_id IN (SELECT l.id FROM public.visitor_email_links l WHERE l.workspace_id=j.workspace_id AND l.visitor_id=j.subject_id))
      LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
    DELETE FROM public.visitor_email_links l WHERE l.workspace_id=j.workspace_id AND l.ctid IN (
      SELECT l2.ctid FROM public.visitor_email_links l2 WHERE l2.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR l2.visitor_id=j.subject_id) LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
    DELETE FROM public.visitor_sessions s WHERE s.workspace_id=j.workspace_id AND s.ctid IN (
      SELECT s2.ctid FROM public.visitor_sessions s2 WHERE s2.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR s2.visitor_id=j.subject_id) LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
    DELETE FROM public.contacts c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (
      SELECT c2.ctid FROM public.contacts c2 WHERE c2.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR c2.visitor_id=j.subject_id)
        AND NOT EXISTS (SELECT 1 FROM public.conversations x WHERE x.workspace_id=j.workspace_id AND x.visitor_id=c2.visitor_id) LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
    DELETE FROM public.auth_ws_tickets t WHERE t.workspace_ref=j.workspace_id AND t.ctid IN (
      SELECT t2.ctid FROM public.auth_ws_tickets t2 WHERE t2.workspace_ref=j.workspace_id AND (j.subject_kind='workspace' OR t2.visitor_ref=j.subject_id) LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
    DELETE FROM public.visitors v WHERE v.workspace_id=j.workspace_id AND v.ctid IN (
      SELECT v2.ctid FROM public.visitors v2 WHERE v2.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR v2.id=j.subject_id)
        AND NOT EXISTS (SELECT 1 FROM public.conversations c WHERE c.workspace_id=j.workspace_id AND c.visitor_id=v2.id)
        AND NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.workspace_id=j.workspace_id AND c.visitor_id=v2.id)
        AND NOT EXISTS (SELECT 1 FROM public.visitor_sessions s WHERE s.workspace_id=j.workspace_id AND s.visitor_id=v2.id)
        AND NOT EXISTS (SELECT 1 FROM public.attachments a WHERE a.workspace_id=j.workspace_id AND a.visitor_id=v2.id)
      LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  END IF;

  IF j.subject_kind='visitor' THEN
    DELETE FROM public.privacy_object_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id AND d.done AND d.ctid IN (
      SELECT d2.ctid FROM public.privacy_object_deletions d2 WHERE d2.workspace_id=j.workspace_id AND d2.job_id=p_id AND d2.done LIMIT 500);
    GET DIAGNOSTICS n = ROW_COUNT;
    DELETE FROM public.privacy_queue_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id AND d.done AND d.ctid IN (
      SELECT d2.ctid FROM public.privacy_queue_deletions d2 WHERE d2.workspace_id=j.workspace_id AND d2.job_id=p_id AND d2.done LIMIT 500);
    IF n = 0 THEN GET DIAGNOSTICS n = ROW_COUNT; END IF;
    IF n>0 OR EXISTS (SELECT 1 FROM public.visitors v WHERE v.workspace_id=j.workspace_id AND v.id=j.subject_id)
       OR EXISTS (SELECT 1 FROM public.conversations c WHERE c.workspace_id=j.workspace_id AND c.visitor_id=j.subject_id)
       OR EXISTS (SELECT 1 FROM public.privacy_object_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id)
       OR EXISTS (SELECT 1 FROM public.privacy_queue_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id) THEN
      RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
    END IF;
    PERFORM public.privacy_finish_job(p_id, p_fence);
    RETURN json_build_object('completed', true, 'phase', 'done', 'processed', v_proc);
  END IF;

  IF j.subject_kind='range' THEN
    SELECT c.id, c.site_id, c.next_seq, c.last_public_seq, c.retention_floor, c.public_retention_floor, c.visibility_epoch
      INTO v_cid, v_site, v_seq, v_pub, v_floor, v_pfloor, v_epoch
    FROM public.conversations c
    WHERE c.workspace_id=j.workspace_id AND c.id=j.subject_id;
    IF v_cid IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.outbox_events e WHERE e.workspace_id=j.workspace_id AND e.dedupe_key='history.truncated:'||p_id::text||':'||v_cid::text
    ) THEN
      v_event:=gen_random_uuid();
      v_pub := v_pub + 1;
      v_epoch := COALESCE(v_epoch, 0) + 1;
      v_payload := jsonb_build_object('retention_floor', v_floor, 'public_retention_floor', v_pfloor, 'visibility_epoch', v_epoch);
      UPDATE public.conversations SET next_seq=v_seq+1, last_public_seq=v_pub, visibility_epoch=v_epoch
      WHERE id=v_cid AND workspace_id=j.workspace_id;
      INSERT INTO public.conversation_events(id, workspace_id, site_id, conversation_id, seq, public_seq, type, payload)
      VALUES (v_event, j.workspace_id, v_site, v_cid, v_seq, v_pub, 'history.truncated', v_payload);
      INSERT INTO public.outbox_events(id, workspace_id, aggregate_id, event_type, dedupe_key, payload)
      VALUES (v_event, j.workspace_id, v_cid, 'history.truncated', 'history.truncated:'||p_id::text||':'||v_cid::text, jsonb_build_object('conversation_id',v_cid,'event_id',v_event));
      INSERT INTO public.realtime_heads(conversation_id, workspace_id, member_seq, public_seq, visibility_epoch)
      VALUES (v_cid, j.workspace_id, v_seq, v_pub, v_epoch)
      ON CONFLICT (conversation_id) DO UPDATE SET
        member_seq=GREATEST(public.realtime_heads.member_seq, EXCLUDED.member_seq),
        public_seq=GREATEST(public.realtime_heads.public_seq, EXCLUDED.public_seq),
        visibility_epoch=EXCLUDED.visibility_epoch
      WHERE public.realtime_heads.workspace_id=j.workspace_id;
      v_proc := v_proc + 1;
    END IF;
    DELETE FROM public.privacy_object_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id AND d.done AND d.ctid IN (
      SELECT d2.ctid FROM public.privacy_object_deletions d2 WHERE d2.workspace_id=j.workspace_id AND d2.job_id=p_id AND d2.done LIMIT 500);
    DELETE FROM public.privacy_queue_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id AND d.done AND d.ctid IN (
      SELECT d2.ctid FROM public.privacy_queue_deletions d2 WHERE d2.workspace_id=j.workspace_id AND d2.job_id=p_id AND d2.done LIMIT 500);
    IF EXISTS (SELECT 1 FROM public.privacy_object_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id)
       OR EXISTS (SELECT 1 FROM public.privacy_queue_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id) THEN
      UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
      RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
    END IF;
    UPDATE public.privacy_jobs SET processed=v_proc WHERE id=p_id AND workspace_id=j.workspace_id;
    PERFORM public.privacy_finish_job(p_id, p_fence);
    RETURN json_build_object('completed', true, 'phase', 'done', 'processed', v_proc);
  END IF;

  n := 0;
  FOR v_cid IN SELECT r.id FROM public.ai_runs r WHERE r.workspace_id=j.workspace_id ORDER BY r.id LIMIT 100 LOOP
    PERFORM public.privacy_anonymize_run(v_cid); n := n + 1;
  END LOOP;
  IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  UPDATE public.site_ai_settings SET approved_suite_id=NULL, approved_by=NULL
  WHERE workspace_id=j.workspace_id AND (approved_suite_id IS NOT NULL OR approved_by IS NOT NULL)
    AND ctid IN (SELECT s.ctid FROM public.site_ai_settings s WHERE s.workspace_id=j.workspace_id AND (s.approved_suite_id IS NOT NULL OR s.approved_by IS NOT NULL) LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_activation_cases c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.ai_activation_cases c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_activation_suites s WHERE s.workspace_id=j.workspace_id AND s.ctid IN (
    SELECT s2.ctid FROM public.ai_activation_suites s2 WHERE s2.workspace_id=j.workspace_id AND NOT EXISTS (SELECT 1 FROM public.ai_activation_cases c WHERE c.suite_id=s2.id) LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.site_ai_settings s WHERE s.workspace_id=j.workspace_id AND s.ctid IN (SELECT s2.ctid FROM public.site_ai_settings s2 WHERE s2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.knowledge_import_jobs k WHERE k.workspace_id=j.workspace_id AND k.ctid IN (SELECT k2.ctid FROM public.knowledge_import_jobs k2 WHERE k2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_run_sources s WHERE s.workspace_id=j.workspace_id AND s.ctid IN (SELECT s2.ctid FROM public.ai_run_sources s2 WHERE s2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  UPDATE public.knowledge_sources SET current_version_id=NULL, draft_version_id=NULL, published=false, state='archived'
  WHERE workspace_id=j.workspace_id AND ctid IN (
    SELECT s.ctid FROM public.knowledge_sources s WHERE s.workspace_id=j.workspace_id AND (s.current_version_id IS NOT NULL OR s.draft_version_id IS NOT NULL OR s.published OR s.state<>'archived') LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.knowledge_chunks c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.knowledge_chunks c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.knowledge_source_versions v WHERE v.workspace_id=j.workspace_id AND v.ctid IN (SELECT v2.ctid FROM public.knowledge_source_versions v2 WHERE v2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.knowledge_sources s WHERE s.workspace_id=j.workspace_id AND s.current_version_id IS NULL AND s.draft_version_id IS NULL AND s.ctid IN (
    SELECT s2.ctid FROM public.knowledge_sources s2 WHERE s2.workspace_id=j.workspace_id AND s2.current_version_id IS NULL AND s2.draft_version_id IS NULL LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_execution_slots s WHERE s.workspace_id=j.workspace_id AND NOT EXISTS (SELECT 1 FROM public.ai_runs r WHERE r.workspace_id=j.workspace_id AND r.id=s.run_id) AND s.ctid IN (
    SELECT s2.ctid FROM public.ai_execution_slots s2 WHERE s2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.notification_journal x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.notification_journal x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.notification_jobs x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.notification_jobs x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.notification_deliveries x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.notification_deliveries x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.notification_preferences x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.notification_preferences x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.push_subscriptions x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.push_subscriptions x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.webhook_journal x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.webhook_journal x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.webhook_retry_keys x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.webhook_retry_keys x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.webhook_deliveries x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.webhook_deliveries x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.webhook_events x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.webhook_events x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.webhook_endpoints x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.webhook_endpoints x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.api_tokens x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.api_tokens x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.telegram_codes x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.telegram_codes x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.telegram_connections x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.telegram_connections x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ownership_transfers x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.ownership_transfers x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.service_cycles x WHERE x.workspace_id=j.workspace_id AND x.ctid IN (SELECT x2.ctid FROM public.service_cycles x2 WHERE x2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.business_schedules b WHERE b.workspace_id=j.workspace_id AND b.ctid IN (SELECT b2.ctid FROM public.business_schedules b2 WHERE b2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.conversation_tags t WHERE t.workspace_id=j.workspace_id AND t.ctid IN (SELECT t2.ctid FROM public.conversation_tags t2 WHERE t2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.tags t WHERE t.workspace_id=j.workspace_id AND t.ctid IN (SELECT t2.ctid FROM public.tags t2 WHERE t2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.canned_replies c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.canned_replies c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.site_identity_keys k WHERE k.workspace_id=j.workspace_id AND k.ctid IN (SELECT k2.ctid FROM public.site_identity_keys k2 WHERE k2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.identity_nonces i WHERE i.workspace_id=j.workspace_id AND i.ctid IN (SELECT i2.ctid FROM public.identity_nonces i2 WHERE i2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.site_origins o WHERE o.workspace_id=j.workspace_id AND o.ctid IN (SELECT o2.ctid FROM public.site_origins o2 WHERE o2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.invitations i WHERE i.workspace_id=j.workspace_id AND i.ctid IN (SELECT i2.ctid FROM public.invitations i2 WHERE i2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.site_engagement e WHERE e.workspace_id=j.workspace_id AND e.ctid IN (SELECT e2.ctid FROM public.site_engagement e2 WHERE e2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  n:=public.privacy_detach_call_totals(j.workspace_id);
  IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  UPDATE public.privacy_financial_accounts p SET account_id=NULL
  WHERE p.account_id IN (SELECT b.id FROM public.budget_accounts b WHERE b.workspace_id=j.workspace_id AND p.account_id=b.id);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_price_snapshots p WHERE p.workspace_id=j.workspace_id AND p.ctid IN (SELECT p2.ctid FROM public.ai_price_snapshots p2 WHERE p2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.budget_accounts b WHERE b.workspace_id=j.workspace_id AND b.ctid IN (SELECT b2.ctid FROM public.budget_accounts b2 WHERE b2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_budget_policies p WHERE p.workspace_id=j.workspace_id AND p.ctid IN (SELECT p2.ctid FROM public.ai_budget_policies p2 WHERE p2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_credentials c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.ai_credentials c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.storage_accounts s WHERE s.workspace_id=j.workspace_id AND NOT EXISTS (SELECT 1 FROM public.attachments a WHERE a.workspace_id=j.workspace_id);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.attachment_workspace_turns t WHERE t.workspace_id=j.workspace_id;
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.event_consumptions e WHERE e.workspace_id=j.workspace_id AND e.ctid IN (SELECT e2.ctid FROM public.event_consumptions e2 WHERE e2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  SELECT COALESCE(array_agg(x.event_id),'{}') INTO v_ids FROM (
    SELECT event_id FROM public.outbox_index WHERE workspace_id=j.workspace_id
    UNION SELECT id FROM public.outbox_events WHERE workspace_id=j.workspace_id
    ORDER BY 1 LIMIT 500
  ) x;
  INSERT INTO public.privacy_queue_deletions(job_id, workspace_id, event_id, done)
    SELECT p_id,j.workspace_id,x,false FROM unnest(v_ids) x ON CONFLICT(job_id,event_id) DO NOTHING;
  DELETE FROM public.outbox_index WHERE workspace_id=j.workspace_id AND event_id=ANY(v_ids);
  IF EXISTS (SELECT 1 FROM public.privacy_queue_deletions d WHERE d.job_id=p_id AND d.workspace_id=j.workspace_id AND NOT d.done) THEN
    UPDATE public.privacy_jobs SET phase='queue' WHERE id=p_id AND workspace_id=j.workspace_id;
    RETURN json_build_object('completed',false,'phase','queue','processed',v_proc);
  END IF;
  DELETE FROM public.outbox_events WHERE workspace_id=j.workspace_id AND id=ANY(v_ids);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.scheduler_due s WHERE s.workspace_id=j.workspace_id AND s.ctid IN (SELECT s2.ctid FROM public.scheduler_due s2 WHERE s2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.realtime_heads h WHERE h.workspace_id=j.workspace_id AND h.ctid IN (SELECT h2.ctid FROM public.realtime_heads h2 WHERE h2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.typing_snapshots t WHERE t.workspace_id=j.workspace_id AND t.ctid IN (SELECT t2.ctid FROM public.typing_snapshots t2 WHERE t2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.message_dedup m WHERE m.workspace_id=j.workspace_id AND m.ctid IN (SELECT m2.ctid FROM public.message_dedup m2 WHERE m2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.read_positions r WHERE r.workspace_id=j.workspace_id AND r.ctid IN (SELECT r2.ctid FROM public.read_positions r2 WHERE r2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.csat_ratings c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.csat_ratings c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_confirmed_resolutions c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.ai_confirmed_resolutions c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.conversation_events e WHERE e.workspace_id=j.workspace_id AND e.ctid IN (SELECT e2.ctid FROM public.conversation_events e2 WHERE e2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.ai_execution_turns t WHERE t.workspace_id=j.workspace_id;
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.notification_workspace_turns t WHERE t.workspace_id=j.workspace_id;
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.privacy_workspace_turns t WHERE t.workspace_id=j.workspace_id;
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.command_idempotency c WHERE c.workspace_id=j.workspace_id AND c.ctid IN (SELECT c2.ctid FROM public.command_idempotency c2 WHERE c2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.audit_events e WHERE e.workspace_id=j.workspace_id AND e.ctid IN (SELECT e2.ctid FROM public.audit_events e2 WHERE e2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.sites s WHERE s.workspace_id=j.workspace_id AND s.ctid IN (SELECT s2.ctid FROM public.sites s2 WHERE s2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;
  DELETE FROM public.memberships m WHERE m.workspace_id=j.workspace_id AND m.ctid IN (SELECT m2.ctid FROM public.memberships m2 WHERE m2.workspace_id=j.workspace_id LIMIT 500);
  GET DIAGNOSTICS n = ROW_COUNT; IF n>0 THEN v_proc:=v_proc+n; UPDATE public.privacy_jobs SET processed=v_proc, phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id; RETURN json_build_object('completed',false,'phase','rows','processed',v_proc); END IF;

  IF EXISTS (SELECT 1 FROM public.conversations WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.visitors WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.attachments WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.sites WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.memberships WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.audit_events WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.ai_runs WHERE workspace_id=j.workspace_id)
     OR EXISTS (SELECT 1 FROM public.messages WHERE workspace_id=j.workspace_id) THEN
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;
  UPDATE public.workspaces SET lifecycle='deleted', name='', slug=NULL, pending_retention_days=NULL, retention_delete_after=NULL, retention_days=365, updated_at=pg_catalog.clock_timestamp()
  WHERE id=j.workspace_id;
  DELETE FROM public.attachment_writers w WHERE w.workspace_id=j.workspace_id AND w.state='settled' AND w.ctid IN (
    SELECT w2.ctid FROM public.attachment_writers w2 WHERE w2.workspace_id=j.workspace_id AND w2.state='settled'
      AND NOT EXISTS (SELECT 1 FROM public.attachments a WHERE a.workspace_id=j.workspace_id AND a.id=w2.attachment_id) LIMIT 500);
  DELETE FROM public.privacy_object_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id AND d.done AND d.ctid IN (
    SELECT d2.ctid FROM public.privacy_object_deletions d2 WHERE d2.workspace_id=j.workspace_id AND d2.job_id=p_id AND d2.done LIMIT 500);
  IF EXISTS (SELECT 1 FROM public.privacy_object_deletions WHERE workspace_id=j.workspace_id AND job_id=p_id)
     OR EXISTS (SELECT 1 FROM public.attachment_writers WHERE workspace_id=j.workspace_id AND state IN ('writing','unknown'))
     OR EXISTS (SELECT 1 FROM public.privacy_queue_deletions WHERE workspace_id=j.workspace_id AND job_id=p_id) THEN
    DELETE FROM public.privacy_queue_deletions d WHERE d.workspace_id=j.workspace_id AND d.job_id=p_id AND d.done AND d.ctid IN (
      SELECT d2.ctid FROM public.privacy_queue_deletions d2 WHERE d2.workspace_id=j.workspace_id AND d2.job_id=p_id AND d2.done LIMIT 500);
    RETURN json_build_object('completed', false, 'phase', 'rows', 'processed', v_proc);
  END IF;
  PERFORM public.privacy_finish_job(p_id, p_fence);
  RETURN json_build_object('completed', true, 'phase', 'done', 'processed', v_proc);
END $$;

ALTER FUNCTION public.privacy_heartbeat(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_job_fail(uuid, integer, text) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_object_done(uuid, integer, text) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_finish_replay(uuid, uuid, text, text) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_finish_job(uuid, integer) OWNER TO osc_privacy;
ALTER FUNCTION public.due_retention_workspaces(integer, uuid[]) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_purge_step(uuid, integer) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.privacy_heartbeat(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_job_fail(uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_object_done(uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_finish_replay(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_finish_job(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.due_retention_workspaces(integer, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_purge_step(uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.privacy_heartbeat(uuid, integer) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_job_fail(uuid, integer, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_object_done(uuid, integer, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_purge_step(uuid, integer) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_finish_replay(uuid, uuid, text, text) TO osc_job;
GRANT EXECUTE ON FUNCTION public.due_retention_workspaces(integer, uuid[]) TO osc_job;
GRANT EXECUTE ON FUNCTION public.privacy_finish_job(uuid, integer) TO osc_privacy;


GRANT INSERT ON conversation_events TO osc_privacy;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['ai_activation_cases','ai_activation_suites','ai_budget_policies','ai_confirmed_resolutions','ai_credentials','ai_execution_slots','ai_execution_turns','ai_price_snapshots','ai_run_sources','ai_runs','api_tokens','attachment_jobs','attachment_objects','attachment_workspace_turns','attachment_writers','attachments','audit_events','budget_accounts','business_schedules','canned_replies','command_idempotency','contacts','conversation_events','conversation_tags','conversations','csat_ratings','event_consumptions','identity_nonces','invitations','knowledge_chunks','knowledge_import_jobs','knowledge_source_versions','knowledge_sources','memberships','message_dedup','messages','notification_deliveries','notification_jobs','notification_journal','notification_preferences','notification_workspace_turns','outbox_events','outbox_index','ownership_transfers','privacy_financial_accounts','privacy_object_deletions','push_subscriptions','read_positions','realtime_heads','scheduler_due','service_cycles','site_ai_settings','site_engagement','site_identity_keys','site_origins','sites','storage_accounts','storage_reservations','tags','telegram_codes','telegram_connections','typing_snapshots','visitor_email_links','visitor_sessions','visitors','webhook_deliveries','webhook_endpoints','webhook_events','webhook_journal','webhook_retry_keys'] LOOP EXECUTE format('CREATE POLICY privacy_fixed_workspace_purge ON %I TO osc_privacy USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id())',t); END LOOP; END $$;
CREATE POLICY privacy_ticket_purge ON auth_ws_tickets TO osc_privacy USING(workspace_ref=tenant_id()) WITH CHECK(workspace_ref=tenant_id());

CREATE FUNCTION public.privacy_detach_call_totals(p_ws uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r record;
  v_count integer:=0;
BEGIN
  IF current_user <> 'osc_privacy' THEN
    RAISE EXCEPTION 'PRIVACY_ROLE_REQUIRED';
  END IF;
  IF NOT privacy_context_current(p_ws) THEN
    RAISE EXCEPTION 'PRIVACY_CONTEXT_REQUIRED';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_ws::text, 710042));

  FOR r IN
    SELECT id, pending_calls
    FROM privacy_call_totals
    WHERE workspace_id = p_ws
    ORDER BY id
    LIMIT 500
    FOR UPDATE
  LOOP
    v_count:=v_count+1;
    IF r.pending_calls > 0 THEN
      UPDATE privacy_call_totals
      SET workspace_id = NULL, site_id = NULL
      WHERE id = r.id;
    ELSE
      PERFORM id
      FROM privacy_financial_records
      WHERE workspace_id = p_ws AND call_bucket_id = r.id
      ORDER BY id
      FOR UPDATE;

      UPDATE privacy_financial_records
      SET call_bucket_id = NULL
      WHERE workspace_id = p_ws AND call_bucket_id = r.id;

      DELETE FROM privacy_call_totals WHERE id = r.id;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.privacy_detach_call_totals(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_detach_call_totals(uuid) TO osc_privacy;

CREATE FUNCTION public.privacy_reconcile_financial_internal(
  p_financial uuid,
  p_membership uuid,
  p_user text,
  p_kind text,
  p_actual jsonb,
  p_proof text,
  p_operator boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_life text;
  v_role text;
  v_rec privacy_financial_records%ROWTYPE;
  v_cost bigint := 0;
  v_ext text;
  v_attempts numeric;
  v_in numeric;
  v_out numeric;
  v_reason numeric;
  v_max_attempts numeric;
  v_max_in numeric;
  v_max_out numeric;
  v_max_reason numeric;
  v_rin numeric;
  v_rout numeric;
  v_rreason numeric;
  v_part numeric;
  v_priced boolean;
  v_key text;
  v_account record;
BEGIN
  v_ws := public.tenant_id();

  SELECT lifecycle INTO v_life
  FROM workspaces
  WHERE id = v_ws
  FOR UPDATE;
  IF p_operator THEN
    IF v_life IS DISTINCT FROM 'deleted' THEN
      RAISE EXCEPTION 'NOT_FOUND';
    END IF;
  ELSE
    IF v_life IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'NOT_FOUND';
    END IF;

    SELECT role INTO v_role
    FROM memberships
    WHERE id = p_membership
      AND user_id = p_user
      AND workspace_id = v_ws
      AND state = 'active'
    FOR UPDATE;
    IF v_role IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'NOT_FOUND';
    END IF;
  END IF;

  IF COALESCE(p_kind,'') NOT IN ('settle', 'release', 'used') THEN
    RAISE EXCEPTION 'INVALID_USAGE_RESOLUTION';
  END IF;
  IF p_kind = 'release' AND COALESCE(p_proof,'') NOT IN ('NOT_STARTED', 'PROVIDER_CONFIRMED_ZERO') THEN
    RAISE EXCEPTION 'USAGE_ZERO_PROOF_REQUIRED';
  END IF;
  IF p_kind <> 'release' AND p_proof IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_USAGE_RESOLUTION';
  END IF;

  PERFORM id
  FROM budget_accounts
  WHERE workspace_id = v_ws
    AND id IN (
      SELECT account_id
      FROM privacy_financial_accounts
      WHERE financial_id = p_financial
        AND workspace_id = v_ws
        AND account_id IS NOT NULL
    )
  ORDER BY id
  FOR UPDATE;

  SELECT * INTO v_rec
  FROM privacy_financial_records
  WHERE id = p_financial AND workspace_id = v_ws
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;
  IF p_operator AND v_rec.call_bucket_id IS NOT NULL THEN
    PERFORM 1
    FROM privacy_call_totals
    WHERE id = v_rec.call_bucket_id
      AND workspace_id IS NULL
      AND site_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND';
    END IF;
  END IF;
  IF v_rec.funding NOT IN ('selfhosted', 'byok') THEN
    RAISE EXCEPTION 'PLATFORM_FINANCE_REQUIRED';
  END IF;

  -- Admission and money state are independent; terminal money is never posted twice.
  IF v_rec.state IN ('settled','released') AND (
      (p_kind='used' AND v_rec.state='settled') OR
      (p_kind='release' AND v_rec.state='released' AND p_proof='PROVIDER_CONFIRMED_ZERO')) THEN
    IF NOT v_rec.call_pending AND v_rec.resolution_kind=p_kind AND v_rec.resolution_proof IS NOT DISTINCT FROM p_proof THEN RETURN; END IF;
    IF v_rec.call_pending THEN
      UPDATE privacy_call_totals SET pending_calls=pending_calls-1,
        used_calls=used_calls-CASE WHEN p_kind='release' THEN 1 ELSE 0 END
      WHERE id=v_rec.call_bucket_id AND pending_calls>=1;
      IF NOT FOUND THEN RAISE EXCEPTION 'USAGE_RESERVATION_CONFLICT'; END IF;
      UPDATE privacy_financial_records SET call_pending=false,resolution_kind=p_kind,resolution_proof=p_proof WHERE id=v_rec.id AND workspace_id=v_ws;
      IF NOT p_operator THEN INSERT INTO audit_events(workspace_id,actor_ref,action,resource_id,safe_metadata)
        VALUES(v_ws,jsonb_build_object('user_id',p_user,'membership_id',p_membership),'ai.usage.anonymous_resolved',v_rec.id,jsonb_build_object('kind',p_kind,'proof',p_proof)); END IF;
      RETURN;
    END IF;
  END IF;

  v_priced := v_rec.price IS NOT NULL
    AND v_rec.price ? 'max_input_tokens'
    AND v_rec.price ? 'max_output_tokens'
    AND v_rec.price ? 'max_reasoning_tokens'
    AND v_rec.price ? 'max_attempts'
    AND v_rec.price ? 'input_micros_per_million'
    AND v_rec.price ? 'output_micros_per_million'
    AND v_rec.price ? 'reasoning_micros_per_million';

  IF p_kind = 'settle' THEN
    IF NOT v_priced THEN
      RAISE EXCEPTION 'PRIVACY_PRICE_UNAVAILABLE';
    END IF;
    IF p_actual IS NULL OR jsonb_typeof(p_actual) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'INVALID_USAGE';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_actual)
    LOOP
      IF v_key NOT IN ('input_tokens', 'output_tokens', 'reasoning_tokens', 'attempts', 'external_usage_id') THEN
        RAISE EXCEPTION 'INVALID_USAGE';
      END IF;
    END LOOP;
    IF NOT (p_actual ? 'input_tokens' AND p_actual ? 'output_tokens' AND p_actual ? 'reasoning_tokens' AND p_actual ? 'attempts') THEN
      RAISE EXCEPTION 'INVALID_USAGE';
    END IF;

    IF jsonb_typeof(p_actual->'input_tokens') IS DISTINCT FROM 'number' OR jsonb_typeof(p_actual->'output_tokens') IS DISTINCT FROM 'number' OR jsonb_typeof(p_actual->'reasoning_tokens') IS DISTINCT FROM 'number' OR jsonb_typeof(p_actual->'attempts') IS DISTINCT FROM 'number' THEN RAISE EXCEPTION 'INVALID_USAGE'; END IF;
    v_max_in := (v_rec.price ->> 'max_input_tokens')::numeric;
    v_max_out := (v_rec.price ->> 'max_output_tokens')::numeric;
    v_max_reason := (v_rec.price ->> 'max_reasoning_tokens')::numeric;
    v_max_attempts := (v_rec.price ->> 'max_attempts')::numeric;
    v_rin := (v_rec.price ->> 'input_micros_per_million')::numeric;
    v_rout := (v_rec.price ->> 'output_micros_per_million')::numeric;
    v_rreason := (v_rec.price ->> 'reasoning_micros_per_million')::numeric;
    v_in := (p_actual ->> 'input_tokens')::numeric;
    v_out := (p_actual ->> 'output_tokens')::numeric;
    v_reason := (p_actual ->> 'reasoning_tokens')::numeric;
    v_attempts := (p_actual ->> 'attempts')::numeric;

    IF v_max_attempts <> trunc(v_max_attempts) OR v_max_attempts < 1 OR v_max_attempts > 1000
      OR v_max_in <> trunc(v_max_in) OR v_max_in < 0 OR v_max_in > 1000000000
      OR v_max_out <> trunc(v_max_out) OR v_max_out < 0 OR v_max_out > 1000000000
      OR v_max_reason <> trunc(v_max_reason) OR v_max_reason < 0 OR v_max_reason > 1000000000
      OR v_rin <> trunc(v_rin) OR v_rin < 0 OR v_rin > 9223372036854775807
      OR v_rout <> trunc(v_rout) OR v_rout < 0 OR v_rout > 9223372036854775807
      OR v_rreason <> trunc(v_rreason) OR v_rreason < 0 OR v_rreason > 9223372036854775807
      OR v_attempts <> trunc(v_attempts) OR v_attempts < 1 OR v_attempts > v_max_attempts
      OR v_in <> trunc(v_in) OR v_in < 0 OR v_in > v_max_in * v_attempts
      OR v_out <> trunc(v_out) OR v_out < 0 OR v_out > v_max_out * v_attempts
      OR v_reason <> trunc(v_reason) OR v_reason < 0 OR v_reason > v_max_reason * v_attempts
    THEN
      RAISE EXCEPTION 'INVALID_USAGE';
    END IF;

    v_ext := v_rec.external_usage_id;
    IF p_actual ? 'external_usage_id' THEN
      IF v_ext IS NOT NULL AND v_ext IS DISTINCT FROM p_actual->>'external_usage_id' THEN RAISE EXCEPTION 'USAGE_RESERVATION_CONFLICT'; END IF;
      v_ext := p_actual ->> 'external_usage_id';
      IF jsonb_typeof(p_actual->'external_usage_id') IS DISTINCT FROM 'string' OR v_ext !~ '^[A-Za-z0-9._:/-][A-Za-z0-9._:/-]{0,255}$' THEN
        RAISE EXCEPTION 'INVALID_USAGE';
      END IF;
    END IF;

    v_part := ceil(v_in * v_rin / 1000000)
      + ceil(v_out * v_rout / 1000000)
      + ceil(v_reason * v_rreason / 1000000);
    IF v_part <> trunc(v_part) OR v_part < 0 OR v_part > 9223372036854775807 THEN
      RAISE EXCEPTION 'USAGE_OVERFLOW';
    END IF;
    v_cost := v_part::bigint;
    IF v_cost > v_rec.amount_micros THEN
      RAISE EXCEPTION 'USAGE_BOUND_EXCEEDED';
    END IF;
  ELSIF p_kind = 'used' THEN
    IF v_priced OR v_rec.amount_micros <> 0 OR COALESCE(v_rec.price, '{}'::jsonb) ? 'max_input_tokens'
      OR COALESCE(v_rec.price, '{}'::jsonb) ? 'input_micros_per_million'
      OR COALESCE(v_rec.price, '{}'::jsonb) ? 'output_micros_per_million'
      OR COALESCE(v_rec.price, '{}'::jsonb) ? 'reasoning_micros_per_million'
    THEN
      RAISE EXCEPTION 'INVALID_USAGE_RESOLUTION';
    END IF;
  END IF;

  IF v_rec.state IN ('settled', 'released') THEN
    IF v_rec.resolution_kind IS NOT DISTINCT FROM p_kind
      AND v_rec.resolution_proof IS NOT DISTINCT FROM p_proof
      AND (
        (p_kind = 'settle' AND v_rec.state = 'settled' AND v_rec.settled_micros = v_cost
          AND v_rec.external_usage_id IS NOT DISTINCT FROM v_ext)
        OR (p_kind = 'release' AND v_rec.state = 'released' AND v_rec.settled_micros = 0)
        OR (p_kind = 'used' AND v_rec.state = 'settled' AND v_rec.settled_micros = 0)
      )
    THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'USAGE_RESERVATION_CONFLICT';
  END IF;

  IF v_rec.state NOT IN ('reserved', 'unknown') THEN
    RAISE EXCEPTION 'USAGE_RESERVATION_CONFLICT';
  END IF;
  IF p_kind = 'release' AND v_rec.state = 'unknown' AND p_proof = 'NOT_STARTED' THEN
    RAISE EXCEPTION 'USAGE_RESERVATION_CONFLICT';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM budget_accounts b
    JOIN privacy_financial_accounts a
      ON a.account_id = b.id AND a.workspace_id = b.workspace_id
    WHERE a.financial_id = v_rec.id
      AND a.workspace_id = v_ws
      AND b.funding = 'platform'
  ) THEN
    RAISE EXCEPTION 'PLATFORM_FINANCE_REQUIRED';
  END IF;

  FOR v_account IN
    SELECT account_id, amount_micros
    FROM privacy_financial_accounts
    WHERE financial_id = v_rec.id AND workspace_id = v_ws
    ORDER BY account_id
    FOR UPDATE
  LOOP
    IF v_account.account_id IS NOT NULL THEN
      UPDATE budget_accounts
      SET reserved_micros = reserved_micros - v_account.amount_micros,
          spent_micros = spent_micros + CASE WHEN p_kind = 'settle' THEN v_cost ELSE 0 END
      WHERE id = v_account.account_id
        AND workspace_id = v_ws
        AND funding <> 'platform';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'PLATFORM_FINANCE_REQUIRED';
      END IF;
    END IF;
  END LOOP;

  IF v_rec.call_pending AND v_rec.call_bucket_id IS NOT NULL THEN
    UPDATE privacy_call_totals
    SET pending_calls = pending_calls - 1,
        used_calls = CASE WHEN p_kind = 'release' THEN used_calls - 1 ELSE used_calls END
    WHERE id = v_rec.call_bucket_id
      AND pending_calls >= 1
      AND (p_kind <> 'release' OR used_calls >= 1);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'USAGE_RESERVATION_CONFLICT';
    END IF;
  END IF;

  UPDATE privacy_financial_records
  SET state = CASE WHEN p_kind = 'release' THEN 'released' ELSE 'settled' END,
      settled_micros = CASE WHEN p_kind = 'settle' THEN v_cost ELSE 0 END,
      external_usage_id = CASE WHEN p_kind = 'settle' THEN v_ext ELSE external_usage_id END,
      resolution_kind = p_kind,
      call_pending = false,
      resolution_proof = p_proof
  WHERE id = v_rec.id AND workspace_id = v_ws;

  IF NOT p_operator THEN
    INSERT INTO audit_events (workspace_id, actor_ref, action, resource_id, safe_metadata)
    VALUES (
      v_ws,
      jsonb_build_object('user_id', p_user, 'membership_id', p_membership),
      'ai.usage.anonymous_resolved',
      v_rec.id,
      jsonb_build_object('kind', p_kind, 'proof', p_proof)
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.privacy_reconcile_financial(
  p_financial uuid,
  p_membership uuid,
  p_user text,
  p_kind text,
  p_actual jsonb,
  p_proof text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.privacy_reconcile_financial_internal(
    p_financial, p_membership, p_user, p_kind, p_actual, p_proof, false
  );
END;
$$;

CREATE FUNCTION public.privacy_reconcile_detached(
  p_workspace uuid,
  p_financial uuid,
  p_kind text,
  p_actual jsonb,
  p_proof text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_life text;
  v_bucket uuid;
BEGIN
  IF p_workspace IS NULL OR p_financial IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;

  PERFORM set_config('app.workspace_id', p_workspace::text, true);

  SELECT lifecycle INTO v_life
  FROM workspaces
  WHERE id = p_workspace;
  IF v_life IS DISTINCT FROM 'deleted' THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;

  SELECT call_bucket_id INTO v_bucket
  FROM privacy_financial_records
  WHERE id = p_financial
    AND workspace_id = p_workspace;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;

  IF v_bucket IS NOT NULL THEN
    PERFORM 1
    FROM privacy_call_totals
    WHERE id = v_bucket
      AND workspace_id IS NULL
      AND site_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND';
    END IF;
  END IF;

  PERFORM public.privacy_reconcile_financial_internal(
    p_financial, NULL, NULL, p_kind, p_actual, p_proof, true
  );
END;
$$;

ALTER FUNCTION public.privacy_reconcile_financial_internal(uuid, uuid, text, text, jsonb, text, boolean) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_reconcile_financial(uuid, uuid, text, text, jsonb, text) OWNER TO osc_privacy;
ALTER FUNCTION public.privacy_reconcile_detached(uuid, uuid, text, jsonb, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.privacy_reconcile_financial_internal(uuid, uuid, text, text, jsonb, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.privacy_reconcile_financial_internal(uuid, uuid, text, text, jsonb, text, boolean) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.privacy_reconcile_financial_internal(uuid, uuid, text, text, jsonb, text, boolean) FROM osc_job;

REVOKE ALL ON FUNCTION public.privacy_reconcile_financial(uuid, uuid, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_reconcile_financial(uuid, uuid, text, text, jsonb, text) TO osc_tenant;

REVOKE ALL ON FUNCTION public.privacy_reconcile_detached(uuid, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_reconcile_detached(uuid, uuid, text, jsonb, text) TO osc_job;

GRANT UPDATE ON privacy_financial_records TO osc_privacy;
GRANT INSERT ON audit_events TO osc_privacy;

-- Row-lock privilege; immutable finance triggers still forbid arbitrary mutations.
GRANT UPDATE ON ai_usage_reservations,ai_call_ledger,usage_ledger,ai_usage_reservation_accounts,ai_usage_intents,budget_accounts TO osc_privacy;

-- Startup learns only whether durable deletion history makes journal replay mandatory.
CREATE FUNCTION public.privacy_requires_replay() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT EXISTS(SELECT 1 FROM public.privacy_jobs) OR EXISTS(SELECT 1 FROM public.privacy_replay_receipts) $$;
ALTER FUNCTION public.privacy_requires_replay() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.privacy_requires_replay() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_requires_replay() TO osc_job;

CREATE FUNCTION public.privacy_event_visible(p_workspace uuid,p_conversation uuid,p_created timestamptz,p_seq bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
 SELECT privacy_message_visible(p_workspace,p_conversation,p_created,p_seq)
 AND NOT EXISTS(SELECT 1 FROM messages m JOIN privacy_jobs j ON j.workspace_id=m.workspace_id AND j.subject_kind='range' AND j.subject_id=m.conversation_id
 WHERE m.workspace_id=p_workspace AND m.conversation_id=p_conversation AND m.seq=p_seq AND m.created_at<j.cutoff AND m.seq<=j.through_seq)
 AND NOT EXISTS(
   SELECT 1
   FROM conversation_events e
   JOIN messages m
     ON m.workspace_id = e.workspace_id
    AND m.conversation_id = e.conversation_id
    AND (
      m.id::text = e.payload #>> '{message,id}'
      OR m.id::text = e.payload ->> 'message_id'
    )
   JOIN privacy_jobs j
     ON j.workspace_id = m.workspace_id
    AND j.subject_kind = 'range'
    AND j.subject_id = m.conversation_id
   WHERE e.workspace_id = p_workspace
     AND e.conversation_id = p_conversation
     AND e.created_at = p_created
     AND e.seq = p_seq
     AND m.created_at < j.cutoff
     AND m.seq <= j.through_seq
 )
$$;
ALTER FUNCTION public.privacy_event_visible(uuid,uuid,timestamptz,bigint) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.privacy_event_visible(uuid,uuid,timestamptz,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.privacy_event_visible(uuid,uuid,timestamptz,bigint) TO osc_tenant;
DROP POLICY privacy_event_barrier ON conversation_events;
CREATE POLICY privacy_event_barrier ON conversation_events AS RESTRICTIVE FOR SELECT TO osc_tenant
 USING(privacy_event_visible(workspace_id,conversation_id,created_at,seq));
GRANT UPDATE ON notification_deliveries,webhook_deliveries TO osc_privacy;
