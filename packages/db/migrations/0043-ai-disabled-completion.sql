-- Publication-disabled AI completion. Does not alter 0042 privacy_ai_visible
-- or privacy_ai_read_barrier. Root may merge this section into the unreleased
-- portability migration; this file is the AI-owned piece only.

CREATE FUNCTION privacy_ai_disabled_visible(p_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT current_user = 'osc_privacy'
    AND tenant_id() IS NOT NULL
    AND p_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ai_runs r
      JOIN conversations c
        ON c.id = r.conversation_id AND c.workspace_id = r.workspace_id
      JOIN visitors v
        ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id
      JOIN sites s
        ON s.id = c.site_id AND s.workspace_id = c.workspace_id
      JOIN workspaces w ON w.id = c.workspace_id
      WHERE r.id = p_id
        AND r.workspace_id = tenant_id()
        AND r.execution_kind IS DISTINCT FROM 'activation'
        AND v.deleted_at IS NULL
        AND w.lifecycle = 'active'
        AND s.state = 'disabled'
        AND NOT EXISTS (
          SELECT 1 FROM privacy_jobs j
          WHERE j.workspace_id = r.workspace_id
            AND j.subject_kind = 'range'
            AND j.subject_id = r.conversation_id
            AND r.created_at <= j.created_at
            AND (
              (r.history_seq IS NOT NULL AND r.history_seq <= j.through_seq)
              OR (r.trigger_seq IS NOT NULL AND r.trigger_seq <= j.through_seq)
              OR EXISTS (
                SELECT 1 FROM messages m
                WHERE m.id = r.selected_message_id
                  AND m.workspace_id = r.workspace_id
                  AND m.created_at < j.cutoff
                  AND m.seq <= j.through_seq
              )
            )
        )
    );
$$;

CREATE FUNCTION privacy_ai_disabled_status(
  p_id uuid,
  p_membership uuid,
  p_user text
)
RETURNS TABLE (
  id uuid,
  state text,
  error_code text,
  usage_state text,
  finished_at timestamptz,
  created_at timestamptz,
  execution_kind text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR tenant_id() IS NULL
     OR p_id IS NULL
     OR p_membership IS NULL
     OR p_user IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM memberships m
    JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.id = p_membership
      AND m.user_id = p_user
      AND m.workspace_id = tenant_id()
      AND m.state = 'active'
      AND w.lifecycle = 'active'
  ) OR NOT privacy_ai_disabled_visible(p_id) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT r.id,
         'suppressed'::text,
         r.error_code::text,
         u.state::text,
         r.finished_at,
         r.created_at,
         r.execution_kind::text
  FROM ai_runs r
  LEFT JOIN ai_usage_reservations u
    ON u.run_id = r.id AND u.workspace_id = r.workspace_id
  WHERE r.id = p_id
    AND r.workspace_id = tenant_id();
END $$;

