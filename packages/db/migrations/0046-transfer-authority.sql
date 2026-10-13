-- Project transfer gate. Source runtime authority and durable replay are added below.
CREATE TABLE public.portability_transfer_gates (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  target_workspace_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'preparing',
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT portability_transfer_gates_state_check
    CHECK (state IN ('preparing', 'ready', 'finalized', 'canceled', 'erased')),
  CONSTRAINT portability_transfer_gates_target_check
    CHECK (target_workspace_id <> workspace_id)
);

CREATE UNIQUE INDEX portability_transfer_gates_active_workspace_uidx
  ON public.portability_transfer_gates (workspace_id)
  WHERE state NOT IN ('canceled', 'erased');

ALTER TABLE public.portability_transfer_gates OWNER TO osc_privacy;
ALTER TABLE public.portability_transfer_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_transfer_gates FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.portability_transfer_gates FROM PUBLIC;
REVOKE ALL ON TABLE public.portability_transfer_gates FROM osc_tenant;
REVOKE ALL ON TABLE public.portability_transfer_gates FROM osc_job;
REVOKE ALL ON TABLE public.portability_transfer_gates FROM osc_auth;
REVOKE ALL ON TABLE public.portability_transfer_gates FROM osc_realtime;

CREATE POLICY portability_transfer_gates_privacy
  ON public.portability_transfer_gates
  FOR ALL
  TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE FUNCTION public.transfer_begin(
  p_gate uuid,
  p_target uuid,
  p_member uuid,
  p_user text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_gate_workspace uuid;
  v_gate_target uuid;
  v_gate_state text;
BEGIN
  IF session_user <> 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer_begin denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL
     OR p_gate IS NULL
     OR p_target IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_target = v_workspace THEN
    RAISE EXCEPTION 'transfer_begin arguments are invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND OR v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.memberships AS m
  WHERE m.id = p_member
    AND m.workspace_id = v_workspace
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role = 'owner'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer owner membership required'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.workspace_id, g.target_workspace_id, g.state
  INTO v_gate_workspace, v_gate_target, v_gate_state
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate;

  IF FOUND AND v_gate_workspace IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF FOUND THEN
    SELECT g.workspace_id, g.target_workspace_id, g.state
    INTO v_gate_workspace, v_gate_target, v_gate_state
    FROM public.portability_transfer_gates AS g
    WHERE g.id = p_gate
      AND g.workspace_id = v_workspace
    FOR UPDATE;

    IF v_gate_target IS DISTINCT FROM p_target THEN
      RAISE EXCEPTION 'transfer gate target mismatch'
        USING ERRCODE = '22023';
    END IF;

    IF v_gate_state IN ('preparing', 'ready') THEN
      RETURN jsonb_build_object(
        'gate_id', to_jsonb(p_gate),
        'workspace_id', to_jsonb(v_workspace),
        'target_workspace_id', to_jsonb(v_gate_target),
        'state', to_jsonb(v_gate_state)
      );
    END IF;

    RAISE EXCEPTION 'transfer gate cannot be reopened'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.portability_transfer_gates AS g
  WHERE g.workspace_id = v_workspace
    AND g.state NOT IN ('canceled', 'erased')
  FOR UPDATE;

  IF FOUND THEN
    RAISE EXCEPTION 'workspace transfer gate already exists'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.portability_transfer_gates (
    id, workspace_id, target_workspace_id, state
  ) VALUES (
    p_gate, v_workspace, p_target, 'preparing'
  );

  RETURN jsonb_build_object(
    'gate_id', to_jsonb(p_gate),
    'workspace_id', to_jsonb(v_workspace),
    'target_workspace_id', to_jsonb(p_target),
    'state', to_jsonb('preparing'::text)
  );
END;
$$;

ALTER FUNCTION public.transfer_begin(uuid, uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_begin(uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_begin(uuid, uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_begin(uuid, uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_begin(uuid, uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_begin(uuid, uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_begin(uuid, uuid, uuid, text) TO osc_tenant;

CREATE FUNCTION public.transfer_status(p_gate uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_target uuid;
  v_state text;
BEGIN
  IF session_user <> 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer_status denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.target_workspace_id, g.state
  INTO v_target, v_state
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = public.tenant_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  RETURN jsonb_build_object(
    'gate_id', to_jsonb(p_gate),
    'workspace_id', to_jsonb(v_workspace),
    'target_workspace_id', to_jsonb(v_target),
    'state', to_jsonb(v_state)
  );
END;
$$;

ALTER FUNCTION public.transfer_status(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_status(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_status(uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_status(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_status(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_status(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_status(uuid) TO osc_tenant;

CREATE FUNCTION public.transfer_assert_unfenced(p_old uuid, p_new uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM w.id
  FROM public.workspaces AS w
  WHERE w.id IN (
    SELECT DISTINCT candidate
    FROM (VALUES (p_old), (p_new)) AS ids(candidate)
    WHERE candidate IS NOT NULL
  )
  ORDER BY w.id
  FOR SHARE;

  IF EXISTS (
    SELECT 1
    FROM public.portability_transfer_gates AS g
    WHERE g.state NOT IN ('canceled', 'erased')
      AND g.workspace_id IN (
        SELECT DISTINCT candidate
        FROM (VALUES (p_old), (p_new)) AS ids(candidate)
        WHERE candidate IS NOT NULL
      )
  ) THEN
    RAISE EXCEPTION 'TRANSFER_FENCED'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

ALTER FUNCTION public.transfer_assert_unfenced(uuid, uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_assert_unfenced(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transfer_assert_unfenced(uuid, uuid)
  TO osc_tenant, osc_job, osc_auth, osc_privacy;

CREATE FUNCTION public.transfer_business_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old uuid;
  v_new uuid;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'public.sites'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.messages'::regclass THEN
    RAISE EXCEPTION 'transfer guard rejected relation'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_old := NULL;
    v_new := NEW.workspace_id;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old := OLD.workspace_id;
    v_new := NEW.workspace_id;
  ELSIF TG_OP = 'DELETE' THEN
    v_old := OLD.workspace_id;
    v_new := NULL;
    IF current_user = 'osc_privacy'
       AND public.privacy_context_current(OLD.workspace_id) IS TRUE THEN
      RETURN OLD;
    END IF;
  ELSE
    RAISE EXCEPTION 'transfer guard rejected operation'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.transfer_assert_unfenced(v_old, v_new);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.transfer_business_write_guard() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM PUBLIC;

CREATE TRIGGER transfer_sites_write_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.sites
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_business_write_guard();

CREATE TRIGGER transfer_messages_write_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_business_write_guard();

REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_realtime;

-- Catalog fence: business rows, writer admission, attachment claim, and drain counts.

CREATE OR REPLACE FUNCTION public.transfer_business_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old uuid;
  v_new uuid;
  v_privacy boolean := false;
  v_allow boolean := false;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'public.workspaces'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.memberships'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.sites'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_origins'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitors'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitor_sessions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitor_email_links'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.contacts'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversations'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.messages'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.message_dedup'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.command_idempotency'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversation_events'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.read_positions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.attachments'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.attachment_objects'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.portable_actors'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.invitations'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.tags'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversation_tags'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.canned_replies'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_sources'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_source_versions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_chunks'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.business_schedules'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.service_cycles'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.csat_ratings'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_confirmed_resolutions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_engagement'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_ai_settings'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_identity_keys'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.identity_nonces'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.notification_preferences'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.push_subscriptions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_budget_policies'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_credentials'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.api_tokens'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.webhook_endpoints'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.telegram_codes'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.telegram_connections'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ownership_transfers'::regclass THEN
    RAISE EXCEPTION 'transfer guard rejected relation'
      USING ERRCODE = '42501';
  END IF;

  IF TG_RELID = 'public.workspaces'::regclass THEN
    IF TG_OP = 'INSERT' THEN
      v_new := NEW.id;
    ELSIF TG_OP = 'UPDATE' THEN
      v_old := OLD.id;
      v_new := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
      v_old := OLD.id;
    ELSE
      RAISE EXCEPTION 'transfer guard rejected operation'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF TG_OP = 'INSERT' THEN
      v_new := NEW.workspace_id;
    ELSIF TG_OP = 'UPDATE' THEN
      v_old := OLD.workspace_id;
      v_new := NEW.workspace_id;
    ELSIF TG_OP = 'DELETE' THEN
      v_old := OLD.workspace_id;
    ELSE
      RAISE EXCEPTION 'transfer guard rejected operation'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF current_user = 'osc_privacy' AND v_old IS NOT NULL THEN
    v_privacy := public.privacy_context_current(v_old) IS TRUE;
  END IF;

  IF TG_OP = 'DELETE' AND v_privacy THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE'
     AND v_privacy
     AND v_old IS NOT DISTINCT FROM v_new THEN
    IF TG_RELID = 'public.workspaces'::regclass THEN
      v_allow := OLD.lifecycle = 'active'
        AND NEW.lifecycle = 'deleting'
        AND (to_jsonb(OLD) - 'lifecycle') = (to_jsonb(NEW) - 'lifecycle');
    ELSIF TG_RELID = 'public.visitors'::regclass THEN
      v_allow := (
          (
            OLD.deleted_at IS NULL
            AND NEW.deleted_at IS NOT NULL
            AND NEW.identity_version = OLD.identity_version + 1
          )
          OR (
            OLD.deleted_at IS NOT NULL
            AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at
            AND NEW.identity_version IS NOT DISTINCT FROM OLD.identity_version
          )
        )
        AND (to_jsonb(OLD) - ARRAY['deleted_at', 'identity_version']::text[])
          = (to_jsonb(NEW) - ARRAY['deleted_at', 'identity_version']::text[]);
    ELSIF TG_RELID = 'public.visitor_sessions'::regclass
       OR TG_RELID = 'public.visitor_email_links'::regclass THEN
      v_allow := OLD.revoked_at IS NULL
        AND NEW.revoked_at IS NOT NULL
        AND (to_jsonb(OLD) - 'revoked_at') = (to_jsonb(NEW) - 'revoked_at');
    ELSIF TG_RELID = 'public.conversations'::regclass THEN
      IF NEW.handling_version = OLD.handling_version + 1
         AND NEW.visibility_epoch = OLD.visibility_epoch + 1
         AND (to_jsonb(OLD) - ARRAY['handling_version', 'visibility_epoch']::text[])
           = (to_jsonb(NEW) - ARRAY['handling_version', 'visibility_epoch']::text[]) THEN
        v_allow := true;
      ELSIF NEW.visibility_epoch = OLD.visibility_epoch + 1
         AND (
           NEW.handling_version = OLD.handling_version
           OR NEW.handling_version = OLD.handling_version + 1
         )
         AND NEW.retention_floor >= OLD.retention_floor
         AND NEW.public_retention_floor >= OLD.public_retention_floor
         AND (
           NEW.retention_floor > OLD.retention_floor
           OR NEW.public_retention_floor > OLD.public_retention_floor
         )
         AND (to_jsonb(OLD) - ARRAY[
           'handling_version',
           'visibility_epoch',
           'retention_floor',
           'public_retention_floor'
         ]::text[])
           = (to_jsonb(NEW) - ARRAY[
           'handling_version',
           'visibility_epoch',
           'retention_floor',
           'public_retention_floor'
         ]::text[]) THEN
        v_allow := true;
      END IF;
    END IF;
  END IF;

  IF v_allow THEN
    RETURN NEW;
  END IF;

  PERFORM public.transfer_assert_unfenced(v_old, v_new);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;


DO $$
DECLARE
  rel text;
  relations text[] := ARRAY[
    'workspaces',
    'memberships',
    'sites',
    'site_origins',
    'visitors',
    'visitor_sessions',
    'visitor_email_links',
    'contacts',
    'conversations',
    'messages',
    'message_dedup',
    'command_idempotency',
    'conversation_events',
    'read_positions',
    'attachments',
    'attachment_objects',
    'portable_actors',
    'invitations',
    'tags',
    'conversation_tags',
    'canned_replies',
    'knowledge_sources',
    'knowledge_source_versions',
    'knowledge_chunks',
    'business_schedules',
    'service_cycles',
    'csat_ratings',
    'ai_confirmed_resolutions',
    'site_engagement',
    'site_ai_settings',
    'site_identity_keys',
    'identity_nonces',
    'notification_preferences',
    'push_subscriptions',
    'ai_budget_policies',
    'ai_credentials',
    'api_tokens',
    'webhook_endpoints',
    'telegram_codes',
    'telegram_connections',
    'ownership_transfers'
  ];
BEGIN
  FOREACH rel IN ARRAY relations LOOP
    IF rel IN ('sites', 'messages') THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.transfer_business_write_guard()',
      'transfer_' || rel || '_write_guard',
      rel
    );
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_business_write_guard() FROM osc_realtime;

CREATE FUNCTION public.transfer_writer_admission_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old uuid;
  v_new uuid;
  v_admit boolean := false;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'public.attachment_writers'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_execution_slots'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_runs'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_import_jobs'::regclass THEN
    RAISE EXCEPTION 'transfer writer guard rejected relation'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_new := NEW.workspace_id;
    v_admit := true;
  ELSIF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old := OLD.workspace_id;
    v_new := NEW.workspace_id;
    IF v_old IS DISTINCT FROM v_new THEN
      PERFORM public.transfer_assert_unfenced(v_old, v_new);
      RETURN NEW;
    END IF;
    IF TG_RELID = 'public.attachment_writers'::regclass THEN
      v_admit := OLD.state IS DISTINCT FROM 'writing' AND NEW.state = 'writing';
    ELSIF TG_RELID = 'public.ai_execution_slots'::regclass THEN
      v_admit := true;
    ELSIF TG_RELID = 'public.ai_runs'::regclass THEN
      v_admit := (
          OLD.state = 'queued' AND NEW.state IN ('reserving', 'running')
        )
        OR (OLD.lease_token IS NULL AND NEW.lease_token IS NOT NULL)
        OR (OLD.effect_lease IS NULL AND NEW.effect_lease IS NOT NULL)
        OR (
          OLD.state IN ('failed', 'succeeded', 'suppressed', 'unknown')
          AND NEW.state = 'queued'
        );
    ELSIF TG_RELID = 'public.knowledge_import_jobs'::regclass THEN
      v_admit := (
          OLD.state IS DISTINCT FROM 'running' AND NEW.state = 'running'
        )
        OR (
          OLD.state = 'running'
          AND NEW.state = 'running'
          AND OLD.lease_token IS DISTINCT FROM NEW.lease_token
        );
    END IF;
  ELSE
    RAISE EXCEPTION 'transfer writer guard rejected operation'
      USING ERRCODE = '42501';
  END IF;

  IF v_admit THEN
    PERFORM public.transfer_assert_unfenced(v_old, v_new);
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.transfer_writer_admission_guard() OWNER TO osc_privacy;

CREATE TRIGGER transfer_attachment_writers_admission_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.attachment_writers
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_writer_admission_guard();

CREATE TRIGGER transfer_ai_execution_slots_admission_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.ai_execution_slots
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_writer_admission_guard();

CREATE TRIGGER transfer_ai_runs_admission_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.ai_runs
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_writer_admission_guard();

CREATE TRIGGER transfer_knowledge_import_jobs_admission_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.knowledge_import_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_writer_admission_guard();

REVOKE ALL ON FUNCTION public.transfer_writer_admission_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_writer_admission_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_writer_admission_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_writer_admission_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_writer_admission_guard() FROM osc_realtime;

CREATE OR REPLACE FUNCTION public.claim_attachment_job(p_kind text)
RETURNS TABLE(workspace_id uuid, attachment_id uuid, fence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  chosen public.attachment_jobs%ROWTYPE;
  v_workspace uuid;
BEGIN
  IF p_kind NOT IN ('process', 'gc') THEN
    RETURN;
  END IF;

  SELECT w.id
  INTO v_workspace
  FROM public.workspaces AS w
  LEFT JOIN public.attachment_workspace_turns AS turn
    ON turn.workspace_id = w.id
  WHERE EXISTS (
      SELECT 1
      FROM public.attachment_jobs AS j
      WHERE j.workspace_id = w.id
        AND j.kind = p_kind
        AND j.due_at <= pg_catalog.clock_timestamp()
        AND (j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp())
        AND NOT EXISTS (
          SELECT 1
          FROM public.attachment_jobs AS active
          WHERE active.workspace_id = j.workspace_id
            AND active.lease_until > pg_catalog.clock_timestamp()
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.portability_transfer_gates AS g
      WHERE g.workspace_id = w.id
        AND g.state NOT IN ('canceled', 'erased')
    )
  ORDER BY turn.last_claimed_at NULLS FIRST,
    (
      SELECT min(j.due_at)
      FROM public.attachment_jobs AS j
      WHERE j.workspace_id = w.id
        AND j.kind = p_kind
        AND j.due_at <= pg_catalog.clock_timestamp()
        AND (j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp())
    ),
    w.id
  FOR UPDATE OF w SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(710011);

  IF (
    SELECT count(*)
    FROM public.attachment_jobs AS j
    WHERE j.lease_until > pg_catalog.clock_timestamp()
  ) >= 2 THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.attachment_jobs AS active
    WHERE active.workspace_id = v_workspace
      AND active.lease_until > pg_catalog.clock_timestamp()
  ) OR EXISTS (
    SELECT 1
    FROM public.portability_transfer_gates AS g
    WHERE g.workspace_id = v_workspace
      AND g.state NOT IN ('canceled', 'erased')
  ) THEN
    RETURN;
  END IF;

  SELECT j.*
  INTO chosen
  FROM public.attachment_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.kind = p_kind
    AND j.due_at <= pg_catalog.clock_timestamp()
    AND (j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp())
  ORDER BY j.due_at, j.attachment_id
  FOR UPDATE OF j SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO public.attachment_workspace_turns (workspace_id, last_claimed_at)
  VALUES (chosen.workspace_id, pg_catalog.clock_timestamp())
  ON CONFLICT ON CONSTRAINT attachment_workspace_turns_pkey
  DO UPDATE SET last_claimed_at = EXCLUDED.last_claimed_at;

  UPDATE public.attachment_jobs AS j
  SET lease_until = pg_catalog.clock_timestamp() + interval '15 seconds',
      fence = j.fence + 1,
      last_claimed_at = pg_catalog.clock_timestamp()
  WHERE j.attachment_id = chosen.attachment_id
  RETURNING j.workspace_id, j.attachment_id, j.fence
  INTO workspace_id, attachment_id, fence;

  RETURN NEXT;
END;
$$;

GRANT SELECT ON TABLE public.attachment_writers TO osc_privacy;
GRANT SELECT ON TABLE public.portability_writers TO osc_privacy;
GRANT SELECT ON TABLE public.attachment_jobs TO osc_privacy;
GRANT SELECT ON TABLE public.ai_execution_slots TO osc_privacy;
GRANT SELECT ON TABLE public.knowledge_import_jobs TO osc_privacy;

CREATE POLICY attachment_jobs_privacy_select
  ON public.attachment_jobs
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY ai_execution_slots_privacy_select
  ON public.ai_execution_slots
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE POLICY knowledge_import_jobs_privacy_select
  ON public.knowledge_import_jobs
  FOR SELECT
  TO osc_privacy
  USING (workspace_id = public.tenant_id());

CREATE FUNCTION public.transfer_drain_status(p_gate uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_state text;
  v_attachment_writers bigint;
  v_portability_writers bigint;
  v_ai_executions bigint;
  v_knowledge_imports bigint;
  v_attachment_jobs bigint;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_drain_status denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR p_gate IS NULL THEN
    RAISE EXCEPTION 'transfer_drain_status workspace required'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer_drain_status workspace required'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.state
  INTO v_state
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is not drainable'
      USING ERRCODE = '22023';
  END IF;

  SELECT count(*)
  INTO v_attachment_writers
  FROM public.attachment_writers AS w
  WHERE w.workspace_id = v_workspace
    AND w.state IN ('writing', 'unknown');

  SELECT count(*)
  INTO v_portability_writers
  FROM public.portability_writers AS w
  WHERE w.workspace_id = v_workspace
    AND w.object_kind = 'attachment'
    AND w.state IN ('writing', 'unknown');

  SELECT count(*)
  INTO v_ai_executions
  FROM public.ai_execution_slots AS s
  WHERE s.workspace_id = v_workspace;

  SELECT count(*)
  INTO v_knowledge_imports
  FROM public.knowledge_import_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.state = 'running';

  SELECT count(*)
  INTO v_attachment_jobs
  FROM public.attachment_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.kind = 'process'
    AND j.lease_until IS NOT NULL;

  RETURN jsonb_build_object(
    'drained', to_jsonb(
      v_attachment_writers = 0
      AND v_portability_writers = 0
      AND v_ai_executions = 0
      AND v_knowledge_imports = 0
      AND v_attachment_jobs = 0
    ),
    'attachment_writers', to_jsonb(v_attachment_writers),
    'portability_writers', to_jsonb(v_portability_writers),
    'ai_executions', to_jsonb(v_ai_executions),
    'knowledge_imports', to_jsonb(v_knowledge_imports),
    'attachment_jobs', to_jsonb(v_attachment_jobs)
  );
END;
$$;

ALTER FUNCTION public.transfer_drain_status(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_drain_status(uuid) TO osc_job;

-- Privacy barrier, pre-fence attachment receipts, and gate metadata erase.

CREATE FUNCTION public.transfer_attachment_terminal(
  p_workspace uuid,
  p_attachment uuid,
  p_object_key text,
  p_kind text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_created timestamptz;
BEGIN
  IF session_user <> 'osc_tenant' AND session_user <> 'osc_privacy' THEN
    RETURN false;
  END IF;

  IF p_kind NOT IN ('process', 'gc')
     OR p_workspace IS NULL
     OR p_attachment IS NULL
     OR p_workspace IS DISTINCT FROM public.tenant_id()
     OR (p_kind = 'gc' AND p_object_key IS NOT NULL) THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = p_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT g.created_at
  INTO v_created
  FROM public.portability_transfer_gates AS g
  WHERE g.workspace_id = p_workspace
    AND g.state = 'preparing';

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.attachment_jobs AS j
    WHERE j.workspace_id = p_workspace
      AND j.attachment_id = p_attachment
      AND j.kind = p_kind
      AND j.fence > 0
      AND j.last_claimed_at <= v_created
      AND j.lease_until > pg_catalog.clock_timestamp()
  ) THEN
    RETURN false;
  END IF;

  IF p_kind = 'process' AND p_object_key IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.attachment_objects AS o
      WHERE o.workspace_id = p_workspace
        AND o.attachment_id = p_attachment
        AND o.object_key = p_object_key
    ) OR NOT EXISTS (
      SELECT 1
      FROM public.attachment_writers AS w
      WHERE w.workspace_id = p_workspace
        AND w.attachment_id = p_attachment
        AND w.object_key = p_object_key
        AND w.state = 'settled'
    ) OR EXISTS (
      SELECT 1
      FROM public.attachment_writers AS w
      WHERE w.workspace_id = p_workspace
        AND w.attachment_id = p_attachment
        AND w.state IN ('writing', 'unknown')
    ) THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END;
$$;

ALTER FUNCTION public.transfer_attachment_terminal(uuid, uuid, text, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_attachment_terminal(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_attachment_terminal(uuid, uuid, text, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_attachment_terminal(uuid, uuid, text, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_attachment_terminal(uuid, uuid, text, text) FROM osc_realtime;
GRANT EXECUTE ON FUNCTION public.transfer_attachment_terminal(uuid, uuid, text, text) TO osc_tenant, osc_privacy;

CREATE OR REPLACE FUNCTION public.transfer_business_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old uuid;
  v_new uuid;
  v_privacy boolean := false;
  v_allow boolean := false;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'public.workspaces'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.memberships'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.sites'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_origins'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitors'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitor_sessions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitor_email_links'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.contacts'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversations'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.messages'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.message_dedup'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.command_idempotency'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversation_events'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.read_positions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.attachments'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.attachment_objects'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.portable_actors'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.invitations'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.tags'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversation_tags'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.canned_replies'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_sources'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_source_versions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_chunks'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.business_schedules'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.service_cycles'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.csat_ratings'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_confirmed_resolutions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_engagement'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_ai_settings'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_identity_keys'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.identity_nonces'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.notification_preferences'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.push_subscriptions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_budget_policies'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_credentials'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.api_tokens'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.webhook_endpoints'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.telegram_codes'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.telegram_connections'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ownership_transfers'::regclass THEN
    RAISE EXCEPTION 'transfer guard rejected relation'
      USING ERRCODE = '42501';
  END IF;

  IF TG_RELID = 'public.workspaces'::regclass THEN
    IF TG_OP = 'INSERT' THEN
      v_new := NEW.id;
    ELSIF TG_OP = 'UPDATE' THEN
      v_old := OLD.id;
      v_new := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
      v_old := OLD.id;
    ELSE
      RAISE EXCEPTION 'transfer guard rejected operation'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF TG_OP = 'INSERT' THEN
      v_new := NEW.workspace_id;
    ELSIF TG_OP = 'UPDATE' THEN
      v_old := OLD.workspace_id;
      v_new := NEW.workspace_id;
    ELSIF TG_OP = 'DELETE' THEN
      v_old := OLD.workspace_id;
    ELSE
      RAISE EXCEPTION 'transfer guard rejected operation'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF current_user = 'osc_privacy' AND v_old IS NOT NULL THEN
    v_privacy := public.privacy_context_current(v_old) IS TRUE;
  END IF;

  IF TG_OP = 'DELETE' AND v_privacy THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND v_old IS NOT DISTINCT FROM v_new THEN
    IF v_privacy THEN
      RETURN NEW;
    END IF;

    IF current_user = 'osc_privacy' THEN
      IF TG_RELID = 'public.workspaces'::regclass THEN
        v_allow := (
            OLD.lifecycle = 'active'
            AND NEW.lifecycle = 'deleting'
            AND (to_jsonb(OLD) - 'lifecycle') = (to_jsonb(NEW) - 'lifecycle')
          )
          OR (
            OLD.pending_retention_days IS NOT NULL
            AND OLD.retention_delete_after <= pg_catalog.clock_timestamp()
            AND NEW.retention_days IS NOT DISTINCT FROM OLD.pending_retention_days
            AND NEW.pending_retention_days IS NULL
            AND NEW.retention_delete_after IS NULL
            AND (to_jsonb(OLD) - ARRAY[
              'retention_days',
              'pending_retention_days',
              'retention_delete_after'
            ]::text[])
              = (to_jsonb(NEW) - ARRAY[
              'retention_days',
              'pending_retention_days',
              'retention_delete_after'
            ]::text[])
          );
      ELSIF TG_RELID = 'public.visitors'::regclass THEN
        v_allow := (
            (
              OLD.deleted_at IS NULL
              AND NEW.deleted_at IS NOT NULL
              AND NEW.identity_version = OLD.identity_version + 1
            )
            OR (
              OLD.deleted_at IS NOT NULL
              AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at
              AND NEW.identity_version IS NOT DISTINCT FROM OLD.identity_version
            )
          )
          AND (to_jsonb(OLD) - ARRAY['deleted_at', 'identity_version']::text[])
            = (to_jsonb(NEW) - ARRAY['deleted_at', 'identity_version']::text[]);
      ELSIF TG_RELID = 'public.visitor_sessions'::regclass
         OR TG_RELID = 'public.visitor_email_links'::regclass THEN
        v_allow := OLD.revoked_at IS NULL
          AND NEW.revoked_at IS NOT NULL
          AND (to_jsonb(OLD) - 'revoked_at') = (to_jsonb(NEW) - 'revoked_at');
      ELSIF TG_RELID = 'public.conversations'::regclass THEN
        IF NEW.handling_version = OLD.handling_version + 1
           AND NEW.visibility_epoch = OLD.visibility_epoch + 1
           AND (to_jsonb(OLD) - ARRAY['handling_version', 'visibility_epoch']::text[])
             = (to_jsonb(NEW) - ARRAY['handling_version', 'visibility_epoch']::text[]) THEN
          v_allow := true;
        ELSIF NEW.visibility_epoch = OLD.visibility_epoch + 1
           AND (
             NEW.handling_version = OLD.handling_version
             OR NEW.handling_version = OLD.handling_version + 1
           )
           AND NEW.retention_floor >= OLD.retention_floor
           AND NEW.public_retention_floor >= OLD.public_retention_floor
           AND (
             NEW.retention_floor > OLD.retention_floor
             OR NEW.public_retention_floor > OLD.public_retention_floor
           )
           AND (to_jsonb(OLD) - ARRAY[
             'handling_version',
             'visibility_epoch',
             'retention_floor',
             'public_retention_floor'
           ]::text[])
             = (to_jsonb(NEW) - ARRAY[
             'handling_version',
             'visibility_epoch',
             'retention_floor',
             'public_retention_floor'
           ]::text[]) THEN
          v_allow := true;
        END IF;
      END IF;
    END IF;

    IF NOT v_allow AND TG_RELID = 'public.attachments'::regclass THEN
      IF OLD.state = 'processing'
         AND NEW.state = 'ready'
         AND NEW.ready_key IS NOT NULL
         AND (to_jsonb(OLD) - ARRAY[
           'state', 'ready_key', 'mime', 'byte_size', 'width', 'height', 'sha256', 'updated_at'
         ]::text[])
           = (to_jsonb(NEW) - ARRAY[
           'state', 'ready_key', 'mime', 'byte_size', 'width', 'height', 'sha256', 'updated_at'
         ]::text[])
         AND public.transfer_attachment_terminal(v_old, OLD.id, NEW.ready_key, 'process') THEN
        v_allow := true;
      ELSIF OLD.state = 'processing'
         AND NEW.state IN ('processing', 'rejected', 'deleting')
         AND (
           NEW.attempts IS NOT DISTINCT FROM OLD.attempts
           OR NEW.attempts = OLD.attempts + 1
         )
         AND (to_jsonb(OLD) - ARRAY['state', 'rejection_code', 'attempts', 'updated_at']::text[])
           = (to_jsonb(NEW) - ARRAY['state', 'rejection_code', 'attempts', 'updated_at']::text[])
         AND public.transfer_attachment_terminal(v_old, OLD.id, NULL, 'process') THEN
        v_allow := true;
      ELSIF OLD.state = 'deleting'
         AND NEW.state = 'deleted'
         AND NEW.ready_key IS NULL
         AND (to_jsonb(OLD) - ARRAY['state', 'ready_key']::text[])
           = (to_jsonb(NEW) - ARRAY['state', 'ready_key']::text[])
         AND public.transfer_attachment_terminal(v_old, OLD.id, NULL, 'gc') THEN
        v_allow := true;
      END IF;
    END IF;

    IF v_allow THEN
      RETURN NEW;
    END IF;
  END IF;

  PERFORM public.transfer_assert_unfenced(v_old, v_new);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.transfer_erase_gate_metadata()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.subject_kind = 'workspace' THEN
    IF current_user <> 'osc_privacy' THEN
      RAISE EXCEPTION 'transfer gate erase denied'
        USING ERRCODE = '42501';
    END IF;
    DELETE FROM public.portability_transfer_gates
    WHERE workspace_id = NEW.workspace_id;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.transfer_erase_gate_metadata() OWNER TO osc_privacy;

CREATE TRIGGER transfer_erase_gate_metadata
  AFTER INSERT
  ON public.privacy_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_erase_gate_metadata();

REVOKE ALL ON FUNCTION public.transfer_erase_gate_metadata() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_erase_gate_metadata() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_erase_gate_metadata() FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_erase_gate_metadata() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_erase_gate_metadata() FROM osc_realtime;

CREATE OR REPLACE FUNCTION public.transfer_drain_status(p_gate uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_state text;
  v_attachment_writers bigint;
  v_portability_writers bigint;
  v_ai_executions bigint;
  v_knowledge_imports bigint;
  v_attachment_jobs bigint;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_drain_status denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR p_gate IS NULL THEN
    RAISE EXCEPTION 'transfer_drain_status workspace required'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer_drain_status workspace required'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.state
  INTO v_state
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is not drainable'
      USING ERRCODE = '22023';
  END IF;

  SELECT count(*)
  INTO v_attachment_writers
  FROM public.attachment_writers AS w
  WHERE w.workspace_id = v_workspace
    AND w.state IN ('writing', 'unknown');

  SELECT count(*)
  INTO v_portability_writers
  FROM public.portability_writers AS w
  WHERE w.workspace_id = v_workspace
    AND w.object_kind = 'attachment'
    AND w.state IN ('writing', 'unknown');

  SELECT count(*)
  INTO v_ai_executions
  FROM public.ai_execution_slots AS s
  WHERE s.workspace_id = v_workspace;

  SELECT count(*)
  INTO v_knowledge_imports
  FROM public.knowledge_import_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.state = 'running';

  SELECT count(*)
  INTO v_attachment_jobs
  FROM public.attachment_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.lease_until IS NOT NULL;

  RETURN jsonb_build_object(
    'drained', to_jsonb(
      v_attachment_writers = 0
      AND v_portability_writers = 0
      AND v_ai_executions = 0
      AND v_knowledge_imports = 0
      AND v_attachment_jobs = 0
    ),
    'attachment_writers', to_jsonb(v_attachment_writers),
    'portability_writers', to_jsonb(v_portability_writers),
    'ai_executions', to_jsonb(v_ai_executions),
    'knowledge_imports', to_jsonb(v_knowledge_imports),
    'attachment_jobs', to_jsonb(v_attachment_jobs)
  );
END;
$$;

ALTER FUNCTION public.transfer_drain_status(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_drain_status(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_drain_status(uuid) TO osc_job;

-- Background claims skip a fenced workspace; new started journals stay fenced.

CREATE FUNCTION public.transfer_workspace_fenced(p_workspace uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.portability_transfer_gates AS g
    WHERE g.workspace_id = p_workspace
      AND g.state NOT IN ('canceled', 'erased')
  );
$$;

ALTER FUNCTION public.transfer_workspace_fenced(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_workspace_fenced(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transfer_workspace_fenced(uuid) TO osc_tenant, osc_job, CURRENT_USER;

CREATE OR REPLACE FUNCTION public.claim_ai_execution(p_run uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  w uuid := tenant_id();
BEGIN
  IF w IS NULL OR NOT EXISTS (
    SELECT 1
    FROM ai_runs
    WHERE id = p_run
      AND workspace_id = w
      AND state = 'queued'
  ) THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM workspaces
  WHERE id = w
  FOR UPDATE;

  IF NOT FOUND OR public.transfer_workspace_fenced(w) THEN
    RETURN false;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(8711220032);

  IF public.transfer_workspace_fenced(w)
     OR NOT EXISTS (
       SELECT 1
       FROM ai_runs
       WHERE id = p_run
         AND workspace_id = w
         AND state = 'queued'
     )
     OR EXISTS (SELECT 1 FROM ai_execution_slots WHERE run_id = p_run)
     OR (SELECT count(*) FROM ai_execution_slots) >= 4
     OR EXISTS (SELECT 1 FROM ai_execution_slots WHERE workspace_id = w) THEN
    RETURN false;
  END IF;

  INSERT INTO ai_execution_slots (run_id, workspace_id) VALUES (p_run, w);
  INSERT INTO ai_execution_turns (workspace_id) VALUES (w)
  ON CONFLICT (workspace_id) DO UPDATE SET last_claim_at = now();
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_notification_job()
RETURNS TABLE(workspace_id uuid, job_id uuid, fence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  chosen notification_jobs%ROWTYPE;
  v_workspace uuid;
BEGIN
  SELECT w.id
  INTO v_workspace
  FROM workspaces AS w
  LEFT JOIN notification_workspace_turns AS t
    ON t.workspace_id = w.id
  WHERE w.lifecycle = 'active'
    AND NOT public.transfer_workspace_fenced(w.id)
    AND EXISTS (
      SELECT 1
      FROM notification_jobs AS j
      WHERE j.workspace_id = w.id
        AND j.state IN ('queued', 'running')
        AND j.due_at <= pg_catalog.clock_timestamp()
        AND (j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp())
        AND (
          SELECT count(*)
          FROM notification_jobs AS active
          WHERE active.workspace_id = j.workspace_id
            AND active.lease_until > pg_catalog.clock_timestamp()
        ) < 2
    )
  ORDER BY t.last_claimed_at NULLS FIRST,
    (
      SELECT min(j.due_at)
      FROM notification_jobs AS j
      WHERE j.workspace_id = w.id
        AND j.state IN ('queued', 'running')
        AND j.due_at <= pg_catalog.clock_timestamp()
        AND (j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp())
    ),
    w.id
  FOR UPDATE OF w SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(710019);

  IF (
    SELECT count(*)
    FROM notification_jobs AS j
    WHERE j.lease_until > pg_catalog.clock_timestamp()
  ) >= 8
  OR public.transfer_workspace_fenced(v_workspace)
  OR (
    SELECT count(*)
    FROM notification_jobs AS active
    WHERE active.workspace_id = v_workspace
      AND active.lease_until > pg_catalog.clock_timestamp()
  ) >= 2 THEN
    RETURN;
  END IF;

  SELECT j.*
  INTO chosen
  FROM notification_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.state IN ('queued', 'running')
    AND j.due_at <= pg_catalog.clock_timestamp()
    AND (j.lease_until IS NULL OR j.lease_until <= pg_catalog.clock_timestamp())
  ORDER BY j.due_at, j.job_id
  FOR UPDATE OF j SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO notification_workspace_turns (workspace_id, last_claimed_at)
  VALUES (chosen.workspace_id, pg_catalog.clock_timestamp())
  ON CONFLICT ON CONSTRAINT notification_workspace_turns_pkey
  DO UPDATE SET last_claimed_at = EXCLUDED.last_claimed_at;

  UPDATE notification_jobs AS j
  SET lease_until = pg_catalog.clock_timestamp() + interval '30 seconds',
      fence = j.fence + 1,
      state = 'running'
  WHERE j.job_id = chosen.job_id
  RETURNING j.workspace_id, j.job_id, j.fence
  INTO workspace_id, job_id, fence;

  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_webhook_delivery()
RETURNS TABLE(workspace_id uuid, delivery_id uuid, fence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  chosen webhook_deliveries%ROWTYPE;
  v_workspace uuid;
BEGIN
  SELECT w.id
  INTO v_workspace
  FROM workspaces AS w
  WHERE w.lifecycle = 'active'
    AND NOT public.transfer_workspace_fenced(w.id)
    AND EXISTS (
      SELECT 1
      FROM webhook_deliveries AS d
      WHERE d.workspace_id = w.id
        AND d.state IN ('queued', 'running')
        AND d.due_at <= pg_catalog.clock_timestamp()
        AND (d.lease_until IS NULL OR d.lease_until <= pg_catalog.clock_timestamp())
        AND NOT EXISTS (
          SELECT 1
          FROM webhook_deliveries AS active
          WHERE active.workspace_id = d.workspace_id
            AND active.lease_until > pg_catalog.clock_timestamp()
        )
    )
  ORDER BY (
      SELECT min(d.due_at)
      FROM webhook_deliveries AS d
      WHERE d.workspace_id = w.id
        AND d.state IN ('queued', 'running')
        AND d.due_at <= pg_catalog.clock_timestamp()
        AND (d.lease_until IS NULL OR d.lease_until <= pg_catalog.clock_timestamp())
    ),
    w.id
  FOR UPDATE OF w SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(710037);

  IF (
    SELECT count(*)
    FROM webhook_deliveries AS d
    WHERE d.lease_until > pg_catalog.clock_timestamp()
  ) >= 2
  OR public.transfer_workspace_fenced(v_workspace)
  OR EXISTS (
    SELECT 1
    FROM webhook_deliveries AS active
    WHERE active.workspace_id = v_workspace
      AND active.lease_until > pg_catalog.clock_timestamp()
  ) THEN
    RETURN;
  END IF;

  SELECT d.*
  INTO chosen
  FROM webhook_deliveries AS d
  WHERE d.workspace_id = v_workspace
    AND d.state IN ('queued', 'running')
    AND d.due_at <= pg_catalog.clock_timestamp()
    AND (d.lease_until IS NULL OR d.lease_until <= pg_catalog.clock_timestamp())
  ORDER BY d.due_at, d.id
  FOR UPDATE OF d SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE webhook_deliveries AS d
  SET state = 'running',
      lease_until = pg_catalog.clock_timestamp() + interval '30 seconds',
      fence = d.fence + 1
  WHERE d.id = chosen.id
  RETURNING d.workspace_id, d.id, d.fence
  INTO workspace_id, delivery_id, fence;

  RETURN NEXT;
END;
$$;

CREATE FUNCTION public.transfer_network_admission_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'public.notification_journal'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.webhook_journal'::regclass THEN
    RAISE EXCEPTION 'transfer network guard rejected relation'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state = 'started' THEN
      PERFORM public.transfer_assert_unfenced(NULL, NEW.workspace_id);
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.workspace_id IS DISTINCT FROM NEW.workspace_id
       OR (NEW.state = 'started' AND pg_catalog.to_jsonb(OLD) IS DISTINCT FROM pg_catalog.to_jsonb(NEW)) THEN
      PERFORM public.transfer_assert_unfenced(OLD.workspace_id, NEW.workspace_id);
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'transfer network guard rejected operation'
    USING ERRCODE = '42501';
END;
$$;

ALTER FUNCTION public.transfer_network_admission_guard() OWNER TO osc_privacy;

CREATE TRIGGER transfer_notification_journal_admission_guard
  BEFORE INSERT OR UPDATE
  ON public.notification_journal
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_network_admission_guard();

CREATE TRIGGER transfer_webhook_journal_admission_guard
  BEFORE INSERT OR UPDATE
  ON public.webhook_journal
  FOR EACH ROW
  EXECUTE FUNCTION public.transfer_network_admission_guard();

REVOKE ALL ON FUNCTION public.transfer_network_admission_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_network_admission_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_network_admission_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_network_admission_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_network_admission_guard() FROM osc_realtime;

ALTER TABLE public.portability_transfer_gates
  ADD COLUMN origin_id uuid,
  ADD COLUMN evidence_ledger_id uuid,
  ADD COLUMN evidence_cursor numeric(20, 0),
  ADD COLUMN evidence_digest text,
  ADD COLUMN evidence_event_id uuid;

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_evidence_check
  CHECK (
    (
      origin_id IS NULL
      AND evidence_ledger_id IS NULL
      AND evidence_cursor IS NULL
      AND evidence_digest IS NULL
      AND evidence_event_id IS NULL
    )
    OR (
      origin_id IS NOT NULL
      AND evidence_ledger_id IS NOT NULL
      AND evidence_cursor IS NOT NULL
      AND evidence_cursor BETWEEN 1 AND 18446744073709551615
      AND evidence_digest IS NOT NULL
      AND evidence_digest ~ '^[0-9a-f]{64}$'
      AND evidence_event_id IS NOT NULL
    )
  );

CREATE FUNCTION public.transfer_gate_context(p_gate uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_target uuid;
  v_state text;
  v_created timestamptz;
  v_origin uuid;
  v_ledger uuid;
  v_cursor numeric(20, 0);
  v_digest text;
  v_event uuid;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_gate_context denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR p_gate IS NULL THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.target_workspace_id,
    g.state,
    g.created_at,
    g.origin_id,
    g.evidence_ledger_id,
    g.evidence_cursor,
    g.evidence_digest,
    g.evidence_event_id
  INTO
    v_target,
    v_state,
    v_created,
    v_origin,
    v_ledger,
    v_cursor,
    v_digest,
    v_event
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'gate_id', to_jsonb(p_gate),
    'workspace_id', to_jsonb(v_workspace),
    'target_workspace_id', to_jsonb(v_target),
    'state', to_jsonb(v_state),
    'created_at', to_jsonb(
      to_char(v_created AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ),
    'origin_id', to_jsonb(v_origin),
    'evidence_ledger_id', to_jsonb(v_ledger),
    'evidence_cursor', to_jsonb(v_cursor::text),
    'evidence_digest', to_jsonb(v_digest),
    'evidence_event_id', to_jsonb(v_event)
  );
END;
$$;

ALTER FUNCTION public.transfer_gate_context(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_gate_context(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_gate_context(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_gate_context(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_gate_context(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_gate_context(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_gate_context(uuid) TO osc_job;

CREATE FUNCTION public.transfer_apply_evidence(p_intent jsonb, p_receipt jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_id uuid;
  v_origin uuid;
  v_source uuid;
  v_target uuid;
  v_gate uuid;
  v_requested_text text;
  v_requested timestamptz;
  v_ledger uuid;
  v_cursor_text text;
  v_cursor numeric(20, 0);
  v_digest text;
  v_row_workspace uuid;
  v_row_target uuid;
  v_row_state text;
  v_row_created timestamptz;
  v_row_origin uuid;
  v_row_ledger uuid;
  v_row_cursor numeric(20, 0);
  v_row_digest text;
  v_row_event uuid;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_apply_evidence denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_intent IS NULL
     OR jsonb_typeof(p_intent) IS DISTINCT FROM 'object'
     OR p_receipt IS NULL
     OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'transfer evidence shape is invalid'
      USING ERRCODE = '22023';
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
    RAISE EXCEPTION 'transfer evidence shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_intent->'version') IS DISTINCT FROM 'number'
     OR p_intent->'version' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(p_intent->'action') IS DISTINCT FROM 'string'
     OR p_intent->>'action' IS DISTINCT FROM 'prepare'
     OR jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_object_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_hash') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'confirmation') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'origin_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'target_workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'gate_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'requested_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'ledger_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer evidence shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF (p_intent->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'origin_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'target_workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'gate_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]{0,19}$'
     OR (p_receipt->>'digest') !~ '^[0-9a-f]{64}$'
     OR (p_intent->>'requested_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$' THEN
    RAISE EXCEPTION 'transfer evidence scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_id := (p_intent->>'id')::uuid;
  v_origin := (p_intent->>'origin_id')::uuid;
  v_source := (p_intent->>'workspace_id')::uuid;
  v_target := (p_intent->>'target_workspace_id')::uuid;
  v_gate := (p_intent->>'gate_id')::uuid;
  v_ledger := (p_receipt->>'ledger_id')::uuid;
  v_cursor_text := p_receipt->>'cursor';
  v_cursor := v_cursor_text::numeric;
  v_digest := p_receipt->>'digest';
  v_requested_text := p_intent->>'requested_at';

  IF v_id IS DISTINCT FROM v_gate
     OR v_source = v_target
     OR v_cursor < 1
     OR v_cursor > 18446744073709551615 THEN
    RAISE EXCEPTION 'transfer evidence scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_requested := v_requested_text::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transfer evidence scalars are invalid'
        USING ERRCODE = '22023';
  END;

  IF v_requested IS NULL
     OR NOT pg_catalog.isfinite(v_requested)
     OR to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text
     OR v_requested > pg_catalog.clock_timestamp() + interval '5 seconds' THEN
    RAISE EXCEPTION 'transfer evidence scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR v_source IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_lifecycle IN ('deleting', 'deleted') THEN
    RETURN false;
  END IF;

  IF v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.workspace_id,
    g.target_workspace_id,
    g.state,
    g.created_at,
    g.origin_id,
    g.evidence_ledger_id,
    g.evidence_cursor,
    g.evidence_digest,
    g.evidence_event_id
  INTO
    v_row_workspace,
    v_row_target,
    v_row_state,
    v_row_created,
    v_row_origin,
    v_row_ledger,
    v_row_cursor,
    v_row_digest,
    v_row_event
  FROM public.portability_transfer_gates AS g
  WHERE g.id = v_gate
  FOR UPDATE;

  IF FOUND AND v_row_workspace IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF NOT FOUND THEN
    INSERT INTO public.portability_transfer_gates (
      id,
      workspace_id,
      target_workspace_id,
      state,
      created_at,
      origin_id,
      evidence_ledger_id,
      evidence_cursor,
      evidence_digest,
      evidence_event_id
    ) VALUES (
      v_gate,
      v_workspace,
      v_target,
      'preparing',
      v_requested,
      v_origin,
      v_ledger,
      v_cursor,
      v_digest,
      v_id
    );
    RETURN true;
  END IF;

  IF v_row_target IS DISTINCT FROM v_target
     OR v_row_created IS DISTINCT FROM v_requested
     OR to_char(v_row_created AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text THEN
    RAISE EXCEPTION 'transfer gate identity conflict'
      USING ERRCODE = '23505';
  END IF;

  IF v_row_state IN ('erased', 'canceled', 'finalized') THEN
    RETURN false;
  END IF;

  IF v_row_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_row_origin IS NULL THEN
    UPDATE public.portability_transfer_gates AS g
    SET origin_id = v_origin,
        evidence_ledger_id = v_ledger,
        evidence_cursor = v_cursor,
        evidence_digest = v_digest,
        evidence_event_id = v_id
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace
      AND g.origin_id IS NULL
      AND g.evidence_ledger_id IS NULL
      AND g.evidence_cursor IS NULL
      AND g.evidence_digest IS NULL
      AND g.evidence_event_id IS NULL
      AND g.state IN ('preparing', 'ready');

    IF FOUND THEN
      RETURN true;
    END IF;

    SELECT
      g.origin_id,
      g.evidence_ledger_id,
      g.evidence_cursor,
      g.evidence_digest,
      g.evidence_event_id,
      g.state
    INTO
      v_row_origin,
      v_row_ledger,
      v_row_cursor,
      v_row_digest,
      v_row_event,
      v_row_state
    FROM public.portability_transfer_gates AS g
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace;

    IF v_row_state IN ('erased', 'canceled', 'finalized') THEN
      RETURN false;
    END IF;
  END IF;

  IF v_row_origin IS DISTINCT FROM v_origin
     OR v_row_ledger IS DISTINCT FROM v_ledger
     OR v_row_cursor IS DISTINCT FROM v_cursor
     OR v_row_digest IS DISTINCT FROM v_digest
     OR v_row_event IS DISTINCT FROM v_id THEN
    RAISE EXCEPTION 'transfer evidence receipt conflict'
      USING ERRCODE = '22023';
  END IF;

  RETURN true;
END;
$$;

ALTER FUNCTION public.transfer_apply_evidence(jsonb, jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_apply_evidence(jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_apply_evidence(jsonb, jsonb) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_apply_evidence(jsonb, jsonb) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_apply_evidence(jsonb, jsonb) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_apply_evidence(jsonb, jsonb) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_apply_evidence(jsonb, jsonb) TO osc_job;

CREATE FUNCTION public.transfer_gate_ready(p_gate uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_state text;
  v_origin uuid;
  v_ledger uuid;
  v_cursor numeric(20, 0);
  v_digest text;
  v_event uuid;
  v_drain jsonb;
  v_drained boolean;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_gate_ready denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR p_gate IS NULL THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.state,
    g.origin_id,
    g.evidence_ledger_id,
    g.evidence_cursor,
    g.evidence_digest,
    g.evidence_event_id
  INTO v_state, v_origin, v_ledger, v_cursor, v_digest, v_event
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is not drainable'
      USING ERRCODE = '22023';
  END IF;

  IF v_origin IS NULL
     OR v_ledger IS NULL
     OR v_cursor IS NULL
     OR v_digest IS NULL
     OR v_event IS NULL THEN
    RAISE EXCEPTION 'transfer gate evidence is incomplete'
      USING ERRCODE = '22023';
  END IF;

  v_drain := public.transfer_drain_status(p_gate);
  v_drained := COALESCE((v_drain->>'drained')::boolean, false);

  IF v_drained THEN
    UPDATE public.portability_transfer_gates AS g
    SET state = 'ready'
    WHERE g.id = p_gate
      AND g.workspace_id = v_workspace
      AND g.state IN ('preparing', 'ready');
    v_state := 'ready';
  ELSE
    UPDATE public.portability_transfer_gates AS g
    SET state = 'preparing'
    WHERE g.id = p_gate
      AND g.workspace_id = v_workspace
      AND g.state IN ('preparing', 'ready');
    v_state := 'preparing';
  END IF;

  RETURN jsonb_build_object(
    'state', to_jsonb(v_state),
    'drained', to_jsonb(v_drained)
  );
END;
$$;

ALTER FUNCTION public.transfer_gate_ready(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_gate_ready(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_gate_ready(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_gate_ready(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_gate_ready(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_gate_ready(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_gate_ready(uuid) TO osc_job;

CREATE FUNCTION public.transfer_requires_replay()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_requires_replay denied'
      USING ERRCODE = '42501';
  END IF;

  RETURN EXISTS (SELECT 1 FROM public.portability_transfer_gates AS g);
END;
$$;

ALTER FUNCTION public.transfer_requires_replay() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_requires_replay() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_requires_replay() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_requires_replay() FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_requires_replay() FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_requires_replay() FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_requires_replay() TO osc_job;

-- Nested ready check runs as this dedicated NOLOGIN owner, with original job session guard intact.
GRANT EXECUTE ON FUNCTION public.transfer_drain_status(uuid) TO osc_privacy;

-- export_job_id has no foreign key: the gate binding must outlive portability job TTL.
ALTER TABLE public.portability_transfer_gates
  ADD COLUMN export_job_id uuid,
  ADD COLUMN bind_event_id uuid,
  ADD COLUMN bind_requested_at timestamptz,
  ADD COLUMN bind_cursor numeric(20, 0),
  ADD COLUMN bind_digest text;

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_export_bind_identity_check
  CHECK (
    (
      export_job_id IS NULL
      AND bind_event_id IS NULL
      AND bind_requested_at IS NULL
    )
    OR (
      export_job_id IS NOT NULL
      AND bind_event_id IS NOT NULL
      AND bind_requested_at IS NOT NULL
    )
  );

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_export_bind_receipt_check
  CHECK (
    (
      bind_cursor IS NULL
      AND bind_digest IS NULL
    )
    OR (
      bind_cursor IS NOT NULL
      AND evidence_cursor IS NOT NULL
      AND bind_cursor > evidence_cursor
      AND bind_cursor <= 18446744073709551615
      AND bind_digest IS NOT NULL
      AND bind_digest ~ '^[0-9a-f]{64}$'
    )
  );

ALTER TABLE public.portability_jobs
  ADD COLUMN requested_transfer_gate_id uuid;

CREATE FUNCTION public.portability_job_transfer_hint_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.requested_transfer_gate_id IS NOT NULL THEN
      RAISE EXCEPTION 'transfer export hint cannot be inserted'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.requested_transfer_gate_id IS NOT DISTINCT FROM OLD.requested_transfer_gate_id THEN
    RETURN NEW;
  END IF;

  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR OLD.requested_transfer_gate_id IS NOT NULL
     OR NEW.requested_transfer_gate_id IS NULL
     OR OLD.kind IS DISTINCT FROM 'export'
     OR NEW.kind IS DISTINCT FROM 'export'
     OR OLD.state IS DISTINCT FROM 'queued'
     OR NEW.state IS DISTINCT FROM 'queued'
     OR OLD.phase IS DISTINCT FROM 'admit'
     OR NEW.phase IS DISTINCT FROM 'admit'
     OR OLD.source_gate_id IS NOT NULL
     OR NEW.source_gate_id IS NOT NULL
     OR OLD.source_origin_id IS NOT NULL
     OR NEW.source_origin_id IS NOT NULL
     OR OLD.snapshot_at IS NOT NULL
     OR NEW.snapshot_at IS NOT NULL
     OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id
     OR OLD.id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'transfer export hint is immutable'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_transfer_gates AS g
  WHERE g.id = NEW.requested_transfer_gate_id
    AND g.workspace_id = NEW.workspace_id
    AND g.export_job_id = NEW.id
    AND g.bind_event_id IS NOT NULL
    AND g.bind_requested_at IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer export hint does not match a bound gate'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.portability_job_transfer_hint_guard() OWNER TO osc_privacy;

CREATE TRIGGER portability_jobs_transfer_hint_guard
  BEFORE INSERT OR UPDATE
  ON public.portability_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_job_transfer_hint_guard();

REVOKE ALL ON FUNCTION public.portability_job_transfer_hint_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_job_transfer_hint_guard() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_job_transfer_hint_guard() FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_job_transfer_hint_guard() FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_job_transfer_hint_guard() FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_job_transfer_hint_guard() FROM osc_privacy;

CREATE FUNCTION public.transfer_request_export(
  p_gate uuid,
  p_request_hash text,
  p_requester_hash text,
  p_key uuid,
  p_member uuid,
  p_user text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_export uuid;
  v_job uuid;
BEGIN
  IF session_user <> 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer_request_export denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL
     OR p_gate IS NULL
     OR p_key IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_request_hash IS NULL
     OR p_requester_hash IS NULL
     OR p_request_hash !~ '^[0-9a-f]{64}$'
     OR p_requester_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer_request_export arguments are invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND OR v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.memberships AS m
  WHERE m.id = p_member
    AND m.workspace_id = v_workspace
    AND m.user_id = p_user
    AND m.state = 'active'
    AND m.role = 'owner'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer owner membership required'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.export_job_id
  INTO v_export
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
    AND g.state = 'ready'
    AND g.origin_id IS NOT NULL
    AND g.evidence_ledger_id IS NOT NULL
    AND g.evidence_cursor IS NOT NULL
    AND g.evidence_digest IS NOT NULL
    AND g.evidence_event_id IS NOT NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_export IS NOT NULL THEN
    SELECT j.id
    INTO v_job
    FROM public.portability_jobs AS j
    WHERE j.id = v_export
      AND j.workspace_id = v_workspace
      AND j.kind = 'export'
      AND j.idempotency_key = p_key
      AND j.request_hash = p_request_hash
      AND j.requester_hash = p_requester_hash
      AND j.requester_membership_id = p_member
      AND j.requested_transfer_gate_id = p_gate;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transfer export is already bound'
        USING ERRCODE = '23505';
    END IF;
    RETURN v_job;
  END IF;

  PERFORM 1
  FROM public.portability_jobs AS j
  WHERE j.workspace_id = v_workspace
    AND j.requester_membership_id = p_member
    AND j.idempotency_key = p_key
    AND j.kind = 'export';

  IF FOUND THEN
    RAISE EXCEPTION 'ordinary export cannot be retrofitted'
      USING ERRCODE = '23505';
  END IF;

  v_job := public.portability_request_export(
    p_request_hash,
    p_requester_hash,
    p_key,
    p_member,
    p_user,
    NULL::uuid[],
    false
  );

  UPDATE public.portability_transfer_gates AS g
  SET export_job_id = v_job,
      bind_event_id = gen_random_uuid(),
      bind_requested_at = clock_timestamp()
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
    AND g.export_job_id IS NULL
    AND g.bind_event_id IS NULL
    AND g.bind_requested_at IS NULL
    AND g.state = 'ready';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer export is already bound'
      USING ERRCODE = '23505';
  END IF;

  UPDATE public.portability_jobs AS j
  SET requested_transfer_gate_id = p_gate
  WHERE j.id = v_job
    AND j.workspace_id = v_workspace
    AND j.kind = 'export'
    AND j.state = 'queued'
    AND j.phase = 'admit'
    AND j.requested_transfer_gate_id IS NULL
    AND j.source_gate_id IS NULL
    AND j.source_origin_id IS NULL
    AND j.snapshot_at IS NULL
    AND j.idempotency_key = p_key
    AND j.request_hash = p_request_hash
    AND j.requester_hash = p_requester_hash
    AND j.requester_membership_id = p_member;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer export hint was not accepted'
      USING ERRCODE = '42501';
  END IF;

  RETURN v_job;
END;
$$;

ALTER FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_request_export(uuid, text, text, uuid, uuid, text) TO osc_tenant;

GRANT EXECUTE ON FUNCTION public.portability_request_export(text, text, uuid, uuid, text, uuid[], boolean)
  TO osc_privacy;

CREATE FUNCTION public.transfer_export_binding_context(p_gate uuid, p_job uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_origin uuid;
  v_target uuid;
  v_event uuid;
  v_requested timestamptz;
  v_export uuid;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_export_binding_context denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR p_gate IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
    AND w.lifecycle = 'active'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.origin_id,
    g.target_workspace_id,
    g.bind_event_id,
    g.bind_requested_at,
    g.export_job_id
  INTO
    v_origin,
    v_target,
    v_event,
    v_requested,
    v_export
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_workspace
    AND g.state = 'ready'
    AND g.export_job_id = p_job
    AND g.origin_id IS NOT NULL
    AND g.evidence_ledger_id IS NOT NULL
    AND g.evidence_cursor IS NOT NULL
    AND g.evidence_digest IS NOT NULL
    AND g.evidence_event_id IS NOT NULL
    AND g.bind_event_id IS NOT NULL
    AND g.bind_requested_at IS NOT NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
    AND j.kind = 'export'
    AND j.requested_transfer_gate_id = p_gate
    AND j.id = v_export
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'version', to_jsonb(1),
    'id', to_jsonb(v_event),
    'origin_id', to_jsonb(v_origin),
    'workspace_id', to_jsonb(v_workspace),
    'target_workspace_id', to_jsonb(v_target),
    'gate_id', to_jsonb(p_gate),
    'requested_at', to_jsonb(
      to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ),
    'action', to_jsonb('bind'::text),
    'export_job_id', to_jsonb(p_job),
    'archive_object_id', NULL::jsonb,
    'archive_hash', NULL::jsonb,
    'confirmation', NULL::jsonb
  );
END;
$$;

ALTER FUNCTION public.transfer_export_binding_context(uuid, uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_export_binding_context(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_export_binding_context(uuid, uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_export_binding_context(uuid, uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_export_binding_context(uuid, uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_export_binding_context(uuid, uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_export_binding_context(uuid, uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_export_binding_context(uuid, uuid) TO osc_job;

CREATE FUNCTION public.transfer_apply_export_binding(p_intent jsonb, p_receipt jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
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
  v_row_target uuid;
  v_row_state text;
  v_row_origin uuid;
  v_row_ledger uuid;
  v_row_prepare numeric(20, 0);
  v_row_export uuid;
  v_row_event uuid;
  v_row_requested timestamptz;
  v_row_cursor numeric(20, 0);
  v_row_digest text;
  v_job_hint uuid;
  v_job_kind text;
  v_job_workspace uuid;
  v_job_found boolean := false;
  v_expected_event uuid;
  v_expected_export uuid;
  v_expected_requested text;
  v_expected jsonb;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_apply_export_binding denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_intent IS NULL
     OR jsonb_typeof(p_intent) IS DISTINCT FROM 'object'
     OR p_receipt IS NULL
     OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object'
     OR octet_length(p_intent::text) > 4096
     OR octet_length(p_receipt::text) > 1024 THEN
    RAISE EXCEPTION 'transfer export binding shape is invalid'
      USING ERRCODE = '22023';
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
    RAISE EXCEPTION 'transfer export binding shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_intent->'version') IS DISTINCT FROM 'number'
     OR p_intent->'version' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(p_intent->'action') IS DISTINCT FROM 'string'
     OR p_intent->>'action' IS DISTINCT FROM 'bind'
     OR jsonb_typeof(p_intent->'archive_object_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_hash') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'confirmation') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'origin_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'target_workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'gate_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'requested_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'ledger_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer export binding shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF (p_intent->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'origin_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'target_workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'gate_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'export_job_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]{0,19}$'
     OR (p_receipt->>'digest') !~ '^[0-9a-f]{64}$'
     OR (p_intent->>'requested_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$' THEN
    RAISE EXCEPTION 'transfer export binding scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_id := (p_intent->>'id')::uuid;
  v_origin := (p_intent->>'origin_id')::uuid;
  v_source := (p_intent->>'workspace_id')::uuid;
  v_target := (p_intent->>'target_workspace_id')::uuid;
  v_gate := (p_intent->>'gate_id')::uuid;
  v_export := (p_intent->>'export_job_id')::uuid;
  v_ledger := (p_receipt->>'ledger_id')::uuid;
  v_cursor_text := p_receipt->>'cursor';
  v_cursor := v_cursor_text::numeric;
  v_digest := p_receipt->>'digest';
  v_requested_text := p_intent->>'requested_at';

  IF v_source = v_target
     OR v_cursor < 1
     OR v_cursor > 18446744073709551615
     OR v_cursor <> trunc(v_cursor) THEN
    RAISE EXCEPTION 'transfer export binding scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_requested := v_requested_text::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transfer export binding scalars are invalid'
        USING ERRCODE = '22023';
  END;

  IF v_requested IS NULL
     OR v_requested <> v_requested
     OR v_requested = 'infinity'::timestamptz
     OR v_requested = '-infinity'::timestamptz
     OR to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text
     OR v_requested > pg_catalog.clock_timestamp() + interval '5 seconds' THEN
    RAISE EXCEPTION 'transfer export binding scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR v_source IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_lifecycle IN ('deleting', 'deleted') THEN
    RETURN false;
  END IF;

  IF v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.target_workspace_id,
    g.state,
    g.origin_id,
    g.evidence_ledger_id,
    g.evidence_cursor,
    g.export_job_id,
    g.bind_event_id,
    g.bind_requested_at,
    g.bind_cursor,
    g.bind_digest
  INTO
    v_row_target,
    v_row_state,
    v_row_origin,
    v_row_ledger,
    v_row_prepare,
    v_row_export,
    v_row_event,
    v_row_requested,
    v_row_cursor,
    v_row_digest
  FROM public.portability_transfer_gates AS g
  WHERE g.id = v_gate
    AND g.workspace_id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_row_state IN ('canceled', 'erased', 'finalized') THEN
    RETURN false;
  END IF;

  IF v_row_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_row_origin IS NULL
     OR v_row_ledger IS NULL
     OR v_row_prepare IS NULL
     OR v_row_origin IS DISTINCT FROM v_origin
     OR v_row_target IS DISTINCT FROM v_target
     OR v_row_ledger IS DISTINCT FROM v_ledger
     OR v_cursor <= v_row_prepare
     OR v_cursor > 18446744073709551615 THEN
    RAISE EXCEPTION 'transfer export binding receipt conflict'
      USING ERRCODE = '22023';
  END IF;

  SELECT
    j.requested_transfer_gate_id,
    j.kind,
    j.workspace_id
  INTO
    v_job_hint,
    v_job_kind,
    v_job_workspace
  FROM public.portability_jobs AS j
  WHERE j.id = v_export
  FOR SHARE;

  v_job_found := FOUND;
  IF v_job_found
     AND (
       v_job_workspace IS DISTINCT FROM v_workspace
       OR v_job_kind IS DISTINCT FROM 'export'
       OR v_job_hint IS DISTINCT FROM v_gate
     ) THEN
    RAISE EXCEPTION 'transfer export binding job mismatch'
      USING ERRCODE = '23505';
  END IF;

  IF v_row_export IS NOT NULL AND v_row_export IS DISTINCT FROM v_export THEN
    RAISE EXCEPTION 'transfer export binding job mismatch'
      USING ERRCODE = '23505';
  END IF;

  IF v_row_event IS NULL THEN
    v_expected_event := v_id;
    v_expected_export := v_export;
    v_expected_requested := v_requested_text;
  ELSE
    IF v_row_export IS DISTINCT FROM v_export
       OR v_row_event IS DISTINCT FROM v_id
       OR v_row_requested IS DISTINCT FROM v_requested
       OR to_char(v_row_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          IS DISTINCT FROM v_requested_text THEN
      RAISE EXCEPTION 'transfer export binding identity conflict'
        USING ERRCODE = '23505';
    END IF;
    v_expected_event := v_row_event;
    v_expected_export := v_row_export;
    v_expected_requested := to_char(
      v_row_requested AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
    );
  END IF;

  v_expected := jsonb_build_object(
    'action', 'bind',
    'archive_hash', NULL,
    'archive_object_id', NULL,
    'confirmation', NULL,
    'export_job_id', v_expected_export,
    'gate_id', v_gate,
    'id', v_expected_event,
    'origin_id', v_row_origin,
    'requested_at', v_expected_requested,
    'target_workspace_id', v_row_target,
    'version', 1,
    'workspace_id', v_workspace
  );

  IF p_intent IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'transfer export binding intent conflict'
      USING ERRCODE = '22023';
  END IF;

  IF v_row_cursor IS NOT NULL THEN
    IF v_row_cursor IS DISTINCT FROM v_cursor
       OR v_row_digest IS DISTINCT FROM v_digest THEN
      RAISE EXCEPTION 'transfer export binding receipt conflict'
        USING ERRCODE = '22023';
    END IF;
    RETURN true;
  END IF;

  IF v_row_event IS NULL THEN
    UPDATE public.portability_transfer_gates AS g
    SET export_job_id = v_export,
        bind_event_id = v_id,
        bind_requested_at = v_requested,
        bind_cursor = v_cursor,
        bind_digest = v_digest
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace
      AND g.export_job_id IS NULL
      AND g.bind_event_id IS NULL
      AND g.bind_requested_at IS NULL
      AND g.bind_cursor IS NULL
      AND g.bind_digest IS NULL
      AND g.state IN ('preparing', 'ready')
      AND g.origin_id = v_origin
      AND g.target_workspace_id = v_target
      AND g.evidence_ledger_id = v_ledger
      AND g.evidence_cursor = v_row_prepare
      AND v_cursor > g.evidence_cursor;
  ELSE
    UPDATE public.portability_transfer_gates AS g
    SET bind_cursor = v_cursor,
        bind_digest = v_digest
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace
      AND g.export_job_id = v_export
      AND g.bind_event_id = v_id
      AND g.bind_requested_at = v_requested
      AND g.bind_cursor IS NULL
      AND g.bind_digest IS NULL
      AND g.state IN ('preparing', 'ready')
      AND g.origin_id = v_origin
      AND g.target_workspace_id = v_target
      AND g.evidence_ledger_id = v_ledger
      AND g.evidence_cursor = v_row_prepare
      AND v_cursor > g.evidence_cursor;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer export binding receipt conflict'
      USING ERRCODE = '22023';
  END IF;

  RETURN true;
END;
$$;

ALTER FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_apply_export_binding(jsonb, jsonb) TO osc_job;

CREATE FUNCTION public.transfer_export_gate(p_job uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_hint uuid;
  v_gate uuid;
  v_drain jsonb;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_export_gate denied'
      USING ERRCODE = '42501';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND OR v_lifecycle IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '42501';
  END IF;

  SELECT j.requested_transfer_gate_id
  INTO v_hint
  FROM public.portability_jobs AS j
  WHERE j.id = p_job
    AND j.workspace_id = v_workspace
    AND j.kind = 'export'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_hint IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT g.id
  INTO v_gate
  FROM public.portability_transfer_gates AS g
  WHERE g.id = v_hint
    AND g.workspace_id = v_workspace
    AND g.state = 'ready'
    AND g.export_job_id = p_job
    AND g.origin_id IS NOT NULL
    AND g.evidence_ledger_id IS NOT NULL
    AND g.evidence_cursor IS NOT NULL
    AND g.evidence_digest IS NOT NULL
    AND g.evidence_event_id IS NOT NULL
    AND g.bind_event_id IS NOT NULL
    AND g.bind_requested_at IS NOT NULL
    AND g.bind_cursor IS NOT NULL
    AND g.bind_digest IS NOT NULL
    AND g.bind_cursor > g.evidence_cursor
  FOR SHARE;

  IF NOT FOUND OR v_gate IS DISTINCT FROM v_hint THEN
    RAISE EXCEPTION 'transfer export source gate is not bound'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.privacy_jobs AS p
    WHERE p.workspace_id = v_workspace
      AND p.state = 'preparing'
  ) THEN
    RAISE EXCEPTION 'transfer tombstone journal is still preparing'
      USING ERRCODE = '42501';
  END IF;

  v_drain := public.transfer_drain_status(v_gate);
  IF v_drain IS NULL
     OR jsonb_typeof(v_drain->'drained') IS DISTINCT FROM 'boolean'
     OR (v_drain->>'drained')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'transfer source is not drained'
      USING ERRCODE = '42501';
  END IF;

  RETURN v_gate;
END;
$$;

ALTER FUNCTION public.transfer_export_gate(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_export_gate(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_export_gate(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_export_gate(uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_export_gate(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_export_gate(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_export_gate(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_export_gate(uuid) TO osc_job;

GRANT EXECUTE ON FUNCTION public.transfer_drain_status(uuid) TO osc_privacy;

GRANT EXECUTE ON FUNCTION public.transfer_export_gate(uuid) TO osc_privacy;
CREATE OR REPLACE FUNCTION public.claim_portability_job()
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
    AND (j.requested_transfer_gate_id IS NULL OR j.phase = 'cleanup' OR EXISTS (
      SELECT 1 FROM public.portability_transfer_gates g
      WHERE g.id = j.requested_transfer_gate_id AND g.workspace_id = j.workspace_id
        AND g.export_job_id = j.id AND g.state = 'ready'
        AND g.evidence_cursor IS NOT NULL AND g.evidence_digest IS NOT NULL
        AND g.bind_cursor IS NOT NULL AND g.bind_digest IS NOT NULL
    ))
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
    AND (j.requested_transfer_gate_id IS NULL OR j.phase = 'cleanup' OR EXISTS (
      SELECT 1 FROM public.portability_transfer_gates g
      WHERE g.id = j.requested_transfer_gate_id AND g.workspace_id = j.workspace_id
        AND g.export_job_id = j.id AND g.state = 'ready'
        AND g.evidence_cursor IS NOT NULL AND g.evidence_digest IS NOT NULL
        AND g.bind_cursor IS NOT NULL AND g.bind_digest IS NOT NULL
    ))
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
CREATE OR REPLACE FUNCTION public.portability_export_pin_source(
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

  IF p_source_gate IS DISTINCT FROM public.transfer_export_gate(p_job) THEN
    RAISE EXCEPTION 'export gate is not active' USING ERRCODE = '42501';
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


  UPDATE public.portability_jobs q
  SET source_workspace_id = v_ws,
      source_origin_id = p_origin,
      source_ledger_id = p_ledger,
      required_from = p_required_from,
      through_cursor = p_cursor,
      through_digest = p_digest,
      source_gate_id = p_source_gate,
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

-- 046 additive: provenance archive object pin and retained transfer artifact proof.
-- Does not edit 001..045. Old provenance rows keep archive_object_id NULL.
-- No payload column and no backfill of historical receipts.

ALTER TABLE public.portability_export_provenance
  ADD COLUMN archive_object_id uuid;

CREATE FUNCTION public.portability_export_provenance_archive_object()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_source_gate uuid;
  v_verified jsonb;
  v_object uuid;
  v_hash text;
  v_bytes bigint;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF TG_OP IS DISTINCT FROM 'INSERT' THEN
    RAISE EXCEPTION 'provenance archive object is insert-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL OR NEW.artifact_id IS NULL OR NEW.workspace_id IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'export provenance is outside this workspace' USING ERRCODE = '42501';
  END IF;

  SELECT j.source_gate_id, j.export_verified
  INTO v_source_gate, v_verified
  FROM public.portability_jobs AS j
  WHERE j.id = NEW.artifact_id
    AND j.workspace_id = v_ws
    AND j.kind = 'export'
    AND j.export_verified IS NOT NULL
  FOR SHARE;

  IF NOT FOUND OR v_verified IS NULL OR jsonb_typeof(v_verified) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'export receipt is not verified' USING ERRCODE = '42501';
  END IF;

  v_hash := v_verified->>'hash';
  v_bytes := (v_verified->>'bytes')::bigint;
  IF v_verified->>'object_id' IS NULL
     OR v_verified->>'object_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'export receipt is not verified' USING ERRCODE = '42501';
  END IF;
  v_object := (v_verified->>'object_id')::uuid;

  IF v_source_gate IS DISTINCT FROM NEW.source_gate_id
     OR v_hash IS DISTINCT FROM NEW.archive_hash
     OR v_bytes IS DISTINCT FROM NEW.archive_bytes
     OR v_object IS NULL THEN
    RAISE EXCEPTION 'export receipt is not verified' USING ERRCODE = '42501';
  END IF;

  IF NEW.source_gate_id IS NOT NULL THEN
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

    PERFORM 1
    FROM public.portability_transfer_gates AS g
    WHERE g.id = NEW.source_gate_id
      AND g.workspace_id = v_ws
      AND g.export_job_id = NEW.artifact_id
      AND g.state = 'ready'
      AND g.origin_id IS NOT NULL
      AND g.evidence_ledger_id IS NOT NULL
      AND g.evidence_cursor IS NOT NULL
      AND g.evidence_digest IS NOT NULL
      AND g.evidence_event_id IS NOT NULL
      AND g.bind_event_id IS NOT NULL
      AND g.bind_requested_at IS NOT NULL
      AND g.bind_cursor IS NOT NULL
      AND g.bind_digest IS NOT NULL
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transfer export source gate is not bound' USING ERRCODE = '42501';
    END IF;
  END IF;

  NEW.archive_object_id := v_object;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.portability_export_provenance_archive_object() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.portability_export_provenance_archive_object() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.portability_export_provenance_archive_object() FROM osc_tenant;
REVOKE ALL ON FUNCTION public.portability_export_provenance_archive_object() FROM osc_job;
REVOKE ALL ON FUNCTION public.portability_export_provenance_archive_object() FROM osc_auth;
REVOKE ALL ON FUNCTION public.portability_export_provenance_archive_object() FROM osc_realtime;
REVOKE ALL ON FUNCTION public.portability_export_provenance_archive_object() FROM osc_privacy;

CREATE TRIGGER portability_export_provenance_archive_object
  BEFORE INSERT
  ON public.portability_export_provenance
  FOR EACH ROW
  EXECUTE FUNCTION public.portability_export_provenance_archive_object();

CREATE FUNCTION public.transfer_artifact_proof(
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

-- Additive finalization. Does not edit migrations 001..045 or prepare/bind SQL.
-- Source payload is not deleted. export/archive ids have no FK so the fence outlives job TTL.

ALTER TABLE public.workspaces
  DROP CONSTRAINT workspaces_lifecycle_check;

ALTER TABLE public.workspaces
  ADD CONSTRAINT workspaces_lifecycle_check
  CHECK (lifecycle IN ('active', 'importing', 'deleting', 'deleted', 'transferred'));

ALTER TABLE public.portability_transfer_gates
  ADD COLUMN final_event_id uuid,
  ADD COLUMN final_requested_at timestamptz,
  ADD COLUMN final_confirmation text,
  ADD COLUMN final_archive_object_id uuid,
  ADD COLUMN final_archive_hash text,
  ADD COLUMN final_replay_through jsonb,
  ADD COLUMN final_cursor numeric(20, 0),
  ADD COLUMN final_digest text;

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_final_identity_check
  CHECK (
    (
      final_event_id IS NULL
      AND final_requested_at IS NULL
      AND final_confirmation IS NULL
      AND final_archive_object_id IS NULL
      AND final_archive_hash IS NULL
      AND final_replay_through IS NULL
    )
    OR (
      final_event_id IS NOT NULL
      AND final_requested_at IS NOT NULL
      AND final_confirmation IS NOT NULL
      AND final_replay_through IS NOT NULL
      AND pg_catalog.isfinite(final_requested_at)
      AND final_confirmation IN ('local_verified', 'owner_attested_remote')
      AND final_archive_object_id IS NOT NULL
      AND final_archive_hash IS NOT NULL
      AND final_archive_hash ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(final_replay_through) = 'object'
      AND octet_length(final_replay_through::text) <= 512
      AND final_replay_through ? 'cursor'
      AND final_replay_through ? 'digest'
      AND (final_replay_through - 'cursor' - 'digest') = '{}'::jsonb
      AND jsonb_typeof(final_replay_through->'cursor') = 'string'
      AND jsonb_typeof(final_replay_through->'digest') = 'string'
      AND (final_replay_through->>'cursor') ~ '^(0|[1-9][0-9]{0,19})$'
      AND (final_replay_through->>'cursor')::numeric <= 18446744073709551615
      AND (final_replay_through->>'digest') ~ '^[0-9a-f]{64}$'
    )
  );

ALTER TABLE public.portability_transfer_gates
  ADD CONSTRAINT portability_transfer_gates_final_receipt_check
  CHECK (
    (
      final_cursor IS NULL
      AND final_digest IS NULL
    )
    OR (
      final_cursor IS NOT NULL
      AND final_digest IS NOT NULL
      AND bind_cursor IS NOT NULL
      AND final_cursor > bind_cursor
      AND final_cursor <= 18446744073709551615
      AND final_cursor = trunc(final_cursor)
      AND final_digest ~ '^[0-9a-f]{64}$'
    )
  );

CREATE FUNCTION public.transfer_target_receipt(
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
  v_auth jsonb;
  v_receipt jsonb;
  v_quota jsonb;
  v_bytes text;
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

  v_auth := j.import_authority;
  v_receipt := j.import_activation_receipt;
  v_quota := j.protocol_quota;

  IF NOT FOUND
     OR j.kind IS DISTINCT FROM 'import'
     OR j.state IS DISTINCT FROM 'completed'
     OR j.phase IS DISTINCT FROM 'done'
     OR j.archive_hash IS DISTINCT FROM p_hash
     OR j.quota_reservation_id IS NULL
     OR v_auth IS NULL
     OR jsonb_typeof(v_auth) IS DISTINCT FROM 'object'
     OR v_receipt IS NULL
     OR jsonb_typeof(v_receipt) IS DISTINCT FROM 'object'
     OR v_quota IS NULL
     OR jsonb_typeof(v_quota) IS DISTINCT FROM 'object' THEN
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
     OR v_receipt->>'fence' IS DISTINCT FROM j.fence::text
     OR v_receipt->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text
     OR v_receipt->>'archiveHash' IS DISTINCT FROM p_hash
     OR v_bytes IS NULL
     OR v_bytes !~ '^(0|[1-9][0-9]{0,18})$'
     OR v_quota->>'state' IS DISTINCT FROM 'committed'
     OR v_quota->>'boundArchiveHash' IS DISTINCT FROM p_hash
     OR v_quota->>'actualBytes' IS DISTINCT FROM v_bytes
     OR v_quota->>'reservationId' IS DISTINCT FROM j.quota_reservation_id::text THEN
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
    'job_id', to_jsonb(j.id),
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

CREATE FUNCTION public.transfer_finalize_context(
  p_gate uuid,
  p_artifact uuid,
  p_object uuid,
  p_hash text,
  p_target uuid,
  p_member uuid,
  p_user text,
  p_confirmation text,
  p_through jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  g public.portability_transfer_gates%ROWTYPE;
  v_proof jsonb;
  v_cursor text;
  v_digest text;
  v_event uuid;
  v_requested timestamptz;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_gate IS NULL
     OR p_artifact IS NULL
     OR p_object IS NULL
     OR p_target IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$'
     OR p_confirmation IS NULL
     OR p_confirmation NOT IN ('local_verified', 'owner_attested_remote')
     OR p_target = v_ws
     OR p_through IS NULL
     OR jsonb_typeof(p_through) IS DISTINCT FROM 'object'
     OR (
       SELECT coalesce(jsonb_agg(k ORDER BY k COLLATE "C"), '[]'::jsonb)
       FROM jsonb_object_keys(p_through) AS k
     ) IS DISTINCT FROM '["cursor","digest"]'::jsonb
     OR jsonb_typeof(p_through->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_through->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
  END IF;

  v_cursor := p_through->>'cursor';
  v_digest := p_through->>'digest';
  IF v_cursor !~ '^(0|[1-9][0-9]{0,19})$'
     OR v_cursor::numeric > 18446744073709551615
     OR v_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO g
  FROM public.portability_transfer_gates AS gate
  WHERE gate.id = p_gate
    AND gate.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND
     OR g.target_workspace_id IS DISTINCT FROM p_target
     OR g.export_job_id IS DISTINCT FROM p_artifact
     OR g.state NOT IN ('ready', 'finalized')
     OR g.origin_id IS NULL
     OR g.evidence_ledger_id IS NULL
     OR g.evidence_cursor IS NULL
     OR g.evidence_digest IS NULL
     OR g.evidence_event_id IS NULL
     OR g.bind_event_id IS NULL
     OR g.bind_requested_at IS NULL
     OR g.bind_cursor IS NULL
     OR g.bind_digest IS NULL THEN
    RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
  END IF;

  IF g.final_event_id IS NOT NULL THEN
    IF g.final_confirmation IS DISTINCT FROM p_confirmation
       OR g.final_archive_object_id IS DISTINCT FROM p_object
       OR g.final_archive_hash IS DISTINCT FROM p_hash THEN
      RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF g.state IS DISTINCT FROM 'ready' THEN
      RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
    END IF;

    v_proof := public.transfer_artifact_proof(p_gate, p_artifact, p_object, p_hash, p_target);
    IF v_proof->>'artifact_id' IS DISTINCT FROM p_artifact::text
       OR v_proof->>'archive_object_id' IS DISTINCT FROM p_object::text
       OR v_proof->>'archive_hash' IS DISTINCT FROM p_hash
       OR v_proof->>'workspace_id' IS DISTINCT FROM v_ws::text
       OR v_proof->>'target_workspace_id' IS DISTINCT FROM p_target::text
       OR v_proof->>'source_gate_id' IS DISTINCT FROM p_gate::text THEN
      RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
    END IF;

    v_event := pg_catalog.gen_random_uuid();
    v_requested := pg_catalog.clock_timestamp();

    UPDATE public.portability_transfer_gates AS gate
    SET final_event_id = v_event,
        final_requested_at = v_requested,
        final_confirmation = p_confirmation,
        final_archive_object_id = p_object,
        final_archive_hash = p_hash,
        final_replay_through = jsonb_build_object('cursor', v_cursor, 'digest', v_digest)
    WHERE gate.id = p_gate
      AND gate.workspace_id = v_ws
      AND gate.state = 'ready'
      AND gate.final_event_id IS NULL
      AND gate.final_requested_at IS NULL
      AND gate.final_confirmation IS NULL
      AND gate.final_archive_object_id IS NULL
      AND gate.final_archive_hash IS NULL
      AND gate.final_replay_through IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transfer_finalize_context denied' USING ERRCODE = '42501';
    END IF;

    g.final_event_id := v_event;
    g.final_requested_at := v_requested;
    g.final_confirmation := p_confirmation;
    g.final_archive_object_id := p_object;
    g.final_archive_hash := p_hash;
    g.final_replay_through := jsonb_build_object('cursor', v_cursor, 'digest', v_digest);
  END IF;

  RETURN jsonb_build_object(
    'version', to_jsonb(1),
    'action', to_jsonb('finalize'::text),
    'id', to_jsonb(g.final_event_id),
    'origin_id', to_jsonb(g.origin_id),
    'workspace_id', to_jsonb(v_ws),
    'target_workspace_id', to_jsonb(g.target_workspace_id),
    'gate_id', to_jsonb(p_gate),
    'requested_at', to_jsonb(
      to_char(g.final_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ),
    'export_job_id', to_jsonb(g.export_job_id),
    'archive_object_id', to_jsonb(g.final_archive_object_id),
    'archive_hash', to_jsonb(g.final_archive_hash),
    'confirmation', to_jsonb(g.final_confirmation),
    'replay_through', g.final_replay_through
  );
END;
$$;

ALTER FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) TO osc_job;

CREATE FUNCTION public.transfer_apply_finalization(p_intent jsonb, p_receipt jsonb)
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
  v_object uuid;
  v_hash text;
  v_confirmation text;
  v_requested_text text;
  v_requested timestamptz;
  v_cut_cursor text;
  v_cut_digest text;
  v_ledger uuid;
  v_cursor_text text;
  v_cursor numeric(20, 0);
  v_digest text;
  g public.portability_transfer_gates%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer_apply_finalization denied' USING ERRCODE = '42501';
  END IF;

  IF p_intent IS NULL
     OR jsonb_typeof(p_intent) IS DISTINCT FROM 'object'
     OR p_receipt IS NULL
     OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object'
     OR octet_length(p_intent::text) > 4096
     OR octet_length(p_receipt::text) > 1024 THEN
    RAISE EXCEPTION 'transfer finalization shape is invalid' USING ERRCODE = '22023';
  END IF;

  IF (
    SELECT coalesce(jsonb_agg(k ORDER BY k COLLATE "C"), '[]'::jsonb)
    FROM jsonb_object_keys(p_intent) AS k
  ) IS DISTINCT FROM
    '["action","archive_hash","archive_object_id","confirmation","export_job_id","gate_id","id","origin_id","replay_through","requested_at","target_workspace_id","version","workspace_id"]'::jsonb
  OR (
    SELECT coalesce(jsonb_agg(k ORDER BY k COLLATE "C"), '[]'::jsonb)
    FROM jsonb_object_keys(p_receipt) AS k
  ) IS DISTINCT FROM '["cursor","digest","ledger_id"]'::jsonb
  OR jsonb_typeof(p_intent->'replay_through') IS DISTINCT FROM 'object'
  OR (
    SELECT coalesce(jsonb_agg(k ORDER BY k COLLATE "C"), '[]'::jsonb)
    FROM jsonb_object_keys(p_intent->'replay_through') AS k
  ) IS DISTINCT FROM '["cursor","digest"]'::jsonb THEN
    RAISE EXCEPTION 'transfer finalization shape is invalid' USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_intent->'version') IS DISTINCT FROM 'number'
     OR p_intent->'version' IS DISTINCT FROM '1'::jsonb
     OR p_intent->>'action' IS DISTINCT FROM 'finalize'
     OR jsonb_typeof(p_intent->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'origin_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'target_workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'gate_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'archive_object_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'archive_hash') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'confirmation') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'requested_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'replay_through'->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'replay_through'->'digest') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'ledger_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer finalization shape is invalid' USING ERRCODE = '22023';
  END IF;

  IF (p_intent->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'origin_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'target_workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'gate_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'export_job_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'archive_object_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'archive_hash') !~ '^[0-9a-f]{64}$'
     OR (p_intent->>'confirmation') NOT IN ('local_verified', 'owner_attested_remote')
     OR (p_intent->>'requested_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$'
     OR (p_intent->'replay_through'->>'cursor') !~ '^(0|[1-9][0-9]{0,19})$'
     OR (p_intent->'replay_through'->>'digest') !~ '^[0-9a-f]{64}$'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]{0,19}$'
     OR (p_receipt->>'digest') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer finalization scalars are invalid' USING ERRCODE = '22023';
  END IF;

  v_id := (p_intent->>'id')::uuid;
  v_origin := (p_intent->>'origin_id')::uuid;
  v_source := (p_intent->>'workspace_id')::uuid;
  v_target := (p_intent->>'target_workspace_id')::uuid;
  v_gate := (p_intent->>'gate_id')::uuid;
  v_export := (p_intent->>'export_job_id')::uuid;
  v_object := (p_intent->>'archive_object_id')::uuid;
  v_hash := p_intent->>'archive_hash';
  v_confirmation := p_intent->>'confirmation';
  v_requested_text := p_intent->>'requested_at';
  v_cut_cursor := p_intent->'replay_through'->>'cursor';
  v_cut_digest := p_intent->'replay_through'->>'digest';
  v_ledger := (p_receipt->>'ledger_id')::uuid;
  v_cursor_text := p_receipt->>'cursor';
  v_cursor := v_cursor_text::numeric;
  v_digest := p_receipt->>'digest';

  IF v_source = v_target
     OR v_cut_cursor::numeric > 18446744073709551615
     OR v_cursor < 1
     OR v_cursor > 18446744073709551615
     OR v_cursor <> trunc(v_cursor)
     OR v_cursor::text IS DISTINCT FROM v_cursor_text THEN
    RAISE EXCEPTION 'transfer finalization scalars are invalid' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_requested := v_requested_text::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transfer finalization scalars are invalid' USING ERRCODE = '22023';
  END;

  IF v_requested IS NULL
     OR to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text THEN
    RAISE EXCEPTION 'transfer finalization scalars are invalid' USING ERRCODE = '22023';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL OR v_source IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'transfer finalization is outside this workspace' USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
    INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_ws
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer finalization is outside this workspace' USING ERRCODE = '42501';
  END IF;

  IF v_lifecycle IN ('deleting', 'deleted') THEN
    RETURN false;
  END IF;

  IF v_lifecycle NOT IN ('active', 'transferred') THEN
    RAISE EXCEPTION 'transfer finalization is outside this workspace' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO g
  FROM public.portability_transfer_gates AS gate
  WHERE gate.id = v_gate
    AND gate.workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer finalization gate is missing' USING ERRCODE = '42501';
  END IF;

  IF g.state IN ('canceled', 'erased') THEN
    RETURN false;
  END IF;

  IF g.state NOT IN ('preparing', 'ready', 'finalized')
     OR g.origin_id IS DISTINCT FROM v_origin
     OR g.target_workspace_id IS DISTINCT FROM v_target
     OR g.export_job_id IS DISTINCT FROM v_export
     OR g.evidence_ledger_id IS NULL
     OR g.evidence_ledger_id IS DISTINCT FROM v_ledger
     OR g.evidence_cursor IS NULL
     OR g.evidence_digest IS NULL
     OR g.evidence_event_id IS NULL
     OR g.bind_event_id IS NULL
     OR g.bind_requested_at IS NULL
     OR g.bind_cursor IS NULL
     OR g.bind_digest IS NULL
     OR v_cursor <= g.bind_cursor THEN
    RAISE EXCEPTION 'transfer finalization conflict' USING ERRCODE = '22023';
  END IF;

  IF g.final_event_id IS NOT NULL THEN
    IF g.final_event_id IS DISTINCT FROM v_id
       OR g.final_requested_at IS DISTINCT FROM v_requested
       OR to_char(g.final_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          IS DISTINCT FROM v_requested_text
       OR g.final_confirmation IS DISTINCT FROM v_confirmation
       OR g.final_archive_object_id IS DISTINCT FROM v_object
       OR g.final_archive_hash IS DISTINCT FROM v_hash
       OR g.final_replay_through IS DISTINCT FROM jsonb_build_object('cursor', v_cut_cursor, 'digest', v_cut_digest) THEN
      RAISE EXCEPTION 'transfer finalization conflict' USING ERRCODE = '22023';
    END IF;
    IF g.final_cursor IS NOT NULL THEN
      IF g.state IS DISTINCT FROM 'finalized'
         OR g.final_cursor IS DISTINCT FROM v_cursor
         OR g.final_digest IS DISTINCT FROM v_digest THEN
        RAISE EXCEPTION 'transfer finalization conflict' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  IF g.final_cursor IS NULL OR g.state IS DISTINCT FROM 'finalized' THEN
    UPDATE public.portability_transfer_gates AS gate
    SET final_event_id = v_id,
        final_requested_at = v_requested,
        final_confirmation = v_confirmation,
        final_archive_object_id = v_object,
        final_archive_hash = v_hash,
        final_replay_through = jsonb_build_object('cursor', v_cut_cursor, 'digest', v_cut_digest),
        final_cursor = v_cursor,
        final_digest = v_digest,
        state = 'finalized'
    WHERE gate.id = v_gate
      AND gate.workspace_id = v_ws
      AND gate.origin_id = v_origin
      AND gate.target_workspace_id = v_target
      AND gate.export_job_id = v_export
      AND gate.evidence_ledger_id = v_ledger
      AND gate.bind_cursor IS NOT NULL
      AND v_cursor > gate.bind_cursor
      AND gate.state IN ('preparing', 'ready', 'finalized')
      AND (
        gate.final_event_id IS NULL
        OR (
          gate.final_event_id = v_id
          AND gate.final_requested_at = v_requested
          AND gate.final_confirmation = v_confirmation
          AND gate.final_archive_object_id = v_object
          AND gate.final_archive_hash = v_hash
          AND gate.final_replay_through = jsonb_build_object('cursor', v_cut_cursor, 'digest', v_cut_digest)
          AND gate.final_cursor IS NULL
        )
      );

    IF NOT FOUND THEN
      RAISE EXCEPTION 'transfer finalization conflict' USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.workspaces AS w
  SET lifecycle = 'transferred'
  WHERE w.id = v_ws
    AND w.lifecycle = 'active';

  RETURN true;
END;
$$;

ALTER FUNCTION public.transfer_apply_finalization(jsonb, jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_apply_finalization(jsonb, jsonb) TO osc_job;

CREATE FUNCTION public.transfer_owner_metadata(
  p_gate uuid,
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
  v_lifecycle text;
  g public.portability_transfer_gates%ROWTYPE;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' OR session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer_owner_metadata denied' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_gate IS NULL OR p_member IS NULL OR p_user IS NULL THEN
    RAISE EXCEPTION 'transfer_owner_metadata denied' USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
    INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle IN ('active', 'transferred')
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer_owner_metadata denied' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'transfer_owner_metadata denied' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO g
  FROM public.portability_transfer_gates AS gate
  WHERE gate.id = p_gate
    AND gate.workspace_id = v_ws
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer_owner_metadata denied' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'gate_id', to_jsonb(g.id),
    'state', to_jsonb(g.state),
    'target_workspace_id', to_jsonb(g.target_workspace_id),
    'artifact_id', to_jsonb(g.export_job_id),
    'confirmation', to_jsonb(g.final_confirmation),
    'lifecycle', to_jsonb(v_lifecycle)
  );
END;
$$;

ALTER FUNCTION public.transfer_owner_metadata(uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_owner_metadata(uuid, uuid, text) TO osc_tenant;

GRANT EXECUTE ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) TO osc_privacy;

CREATE OR REPLACE FUNCTION public.transfer_apply_evidence(p_intent jsonb, p_receipt jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
  v_lifecycle text;
  v_id uuid;
  v_origin uuid;
  v_source uuid;
  v_target uuid;
  v_gate uuid;
  v_requested_text text;
  v_requested timestamptz;
  v_ledger uuid;
  v_cursor_text text;
  v_cursor numeric(20, 0);
  v_digest text;
  v_row_workspace uuid;
  v_row_target uuid;
  v_row_state text;
  v_row_created timestamptz;
  v_row_origin uuid;
  v_row_ledger uuid;
  v_row_cursor numeric(20, 0);
  v_row_digest text;
  v_row_event uuid;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_apply_evidence denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_intent IS NULL
     OR jsonb_typeof(p_intent) IS DISTINCT FROM 'object'
     OR p_receipt IS NULL
     OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'transfer evidence shape is invalid'
      USING ERRCODE = '22023';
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
    RAISE EXCEPTION 'transfer evidence shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_intent->'version') IS DISTINCT FROM 'number'
     OR p_intent->'version' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(p_intent->'action') IS DISTINCT FROM 'string'
     OR p_intent->>'action' IS DISTINCT FROM 'prepare'
     OR jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_object_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_hash') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'confirmation') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'origin_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'target_workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'gate_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'requested_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'ledger_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer evidence shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF (p_intent->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'origin_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'target_workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'gate_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]{0,19}$'
     OR (p_receipt->>'digest') !~ '^[0-9a-f]{64}$'
     OR (p_intent->>'requested_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$' THEN
    RAISE EXCEPTION 'transfer evidence scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_id := (p_intent->>'id')::uuid;
  v_origin := (p_intent->>'origin_id')::uuid;
  v_source := (p_intent->>'workspace_id')::uuid;
  v_target := (p_intent->>'target_workspace_id')::uuid;
  v_gate := (p_intent->>'gate_id')::uuid;
  v_ledger := (p_receipt->>'ledger_id')::uuid;
  v_cursor_text := p_receipt->>'cursor';
  v_cursor := v_cursor_text::numeric;
  v_digest := p_receipt->>'digest';
  v_requested_text := p_intent->>'requested_at';

  IF v_id IS DISTINCT FROM v_gate
     OR v_source = v_target
     OR v_cursor < 1
     OR v_cursor > 18446744073709551615 THEN
    RAISE EXCEPTION 'transfer evidence scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_requested := v_requested_text::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transfer evidence scalars are invalid'
        USING ERRCODE = '22023';
  END;

  IF v_requested IS NULL
     OR NOT pg_catalog.isfinite(v_requested)
     OR to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text
     OR v_requested > pg_catalog.clock_timestamp() + interval '5 seconds' THEN
    RAISE EXCEPTION 'transfer evidence scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR v_source IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_lifecycle IN ('deleting', 'deleted') THEN
    RETURN false;
  END IF;

  IF v_lifecycle NOT IN ('active', 'transferred') THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.workspace_id,
    g.target_workspace_id,
    g.state,
    g.created_at,
    g.origin_id,
    g.evidence_ledger_id,
    g.evidence_cursor,
    g.evidence_digest,
    g.evidence_event_id
  INTO
    v_row_workspace,
    v_row_target,
    v_row_state,
    v_row_created,
    v_row_origin,
    v_row_ledger,
    v_row_cursor,
    v_row_digest,
    v_row_event
  FROM public.portability_transfer_gates AS g
  WHERE g.id = v_gate
  FOR UPDATE;

  IF FOUND AND v_row_workspace IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF NOT FOUND THEN
    INSERT INTO public.portability_transfer_gates (
      id,
      workspace_id,
      target_workspace_id,
      state,
      created_at,
      origin_id,
      evidence_ledger_id,
      evidence_cursor,
      evidence_digest,
      evidence_event_id
    ) VALUES (
      v_gate,
      v_workspace,
      v_target,
      'preparing',
      v_requested,
      v_origin,
      v_ledger,
      v_cursor,
      v_digest,
      v_id
    );
    RETURN true;
  END IF;

  IF v_row_target IS DISTINCT FROM v_target
     OR v_row_created IS DISTINCT FROM v_requested
     OR to_char(v_row_created AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text THEN
    RAISE EXCEPTION 'transfer gate identity conflict'
      USING ERRCODE = '23505';
  END IF;

  IF v_row_state IN ('erased', 'canceled', 'finalized') THEN
    RETURN false;
  END IF;

  IF v_row_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_row_origin IS NULL THEN
    UPDATE public.portability_transfer_gates AS g
    SET origin_id = v_origin,
        evidence_ledger_id = v_ledger,
        evidence_cursor = v_cursor,
        evidence_digest = v_digest,
        evidence_event_id = v_id
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace
      AND g.origin_id IS NULL
      AND g.evidence_ledger_id IS NULL
      AND g.evidence_cursor IS NULL
      AND g.evidence_digest IS NULL
      AND g.evidence_event_id IS NULL
      AND g.state IN ('preparing', 'ready');

    IF FOUND THEN
      RETURN true;
    END IF;

    SELECT
      g.origin_id,
      g.evidence_ledger_id,
      g.evidence_cursor,
      g.evidence_digest,
      g.evidence_event_id,
      g.state
    INTO
      v_row_origin,
      v_row_ledger,
      v_row_cursor,
      v_row_digest,
      v_row_event,
      v_row_state
    FROM public.portability_transfer_gates AS g
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace;

    IF v_row_state IN ('erased', 'canceled', 'finalized') THEN
      RETURN false;
    END IF;
  END IF;

  IF v_row_origin IS DISTINCT FROM v_origin
     OR v_row_ledger IS DISTINCT FROM v_ledger
     OR v_row_cursor IS DISTINCT FROM v_cursor
     OR v_row_digest IS DISTINCT FROM v_digest
     OR v_row_event IS DISTINCT FROM v_id THEN
    RAISE EXCEPTION 'transfer evidence receipt conflict'
      USING ERRCODE = '22023';
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.transfer_apply_export_binding(p_intent jsonb, p_receipt jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace uuid;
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
  v_row_target uuid;
  v_row_state text;
  v_row_origin uuid;
  v_row_ledger uuid;
  v_row_prepare numeric(20, 0);
  v_row_export uuid;
  v_row_event uuid;
  v_row_requested timestamptz;
  v_row_cursor numeric(20, 0);
  v_row_digest text;
  v_job_hint uuid;
  v_job_kind text;
  v_job_workspace uuid;
  v_job_found boolean := false;
  v_expected_event uuid;
  v_expected_export uuid;
  v_expected_requested text;
  v_expected jsonb;
BEGIN
  IF session_user <> 'osc_job' THEN
    RAISE EXCEPTION 'transfer_apply_export_binding denied'
      USING ERRCODE = '42501';
  END IF;

  IF p_intent IS NULL
     OR jsonb_typeof(p_intent) IS DISTINCT FROM 'object'
     OR p_receipt IS NULL
     OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object'
     OR octet_length(p_intent::text) > 4096
     OR octet_length(p_receipt::text) > 1024 THEN
    RAISE EXCEPTION 'transfer export binding shape is invalid'
      USING ERRCODE = '22023';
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
    RAISE EXCEPTION 'transfer export binding shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_intent->'version') IS DISTINCT FROM 'number'
     OR p_intent->'version' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(p_intent->'action') IS DISTINCT FROM 'string'
     OR p_intent->>'action' IS DISTINCT FROM 'bind'
     OR jsonb_typeof(p_intent->'archive_object_id') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'archive_hash') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'confirmation') IS DISTINCT FROM 'null'
     OR jsonb_typeof(p_intent->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'origin_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'target_workspace_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'gate_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'export_job_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_intent->'requested_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'ledger_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'cursor') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_receipt->'digest') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'transfer export binding shape is invalid'
      USING ERRCODE = '22023';
  END IF;

  IF (p_intent->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'origin_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'target_workspace_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'gate_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_intent->>'export_job_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'ledger_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR (p_receipt->>'cursor') !~ '^[1-9][0-9]{0,19}$'
     OR (p_receipt->>'digest') !~ '^[0-9a-f]{64}$'
     OR (p_intent->>'requested_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$' THEN
    RAISE EXCEPTION 'transfer export binding scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_id := (p_intent->>'id')::uuid;
  v_origin := (p_intent->>'origin_id')::uuid;
  v_source := (p_intent->>'workspace_id')::uuid;
  v_target := (p_intent->>'target_workspace_id')::uuid;
  v_gate := (p_intent->>'gate_id')::uuid;
  v_export := (p_intent->>'export_job_id')::uuid;
  v_ledger := (p_receipt->>'ledger_id')::uuid;
  v_cursor_text := p_receipt->>'cursor';
  v_cursor := v_cursor_text::numeric;
  v_digest := p_receipt->>'digest';
  v_requested_text := p_intent->>'requested_at';

  IF v_source = v_target
     OR v_cursor < 1
     OR v_cursor > 18446744073709551615
     OR v_cursor <> trunc(v_cursor) THEN
    RAISE EXCEPTION 'transfer export binding scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_requested := v_requested_text::timestamptz;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transfer export binding scalars are invalid'
        USING ERRCODE = '22023';
  END;

  IF v_requested IS NULL
     OR v_requested <> v_requested
     OR v_requested = 'infinity'::timestamptz
     OR v_requested = '-infinity'::timestamptz
     OR to_char(v_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        IS DISTINCT FROM v_requested_text
     OR v_requested > pg_catalog.clock_timestamp() + interval '5 seconds' THEN
    RAISE EXCEPTION 'transfer export binding scalars are invalid'
      USING ERRCODE = '22023';
  END IF;

  v_workspace := public.tenant_id();
  IF v_workspace IS NULL OR v_source IS DISTINCT FROM v_workspace THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  SELECT w.lifecycle
  INTO v_lifecycle
  FROM public.workspaces AS w
  WHERE w.id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_lifecycle IN ('deleting', 'deleted') THEN
    RETURN false;
  END IF;

  IF v_lifecycle NOT IN ('active', 'transferred') THEN
    RAISE EXCEPTION 'transfer source workspace is not active'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    g.target_workspace_id,
    g.state,
    g.origin_id,
    g.evidence_ledger_id,
    g.evidence_cursor,
    g.export_job_id,
    g.bind_event_id,
    g.bind_requested_at,
    g.bind_cursor,
    g.bind_digest
  INTO
    v_row_target,
    v_row_state,
    v_row_origin,
    v_row_ledger,
    v_row_prepare,
    v_row_export,
    v_row_event,
    v_row_requested,
    v_row_cursor,
    v_row_digest
  FROM public.portability_transfer_gates AS g
  WHERE g.id = v_gate
    AND g.workspace_id = v_workspace
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_row_state IN ('canceled', 'erased', 'finalized') THEN
    RETURN false;
  END IF;

  IF v_row_state NOT IN ('preparing', 'ready') THEN
    RAISE EXCEPTION 'transfer gate is outside this workspace'
      USING ERRCODE = '42501';
  END IF;

  IF v_row_origin IS NULL
     OR v_row_ledger IS NULL
     OR v_row_prepare IS NULL
     OR v_row_origin IS DISTINCT FROM v_origin
     OR v_row_target IS DISTINCT FROM v_target
     OR v_row_ledger IS DISTINCT FROM v_ledger
     OR v_cursor <= v_row_prepare
     OR v_cursor > 18446744073709551615 THEN
    RAISE EXCEPTION 'transfer export binding receipt conflict'
      USING ERRCODE = '22023';
  END IF;

  SELECT
    j.requested_transfer_gate_id,
    j.kind,
    j.workspace_id
  INTO
    v_job_hint,
    v_job_kind,
    v_job_workspace
  FROM public.portability_jobs AS j
  WHERE j.id = v_export
  FOR SHARE;

  v_job_found := FOUND;
  IF v_job_found
     AND (
       v_job_workspace IS DISTINCT FROM v_workspace
       OR v_job_kind IS DISTINCT FROM 'export'
       OR v_job_hint IS DISTINCT FROM v_gate
     ) THEN
    RAISE EXCEPTION 'transfer export binding job mismatch'
      USING ERRCODE = '23505';
  END IF;

  IF v_row_export IS NOT NULL AND v_row_export IS DISTINCT FROM v_export THEN
    RAISE EXCEPTION 'transfer export binding job mismatch'
      USING ERRCODE = '23505';
  END IF;

  IF v_row_event IS NULL THEN
    v_expected_event := v_id;
    v_expected_export := v_export;
    v_expected_requested := v_requested_text;
  ELSE
    IF v_row_export IS DISTINCT FROM v_export
       OR v_row_event IS DISTINCT FROM v_id
       OR v_row_requested IS DISTINCT FROM v_requested
       OR to_char(v_row_requested AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          IS DISTINCT FROM v_requested_text THEN
      RAISE EXCEPTION 'transfer export binding identity conflict'
        USING ERRCODE = '23505';
    END IF;
    v_expected_event := v_row_event;
    v_expected_export := v_row_export;
    v_expected_requested := to_char(
      v_row_requested AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
    );
  END IF;

  v_expected := jsonb_build_object(
    'action', 'bind',
    'archive_hash', NULL,
    'archive_object_id', NULL,
    'confirmation', NULL,
    'export_job_id', v_expected_export,
    'gate_id', v_gate,
    'id', v_expected_event,
    'origin_id', v_row_origin,
    'requested_at', v_expected_requested,
    'target_workspace_id', v_row_target,
    'version', 1,
    'workspace_id', v_workspace
  );

  IF p_intent IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'transfer export binding intent conflict'
      USING ERRCODE = '22023';
  END IF;

  IF v_row_cursor IS NOT NULL THEN
    IF v_row_cursor IS DISTINCT FROM v_cursor
       OR v_row_digest IS DISTINCT FROM v_digest THEN
      RAISE EXCEPTION 'transfer export binding receipt conflict'
        USING ERRCODE = '22023';
    END IF;
    RETURN true;
  END IF;

  IF v_row_event IS NULL THEN
    UPDATE public.portability_transfer_gates AS g
    SET export_job_id = v_export,
        bind_event_id = v_id,
        bind_requested_at = v_requested,
        bind_cursor = v_cursor,
        bind_digest = v_digest
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace
      AND g.export_job_id IS NULL
      AND g.bind_event_id IS NULL
      AND g.bind_requested_at IS NULL
      AND g.bind_cursor IS NULL
      AND g.bind_digest IS NULL
      AND g.state IN ('preparing', 'ready')
      AND g.origin_id = v_origin
      AND g.target_workspace_id = v_target
      AND g.evidence_ledger_id = v_ledger
      AND g.evidence_cursor = v_row_prepare
      AND v_cursor > g.evidence_cursor;
  ELSE
    UPDATE public.portability_transfer_gates AS g
    SET bind_cursor = v_cursor,
        bind_digest = v_digest
    WHERE g.id = v_gate
      AND g.workspace_id = v_workspace
      AND g.export_job_id = v_export
      AND g.bind_event_id = v_id
      AND g.bind_requested_at = v_requested
      AND g.bind_cursor IS NULL
      AND g.bind_digest IS NULL
      AND g.state IN ('preparing', 'ready')
      AND g.origin_id = v_origin
      AND g.target_workspace_id = v_target
      AND g.evidence_ledger_id = v_ledger
      AND g.evidence_cursor = v_row_prepare
      AND v_cursor > g.evidence_cursor;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer export binding receipt conflict'
      USING ERRCODE = '22023';
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.transfer_business_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old uuid;
  v_new uuid;
  v_privacy boolean := false;
  v_allow boolean := false;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'public.workspaces'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.memberships'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.sites'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_origins'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitors'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitor_sessions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.visitor_email_links'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.contacts'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversations'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.messages'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.message_dedup'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.command_idempotency'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversation_events'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.read_positions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.attachments'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.attachment_objects'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.portable_actors'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.invitations'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.tags'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.conversation_tags'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.canned_replies'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_sources'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_source_versions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.knowledge_chunks'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.business_schedules'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.service_cycles'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.csat_ratings'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_confirmed_resolutions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_engagement'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_ai_settings'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.site_identity_keys'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.identity_nonces'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.notification_preferences'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.push_subscriptions'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_budget_policies'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ai_credentials'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.api_tokens'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.webhook_endpoints'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.telegram_codes'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.telegram_connections'::regclass
     AND TG_RELID IS DISTINCT FROM 'public.ownership_transfers'::regclass THEN
    RAISE EXCEPTION 'transfer guard rejected relation'
      USING ERRCODE = '42501';
  END IF;

  IF TG_RELID = 'public.workspaces'::regclass THEN
    IF TG_OP = 'INSERT' THEN
      v_new := NEW.id;
    ELSIF TG_OP = 'UPDATE' THEN
      v_old := OLD.id;
      v_new := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
      v_old := OLD.id;
    ELSE
      RAISE EXCEPTION 'transfer guard rejected operation'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF TG_OP = 'INSERT' THEN
      v_new := NEW.workspace_id;
    ELSIF TG_OP = 'UPDATE' THEN
      v_old := OLD.workspace_id;
      v_new := NEW.workspace_id;
    ELSIF TG_OP = 'DELETE' THEN
      v_old := OLD.workspace_id;
    ELSE
      RAISE EXCEPTION 'transfer guard rejected operation'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Literal irreversible transition backed by an actual durable final receipt.
  IF TG_RELID = 'public.workspaces'::regclass AND TG_OP = 'UPDATE'
     AND current_user = 'osc_privacy' THEN
    IF OLD.lifecycle = 'active' AND NEW.lifecycle = 'transferred'
       AND (to_jsonb(OLD) - 'lifecycle') = (to_jsonb(NEW) - 'lifecycle')
       AND EXISTS (SELECT 1 FROM public.portability_transfer_gates g
         WHERE g.workspace_id = OLD.id AND g.state = 'finalized'
           AND g.final_cursor IS NOT NULL AND g.final_digest IS NOT NULL) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF current_user = 'osc_privacy' AND v_old IS NOT NULL THEN
    v_privacy := public.privacy_context_current(v_old) IS TRUE;
  END IF;

  IF TG_OP = 'DELETE' AND v_privacy THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND v_old IS NOT DISTINCT FROM v_new THEN
    IF v_privacy THEN
      RETURN NEW;
    END IF;

    IF current_user = 'osc_privacy' THEN
      IF TG_RELID = 'public.workspaces'::regclass THEN
        v_allow := (
            OLD.lifecycle = 'active'
            AND NEW.lifecycle = 'deleting'
            AND (to_jsonb(OLD) - 'lifecycle') = (to_jsonb(NEW) - 'lifecycle')
          )
          OR (
            OLD.pending_retention_days IS NOT NULL
            AND OLD.retention_delete_after <= pg_catalog.clock_timestamp()
            AND NEW.retention_days IS NOT DISTINCT FROM OLD.pending_retention_days
            AND NEW.pending_retention_days IS NULL
            AND NEW.retention_delete_after IS NULL
            AND (to_jsonb(OLD) - ARRAY[
              'retention_days',
              'pending_retention_days',
              'retention_delete_after'
            ]::text[])
              = (to_jsonb(NEW) - ARRAY[
              'retention_days',
              'pending_retention_days',
              'retention_delete_after'
            ]::text[])
          );
      ELSIF TG_RELID = 'public.visitors'::regclass THEN
        v_allow := (
            (
              OLD.deleted_at IS NULL
              AND NEW.deleted_at IS NOT NULL
              AND NEW.identity_version = OLD.identity_version + 1
            )
            OR (
              OLD.deleted_at IS NOT NULL
              AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at
              AND NEW.identity_version IS NOT DISTINCT FROM OLD.identity_version
            )
          )
          AND (to_jsonb(OLD) - ARRAY['deleted_at', 'identity_version']::text[])
            = (to_jsonb(NEW) - ARRAY['deleted_at', 'identity_version']::text[]);
      ELSIF TG_RELID = 'public.visitor_sessions'::regclass
         OR TG_RELID = 'public.visitor_email_links'::regclass THEN
        v_allow := OLD.revoked_at IS NULL
          AND NEW.revoked_at IS NOT NULL
          AND (to_jsonb(OLD) - 'revoked_at') = (to_jsonb(NEW) - 'revoked_at');
      ELSIF TG_RELID = 'public.conversations'::regclass THEN
        IF NEW.handling_version = OLD.handling_version + 1
           AND NEW.visibility_epoch = OLD.visibility_epoch + 1
           AND (to_jsonb(OLD) - ARRAY['handling_version', 'visibility_epoch']::text[])
             = (to_jsonb(NEW) - ARRAY['handling_version', 'visibility_epoch']::text[]) THEN
          v_allow := true;
        ELSIF NEW.visibility_epoch = OLD.visibility_epoch + 1
           AND (
             NEW.handling_version = OLD.handling_version
             OR NEW.handling_version = OLD.handling_version + 1
           )
           AND NEW.retention_floor >= OLD.retention_floor
           AND NEW.public_retention_floor >= OLD.public_retention_floor
           AND (
             NEW.retention_floor > OLD.retention_floor
             OR NEW.public_retention_floor > OLD.public_retention_floor
           )
           AND (to_jsonb(OLD) - ARRAY[
             'handling_version',
             'visibility_epoch',
             'retention_floor',
             'public_retention_floor'
           ]::text[])
             = (to_jsonb(NEW) - ARRAY[
             'handling_version',
             'visibility_epoch',
             'retention_floor',
             'public_retention_floor'
           ]::text[]) THEN
          v_allow := true;
        END IF;
      END IF;
    END IF;

    IF NOT v_allow AND TG_RELID = 'public.attachments'::regclass THEN
      IF OLD.state = 'processing'
         AND NEW.state = 'ready'
         AND NEW.ready_key IS NOT NULL
         AND (to_jsonb(OLD) - ARRAY[
           'state', 'ready_key', 'mime', 'byte_size', 'width', 'height', 'sha256', 'updated_at'
         ]::text[])
           = (to_jsonb(NEW) - ARRAY[
           'state', 'ready_key', 'mime', 'byte_size', 'width', 'height', 'sha256', 'updated_at'
         ]::text[])
         AND public.transfer_attachment_terminal(v_old, OLD.id, NEW.ready_key, 'process') THEN
        v_allow := true;
      ELSIF OLD.state = 'processing'
         AND NEW.state IN ('processing', 'rejected', 'deleting')
         AND (
           NEW.attempts IS NOT DISTINCT FROM OLD.attempts
           OR NEW.attempts = OLD.attempts + 1
         )
         AND (to_jsonb(OLD) - ARRAY['state', 'rejection_code', 'attempts', 'updated_at']::text[])
           = (to_jsonb(NEW) - ARRAY['state', 'rejection_code', 'attempts', 'updated_at']::text[])
         AND public.transfer_attachment_terminal(v_old, OLD.id, NULL, 'process') THEN
        v_allow := true;
      ELSIF OLD.state = 'deleting'
         AND NEW.state = 'deleted'
         AND NEW.ready_key IS NULL
         AND (to_jsonb(OLD) - ARRAY['state', 'ready_key']::text[])
           = (to_jsonb(NEW) - ARRAY['state', 'ready_key']::text[])
         AND public.transfer_attachment_terminal(v_old, OLD.id, NULL, 'gc') THEN
        v_allow := true;
      END IF;
    END IF;

    IF v_allow THEN
      RETURN NEW;
    END IF;
  END IF;

  PERFORM public.transfer_assert_unfenced(v_old, v_new);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

-- A finalized source remains Owner-erasable through a fixed capability.
CREATE OR REPLACE FUNCTION privacy_begin(p_intent jsonb, p_member uuid, p_user text, p_requester_hash text)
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
  PERFORM 1 FROM workspaces w WHERE id = v_ws AND (lifecycle = 'active' OR (lifecycle='transferred' AND v_intent.subject_kind='workspace' AND EXISTS(SELECT 1 FROM public.portability_transfer_gates g WHERE g.workspace_id=w.id AND g.state='finalized' AND g.final_cursor IS NOT NULL))) FOR UPDATE;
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


CREATE FUNCTION public.transfer_begin_cleanup(p_intent jsonb,p_member uuid,p_user text,p_requester_hash text,p_gate uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE v_ws uuid:=public.tenant_id();
BEGIN
 IF current_user<>'osc_privacy' OR session_user<>'osc_tenant' OR v_ws IS NULL OR p_intent->'subject' IS DISTINCT FROM '{"kind":"workspace"}'::jsonb THEN RAISE EXCEPTION 'cleanup denied' USING ERRCODE='42501';END IF;
 PERFORM 1 FROM workspaces WHERE id=v_ws AND lifecycle='transferred' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'cleanup denied' USING ERRCODE='42501';END IF;
 PERFORM 1 FROM memberships WHERE id=p_member AND workspace_id=v_ws AND user_id=p_user AND state='active' AND role='owner' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'cleanup denied' USING ERRCODE='42501';END IF;
 PERFORM 1 FROM portability_transfer_gates WHERE id=p_gate AND workspace_id=v_ws AND state='finalized' AND final_cursor IS NOT NULL FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'cleanup denied' USING ERRCODE='42501';END IF;
 RETURN public.privacy_begin(p_intent,p_member,p_user,p_requester_hash);
END $$;
ALTER FUNCTION public.transfer_begin_cleanup(jsonb,uuid,text,text,uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_begin_cleanup(jsonb,uuid,text,text,uuid) FROM PUBLIC,osc_tenant,osc_job,osc_auth,osc_realtime;
GRANT EXECUTE ON FUNCTION public.transfer_begin_cleanup(jsonb,uuid,text,text,uuid) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.privacy_begin(jsonb,uuid,text,text) TO osc_privacy;

-- Additive fragment: one-time transfer credentials and source enrollments.
-- osc_privacy owns the tables and definer functions. No raw token or requester identity.

CREATE TABLE public.portability_transfer_credentials (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id),
  gate_id uuid NOT NULL UNIQUE REFERENCES public.portability_transfer_gates (id) ON DELETE CASCADE,
  artifact_id uuid NOT NULL,
  archive_object_id uuid NOT NULL,
  archive_hash text NOT NULL,
  target_workspace_id uuid NOT NULL,
  token_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT portability_transfer_credentials_archive_hash_check
    CHECK (archive_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT portability_transfer_credentials_token_hash_check
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT portability_transfer_credentials_expiry_check
    CHECK (
      isfinite(created_at)
      AND isfinite(expires_at)
      AND created_at < expires_at
      AND expires_at <= created_at + interval '24 hours'
    )
);

ALTER TABLE public.portability_transfer_credentials OWNER TO osc_privacy;
ALTER TABLE public.portability_transfer_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_transfer_credentials FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.portability_transfer_credentials FROM PUBLIC;
REVOKE ALL ON TABLE public.portability_transfer_credentials FROM osc_tenant;
REVOKE ALL ON TABLE public.portability_transfer_credentials FROM osc_job;
REVOKE ALL ON TABLE public.portability_transfer_credentials FROM osc_auth;
REVOKE ALL ON TABLE public.portability_transfer_credentials FROM osc_realtime;

CREATE POLICY portability_transfer_credentials_privacy
  ON public.portability_transfer_credentials
  FOR ALL
  TO osc_privacy
  USING (true)
  WITH CHECK (true);

CREATE TABLE public.portability_transfer_enrollments (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL UNIQUE REFERENCES public.workspaces (id),
  config jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT portability_transfer_enrollments_config_check
    CHECK (
      jsonb_typeof(config) = 'object'
      AND pg_catalog.octet_length(config::text) <= 65536
    )
);

ALTER TABLE public.portability_transfer_enrollments OWNER TO osc_privacy;
ALTER TABLE public.portability_transfer_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portability_transfer_enrollments FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.portability_transfer_enrollments FROM PUBLIC;
REVOKE ALL ON TABLE public.portability_transfer_enrollments FROM osc_tenant;
REVOKE ALL ON TABLE public.portability_transfer_enrollments FROM osc_job;
REVOKE ALL ON TABLE public.portability_transfer_enrollments FROM osc_auth;
REVOKE ALL ON TABLE public.portability_transfer_enrollments FROM osc_realtime;

CREATE POLICY portability_transfer_enrollments_privacy
  ON public.portability_transfer_enrollments
  FOR ALL
  TO osc_privacy
  USING (true)
  WITH CHECK (true);

GRANT EXECUTE ON FUNCTION public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid) TO osc_privacy;

CREATE FUNCTION public.transfer_credential_issue(
  p_gate uuid,
  p_artifact uuid,
  p_object uuid,
  p_hash text,
  p_target uuid,
  p_member uuid,
  p_user text,
  p_id uuid,
  p_token_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_proof jsonb;
  v_created timestamptz;
  v_expires timestamptz;
  v_cred_ws uuid;
  v_rotated boolean := false;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer credential issue is job-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_gate IS NULL
     OR p_artifact IS NULL
     OR p_object IS NULL
     OR p_target IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_id IS NULL
     OR p_hash IS NULL
     OR p_token_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$'
     OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_target = v_ws THEN
    RAISE EXCEPTION 'transfer credential issue denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer credential issue denied' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'transfer credential issue denied' USING ERRCODE = '42501';
  END IF;

  v_proof := public.transfer_artifact_proof(p_gate, p_artifact, p_object, p_hash, p_target);
  IF v_proof->>'workspace_id' IS DISTINCT FROM v_ws::text
     OR v_proof->>'target_workspace_id' IS DISTINCT FROM p_target::text
     OR v_proof->>'artifact_id' IS DISTINCT FROM p_artifact::text
     OR v_proof->>'archive_object_id' IS DISTINCT FROM p_object::text
     OR v_proof->>'archive_hash' IS DISTINCT FROM p_hash
     OR v_proof->>'source_gate_id' IS DISTINCT FROM p_gate::text THEN
    RAISE EXCEPTION 'transfer credential issue denied' USING ERRCODE = '42501';
  END IF;

  SELECT c.workspace_id
  INTO v_cred_ws
  FROM public.portability_transfer_credentials AS c
  WHERE c.gate_id = p_gate
  FOR UPDATE;
  IF FOUND AND v_cred_ws IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'transfer credential issue denied' USING ERRCODE = '42501';
  END IF;
  v_rotated := FOUND;

  IF EXISTS (
    SELECT 1
    FROM public.portability_transfer_credentials AS c
    WHERE c.id = p_id
      AND c.gate_id IS DISTINCT FROM p_gate
  ) THEN
    RAISE EXCEPTION 'transfer credential issue denied' USING ERRCODE = '42501';
  END IF;

  IF v_rotated THEN
    DELETE FROM public.portability_transfer_credentials AS c
    WHERE c.gate_id = p_gate
      AND c.workspace_id = v_ws;
  END IF;

  v_created := clock_timestamp();
  v_expires := v_created + interval '24 hours';

  INSERT INTO public.portability_transfer_credentials (
    id,
    workspace_id,
    gate_id,
    artifact_id,
    archive_object_id,
    archive_hash,
    target_workspace_id,
    token_hash,
    created_at,
    expires_at
  ) VALUES (
    p_id,
    v_ws,
    p_gate,
    p_artifact,
    p_object,
    p_hash,
    p_target,
    p_token_hash,
    v_created,
    v_expires
  );

  RETURN pg_catalog.jsonb_build_object(
    'id', p_id,
    'expires_at', pg_catalog.to_char(v_expires AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );
END;
$$;

ALTER FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text) TO osc_job;

CREATE FUNCTION public.transfer_credential_resolve(
  p_id uuid,
  p_token_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_scope uuid;
  v_previous text := current_setting('app.workspace_id', true);
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer credential resolve denied' USING ERRCODE = '42501';
  END IF;

  IF p_id IS NULL
     OR p_token_hash IS NULL
     OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer credential resolve denied' USING ERRCODE = '42501';
  END IF;

  -- Only an authenticated opaque credential determines this temporary metadata scope.
  SELECT workspace_id INTO v_scope FROM public.portability_transfer_credentials
  WHERE id=p_id AND token_hash=p_token_hash AND expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'transfer credential resolve denied' USING ERRCODE='42501';END IF;
  PERFORM set_config('app.workspace_id',v_scope::text,true);

  SELECT
    c.workspace_id,
    c.gate_id,
    c.artifact_id,
    c.archive_object_id,
    c.archive_hash,
    c.target_workspace_id,
    c.expires_at
  INTO v_row
  FROM public.portability_transfer_credentials AS c
  JOIN public.workspaces AS w
    ON w.id = c.workspace_id
   AND w.lifecycle = 'active'
  JOIN public.portability_transfer_gates AS g
    ON g.id = c.gate_id
   AND g.workspace_id = c.workspace_id
   AND g.target_workspace_id = c.target_workspace_id
   AND g.export_job_id = c.artifact_id
   AND g.state = 'ready'
   AND g.origin_id IS NOT NULL
   AND g.evidence_ledger_id IS NOT NULL
   AND g.evidence_cursor IS NOT NULL
   AND g.evidence_digest IS NOT NULL
   AND g.evidence_event_id IS NOT NULL
   AND g.bind_event_id IS NOT NULL
   AND g.bind_requested_at IS NOT NULL
   AND g.bind_cursor IS NOT NULL
   AND g.bind_digest IS NOT NULL
  JOIN public.portability_export_provenance AS provenance
    ON provenance.artifact_id = c.artifact_id
   AND provenance.workspace_id = c.workspace_id
   AND provenance.archive_hash = c.archive_hash
   AND provenance.archive_object_id = c.archive_object_id
   AND provenance.source_gate_id = c.gate_id
   AND provenance.source_origin_id = g.origin_id
   AND provenance.source_ledger_id IS DISTINCT FROM g.evidence_ledger_id
   AND provenance.archive_bytes IS NOT NULL
   AND provenance.required_from IS NOT NULL
   AND provenance.through_cursor IS NOT NULL
   AND provenance.through_digest IS NOT NULL
   AND provenance.snapshot_at IS NOT NULL
  WHERE c.id = p_id
    AND c.token_hash = p_token_hash
    AND c.expires_at > clock_timestamp()
    AND NOT EXISTS (
      SELECT 1
      FROM public.privacy_jobs AS barrier
      WHERE barrier.workspace_id = c.workspace_id
        AND (
          barrier.state = 'preparing'
          OR barrier.subject_kind = 'workspace'
        )
    );

  PERFORM set_config('app.workspace_id',coalesce(v_previous,''),true);
  IF v_row.workspace_id IS NULL THEN
    RAISE EXCEPTION 'transfer credential resolve denied' USING ERRCODE = '42501';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'workspace_id', v_row.workspace_id,
    'gate_id', v_row.gate_id,
    'artifact_id', v_row.artifact_id,
    'archive_object_id', v_row.archive_object_id,
    'archive_hash', v_row.archive_hash,
    'target_workspace_id', v_row.target_workspace_id,
    'expires_at', pg_catalog.to_char(v_row.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.workspace_id',coalesce(v_previous,''),true);
  RAISE;
END;
$$;

ALTER FUNCTION public.transfer_credential_resolve(uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_credential_resolve(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_credential_resolve(uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_credential_resolve(uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_credential_resolve(uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_credential_resolve(uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_credential_resolve(uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_credential_resolve(uuid, text) TO osc_job;

CREATE FUNCTION public.transfer_credential_revoke(
  p_gate uuid,
  p_member uuid,
  p_user text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer credential revoke is job-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_gate IS NULL
     OR p_member IS NULL
     OR p_user IS NULL THEN
    RAISE EXCEPTION 'transfer credential revoke denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle IN ('active', 'transferred')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer credential revoke denied' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'transfer credential revoke denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.portability_transfer_gates AS g
  WHERE g.id = p_gate
    AND g.workspace_id = v_ws
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer credential revoke denied' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.portability_transfer_credentials AS c
  WHERE c.gate_id = p_gate
    AND c.workspace_id = v_ws;
END;
$$;

ALTER FUNCTION public.transfer_credential_revoke(uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_credential_revoke(uuid, uuid, text) TO osc_job;

CREATE FUNCTION public.transfer_enrollment_store(
  p_id uuid,
  p_member uuid,
  p_user text,
  p_config jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_existing_id uuid;
  v_existing_config jsonb;
  v_keys text[];
  v_proof jsonb;
  v_part jsonb;
  v_url text;
  v_cipher text;
  v_uuid text;
  v_field text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer enrollment store is tenant-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_id IS NULL
     OR p_member IS NULL
     OR p_user IS NULL
     OR p_config IS NULL THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND (w.lifecycle = 'active' OR
         (w.lifecycle = 'importing' AND EXISTS (
           SELECT 1 FROM public.portability_transfer_enrollments AS e
           WHERE e.id = p_id AND e.workspace_id = v_ws)))
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_config) IS DISTINCT FROM 'object'
     OR pg_catalog.octet_length(p_config::text) > 65536 THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), ARRAY[]::text[])
  INTO v_keys
  FROM jsonb_object_keys(p_config) AS k;
  IF v_keys IS DISTINCT FROM ARRAY['credentialCiphertext', 'proof', 'sourceUrl']::text[] THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_config->'sourceUrl') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_config->'credentialCiphertext') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_config->'proof') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  v_url := p_config->>'sourceUrl';
  v_cipher := p_config->>'credentialCiphertext';
  IF v_url IS NULL
     OR char_length(v_url) < 8
     OR char_length(v_url) > 2048
     OR v_url !~ '^https://[^[:space:]/?#@\\]+$'
     OR right(v_url, 1) = '/' THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;
  IF v_cipher IS NULL
     OR char_length(v_cipher) < 1
     OR char_length(v_cipher) > 8192 THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  v_proof := p_config->'proof';
  SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), ARRAY[]::text[])
  INTO v_keys
  FROM jsonb_object_keys(v_proof) AS k;
  IF v_keys IS DISTINCT FROM ARRAY[
    'archiveHash',
    'archiveObjectId',
    'requiredFrom',
    'retirementId',
    'snapshotAt',
    'snapshotHead',
    'sourceArtifactId',
    'sourceGateId',
    'sourceLedgerId',
    'sourceOriginId',
    'sourceWorkspaceId',
    'targetWorkspaceId',
    'through'
  ]::text[] THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  FOREACH v_field IN ARRAY ARRAY[
    'retirementId',
    'sourceArtifactId',
    'archiveObjectId',
    'targetWorkspaceId',
    'sourceWorkspaceId',
    'sourceOriginId',
    'sourceLedgerId',
    'sourceGateId'
  ]
  LOOP
    IF jsonb_typeof(v_proof->v_field) IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
    v_uuid := v_proof->>v_field;
    IF v_uuid !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF (v_proof->>'sourceGateId')::uuid IS DISTINCT FROM (v_proof->>'retirementId')::uuid
     OR (v_proof->>'targetWorkspaceId')::uuid IS DISTINCT FROM v_ws
     OR (v_proof->>'sourceWorkspaceId')::uuid = v_ws THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_proof->'archiveHash') IS DISTINCT FROM 'string'
     OR v_proof->>'archiveHash' !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  FOREACH v_field IN ARRAY ARRAY['requiredFrom', 'snapshotAt']
  LOOP
    IF jsonb_typeof(v_proof->v_field) IS DISTINCT FROM 'string'
       OR char_length(v_proof->>v_field) < 1
       OR char_length(v_proof->>v_field) > 40 THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
    BEGIN
      IF NOT isfinite(public.portability_import_timestamp(v_proof->>v_field)) THEN
        RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
      END IF;
    EXCEPTION
      WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation OR invalid_parameter_value THEN
        RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END;
  END LOOP;

  FOREACH v_field IN ARRAY ARRAY['snapshotHead', 'through']
  LOOP
    v_part := v_proof->v_field;
    IF jsonb_typeof(v_part) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
    SELECT coalesce(array_agg(k ORDER BY k COLLATE "C"), ARRAY[]::text[])
    INTO v_keys
    FROM jsonb_object_keys(v_part) AS k;
    IF v_keys IS DISTINCT FROM ARRAY['cursor', 'digest']::text[] THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
    IF jsonb_typeof(v_part->'cursor') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_part->'digest') IS DISTINCT FROM 'string'
       OR v_part->>'cursor' !~ '^(0|[1-9][0-9]{0,19})$'
       OR v_part->>'digest' !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
    IF (v_part->>'cursor')::numeric > 18446744073709551615 THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  IF (v_proof->'snapshotHead'->>'cursor')::numeric > (v_proof->'through'->>'cursor')::numeric THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.config
  INTO v_existing_id, v_existing_config
  FROM public.portability_transfer_enrollments AS e
  WHERE e.workspace_id = v_ws
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing_id IS DISTINCT FROM p_id
       OR (v_existing_config - 'credentialCiphertext')
          IS DISTINCT FROM (p_config - 'credentialCiphertext') THEN
      RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
    END IF;
    UPDATE public.portability_transfer_enrollments AS e
    SET config = pg_catalog.jsonb_set(
      e.config,
      '{credentialCiphertext}',
      p_config->'credentialCiphertext',
      false
    )
    WHERE e.id = p_id
      AND e.workspace_id = v_ws;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.portability_transfer_enrollments AS e
  WHERE e.id = p_id;
  IF FOUND THEN
    RAISE EXCEPTION 'transfer enrollment store denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.portability_transfer_enrollments (id, workspace_id, config)
  VALUES (p_id, v_ws, p_config);
END;
$$;

ALTER FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_enrollment_store(uuid, uuid, text, jsonb) TO osc_tenant;

CREATE FUNCTION public.transfer_enrollment_read(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_config jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_job' THEN
    RAISE EXCEPTION 'transfer enrollment read is job-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'transfer enrollment read denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle IN ('active', 'importing')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer enrollment read denied' USING ERRCODE = '42501';
  END IF;

  SELECT e.config
  INTO v_config
  FROM public.portability_transfer_enrollments AS e
  WHERE e.id = p_id
    AND e.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer enrollment read denied' USING ERRCODE = '42501';
  END IF;

  RETURN v_config;
END;
$$;

ALTER FUNCTION public.transfer_enrollment_read(uuid) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_enrollment_read(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_enrollment_read(uuid) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_enrollment_read(uuid) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_enrollment_read(uuid) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_enrollment_read(uuid) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_enrollment_read(uuid) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_enrollment_read(uuid) TO osc_job;

CREATE FUNCTION public.transfer_enrollment_remove(
  p_id uuid,
  p_member uuid,
  p_user text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_owner uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy' THEN
    RAISE EXCEPTION 'privacy owner required' USING ERRCODE = '42501';
  END IF;
  IF session_user IS DISTINCT FROM 'osc_tenant' THEN
    RAISE EXCEPTION 'transfer enrollment remove is tenant-only' USING ERRCODE = '42501';
  END IF;

  v_ws := public.tenant_id();
  IF v_ws IS NULL
     OR p_id IS NULL
     OR p_member IS NULL
     OR p_user IS NULL THEN
    RAISE EXCEPTION 'transfer enrollment remove denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.workspaces AS w
  WHERE w.id = v_ws
    AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer enrollment remove denied' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'transfer enrollment remove denied' USING ERRCODE = '42501';
  END IF;

  SELECT e.workspace_id
  INTO v_owner
  FROM public.portability_transfer_enrollments AS e
  WHERE e.id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_owner IS DISTINCT FROM v_ws THEN
    RAISE EXCEPTION 'transfer enrollment remove denied' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.portability_transfer_enrollments AS e
  WHERE e.id = p_id
    AND e.workspace_id = v_ws;
END;
$$;

ALTER FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) FROM osc_tenant;
REVOKE ALL ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) FROM osc_job;
REVOKE ALL ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) FROM osc_auth;
REVOKE ALL ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) FROM osc_realtime;
REVOKE ALL ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) FROM osc_privacy;
GRANT EXECUTE ON FUNCTION public.transfer_enrollment_remove(uuid, uuid, text) TO osc_tenant;

CREATE OR REPLACE FUNCTION public.transfer_erase_gate_metadata()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.subject_kind = 'workspace' THEN
    IF current_user <> 'osc_privacy' THEN
      RAISE EXCEPTION 'transfer gate erase denied'
        USING ERRCODE = '42501';
    END IF;
    DELETE FROM public.portability_transfer_enrollments
    WHERE workspace_id = NEW.workspace_id;
    DELETE FROM public.portability_transfer_gates
    WHERE workspace_id = NEW.workspace_id;
  END IF;
  RETURN NEW;
END;
$$;
