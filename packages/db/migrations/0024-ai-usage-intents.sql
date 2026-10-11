ALTER TABLE ai_runs ADD COLUMN effect_lease uuid;
CREATE TABLE ai_usage_intents(workspace_id uuid NOT NULL,run_id uuid PRIMARY KEY,kind text NOT NULL CHECK(kind IN('settle','release','unknown')),payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','applied')),created_at timestamptz NOT NULL DEFAULT now(),applied_at timestamptz,FOREIGN KEY(workspace_id,run_id)REFERENCES ai_usage_reservations(workspace_id,run_id));
ALTER TABLE ai_usage_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_usage_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_usage_intents TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id());
GRANT SELECT,INSERT,UPDATE ON ai_usage_intents TO osc_tenant;
CREATE FUNCTION due_ai_usage_intents(p_limit integer)RETURNS TABLE(workspace_id uuid,ref_id uuid)LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$SELECT workspace_id,run_id FROM ai_usage_intents WHERE state='pending' ORDER BY created_at,run_id LIMIT greatest(0,least(p_limit,100))$$;
REVOKE ALL ON FUNCTION due_ai_usage_intents(integer)FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_ai_usage_intents(integer)TO osc_job;