CREATE FUNCTION privacy_ai_disabled_completion(
  p_id uuid,
  p_lease uuid,
  p_kind text,
  p_payload jsonb,
  p_error text,
  p_generation_done boolean,
  p_ledger text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_keys text[];
  v_prior text;
  v_reservation text;
  v_counter text;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR tenant_id() IS NULL
     OR p_id IS NULL
     OR p_lease IS NULL
     OR p_generation_done IS DISTINCT FROM true
     OR p_kind IS NULL
     OR p_kind NOT IN ('settle', 'unknown', 'release')
     OR p_payload IS NULL
     OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR (p_ledger IS NOT NULL AND p_ledger NOT IN ('used', 'unknown', 'released'))
     OR (p_ledger = 'released' AND p_kind IS DISTINCT FROM 'release')
     OR (p_kind = 'release' AND p_ledger = 'used')
     OR (p_error IS NOT NULL AND p_error NOT IN (
       'TIMEOUT', 'ABORTED', 'PROVIDER_FAILED', 'INVALID_OUTPUT',
       'OUTPUT_LIMIT', 'TOOLS_ATTEMPTED', 'USAGE_BOUND_EXCEEDED', 'BUSY',
       'AUTH_UNAVAILABLE', 'INPUT_LIMIT', 'AI_CONTEXT_CHANGED', 'NO_SOURCES',
       'PROVIDER_HANDOFF'
     )) THEN
    RETURN false;
  END IF;
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM jsonb_object_keys(p_payload) AS k;
  IF p_kind = 'settle' THEN
    IF (
      v_keys IS NOT NULL
      AND v_keys <@ ARRAY['attempts','external_usage_id','input_tokens','output_tokens','reasoning_tokens']::text[]
      AND v_keys @> ARRAY['attempts','input_tokens','output_tokens','reasoning_tokens']::text[]
    ) IS NOT TRUE THEN
      RETURN false;
    END IF;
    FOREACH v_counter IN ARRAY ARRAY['input_tokens','output_tokens','reasoning_tokens','attempts'] LOOP
      IF (
        jsonb_typeof(p_payload->v_counter) = 'number'
        AND (p_payload->>v_counter) ~ '^(0|[1-9][0-9]*)$'
        AND (p_payload->>v_counter)::numeric <= 9007199254740991
        AND (v_counter <> 'attempts' OR (p_payload->>v_counter)::numeric >= 1)
      ) IS NOT TRUE THEN
        RETURN false;
      END IF;
    END LOOP;
    IF p_payload ? 'external_usage_id' AND (
      jsonb_typeof(p_payload->'external_usage_id') IS DISTINCT FROM 'string'
      OR (p_payload->>'external_usage_id') !~ '^[a-zA-Z0-9._:/-]{1,256}$'
    ) THEN
      RETURN false;
    END IF;
  ELSIF p_kind = 'unknown' THEN
    IF v_keys IS DISTINCT FROM ARRAY['reason']::text[]
       OR jsonb_typeof(p_payload->'reason') IS DISTINCT FROM 'string'
       OR (p_payload->>'reason') NOT IN (
         'TIMEOUT', 'ABORTED', 'PROVIDER_FAILED', 'USAGE_BOUND_EXCEEDED'
       ) THEN
      RETURN false;
    END IF;
  ELSE
    IF v_keys IS DISTINCT FROM ARRAY['proof']::text[]
       OR jsonb_typeof(p_payload->'proof') IS DISTINCT FROM 'string'
       OR (p_payload->>'proof') IS DISTINCT FROM 'NOT_STARTED'
       OR (p_error IS NOT NULL AND p_error NOT IN (
         'BUSY', 'AUTH_UNAVAILABLE', 'INPUT_LIMIT', 'TIMEOUT'
       )) THEN
      RETURN false;
    END IF;
  END IF;

  PERFORM 1 FROM workspaces WHERE id = tenant_id() FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM ai_runs
    WHERE id = p_id AND workspace_id = tenant_id() AND effect_lease = p_lease
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM 1
  FROM ai_runs r
  JOIN sites s ON s.id = r.site_id AND s.workspace_id = r.workspace_id
  JOIN conversations c ON c.id = r.conversation_id AND c.workspace_id = r.workspace_id
  JOIN visitors v ON v.id = c.visitor_id AND v.workspace_id = c.workspace_id
  WHERE r.id = p_id
  FOR UPDATE OF s, c, v;
  IF NOT privacy_ai_disabled_visible(p_id) THEN
    RETURN false;
  END IF;

  SELECT state INTO v_reservation
  FROM ai_usage_reservations
  WHERE run_id = p_id AND workspace_id = tenant_id();
  IF v_reservation IN ('reserved', 'unknown') THEN
    SELECT kind INTO v_prior
    FROM ai_usage_intents
    WHERE run_id = p_id AND workspace_id = tenant_id()
    FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO ai_usage_intents(workspace_id, run_id, kind, payload)
      VALUES (tenant_id(), p_id, p_kind, p_payload);
    ELSIF v_prior = 'unknown' AND p_kind IN ('settle', 'release') THEN
      UPDATE ai_usage_intents
        SET kind = p_kind,
            payload = p_payload,
            state = 'pending',
            applied_at = NULL
        WHERE run_id = p_id
          AND workspace_id = tenant_id()
          AND kind = 'unknown';
    END IF;
  ELSIF v_reservation IS NULL AND p_ledger IS NOT NULL THEN
    UPDATE ai_call_ledger
      SET state = p_ledger
      WHERE run_id = p_id
        AND workspace_id = tenant_id()
        AND state IN ('reserved', 'unknown');
  END IF;

  UPDATE ai_runs
    SET state = 'suppressed',
        answer = NULL,
        citation_ids = '{}',
        handoff = NULL,
        error_code = p_error,
        finished_at = COALESCE(finished_at, clock_timestamp()),
        lease_token = NULL,
        generation_finished_at = COALESCE(generation_finished_at, clock_timestamp())
    WHERE id = p_id
      AND workspace_id = tenant_id()
      AND effect_lease = p_lease
      AND state IN ('running', 'reserving');
  UPDATE ai_runs
    SET error_code = p_error
    WHERE id = p_id
      AND workspace_id = tenant_id()
      AND effect_lease = p_lease
      AND state = 'suppressed'
      AND error_code IS NULL
      AND p_error IS NOT NULL;
  DELETE FROM scheduler_due
    WHERE workspace_id = tenant_id()
      AND ref_id = p_id
      AND kind IN ('ai.run', 'ai.watchdog', 'ai.finish');
  DELETE FROM ai_execution_slots
    WHERE run_id = p_id AND workspace_id = tenant_id();
  RETURN true;
END $$;

CREATE FUNCTION privacy_ai_disabled_unresolved(p_membership uuid, p_user text)
RETURNS TABLE (
  id uuid,
  site_id uuid,
  created_at timestamptz,
  error_code text,
  funding text,
  usage_state text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT r.id, r.site_id, r.created_at, r.error_code::text, NULL::text, NULL::text
  FROM ai_runs r
  JOIN ai_call_ledger c ON c.run_id = r.id AND c.workspace_id = r.workspace_id
  WHERE current_user = 'osc_privacy'
    AND c.state = 'unknown'
    AND c.workspace_id = tenant_id()
    AND NOT EXISTS (
      SELECT 1 FROM ai_usage_reservations u
      WHERE u.run_id = r.id AND u.workspace_id = r.workspace_id
    )
    AND EXISTS (
      SELECT 1 FROM memberships m
      JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.id = p_membership
        AND m.user_id = p_user
        AND m.workspace_id = tenant_id()
        AND m.state = 'active'
        AND m.role = 'owner'
        AND w.lifecycle = 'active'
    )
    AND privacy_ai_disabled_visible(r.id)
  ORDER BY r.created_at, r.id
  LIMIT 20;
$$;

CREATE FUNCTION privacy_ai_disabled_resolve_unpriced(
  p_id uuid,
  p_membership uuid,
  p_user text,
  p_proof text,
  p_reason text
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ledger text;
  v_prior jsonb;
BEGIN
  IF current_user IS DISTINCT FROM 'osc_privacy'
     OR tenant_id() IS NULL
     OR p_id IS NULL
     OR p_membership IS NULL
     OR p_user IS NULL
     OR p_proof IS DISTINCT FROM 'ACKNOWLEDGED_DUPLICATE_COST_RISK'
     OR p_reason IS NULL
     OR btrim(p_reason) = ''
     OR char_length(p_reason) > 1000 THEN
    RETURN 'invalid';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM memberships m
    JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.id = p_membership
      AND m.user_id = p_user
      AND m.workspace_id = tenant_id()
      AND m.state = 'active'
      AND m.role = 'owner'
      AND w.lifecycle = 'active'
  ) THEN
    RETURN 'absent';
  END IF;
  PERFORM 1 FROM workspaces WHERE id = tenant_id() FOR UPDATE;
  PERFORM 1 FROM ai_runs WHERE id = p_id AND workspace_id = tenant_id() FOR UPDATE;
  IF NOT privacy_ai_disabled_visible(p_id) THEN
    RETURN 'absent';
  END IF;
  IF EXISTS (
    SELECT 1 FROM ai_usage_reservations
    WHERE run_id = p_id AND workspace_id = tenant_id()
  ) THEN
    RETURN 'absent';
  END IF;
  SELECT state INTO v_ledger
  FROM ai_call_ledger
  WHERE run_id = p_id AND workspace_id = tenant_id()
  FOR UPDATE;
  SELECT safe_metadata INTO v_prior
  FROM audit_events
  WHERE workspace_id = tenant_id()
    AND resource_id = p_id
    AND action = 'ai.calls.resolved'
  ORDER BY created_at DESC
  LIMIT 1;
  IF v_ledger = 'released'
     AND v_prior->>'reason' = p_reason
     AND v_prior->>'proof' = p_proof THEN
    RETURN 'idempotent';
  END IF;
  IF v_ledger IS DISTINCT FROM 'unknown' THEN
    RETURN 'conflict';
  END IF;
  INSERT INTO audit_events(workspace_id, actor_ref, action, resource_id, safe_metadata)
  VALUES (
    tenant_id(),
    jsonb_build_object('user_id', p_user, 'membership_id', p_membership),
    'ai.calls.resolved',
    p_id,
    jsonb_build_object(
      'proof', p_proof,
      'reason', p_reason,
      'acknowledge_duplicate_cost_risk', true
    )
  );
  UPDATE ai_call_ledger
    SET state = 'released'
    WHERE run_id = p_id
      AND workspace_id = tenant_id()
      AND state = 'unknown';
  RETURN 'resolved';
END $$;

ALTER FUNCTION privacy_ai_disabled_visible(uuid) OWNER TO osc_privacy;
ALTER FUNCTION privacy_ai_disabled_status(uuid, uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION privacy_ai_disabled_completion(uuid, uuid, text, jsonb, text, boolean, text) OWNER TO osc_privacy;
ALTER FUNCTION privacy_ai_disabled_unresolved(uuid, text) OWNER TO osc_privacy;
ALTER FUNCTION privacy_ai_disabled_resolve_unpriced(uuid, uuid, text, text, text) OWNER TO osc_privacy;

REVOKE ALL ON FUNCTION privacy_ai_disabled_visible(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy_ai_disabled_status(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy_ai_disabled_completion(uuid, uuid, text, jsonb, text, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy_ai_disabled_unresolved(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy_ai_disabled_resolve_unpriced(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION privacy_ai_disabled_visible(uuid) FROM osc_tenant, osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION privacy_ai_disabled_status(uuid, uuid, text) FROM osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION privacy_ai_disabled_completion(uuid, uuid, text, jsonb, text, boolean, text) FROM osc_job, osc_auth, osc_realtime;

GRANT EXECUTE ON FUNCTION privacy_ai_disabled_status(uuid, uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION privacy_ai_disabled_completion(uuid, uuid, text, jsonb, text, boolean, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION privacy_ai_disabled_unresolved(uuid, text) TO osc_tenant;
GRANT EXECUTE ON FUNCTION privacy_ai_disabled_resolve_unpriced(uuid, uuid, text, text, text) TO osc_tenant;
REVOKE ALL ON FUNCTION privacy_ai_disabled_unresolved(uuid, text) FROM osc_job, osc_auth, osc_realtime;
REVOKE ALL ON FUNCTION privacy_ai_disabled_resolve_unpriced(uuid, uuid, text, text, text) FROM osc_job, osc_auth, osc_realtime;

CREATE POLICY privacy_ai_audit_resolution_read ON audit_events
  FOR SELECT TO osc_privacy
  USING (workspace_id = tenant_id() AND action = 'ai.calls.resolved');
CREATE POLICY privacy_ai_audit_resolution_insert ON audit_events
  FOR INSERT TO osc_privacy
  WITH CHECK (workspace_id = tenant_id() AND action = 'ai.calls.resolved');

CREATE POLICY privacy_ai_usage_intents_owner ON ai_usage_intents
  FOR ALL TO osc_privacy
  USING (workspace_id = tenant_id())
  WITH CHECK (workspace_id = tenant_id());
GRANT SELECT, INSERT, UPDATE ON ai_usage_intents TO osc_privacy;

CREATE POLICY privacy_ai_usage_reservations_read ON ai_usage_reservations
  FOR SELECT TO osc_privacy
  USING (workspace_id = tenant_id());
GRANT SELECT ON ai_usage_reservations TO osc_privacy;

-- 0042 grants SELECT and UPDATE on ai_call_ledger, but its purge policy does
-- not match a normal tenant completion. This policy is the ledger write path
-- for an unpriced run that has no reservation.
CREATE POLICY privacy_ai_call_ledger_completion ON ai_call_ledger
  FOR SELECT TO osc_privacy
  USING (workspace_id = tenant_id());
CREATE POLICY privacy_ai_call_ledger_completion_upd ON ai_call_ledger
  FOR UPDATE TO osc_privacy
  USING (workspace_id = tenant_id())
  WITH CHECK (workspace_id = tenant_id());
