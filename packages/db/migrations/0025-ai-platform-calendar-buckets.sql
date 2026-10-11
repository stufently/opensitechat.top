-- Only calendar buckets derived from a pre-provisioned policy; no wallet credit operation.
CREATE FUNCTION ensure_ai_platform_bucket(p_policy uuid,p_scope text,p_at timestamptz DEFAULT now())RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE policy ai_budget_policies;bucket uuid;starts timestamptz;ends timestamptz;ws uuid:=tenant_id();BEGIN
 IF ws IS NULL OR p_scope NOT IN('day','month')OR p_at IS NULL OR NOT isfinite(p_at)THEN RAISE EXCEPTION 'INVALID_BUDGET_BUCKET';END IF;
 PERFORM 1 FROM workspaces WHERE id=ws AND lifecycle='active'FOR UPDATE;IF NOT FOUND THEN RAISE EXCEPTION 'WORKSPACE_UNAVAILABLE';END IF;
 SELECT * INTO policy FROM ai_budget_policies WHERE workspace_id=ws AND id=p_policy AND funding='platform';IF NOT FOUND THEN RAISE EXCEPTION 'PLATFORM_POLICY_UNAVAILABLE';END IF;
 starts:=date_trunc(p_scope,p_at AT TIME ZONE 'UTC')AT TIME ZONE 'UTC';
 ends:=CASE WHEN p_scope='day'THEN starts+interval'1 day'ELSE (date_trunc('month',p_at AT TIME ZONE 'UTC')+interval'1 month')AT TIME ZONE 'UTC'END;
 SELECT id INTO bucket FROM budget_accounts WHERE workspace_id=ws AND policy_id=policy.id AND scope=p_scope AND period_start=starts;
 IF bucket IS NULL THEN
  INSERT INTO budget_accounts(workspace_id,site_id,policy_id,funding,scope,limit_micros,period_start,period_end)
  VALUES(ws,policy.site_id,policy.id,'platform',p_scope,CASE WHEN p_scope='day'THEN policy.daily_limit_micros ELSE policy.monthly_limit_micros END,starts,ends)RETURNING id INTO bucket;
 END IF;RETURN bucket;END$$;
REVOKE ALL ON FUNCTION ensure_ai_platform_bucket(uuid,text,timestamptz)FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_ai_platform_bucket(uuid,text,timestamptz)TO osc_tenant;
