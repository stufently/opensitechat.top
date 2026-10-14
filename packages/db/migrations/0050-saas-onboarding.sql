-- 0050-saas-onboarding
-- Free public admission counters. No billing, no paid switches, no client mode.
-- Identifiers are HMAC or UUIDs. Raw client IPs are never stored or logged.
-- Limits: session_ip 30/10min; conversation charges conversation_ip 10/hour,
-- conversation_visitor 3/hour, and site 60/min; site action is site 60/min only;
-- message_session is a rolling 20/min window plus a token bucket burst 5 refill 20/min.
-- Session does not charge the site budget. Accepted attempts live 24h. Denials are not stored.
-- Root schedules abuse_admission_maintain() inside the tenant. This migration stops
-- before domain challenges and onboarding.

CREATE TABLE public.abuse_subjects (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  scope text NOT NULL CHECK (scope IN ('session_ip','conversation_ip','conversation_visitor','site','message_session')),
  subject_key text NOT NULL CHECK (length(subject_key) BETWEEN 1 AND 200),
  tokens numeric(12,4),
  tokens_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_activity timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, scope, subject_key)
);

CREATE TABLE public.abuse_hits (
  workspace_id uuid NOT NULL,
  scope text NOT NULL,
  subject_key text NOT NULL,
  hit_id bigint GENERATED ALWAYS AS IDENTITY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, hit_id),
  FOREIGN KEY (workspace_id, scope, subject_key) REFERENCES public.abuse_subjects(workspace_id, scope, subject_key) ON DELETE CASCADE
);

CREATE INDEX abuse_hits_window_idx ON public.abuse_hits (workspace_id, scope, subject_key, at);

CREATE TABLE public.abuse_attempts (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  attempt_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  action text NOT NULL CHECK (action IN ('session','conversation','site','message')),
  site_id uuid NOT NULL,
  visitor_id uuid,
  session_id uuid,
  ip_key text CHECK (ip_key IS NULL OR ip_key ~ '^[0-9a-f]{64}$'),
  allowed boolean NOT NULL CHECK (allowed),
  reason text NOT NULL CHECK (reason = 'ok'),
  retry_after_seconds integer NOT NULL CHECK (retry_after_seconds = 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, attempt_id)
);

CREATE INDEX abuse_attempts_created_idx ON public.abuse_attempts (workspace_id, created_at);
CREATE INDEX abuse_subjects_activity_idx ON public.abuse_subjects (workspace_id, last_activity);

ALTER TABLE public.abuse_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.abuse_subjects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.abuse_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.abuse_hits FORCE ROW LEVEL SECURITY;
ALTER TABLE public.abuse_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.abuse_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY abuse_workspace_scope ON public.abuse_subjects TO osc_privacy
  USING (workspace_id = public.tenant_id()) WITH CHECK (workspace_id = public.tenant_id());
CREATE POLICY abuse_workspace_scope ON public.abuse_hits TO osc_privacy
  USING (workspace_id = public.tenant_id()) WITH CHECK (workspace_id = public.tenant_id());
CREATE POLICY abuse_workspace_scope ON public.abuse_attempts TO osc_privacy
  USING (workspace_id = public.tenant_id()) WITH CHECK (workspace_id = public.tenant_id());

REVOKE ALL ON public.abuse_subjects, public.abuse_hits, public.abuse_attempts FROM PUBLIC, osc_tenant, osc_auth, osc_job, osc_realtime;
REVOKE ALL ON SEQUENCE public.abuse_hits_hit_id_seq FROM PUBLIC, osc_tenant, osc_auth, osc_job, osc_realtime;

ALTER TABLE public.abuse_subjects OWNER TO osc_privacy;
ALTER TABLE public.abuse_hits OWNER TO osc_privacy;
ALTER TABLE public.abuse_attempts OWNER TO osc_privacy;
ALTER SEQUENCE public.abuse_hits_hit_id_seq OWNER TO osc_privacy;

