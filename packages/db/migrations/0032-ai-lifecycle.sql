-- Activation questions have no customer identities, conversations, events or sessions.
ALTER TABLE site_ai_settings ADD COLUMN autopilot_enabled boolean NOT NULL DEFAULT false,
 ADD COLUMN autopilot_version integer NOT NULL DEFAULT 1,
 ADD COLUMN approved_suite_id uuid, ADD COLUMN approved_snapshot_sha256 text,
 ADD COLUMN approved_knowledge_version integer, ADD COLUMN approved_by uuid,
 ADD COLUMN approved_identity jsonb,
 ADD FOREIGN KEY(workspace_id,approved_by) REFERENCES memberships(workspace_id,id);
ALTER TABLE ai_runs ALTER COLUMN conversation_id DROP NOT NULL,
 ADD COLUMN execution_kind text NOT NULL DEFAULT 'copilot' CHECK(execution_kind IN('copilot','autopilot','activation')),
 ADD COLUMN activation_question text CHECK(char_length(activation_question)<=8000),
 ADD COLUMN activation_snapshot_sha256 text,
 ADD COLUMN provider_identity jsonb,
 ADD COLUMN not_before timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN started_at timestamptz,
 ADD COLUMN generation_finished_at timestamptz,
 ADD COLUMN clarification boolean NOT NULL DEFAULT false,
 ADD CHECK((execution_kind='activation')=(conversation_id IS NULL));
ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_state_check;
ALTER TABLE ai_runs ADD CHECK(state IN('queued','reserving','running','succeeded','suppressed','failed','unknown'));
DROP INDEX ai_one_active_run;
CREATE UNIQUE INDEX ai_one_active_run ON ai_runs(conversation_id) WHERE state IN('reserving','running');
CREATE UNIQUE INDEX ai_one_queued_run ON ai_runs(conversation_id) WHERE state='queued';
CREATE INDEX ai_started_rate_idx ON ai_runs(conversation_id,started_at) WHERE started_at IS NOT NULL;
ALTER TABLE conversations ADD COLUMN ai_clarification_count integer NOT NULL DEFAULT 0 CHECK(ai_clarification_count BETWEEN 0 AND 2);
CREATE TABLE ai_activation_suites(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL,site_id uuid NOT NULL,requested_by uuid NOT NULL,
 request_key uuid NOT NULL,input_sha256 text NOT NULL,snapshot_sha256 text NOT NULL,identity jsonb NOT NULL,
 state text NOT NULL DEFAULT 'running' CHECK(state IN('running','completed','failed','approved')),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(workspace_id,site_id,id),UNIQUE(workspace_id,site_id,requested_by,request_key),
 FOREIGN KEY(workspace_id,site_id) REFERENCES sites(workspace_id,id),
 FOREIGN KEY(workspace_id,requested_by) REFERENCES memberships(workspace_id,id)
);
CREATE TABLE ai_activation_cases(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,site_id uuid NOT NULL,suite_id uuid NOT NULL,
 ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 19), question text NOT NULL CHECK(char_length(question) BETWEEN 1 AND 8000),run_id uuid,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','queued','succeeded','failed')),
 answer_sha256 text,label text CHECK(label IN('grounded','correct_handoff','bad')),reviewed_by uuid,reviewed_at timestamptz,
 UNIQUE(suite_id,ordinal),UNIQUE(run_id),
 FOREIGN KEY(workspace_id,site_id,suite_id) REFERENCES ai_activation_suites(workspace_id,site_id,id),
 FOREIGN KEY(workspace_id,site_id,run_id) REFERENCES ai_runs(workspace_id,site_id,id),
 FOREIGN KEY(workspace_id,reviewed_by) REFERENCES memberships(workspace_id,id)
);
ALTER TABLE site_ai_settings ADD FOREIGN KEY(workspace_id,site_id,approved_suite_id) REFERENCES ai_activation_suites(workspace_id,site_id,id);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['ai_activation_suites','ai_activation_cases'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id())',t);
 EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);
END LOOP; END $$;
-- Only opaque execution metadata crosses tenant boundaries for the 4 global / 1 workspace cap.
CREATE TABLE ai_execution_slots(run_id uuid PRIMARY KEY,workspace_id uuid NOT NULL,claimed_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX ai_execution_workspace ON ai_execution_slots(workspace_id);
CREATE TABLE ai_execution_turns(workspace_id uuid PRIMARY KEY,last_claim_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION claim_ai_execution(p_run uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE w uuid:=tenant_id(); BEGIN
 IF w IS NULL OR NOT EXISTS(SELECT 1 FROM ai_runs WHERE id=p_run AND workspace_id=w AND state='queued') THEN RETURN false; END IF;
 PERFORM pg_advisory_xact_lock(8711220032);
 IF EXISTS(SELECT 1 FROM ai_execution_slots WHERE run_id=p_run) THEN RETURN false; END IF;
 IF (SELECT count(*) FROM ai_execution_slots)>=4 OR EXISTS(SELECT 1 FROM ai_execution_slots WHERE workspace_id=w) THEN RETURN false; END IF;
 INSERT INTO ai_execution_slots(run_id,workspace_id) VALUES(p_run,w);
 INSERT INTO ai_execution_turns(workspace_id) VALUES(w) ON CONFLICT(workspace_id) DO UPDATE SET last_claim_at=now();
 RETURN true; END $$;
CREATE FUNCTION release_ai_execution(p_run uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 DELETE FROM ai_execution_slots WHERE run_id=p_run AND workspace_id=tenant_id(); $$;
CREATE FUNCTION due_ai_lifecycle(p_kind text,p_limit integer) RETURNS TABLE(workspace_id uuid,ref_id uuid) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT d.workspace_id,d.ref_id FROM scheduler_due d LEFT JOIN ai_execution_turns t ON t.workspace_id=d.workspace_id
 WHERE d.kind=p_kind AND d.due_at<=now()
 ORDER BY t.last_claim_at NULLS FIRST,d.due_at,d.ref_id LIMIT LEAST(GREATEST(p_limit,1),500); $$;
REVOKE ALL ON FUNCTION claim_ai_execution(uuid),release_ai_execution(uuid),due_ai_lifecycle(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_ai_execution(uuid),release_ai_execution(uuid) TO osc_tenant;
GRANT EXECUTE ON FUNCTION due_ai_lifecycle(text,integer) TO osc_job;
