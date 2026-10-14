-- Preserve released metadata contract, owner and grants.
-- Validate the complete batch before one statement; proof TTL unchanged.
CREATE OR REPLACE FUNCTION public.privacy_live_scopes(p_scopes jsonb)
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
  END LOOP;

  RETURN QUERY
  WITH requested AS MATERIALIZED (
    SELECT (ordinality-1)::integer AS idx,
           (value->>'workspace_id')::uuid AS ws,
           (value->>'site_id')::uuid AS sid,
           (value->>'visitor_id')::uuid AS vid,
           (value->>'conversation_id')::uuid AS cid,
           value ? 'site_id' AS has_site,
           value ? 'visitor_id' AS has_visitor,
           value ? 'conversation_id' AS has_conv
    FROM jsonb_array_elements(p_scopes) WITH ORDINALITY
  ), checked AS (
    SELECT r.idx,
           COALESCE(w.lifecycle='active',false)
           AND (NOT r.has_site OR (s.id IS NOT NULL AND s.state='active'))
           AND (NOT r.has_visitor OR
                (v.id IS NOT NULL AND v.deleted_at IS NULL
                 AND vs.id IS NOT NULL AND vs.state='active'
                 AND (NOT r.has_site OR v.site_id=r.sid)))
           AND (NOT r.has_conv OR
                (c.id IS NOT NULL AND cs.id IS NOT NULL AND cs.state='active'
                 AND cv.id IS NOT NULL AND cv.deleted_at IS NULL
                 AND (NOT r.has_site OR c.site_id=r.sid)
                 AND (NOT r.has_visitor OR c.visitor_id=r.vid))) AS is_alive,
           c.retention_floor AS floor_value,
           c.public_retention_floor AS public_value,
           c.visibility_epoch AS epoch_value
    FROM requested r
    LEFT JOIN public.workspaces w ON w.id=r.ws
    LEFT JOIN public.sites s ON s.id=r.sid AND s.workspace_id=r.ws
    LEFT JOIN public.visitors v ON v.id=r.vid AND v.workspace_id=r.ws
    LEFT JOIN public.sites vs ON vs.id=v.site_id AND vs.workspace_id=v.workspace_id
    LEFT JOIN public.conversations c ON c.id=r.cid AND c.workspace_id=r.ws
    LEFT JOIN public.sites cs ON cs.id=c.site_id AND cs.workspace_id=c.workspace_id
    LEFT JOIN public.visitors cv ON cv.id=c.visitor_id AND cv.workspace_id=c.workspace_id AND cv.site_id=c.site_id
  )
  SELECT q.idx, q.is_alive,
         CASE WHEN q.is_alive THEN q.floor_value END,
         CASE WHEN q.is_alive THEN q.public_value END,
         CASE WHEN q.is_alive THEN q.epoch_value END
  FROM checked q ORDER BY q.idx;
END;
$$;
