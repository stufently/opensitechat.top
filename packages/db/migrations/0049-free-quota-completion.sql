-- 0049-free-quota-completion
-- Additive corrections; original protocol command identity and physical cleanup proof remain immutable.

-- Reconcile once before replacing physical scans with the durable anonymous ledger.
-- Retain pre-existing counts, including conversations already physically deleted.
INSERT INTO public.quota_dialog_months(workspace_id,month,count)
 SELECT workspace_id,public.quota_utc_month(created_at),count(*)
 FROM public.conversations GROUP BY 1,2
 ON CONFLICT(workspace_id,month) DO UPDATE
 SET count=greatest(quota_dialog_months.count,EXCLUDED.count);

ALTER TABLE public.quota_dialog_months ADD COLUMN exhausted_at timestamptz;

-- One-time: the 500th surviving conversation, else now() when deletions leave fewer than 500 rows.
UPDATE public.quota_dialog_months q
 SET exhausted_at=COALESCE((
  SELECT c.created_at FROM public.conversations c
  WHERE c.workspace_id=q.workspace_id AND public.quota_utc_month(c.created_at)=q.month
  ORDER BY c.created_at,c.id OFFSET 499 LIMIT 1
 ),now())
 WHERE q.count>=500;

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
  v_workspace_held numeric;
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
      v_same := v_base AND j.temporary_byte_cap IS NOT NULL AND (
        j.temporary_byte_cap::text = v_selected OR (
          j.protocol_quota->>'state' = 'committed' AND j.state = 'completed' AND j.phase = 'done'
          AND j.protocol_quota->>'settledTemporaryBytes' = j.temporary_byte_cap::text
          AND j.temporary_byte_cap <= v_selected::bigint
        )
      );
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
    IF v_mode = 'saas' AND v_kind IN ('upload', 'export') THEN
      SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_workspace_held
      FROM public.portability_jobs q
      WHERE q.workspace_id = v_ws AND q.kind IN ('upload', 'export')
        AND q.temporary_byte_cap > 0;
      IF v_needed::numeric > 1073741824::numeric - v_workspace_held THEN
        RAISE EXCEPTION 'insufficient_capacity' USING ERRCODE = 'P0001';
      END IF;
    END IF;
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
ALTER FUNCTION public.portability_selfhost_quota_reserve(uuid,jsonb,text) OWNER TO osc_privacy;

CREATE OR REPLACE FUNCTION public.quota_usage_snapshot(p_exclude_job uuid DEFAULT NULL) RETURNS jsonb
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
 SELECT coalesce((SELECT count FROM public.quota_dialog_months WHERE workspace_id=w AND quota_dialog_months.month=v_month),0) INTO dialogs;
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

CREATE OR REPLACE FUNCTION public.quota_resource_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE w uuid:=NEW.workspace_id; mode text; life text; excluded uuid; u jsonb; k text; delta numeric:=0; cap numeric;
 mon text; current_month text:=public.quota_utc_month(now()); existing boolean;
BEGIN
 -- Privileged migration/restore fixtures retain their existing authority; workload roles never gain an unscoped write.
 IF public.tenant_id() IS DISTINCT FROM w THEN
  IF session_user IN('osc_tenant','osc_auth','osc_job','osc_realtime') THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
  RETURN NEW;
 END IF;
 SELECT x.mode,x.lifecycle INTO mode,life FROM public.workspaces x WHERE x.id=w FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
 IF TG_TABLE_NAME='messages' THEN
  IF mode='saas' AND life='active' AND NEW.visibility='public' AND EXISTS (
   SELECT 1 FROM public.quota_dialog_months q WHERE q.workspace_id=w AND q.month=current_month
    AND q.count>=500 AND q.exhausted_at<=now()-interval '7 days'
  ) THEN RAISE EXCEPTION 'quota_exceeded:monthlyDialogs' USING ERRCODE='P0001'; END IF;
  RETURN NEW;
 END IF;
 IF life='importing' THEN
  SELECT j.id INTO excluded FROM public.portability_jobs j WHERE j.workspace_id=w AND j.kind='import' AND j.state='running'
   AND j.phase IN('objects','apply') AND j.lease_until>clock_timestamp() AND j.import_stage_receipt IS NOT NULL
   AND j.import_authority IS NOT NULL AND j.protocol_quota->>'state' IN('reserved','committed') ORDER BY j.id LIMIT 1;
 END IF;
 IF TG_TABLE_NAME='conversations' THEN
  IF TG_OP='INSERT' THEN
   mon:=public.quota_utc_month(NEW.created_at);

   IF mode='saas' AND mon=current_month THEN
    u:=public.quota_usage_snapshot(excluded);
    IF (u->>'monthlyDialogs')::bigint>=500 THEN RAISE EXCEPTION 'quota_exceeded:monthlyDialogs' USING ERRCODE='P0001'; END IF;
   END IF;
   INSERT INTO public.quota_dialog_months(workspace_id,month,count,exhausted_at) VALUES(w,mon,1,NULL)
    ON CONFLICT(workspace_id,month) DO UPDATE SET
     count=quota_dialog_months.count+1,
     exhausted_at=CASE WHEN quota_dialog_months.count+1>=500 THEN COALESCE(quota_dialog_months.exhausted_at,now()) ELSE quota_dialog_months.exhausted_at END;
  ELSIF mode='saas' AND life='active' AND OLD.status IN('resolved','spam') AND NEW.status IN('open','pending') AND EXISTS (
   SELECT 1 FROM public.quota_dialog_months q WHERE q.workspace_id=w AND q.month=current_month
    AND q.count>=500 AND q.exhausted_at<=now()-interval '7 days'
  ) THEN RAISE EXCEPTION 'quota_exceeded:monthlyDialogs' USING ERRCODE='P0001';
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

