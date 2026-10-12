-- Future service cycles only: historical messages are not fabricated into clocks.
CREATE TABLE service_cycles(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL,site_id uuid NOT NULL,conversation_id uuid NOT NULL,
 cycle_no integer NOT NULL CHECK(cycle_no>0),opened_at timestamptz NOT NULL DEFAULT now(),
 schedule_version integer,schedule_snapshot jsonb NOT NULL,due_at timestamptz,escalation_due_at timestamptz,
 scheduling_reason text CHECK(scheduling_reason='NO_OPENING'),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','answered','closed_without_reply')),
 answered_at timestamptz,closed_at timestamptz,business_seconds double precision CHECK(business_seconds>=0),
 breached_at timestamptz,escalated_at timestamptz,
 UNIQUE(conversation_id,cycle_no),UNIQUE(workspace_id,id),
 FOREIGN KEY(workspace_id,site_id,conversation_id)REFERENCES conversations(workspace_id,site_id,id),
 FOREIGN KEY(site_id,schedule_version)REFERENCES business_schedules(site_id,version),
 CHECK((state='answered')=(answered_at IS NOT NULL)),CHECK((state='answered')=(business_seconds IS NOT NULL)),
 CHECK((state='pending')=(closed_at IS NULL)),CHECK(escalated_at IS NULL OR breached_at IS NOT NULL)
);
CREATE UNIQUE INDEX service_cycle_active ON service_cycles(conversation_id)WHERE state='pending';
CREATE INDEX service_cycle_report ON service_cycles(workspace_id,opened_at,site_id);
CREATE TABLE csat_ratings(workspace_id uuid NOT NULL,site_id uuid NOT NULL,conversation_id uuid NOT NULL,resolution_no integer NOT NULL CHECK(resolution_no>0),rating text NOT NULL CHECK(rating IN('good','bad')),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(conversation_id,resolution_no),FOREIGN KEY(workspace_id,site_id,conversation_id)REFERENCES conversations(workspace_id,site_id,id));
CREATE TABLE ai_confirmed_resolutions(workspace_id uuid NOT NULL,site_id uuid NOT NULL,conversation_id uuid NOT NULL,resolution_no integer NOT NULL CHECK(resolution_no>0),trigger_seq bigint NOT NULL,confirmed_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(conversation_id,resolution_no),FOREIGN KEY(workspace_id,site_id,conversation_id)REFERENCES conversations(workspace_id,site_id,id));
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['service_cycles','csat_ratings','ai_confirmed_resolutions']LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id())',t);
 EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);
END LOOP;END$$;
CREATE INDEX service_due_idx ON scheduler_due(workspace_id,due_at,ref_id)WHERE kind IN('service.assignment','sla.breach','sla.escalation');
-- Finite metadata only; excluded workspaces let each polling pass visit every tenant.
CREATE FUNCTION due_service_workspaces(p_limit integer,p_excluded uuid[] DEFAULT '{}',p_kind text DEFAULT 'all')
RETURNS TABLE(workspace_id uuid)LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT d.workspace_id FROM scheduler_due d JOIN workspaces w ON w.id=d.workspace_id AND w.lifecycle='active'
 WHERE p_kind IN('all','assignment','sla') AND d.kind IN('service.assignment','sla.breach','sla.escalation')
 AND (p_kind='all' OR (p_kind='assignment' AND d.kind='service.assignment') OR (p_kind='sla' AND d.kind IN('sla.breach','sla.escalation')))AND d.due_at<=clock_timestamp()
 AND NOT(d.workspace_id=ANY(COALESCE(p_excluded,'{}'::uuid[])))
 GROUP BY d.workspace_id ORDER BY min(d.due_at),d.workspace_id LIMIT greatest(0,least(p_limit,100))
$$;
REVOKE ALL ON FUNCTION due_service_workspaces(integer,uuid[],text)FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_service_workspaces(integer,uuid[],text)TO osc_job;