CREATE FUNCTION public.admit_public_action(
  p_attempt uuid,
  p_request_hash text,
  p_action text,
  p_site uuid,
  p_visitor uuid,
  p_session uuid,
  p_ip_key text,
  p_origin text
) RETURNS TABLE(allowed boolean, reason text, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_now timestamptz;
  v_scopes text[] := '{}';
  v_subjects text[] := '{}';
  v_limits int[] := '{}';
  v_windows int[] := '{}';
  v_buckets boolean[] := '{}';
  v_existing public.abuse_attempts%ROWTYPE;
  v_inserted uuid;
  v_tokens numeric(12,4);
  v_tokens_at timestamptz;
  v_new_tokens numeric(12,4);
  v_cnt int;
  v_min timestamptz;
  v_retry int;
  v_reason text;
  v_best_retry int := 0;
  v_best_reason text := 'ok';
  v_replay boolean := false;
  i int;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL THEN
    RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501';
  END IF;
  IF p_attempt IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' OR p_site IS NULL THEN
    RAISE EXCEPTION 'invalid admission';
  END IF;
  IF p_origin IS NOT NULL AND (length(p_origin) = 0 OR length(p_origin) > 200 OR p_origin ~ '[[:cntrl:][:space:]]') THEN
    RAISE EXCEPTION 'invalid admission';
  END IF;
  IF p_action = 'session' THEN
    IF p_ip_key !~ '^[0-9a-f]{64}$' OR p_visitor IS NOT NULL OR p_session IS NOT NULL THEN
      RAISE EXCEPTION 'invalid admission';
    END IF;
    v_scopes := ARRAY['session_ip'];
    v_subjects := ARRAY[p_site::text || ':' || p_ip_key];
    v_limits := ARRAY[30]; v_windows := ARRAY[600]; v_buckets := ARRAY[false];
  ELSIF p_action = 'conversation' THEN
    IF p_ip_key !~ '^[0-9a-f]{64}$' OR p_visitor IS NULL OR p_session IS NOT NULL THEN
      RAISE EXCEPTION 'invalid admission';
    END IF;
    v_scopes := ARRAY['conversation_ip','conversation_visitor','site'];
    v_subjects := ARRAY[p_site::text || ':' || p_ip_key, p_site::text || ':' || p_visitor::text, p_site::text];
    v_limits := ARRAY[10, 3, 60]; v_windows := ARRAY[3600, 3600, 60]; v_buckets := ARRAY[false, false, false];
  ELSIF p_action = 'site' THEN
    IF p_ip_key IS NOT NULL OR p_visitor IS NOT NULL OR p_session IS NOT NULL THEN
      RAISE EXCEPTION 'invalid admission';
    END IF;
    v_scopes := ARRAY['site'];
    v_subjects := ARRAY[p_site::text];
    v_limits := ARRAY[60]; v_windows := ARRAY[60]; v_buckets := ARRAY[false];
  ELSIF p_action = 'message' THEN
    IF p_session IS NULL OR p_ip_key IS NOT NULL THEN
      RAISE EXCEPTION 'invalid admission';
    END IF;
    v_scopes := ARRAY['message_session'];
    v_subjects := ARRAY[p_session::text];
    v_limits := ARRAY[20]; v_windows := ARRAY[60]; v_buckets := ARRAY[true];
  ELSE
    RAISE EXCEPTION 'invalid admission';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.workspaces
    WHERE id = v_ws AND lifecycle = 'active'
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.sites
    WHERE workspace_id = v_ws AND id = p_site AND state = 'active'
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;
  IF p_action = 'session' AND p_origin IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.site_origins
    WHERE workspace_id = v_ws AND site_id = p_site AND origin = p_origin
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;
  IF p_action = 'conversation' AND NOT EXISTS (
    SELECT 1 FROM public.visitors
    WHERE workspace_id = v_ws AND site_id = p_site AND id = p_visitor
      AND deleted_at IS NULL AND blocked_at IS NULL
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;
  IF p_action = 'message' AND NOT EXISTS (
    SELECT 1 FROM public.visitor_sessions
    WHERE workspace_id = v_ws AND site_id = p_site AND id = p_session
      AND revoked_at IS NULL
      AND (p_visitor IS NULL OR visitor_id = p_visitor)
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;

  FOR i IN 1..array_length(v_scopes, 1) LOOP
    INSERT INTO public.abuse_subjects (workspace_id, scope, subject_key, tokens, tokens_at, last_activity)
    VALUES (v_ws, v_scopes[i], v_subjects[i], CASE WHEN v_buckets[i] THEN 5 ELSE NULL END, clock_timestamp(), clock_timestamp())
    ON CONFLICT (workspace_id, scope, subject_key) DO NOTHING;
  END LOOP;
  FOR i IN 1..array_length(v_scopes, 1) LOOP
    PERFORM 1 FROM public.abuse_subjects
    WHERE workspace_id = v_ws AND scope = v_scopes[i] AND subject_key = v_subjects[i]
    FOR UPDATE;
  END LOOP;
  v_now := clock_timestamp();

  IF p_action = 'message' AND NOT EXISTS (
    SELECT 1 FROM public.visitor_sessions
    WHERE workspace_id = v_ws AND site_id = p_site AND id = p_session
      AND revoked_at IS NULL
      AND expires_at > v_now
      AND (hard_expires_at IS NULL OR hard_expires_at > v_now)
      AND (p_visitor IS NULL OR visitor_id = p_visitor)
  ) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;

  SELECT * INTO v_existing FROM public.abuse_attempts
  WHERE workspace_id = v_ws AND attempt_id = p_attempt
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.created_at < v_now - interval '24 hours' THEN
      DELETE FROM public.abuse_attempts
      WHERE workspace_id = v_ws AND attempt_id = p_attempt;
    ELSE
      IF v_existing.request_hash <> p_request_hash
         OR v_existing.action <> p_action
         OR v_existing.site_id <> p_site
         OR v_existing.visitor_id IS DISTINCT FROM p_visitor
         OR v_existing.session_id IS DISTINCT FROM p_session
         OR v_existing.ip_key IS DISTINCT FROM p_ip_key THEN
        RAISE EXCEPTION 'binding';
      END IF;
      v_replay := true;
    END IF;
  END IF;
  IF v_replay THEN
    allowed := true; reason := 'ok'; retry_after_seconds := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  FOR i IN 1..array_length(v_scopes, 1) LOOP
    IF v_buckets[i] THEN
      SELECT tokens, tokens_at INTO v_tokens, v_tokens_at
      FROM public.abuse_subjects
      WHERE workspace_id = v_ws AND scope = v_scopes[i] AND subject_key = v_subjects[i];
      v_new_tokens := least(5::numeric, coalesce(v_tokens, 5) + greatest(0, extract(epoch FROM (v_now - v_tokens_at))) * (20.0 / 60.0));
      IF v_new_tokens < 1 THEN
        v_retry := least(3600, greatest(1, ceil((1 - v_new_tokens) * 3.0)::int));
        IF v_best_reason = 'ok' THEN v_best_retry := v_retry; v_best_reason := 'message_burst'; END IF;
      END IF;
    END IF;
    SELECT count(*)::int, min(at) INTO v_cnt, v_min
    FROM public.abuse_hits
    WHERE workspace_id = v_ws AND scope = v_scopes[i] AND subject_key = v_subjects[i]
      AND at > v_now - make_interval(secs => v_windows[i]);
    IF v_cnt >= v_limits[i] THEN
      v_retry := least(3600, greatest(1, ceil(extract(epoch FROM (v_min + make_interval(secs => v_windows[i]) - v_now)))::int));
      v_reason := CASE WHEN v_scopes[i] = 'message_session' THEN 'message_window' ELSE v_scopes[i] END;
      IF v_best_reason = 'ok' THEN v_best_retry := v_retry; v_best_reason := v_reason; END IF;
    END IF;
  END LOOP;

  IF v_best_reason <> 'ok' THEN
    allowed := false; reason := v_best_reason; retry_after_seconds := v_best_retry;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO public.abuse_attempts (
    workspace_id, attempt_id, request_hash, action, site_id, visitor_id, session_id, ip_key,
    allowed, reason, retry_after_seconds
  ) VALUES (
    v_ws, p_attempt, p_request_hash, p_action, p_site, p_visitor, p_session, p_ip_key,
    true, 'ok', 0
  ) ON CONFLICT (workspace_id, attempt_id) DO NOTHING
  RETURNING attempt_id INTO v_inserted;
  IF v_inserted IS NULL THEN
    SELECT * INTO v_existing FROM public.abuse_attempts
    WHERE workspace_id = v_ws AND attempt_id = p_attempt
    FOR UPDATE;
    IF NOT FOUND OR v_existing.request_hash <> p_request_hash
       OR v_existing.action <> p_action OR v_existing.site_id <> p_site
       OR v_existing.visitor_id IS DISTINCT FROM p_visitor
       OR v_existing.session_id IS DISTINCT FROM p_session
       OR v_existing.ip_key IS DISTINCT FROM p_ip_key THEN
      RAISE EXCEPTION 'binding';
    END IF;
    allowed := true; reason := 'ok'; retry_after_seconds := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  FOR i IN 1..array_length(v_scopes, 1) LOOP
    IF v_buckets[i] THEN
      UPDATE public.abuse_subjects
      SET tokens = v_new_tokens - 1,
          tokens_at = v_now,
          last_activity = v_now
      WHERE workspace_id = v_ws AND scope = v_scopes[i] AND subject_key = v_subjects[i];
    ELSE
      UPDATE public.abuse_subjects
      SET last_activity = v_now
      WHERE workspace_id = v_ws AND scope = v_scopes[i] AND subject_key = v_subjects[i];
    END IF;
    INSERT INTO public.abuse_hits (workspace_id, scope, subject_key, at)
    VALUES (v_ws, v_scopes[i], v_subjects[i], v_now);
  END LOOP;
  allowed := true; reason := 'ok'; retry_after_seconds := 0;
  RETURN NEXT;
END $$;

CREATE FUNCTION public.abuse_admission_maintain() RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_now timestamptz;
  removed int := 0;
  n int;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL THEN
    RAISE EXCEPTION 'tenant required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.workspaces WHERE id = v_ws FOR UPDATE) THEN
    RAISE EXCEPTION 'unavailable';
  END IF;
  v_now := clock_timestamp();

  DELETE FROM public.abuse_hits AS h
  WHERE h.workspace_id = v_ws
    AND h.hit_id IN (
      SELECT hit_id FROM public.abuse_hits
      WHERE workspace_id = v_ws AND at < v_now - interval '2 hours'
      ORDER BY at
      FOR UPDATE SKIP LOCKED
      LIMIT 200
    );
  GET DIAGNOSTICS n = ROW_COUNT; removed := removed + n;

  DELETE FROM public.abuse_subjects AS s
  WHERE s.workspace_id = v_ws
    AND (s.workspace_id, s.scope, s.subject_key) IN (
      SELECT workspace_id, scope, subject_key FROM public.abuse_subjects
      WHERE workspace_id = v_ws AND last_activity < v_now - interval '24 hours' AND NOT EXISTS (SELECT 1 FROM public.abuse_hits h WHERE h.workspace_id=abuse_subjects.workspace_id AND h.scope=abuse_subjects.scope AND h.subject_key=abuse_subjects.subject_key)
      ORDER BY last_activity
      FOR UPDATE SKIP LOCKED
      LIMIT 50
    );
  GET DIAGNOSTICS n = ROW_COUNT; removed := removed + n;

  DELETE FROM public.abuse_attempts AS a
  WHERE a.workspace_id = v_ws
    AND (a.workspace_id, a.attempt_id) IN (
      SELECT workspace_id, attempt_id FROM public.abuse_attempts
      WHERE workspace_id = v_ws AND created_at < v_now - interval '24 hours'
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 100
    );
  GET DIAGNOSTICS n = ROW_COUNT; removed := removed + n;
  DELETE FROM public.site_domain_challenges c WHERE c.workspace_id=v_ws AND c.id IN (
    SELECT old.id FROM public.site_domain_challenges old WHERE old.workspace_id=v_ws
    AND old.expires_at < v_now-interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM public.saas_origin_gates g WHERE g.workspace_id=v_ws AND g.proof_id=old.id)
    ORDER BY old.expires_at LIMIT 100 FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT; removed := removed + n;
  RETURN removed;
END $$;

ALTER FUNCTION public.admit_public_action(uuid,text,text,uuid,uuid,uuid,text,text) OWNER TO osc_privacy;
ALTER FUNCTION public.abuse_admission_maintain() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.admit_public_action(uuid,text,text,uuid,uuid,uuid,text,text) FROM PUBLIC, osc_auth, osc_job, osc_realtime;
REVOKE ALL ON FUNCTION public.abuse_admission_maintain() FROM PUBLIC, osc_auth, osc_job, osc_realtime;
GRANT EXECUTE ON FUNCTION public.admit_public_action(uuid,text,text,uuid,uuid,uuid,text,text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.abuse_admission_maintain() TO osc_tenant;

-- SaaS visitor admission stays pending. Workspace and owner membership stay active.
-- Proof foreign keys arrive with the proof tables. Postgres owns create_workspace and
-- bypasses FORCE RLS on this osc_privacy table; no new SECURITY DEFINER RPC.

CREATE TABLE public.saas_origin_gates (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active')),
  site_id uuid,
  origin_id uuid,
  origin text,
  proof_id uuid,
  activated_at timestamptz,
  CONSTRAINT saas_origin_gates_pending_empty CHECK (
    state <> 'pending'
    OR (site_id IS NULL AND origin_id IS NULL AND origin IS NULL AND proof_id IS NULL AND activated_at IS NULL)
  )
);

ALTER TABLE public.saas_origin_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_origin_gates FORCE ROW LEVEL SECURITY;

CREATE POLICY saas_origin_gates_workspace_scope ON public.saas_origin_gates
  TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

REVOKE ALL ON public.saas_origin_gates FROM PUBLIC, osc_tenant, osc_auth, osc_job, osc_realtime;
ALTER TABLE public.saas_origin_gates OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.create_workspace(p_user text, p_name text, p_mode text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  w uuid;
  prior text := current_setting('app.workspace_id', true);
  verified boolean;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public."user" WHERE id = p_user) AND p_mode <> 'saas' THEN
    RAISE EXCEPTION 'Invalid user';
  END IF;
  IF p_mode NOT IN ('selfhosted', 'saas') THEN
    RAISE EXCEPTION 'Invalid mode';
  END IF;
  IF p_mode = 'saas' THEN
    SELECT u."emailVerified" INTO verified
      FROM public."user" u
     WHERE u.id = p_user
     FOR UPDATE;
    IF NOT FOUND OR verified IS NOT TRUE THEN
      RAISE EXCEPTION 'email unverified' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO public.workspaces(name, mode, retention_days)
  VALUES (p_name, p_mode, CASE WHEN p_mode = 'saas' THEN 90 ELSE 365 END)
  RETURNING id INTO w;
  PERFORM set_config('app.workspace_id', w::text, true);
  INSERT INTO public.memberships(workspace_id, user_id, role) VALUES (w, p_user, 'owner');
  IF p_mode = 'saas' THEN
    INSERT INTO public.saas_origin_gates(workspace_id, state) VALUES (w, 'pending');
  END IF;
  PERFORM set_config('app.workspace_id', coalesce(prior, ''), true);
  RETURN w;
END;
$$;

REVOKE ALL ON FUNCTION public.create_workspace(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_workspace(text, text, text) TO osc_auth;

-- Domain proof. Private challenge rows and the SaaS gate are osc_privacy only.
-- osc_tenant may EXECUTE the four RPCs. It has no direct DML on those tables.
-- DNS and file reads stay in the application, outside these transactions.
-- The HMAC is the only persisted proof secret. The raw token is never stored.

CREATE UNIQUE INDEX site_origins_workspace_site_id_origin_uidx
  ON public.site_origins (workspace_id, site_id, id, origin);

CREATE TABLE public.site_domain_challenges (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  site_id uuid NOT NULL,
  origin_id uuid NOT NULL,
  origin text NOT NULL,
  method text NOT NULL CHECK (method IN ('dns', 'file')),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  barrier_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  replaced_at timestamptz,
  FOREIGN KEY (workspace_id, site_id) REFERENCES public.sites (workspace_id, id),
  FOREIGN KEY (workspace_id, site_id, origin_id, origin)
    REFERENCES public.site_origins (workspace_id, site_id, id, origin),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, site_id, origin_id, origin, id)
);

CREATE UNIQUE INDEX site_domain_challenges_one_pending_uidx
  ON public.site_domain_challenges (workspace_id, origin_id)
  WHERE consumed_at IS NULL AND replaced_at IS NULL;

ALTER TABLE public.saas_origin_gates
  ADD CONSTRAINT saas_origin_gates_active_complete CHECK (
    state <> 'active'
    OR (
      site_id IS NOT NULL
      AND origin_id IS NOT NULL
      AND origin IS NOT NULL
      AND proof_id IS NOT NULL
      AND activated_at IS NOT NULL
    )
  ),
  ADD CONSTRAINT saas_origin_gates_site_fk
    FOREIGN KEY (workspace_id, site_id) REFERENCES public.sites (workspace_id, id),
  ADD CONSTRAINT saas_origin_gates_origin_fk
    FOREIGN KEY (workspace_id, site_id, origin_id, origin)
    REFERENCES public.site_origins (workspace_id, site_id, id, origin),
  ADD CONSTRAINT saas_origin_gates_proof_fk
    FOREIGN KEY (workspace_id, site_id, origin_id, origin, proof_id)
    REFERENCES public.site_domain_challenges (workspace_id, site_id, origin_id, origin, id);

ALTER TABLE public.site_domain_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.site_domain_challenges FORCE ROW LEVEL SECURITY;

CREATE POLICY site_domain_challenges_workspace_scope ON public.site_domain_challenges
  TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

REVOKE ALL ON public.site_domain_challenges FROM PUBLIC, osc_tenant, osc_auth, osc_job, osc_realtime;
ALTER TABLE public.site_domain_challenges OWNER TO osc_privacy;

GRANT INSERT, UPDATE ON public.site_origins TO osc_privacy;
GRANT SELECT (id, "emailVerified") ON public."user" TO osc_privacy;

CREATE POLICY domain_proof_site_origins_insert ON public.site_origins
  FOR INSERT TO osc_privacy
  WITH CHECK (workspace_id = public.tenant_id());

CREATE POLICY domain_proof_site_origins_update ON public.site_origins
  FOR UPDATE TO osc_privacy
  USING (workspace_id = public.tenant_id())
  WITH CHECK (workspace_id = public.tenant_id());

CREATE FUNCTION public.site_domain_challenges_immutable() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.site_id IS DISTINCT FROM OLD.site_id
     OR NEW.origin_id IS DISTINCT FROM OLD.origin_id
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.method IS DISTINCT FROM OLD.method
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.barrier_at IS DISTINCT FROM OLD.barrier_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
     OR (OLD.replaced_at IS NOT NULL AND NEW.replaced_at IS DISTINCT FROM OLD.replaced_at) THEN
    RAISE EXCEPTION 'immutable challenge' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER site_domain_challenges_immutable
  BEFORE UPDATE ON public.site_domain_challenges
  FOR EACH ROW EXECUTE FUNCTION public.site_domain_challenges_immutable();

ALTER FUNCTION public.site_domain_challenges_immutable() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.site_domain_challenges_immutable() FROM PUBLIC, osc_tenant, osc_auth, osc_job, osc_realtime;

CREATE FUNCTION public.domain_issue_challenge(
  p_site uuid,
  p_origin text,
  p_method text,
  p_challenge uuid,
  p_hash text,
  p_member uuid,
  p_user text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_mode text;
  v_role text;
  v_verified boolean;
  v_origin_id uuid;
  v_barrier timestamptz;
  v_expires timestamptz;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;
  IF p_site IS NULL OR p_challenge IS NULL OR p_member IS NULL OR p_user IS NULL
     OR (p_method IS NULL OR p_method <> ALL (ARRAY['dns', 'file']))
     OR p_hash !~ '^[0-9a-f]{64}$'
     OR p_origin IS NULL OR length(p_origin) < 12 OR length(p_origin) > 253
     OR p_origin !~ '^https://[a-z0-9.-]+$' THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.role, u."emailVerified" INTO v_role, v_verified
  FROM public.memberships AS m
  JOIN public."user" AS u ON u.id = m.user_id
  WHERE m.workspace_id = v_ws AND m.id = p_member AND m.user_id = p_user AND m.state = 'active'
  FOR UPDATE OF m;
  IF NOT FOUND OR (v_role IS NULL OR v_role <> ALL (ARRAY['owner', 'admin']))
     OR (v_mode = 'saas' AND v_verified IS NOT TRUE) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.sites
    WHERE workspace_id = v_ws AND id = p_site AND state = 'active'
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.site_origins (workspace_id, site_id, origin)
  VALUES (v_ws, p_site, p_origin)
  ON CONFLICT (workspace_id, site_id, origin) DO NOTHING;

  UPDATE public.site_origins
  SET updated_at = clock_timestamp()
  WHERE workspace_id = v_ws AND site_id = p_site AND origin = p_origin
  RETURNING id, updated_at INTO v_origin_id, v_barrier;
  IF v_origin_id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.site_domain_challenges
  SET replaced_at = clock_timestamp()
  WHERE workspace_id = v_ws AND site_id = p_site AND origin_id = v_origin_id
    AND consumed_at IS NULL AND replaced_at IS NULL;

  v_expires := clock_timestamp() + interval '30 minutes';
  INSERT INTO public.site_domain_challenges (
    id, workspace_id, site_id, origin_id, origin, method, token_hash, barrier_at, expires_at
  ) VALUES (
    p_challenge, v_ws, p_site, v_origin_id, p_origin, p_method, p_hash, v_barrier, v_expires
  );

  INSERT INTO public.audit_events (workspace_id, actor_ref, action, resource_id)
  VALUES (
    v_ws,
    jsonb_build_object('user_id', p_user, 'membership_id', p_member, 'role', v_role),
    'domain_challenge.issue',
    p_challenge
  );

  RETURN jsonb_build_object(
    'originId', v_origin_id,
    'expiresAt', to_char(v_expires AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );
END $$;

CREATE FUNCTION public.domain_read_challenge(
  p_id uuid,
  p_member uuid,
  p_user text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_mode text;
  v_role text;
  v_verified boolean;
  v_site uuid;
  v_origin_id uuid;
  v_row public.site_domain_challenges%ROWTYPE;
  v_barrier_ok boolean;
  v_site_active boolean;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL OR p_id IS NULL OR p_member IS NULL OR p_user IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT site_id, origin_id INTO v_site, v_origin_id
  FROM public.site_domain_challenges
  WHERE id = p_id AND workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.role, u."emailVerified" INTO v_role, v_verified
  FROM public.memberships AS m
  JOIN public."user" AS u ON u.id = m.user_id
  WHERE m.workspace_id = v_ws AND m.id = p_member AND m.user_id = p_user AND m.state = 'active'
  FOR UPDATE OF m;
  IF NOT FOUND OR (v_role IS NULL OR v_role <> ALL (ARRAY['owner', 'admin']))
     OR (v_mode = 'saas' AND v_verified IS NOT TRUE) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.sites
    WHERE workspace_id = v_ws AND id = v_site AND state = 'active'
    FOR UPDATE
  ) INTO v_site_active;
  IF NOT v_site_active THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.site_origins
  WHERE workspace_id = v_ws AND site_id = v_site AND id = v_origin_id
  FOR UPDATE;

  SELECT * INTO v_row
  FROM public.site_domain_challenges
  WHERE id = p_id AND workspace_id = v_ws AND site_id = v_site AND origin_id = v_origin_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT o.updated_at = v_row.barrier_at AND o.origin = v_row.origin INTO v_barrier_ok
  FROM public.site_origins AS o
  WHERE o.workspace_id = v_ws AND o.site_id = v_site AND o.id = v_origin_id;

  IF v_row.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'CHALLENGE_USED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.replaced_at IS NOT NULL THEN
    RAISE EXCEPTION 'CHALLENGE_REPLACED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'CHALLENGE_EXPIRED' USING ERRCODE = 'P0001';
  END IF;
  IF v_barrier_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'CHALLENGE_STALE' USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'challengeId', v_row.id,
    'workspaceId', v_ws,
    'siteId', v_row.site_id,
    'originId', v_row.origin_id,
    'origin', v_row.origin,
    'method', v_row.method,
    'tokenHash', v_row.token_hash
  );
END $$;

CREATE FUNCTION public.domain_confirm_challenge(
  p_id uuid,
  p_hash text,
  p_member uuid,
  p_user text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_mode text;
  v_role text;
  v_verified boolean;
  v_site uuid;
  v_origin_id uuid;
  v_row public.site_domain_challenges%ROWTYPE;
  v_verified_at timestamptz;
  v_gate_state text;
  v_gate_site uuid;
  v_gate_origin_id uuid;
  v_gate_origin text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL OR p_id IS NULL OR p_member IS NULL OR p_user IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT site_id, origin_id INTO v_site, v_origin_id
  FROM public.site_domain_challenges
  WHERE id = p_id AND workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.role, u."emailVerified" INTO v_role, v_verified
  FROM public.memberships AS m
  JOIN public."user" AS u ON u.id = m.user_id
  WHERE m.workspace_id = v_ws AND m.id = p_member AND m.user_id = p_user AND m.state = 'active'
  FOR UPDATE OF m;
  IF NOT FOUND OR (v_role IS NULL OR v_role <> ALL (ARRAY['owner', 'admin']))
     OR (v_mode = 'saas' AND v_verified IS NOT TRUE) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.sites
    WHERE workspace_id = v_ws AND id = v_site AND state = 'active'
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.site_origins
  WHERE workspace_id = v_ws AND site_id = v_site AND id = v_origin_id
  FOR UPDATE;

  SELECT * INTO v_row
  FROM public.site_domain_challenges
  WHERE id = p_id AND workspace_id = v_ws AND site_id = v_site AND origin_id = v_origin_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'CHALLENGE_USED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.replaced_at IS NOT NULL THEN
    RAISE EXCEPTION 'CHALLENGE_REPLACED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'CHALLENGE_EXPIRED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.token_hash IS DISTINCT FROM p_hash THEN
    RAISE EXCEPTION 'CHALLENGE_STALE' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.site_origins
    WHERE workspace_id = v_ws AND site_id = v_site AND id = v_origin_id
      AND origin = v_row.origin AND updated_at = v_row.barrier_at
  ) THEN
    RAISE EXCEPTION 'CHALLENGE_STALE' USING ERRCODE = 'P0001';
  END IF;

  v_verified_at := clock_timestamp();
  UPDATE public.site_origins
  SET verified_at = v_verified_at,
      verification_method = v_row.method,
      challenge_hash = v_row.token_hash,
      updated_at = v_verified_at
  WHERE workspace_id = v_ws AND site_id = v_site AND id = v_origin_id AND origin = v_row.origin;

  UPDATE public.site_domain_challenges
  SET consumed_at = v_verified_at
  WHERE id = v_row.id AND workspace_id = v_ws AND consumed_at IS NULL AND replaced_at IS NULL;

  IF v_mode = 'saas' THEN
    SELECT g.state, g.site_id, g.origin_id, g.origin
      INTO v_gate_state, v_gate_site, v_gate_origin_id, v_gate_origin
    FROM public.saas_origin_gates AS g
    WHERE g.workspace_id = v_ws
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
    END IF;
    IF v_gate_state = 'active' AND (
      v_gate_site IS DISTINCT FROM v_site
      OR v_gate_origin_id IS DISTINCT FROM v_origin_id
      OR v_gate_origin IS DISTINCT FROM v_row.origin
    ) THEN
      UPDATE public.visitor_sessions
      SET revoked_at = v_verified_at
      WHERE workspace_id = v_ws AND site_id = v_site AND revoked_at IS NULL;
    END IF;
    UPDATE public.saas_origin_gates
    SET state = 'active',
        site_id = v_site,
        origin_id = v_origin_id,
        origin = v_row.origin,
        proof_id = v_row.id,
        activated_at = v_verified_at
    WHERE workspace_id = v_ws;
  END IF;

  INSERT INTO public.audit_events (workspace_id, actor_ref, action, resource_id)
  VALUES (
    v_ws,
    jsonb_build_object('user_id', p_user, 'membership_id', p_member, 'role', v_role),
    'domain_challenge.verify',
    v_row.id
  );

  RETURN jsonb_build_object(
    'verifiedAt', to_char(v_verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'siteId', v_site,
    'originId', v_origin_id,
    'challengeId', v_row.id
  );
END $$;

CREATE FUNCTION public.domain_revoke_origin(
  p_site uuid,
  p_origin text,
  p_member uuid,
  p_user text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.tenant_id();
  v_mode text;
  v_role text;
  v_verified boolean;
  v_origin_id uuid;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR session_user IS DISTINCT FROM 'osc_tenant'
     OR v_ws IS NULL OR p_site IS NULL OR p_member IS NULL OR p_user IS NULL
     OR p_origin IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT w.mode INTO v_mode
  FROM public.workspaces AS w
  WHERE w.id = v_ws AND w.lifecycle = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.role, u."emailVerified" INTO v_role, v_verified
  FROM public.memberships AS m
  JOIN public."user" AS u ON u.id = m.user_id
  WHERE m.workspace_id = v_ws AND m.id = p_member AND m.user_id = p_user AND m.state = 'active'
  FOR UPDATE OF m;
  IF NOT FOUND OR (v_role IS NULL OR v_role <> ALL (ARRAY['owner', 'admin']))
     OR (v_mode = 'saas' AND v_verified IS NOT TRUE) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.sites
    WHERE workspace_id = v_ws AND id = p_site AND state = 'active'
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT id INTO v_origin_id
  FROM public.site_origins
  WHERE workspace_id = v_ws AND site_id = p_site AND origin = p_origin
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.site_origins
  SET verified_at = NULL,
      challenge_hash = NULL,
      verification_method = NULL,
      updated_at = v_now
  WHERE workspace_id = v_ws AND id = v_origin_id;

  UPDATE public.site_domain_challenges
  SET replaced_at = v_now
  WHERE workspace_id = v_ws AND site_id = p_site AND origin_id = v_origin_id
    AND consumed_at IS NULL AND replaced_at IS NULL;

  IF v_mode = 'saas' THEN
    UPDATE public.saas_origin_gates
    SET state = 'pending',
        site_id = NULL,
        origin_id = NULL,
        origin = NULL,
        proof_id = NULL,
        activated_at = NULL
    WHERE workspace_id = v_ws
      AND state = 'active'
      AND site_id = p_site
      AND origin_id = v_origin_id
      AND origin = p_origin;
  END IF;

  UPDATE public.visitor_sessions
  SET revoked_at = v_now
  WHERE workspace_id = v_ws AND site_id = p_site AND revoked_at IS NULL;

  INSERT INTO public.audit_events (workspace_id, actor_ref, action, resource_id)
  VALUES (
    v_ws,
    jsonb_build_object('user_id', p_user, 'membership_id', p_member, 'role', v_role),
    'domain_origin.revoke',
    v_origin_id
  );

  RETURN jsonb_build_object('originId', v_origin_id);
END $$;

ALTER FUNCTION public.domain_issue_challenge(uuid, text, text, uuid, text, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.domain_read_challenge(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.domain_confirm_challenge(uuid, text, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION public.domain_revoke_origin(uuid, text, uuid, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION public.domain_issue_challenge(uuid, text, text, uuid, text, uuid, text) FROM PUBLIC, osc_auth, osc_job, osc_realtime;
REVOKE ALL ON FUNCTION public.domain_read_challenge(uuid, uuid, text) FROM PUBLIC, osc_auth, osc_job, osc_realtime;
REVOKE ALL ON FUNCTION public.domain_confirm_challenge(uuid, text, uuid, text) FROM PUBLIC, osc_auth, osc_job, osc_realtime;
REVOKE ALL ON FUNCTION public.domain_revoke_origin(uuid, text, uuid, text) FROM PUBLIC, osc_auth, osc_job, osc_realtime;

GRANT EXECUTE ON FUNCTION public.domain_issue_challenge(uuid, text, text, uuid, text, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.domain_read_challenge(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.domain_confirm_challenge(uuid, text, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION public.domain_revoke_origin(uuid, text, uuid, text) TO osc_tenant;

-- Admission reads the stored workspace mode; request flags cannot open a gate.
CREATE FUNCTION public.visitor_site_admitted(p_site uuid, p_origin text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
 SELECT current_user = 'osc_privacy' AND session_user = 'osc_tenant'
 AND public.tenant_id() IS NOT NULL AND EXISTS (
 SELECT 1 FROM public.workspaces w JOIN public.sites s ON s.workspace_id=w.id
 WHERE w.id=public.tenant_id() AND s.id=p_site AND w.lifecycle='active' AND s.state='active'
 AND (w.mode='selfhosted' OR EXISTS (
 SELECT 1 FROM public.saas_origin_gates g JOIN public.site_origins o
 ON o.workspace_id=g.workspace_id AND o.id=g.origin_id AND o.site_id=g.site_id AND o.origin=g.origin
 WHERE g.workspace_id=w.id AND g.site_id=s.id AND g.state='active'
 AND o.verified_at IS NOT NULL AND (p_origin IS NULL OR g.origin=p_origin))))
$$;
ALTER FUNCTION public.visitor_site_admitted(uuid,text) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.visitor_site_admitted(uuid,text) FROM PUBLIC,osc_auth,osc_job,osc_realtime;
GRANT EXECUTE ON FUNCTION public.visitor_site_admitted(uuid,text) TO osc_tenant;

CREATE OR REPLACE VIEW public.auth_site_lookup AS
SELECT s.id,s.workspace_id,s.public_key,s.state,o.origin,o.verified_at
FROM public.sites s JOIN public.workspaces w ON w.id=s.workspace_id
LEFT JOIN public.site_origins o ON o.site_id=s.id AND o.workspace_id=s.workspace_id
WHERE w.lifecycle='active' AND (w.mode='selfhosted' OR EXISTS (
 SELECT 1 FROM public.saas_origin_gates g WHERE g.workspace_id=w.id AND g.site_id=s.id
 AND g.origin_id=o.id AND g.origin=o.origin AND g.state='active' AND o.verified_at IS NOT NULL));
CREATE OR REPLACE VIEW public.auth_visitor_sessions AS
SELECT s.id,s.workspace_id,s.site_id,s.visitor_id,s.token_hash,s.identity_version,s.expires_at,s.revoked_at,s.last_seen_at
FROM public.visitor_sessions s JOIN public.visitors v ON v.id=s.visitor_id AND v.workspace_id=s.workspace_id
JOIN public.sites t ON t.id=s.site_id AND t.workspace_id=s.workspace_id JOIN public.workspaces w ON w.id=s.workspace_id
WHERE v.deleted_at IS NULL AND v.blocked_at IS NULL AND s.identity_version=v.identity_version
AND t.state='active' AND w.lifecycle='active' AND (w.mode='selfhosted' OR EXISTS (
 SELECT 1 FROM public.saas_origin_gates g JOIN public.site_origins o
 ON o.workspace_id=g.workspace_id AND o.id=g.origin_id AND o.site_id=g.site_id AND o.origin=g.origin
 WHERE g.workspace_id=w.id AND g.site_id=t.id AND g.state='active' AND o.verified_at IS NOT NULL));

-- Extend the unchanged 0047 receipt/lease/portability purge with bounded Task16 metadata cleanup.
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


 -- Clear Task16 private metadata using the same authorized receipt/lease and W-first barrier.
 IF j.subject_kind IN ('workspace','visitor') THEN
 DELETE FROM public.abuse_hits h WHERE h.workspace_id=j.workspace_id AND h.hit_id IN (
 SELECT h2.hit_id FROM public.abuse_hits h2 JOIN public.abuse_subjects b ON b.workspace_id=h2.workspace_id AND b.scope=h2.scope AND b.subject_key=h2.subject_key
 WHERE h2.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR (j.subject_kind='visitor' AND
 ((b.scope='conversation_visitor' AND b.subject_key LIKE '%:'||j.subject_id::text)
 OR (b.scope='message_session' AND b.subject_key IN (SELECT vs.id::text FROM public.visitor_sessions vs WHERE vs.workspace_id=j.workspace_id AND vs.visitor_id=j.subject_id))))) LIMIT 200);
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN
  v_proc:=v_proc+n;
  UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
  RETURN json_build_object('completed',false,'phase','rows','processed',v_proc);
 END IF;

 DELETE FROM public.abuse_attempts a WHERE a.workspace_id=j.workspace_id AND a.attempt_id IN (
 SELECT a2.attempt_id FROM public.abuse_attempts a2 WHERE a2.workspace_id=j.workspace_id
 AND (j.subject_kind='workspace' OR a2.visitor_id=j.subject_id OR a2.session_id IN (SELECT vs.id FROM public.visitor_sessions vs WHERE vs.workspace_id=j.workspace_id AND vs.visitor_id=j.subject_id)) LIMIT 100);
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN
  v_proc:=v_proc+n;
  UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
  RETURN json_build_object('completed',false,'phase','rows','processed',v_proc);
 END IF;

 DELETE FROM public.abuse_subjects a WHERE a.workspace_id=j.workspace_id AND (a.scope,a.subject_key) IN (
 SELECT b.scope,b.subject_key FROM public.abuse_subjects b WHERE b.workspace_id=j.workspace_id AND (j.subject_kind='workspace' OR (j.subject_kind='visitor' AND
 ((b.scope='conversation_visitor' AND b.subject_key LIKE '%:'||j.subject_id::text)
 OR (b.scope='message_session' AND b.subject_key IN (SELECT vs.id::text FROM public.visitor_sessions vs WHERE vs.workspace_id=j.workspace_id AND vs.visitor_id=j.subject_id))))) LIMIT 50);
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN
  v_proc:=v_proc+n;
  UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
  RETURN json_build_object('completed',false,'phase','rows','processed',v_proc);
 END IF;

 END IF;
 IF j.subject_kind='workspace' THEN
 DELETE FROM public.saas_origin_gates WHERE workspace_id=j.workspace_id;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN
  v_proc:=v_proc+n;
  UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
  RETURN json_build_object('completed',false,'phase','rows','processed',v_proc);
 END IF;

 DELETE FROM public.site_domain_challenges c WHERE c.workspace_id=j.workspace_id AND c.id IN (
 SELECT id FROM public.site_domain_challenges WHERE workspace_id=j.workspace_id LIMIT 100);
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN
  v_proc:=v_proc+n;
  UPDATE public.privacy_jobs SET processed=v_proc,phase='rows' WHERE id=p_id AND workspace_id=j.workspace_id;
  RETURN json_build_object('completed',false,'phase','rows','processed',v_proc);
 END IF;

 END IF;

  RETURN public.privacy_purge_core42(p_id, p_fence);
END;
$$;
CREATE INDEX domain_challenge_expiry_idx ON public.site_domain_challenges(expires_at,workspace_id);
CREATE FUNCTION public.due_abuse_workspaces(p_limit integer) RETURNS TABLE(workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT due.workspace_id FROM (
  SELECT a.workspace_id FROM public.abuse_subjects a WHERE a.last_activity<now()-interval '24 hours'
  UNION SELECT h.workspace_id FROM public.abuse_hits h WHERE h.at<now()-interval '2 hours'
  UNION SELECT a.workspace_id FROM public.abuse_attempts a WHERE a.created_at<now()-interval '24 hours'
  UNION SELECT c.workspace_id FROM public.site_domain_challenges c WHERE c.expires_at<now()-interval '24 hours'
   AND NOT EXISTS (SELECT 1 FROM public.saas_origin_gates g WHERE g.workspace_id=c.workspace_id AND g.proof_id=c.id)
 ) due WHERE current_user='osc_privacy' AND session_user='osc_job'
 ORDER BY due.workspace_id LIMIT greatest(0,least(coalesce(p_limit,0),40))
$$;
ALTER FUNCTION public.due_abuse_workspaces(integer) OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.due_abuse_workspaces(integer) FROM PUBLIC,osc_tenant,osc_auth,osc_realtime;
GRANT EXECUTE ON FUNCTION public.due_abuse_workspaces(integer) TO osc_job;
CREATE POLICY abuse_due_scheduler ON public.abuse_subjects FOR SELECT TO osc_privacy USING (session_user='osc_job');
CREATE POLICY abuse_due_scheduler ON public.abuse_hits FOR SELECT TO osc_privacy USING (session_user='osc_job');
CREATE POLICY abuse_due_scheduler ON public.abuse_attempts FOR SELECT TO osc_privacy USING (session_user='osc_job');
CREATE POLICY abuse_due_scheduler ON public.site_domain_challenges FOR SELECT TO osc_privacy USING (session_user='osc_job');
CREATE POLICY abuse_due_scheduler ON public.saas_origin_gates FOR SELECT TO osc_privacy USING (session_user='osc_job');