-- Authorization, privacy and independent transfer barriers run before quota
-- accounting. A full SaaS site cap must not mask a restored closed gate.
ALTER TRIGGER quota_sites ON public.sites RENAME TO z_quota_sites;
ALTER TRIGGER quota_memberships ON public.memberships RENAME TO z_quota_memberships;
ALTER TRIGGER quota_invitations ON public.invitations RENAME TO z_quota_invitations;
ALTER TRIGGER quota_sources ON public.knowledge_sources RENAME TO z_quota_sources;
ALTER TRIGGER quota_chunks ON public.knowledge_chunks RENAME TO z_quota_chunks;
ALTER TRIGGER quota_files ON public.storage_accounts RENAME TO z_quota_files;
ALTER TRIGGER quota_dialogs ON public.conversations RENAME TO z_quota_dialogs;

CREATE FUNCTION public.quota_import_write_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF current_user NOT IN ('osc_tenant','osc_auth','osc_job','osc_realtime') THEN RETURN NEW; END IF;
 IF public.tenant_id() IS DISTINCT FROM NEW.workspace_id THEN
  RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501';
 END IF;
 -- Serialize the lifecycle check with activation, before transfer's SHARE lock.
 PERFORM w.id FROM public.workspaces w WHERE w.id=NEW.workspace_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
 IF EXISTS (SELECT 1 FROM public.workspaces w WHERE w.id=NEW.workspace_id AND w.lifecycle='importing') THEN
  RAISE EXCEPTION 'import worker required' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END;$$;
ALTER FUNCTION public.quota_import_write_guard() OWNER TO osc_privacy;
REVOKE ALL ON FUNCTION public.quota_import_write_guard() FROM PUBLIC,osc_tenant,osc_auth,osc_job,osc_realtime;

CREATE TRIGGER a_quota_import_sites BEFORE INSERT OR UPDATE ON public.sites FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_memberships BEFORE INSERT OR UPDATE ON public.memberships FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_invitations BEFORE INSERT OR UPDATE ON public.invitations FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_knowledge_sources BEFORE INSERT OR UPDATE ON public.knowledge_sources FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_knowledge_chunks BEFORE INSERT OR UPDATE ON public.knowledge_chunks FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_storage_accounts BEFORE INSERT OR UPDATE ON public.storage_accounts FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_conversations BEFORE INSERT OR UPDATE ON public.conversations FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER a_quota_import_messages BEFORE INSERT OR UPDATE ON public.messages FOR EACH ROW EXECUTE FUNCTION public.quota_import_write_guard();
CREATE TRIGGER z_quota_messages BEFORE INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.quota_resource_guard();

-- Nonactive workspaces cannot leave expired outgoing retries permanently queued.
CREATE OR REPLACE FUNCTION public.claim_webhook_delivery()
RETURNS TABLE(workspace_id uuid, delivery_id uuid, fence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  chosen webhook_deliveries%ROWTYPE;
  v_workspace uuid;
  inactive record;
BEGIN
  -- Revoke expired/queued deliveries without claiming or exposing their payload.
  -- A live physical attempt keeps its lease and journal until its deadline.
  FOR inactive IN
    SELECT w.id FROM public.workspaces w
    WHERE w.lifecycle IN ('deleting','deleted','transferred') AND EXISTS (
      SELECT 1 FROM public.webhook_deliveries d WHERE d.workspace_id=w.id
        AND d.state IN ('queued','running')
        AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
    )
    ORDER BY w.id FOR UPDATE OF w SKIP LOCKED LIMIT 16
  LOOP
    WITH stopped AS (
      UPDATE public.webhook_deliveries d
      SET state='suppressed',fence=d.fence+1,lease_until=NULL,finished_at=clock_timestamp()
      WHERE d.workspace_id=inactive.id AND d.state IN ('queued','running')
        AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
        AND d.id IN (
          SELECT eligible.id FROM public.webhook_deliveries eligible
          WHERE eligible.workspace_id=inactive.id AND eligible.state IN ('queued','running')
            AND (eligible.lease_until IS NULL OR eligible.lease_until<=clock_timestamp())
          ORDER BY eligible.due_at,eligible.id FOR UPDATE OF eligible SKIP LOCKED LIMIT 100
        )
      RETURNING d.id
    )
    UPDATE public.webhook_journal j
      SET state='unknown',error_code='TIMEOUT',finished_at=clock_timestamp()
      FROM stopped s WHERE j.delivery_id=s.id AND j.state='started';
  END LOOP;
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

