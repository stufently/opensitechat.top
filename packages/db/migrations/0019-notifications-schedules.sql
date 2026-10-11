-- Canonical tenant data and immutable business schedule snapshots.
CREATE TABLE business_schedules(workspace_id uuid NOT NULL,site_id uuid NOT NULL,version integer NOT NULL CHECK(version>0),timezone text NOT NULL,weekly jsonb NOT NULL,exceptions jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(site_id,version),FOREIGN KEY(workspace_id,site_id)REFERENCES sites(workspace_id,id));
CREATE TABLE notification_preferences(workspace_id uuid NOT NULL,membership_id uuid PRIMARY KEY,version integer NOT NULL DEFAULT 1,email_enabled boolean NOT NULL DEFAULT false,push_enabled boolean NOT NULL DEFAULT false,event_types text[] NOT NULL DEFAULT ARRAY['message.created','conversation.handoff','conversation.assigned'],quiet_hours jsonb,updated_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(workspace_id,membership_id)REFERENCES memberships(workspace_id,id));
CREATE TABLE push_subscriptions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,membership_id uuid NOT NULL,auth_session_id text NOT NULL REFERENCES session(id)ON DELETE CASCADE,endpoint_hash text NOT NULL,sealed text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,UNIQUE(workspace_id,membership_id,auth_session_id,endpoint_hash),FOREIGN KEY(workspace_id,membership_id)REFERENCES memberships(workspace_id,id));
CREATE TABLE notification_deliveries(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,event_id uuid NOT NULL,conversation_id uuid NOT NULL,site_id uuid NOT NULL,membership_id uuid NOT NULL,channel text NOT NULL CHECK(channel IN('email','push')),event_type text NOT NULL CHECK(event_type IN('message.created','conversation.handoff','conversation.assigned')),state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','running','sent','dead','suppressed')),due_at timestamptz NOT NULL DEFAULT now(),attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 6),manual_retries integer NOT NULL DEFAULT 0,last_error text CHECK(last_error IN('UNAVAILABLE','TIMEOUT','REJECTED','INVALID_DESTINATION','TRANSPORT_FAILURE')),created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,UNIQUE(workspace_id,id),UNIQUE(workspace_id,event_id,membership_id,channel),FOREIGN KEY(workspace_id,event_id)REFERENCES outbox_events(workspace_id,id),FOREIGN KEY(workspace_id,site_id,conversation_id)REFERENCES conversations(workspace_id,site_id,id),FOREIGN KEY(workspace_id,membership_id)REFERENCES memberships(workspace_id,id));
CREATE TABLE notification_journal(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,job_id uuid NOT NULL,event_id uuid NOT NULL,fence integer NOT NULL,attempt integer NOT NULL,state text NOT NULL CHECK(state IN('started','sent','failed','unknown','suppressed')),error_code text CHECK(error_code IN('UNAVAILABLE','TIMEOUT','REJECTED','INVALID_DESTINATION','TRANSPORT_FAILURE')),created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,UNIQUE(job_id,fence),FOREIGN KEY(workspace_id,job_id)REFERENCES notification_deliveries(workspace_id,id));
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['business_schedules','notification_preferences','push_subscriptions','notification_deliveries','notification_journal']LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id())',t);EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);END LOOP;END$$;
REVOKE UPDATE,DELETE ON business_schedules FROM osc_tenant;
-- No destination/body/token/key in cross-tenant scheduler metadata.
CREATE TABLE notification_jobs(job_id uuid PRIMARY KEY,workspace_id uuid NOT NULL,state text NOT NULL,due_at timestamptz NOT NULL,lease_until timestamptz,fence integer NOT NULL DEFAULT 0);
CREATE INDEX notification_jobs_due ON notification_jobs(state,due_at);
CREATE TABLE notification_workspace_turns(workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),last_claimed_at timestamptz NOT NULL);
GRANT SELECT ON notification_jobs TO osc_job;
CREATE FUNCTION sync_notification_job()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 IF NEW.workspace_id IS DISTINCT FROM tenant_id()THEN RAISE EXCEPTION 'Tenant context required';END IF;
 INSERT INTO notification_jobs(job_id,workspace_id,state,due_at)VALUES(NEW.id,NEW.workspace_id,NEW.state,NEW.due_at)
 ON CONFLICT(job_id)DO UPDATE SET state=EXCLUDED.state,due_at=EXCLUDED.due_at,lease_until=CASE WHEN EXCLUDED.state='running'THEN notification_jobs.lease_until ELSE NULL END;
 RETURN NEW;END$$;
REVOKE ALL ON FUNCTION sync_notification_job()FROM PUBLIC;
CREATE TRIGGER notification_job_sync AFTER INSERT OR UPDATE OF state,due_at ON notification_deliveries FOR EACH ROW EXECUTE FUNCTION sync_notification_job();
CREATE FUNCTION claim_notification_job()RETURNS TABLE(workspace_id uuid,job_id uuid,fence integer)LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE chosen notification_jobs%ROWTYPE;BEGIN
 PERFORM pg_advisory_xact_lock(710019);
 IF(SELECT count(*)FROM notification_jobs j WHERE j.lease_until>clock_timestamp())>=8 THEN RETURN;END IF;
 SELECT j.*INTO chosen FROM notification_jobs j LEFT JOIN notification_workspace_turns t ON t.workspace_id=j.workspace_id
 WHERE j.state IN('queued','running')AND j.due_at<=clock_timestamp()AND(j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
 AND(SELECT count(*)FROM notification_jobs active WHERE active.workspace_id=j.workspace_id AND active.lease_until>clock_timestamp())<2
 ORDER BY t.last_claimed_at NULLS FIRST,j.due_at,j.job_id FOR UPDATE OF j SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN;END IF;
 INSERT INTO notification_workspace_turns(workspace_id,last_claimed_at)VALUES(chosen.workspace_id,clock_timestamp())ON CONFLICT ON CONSTRAINT notification_workspace_turns_pkey DO UPDATE SET last_claimed_at=EXCLUDED.last_claimed_at;
 UPDATE notification_jobs j SET lease_until=clock_timestamp()+interval'30 seconds',fence=j.fence+1,state='running'WHERE j.job_id=chosen.job_id RETURNING j.workspace_id,j.job_id,j.fence INTO workspace_id,job_id,fence;RETURN NEXT;
END$$;
REVOKE ALL ON FUNCTION claim_notification_job()FROM PUBLIC;GRANT EXECUTE ON FUNCTION claim_notification_job()TO osc_job;
CREATE FUNCTION notification_fence_current(p_id uuid,p_fence integer)RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE row notification_jobs%ROWTYPE;BEGIN
 SELECT *INTO row FROM notification_jobs WHERE job_id=p_id AND workspace_id=tenant_id()FOR UPDATE;
 RETURN FOUND AND row.fence=p_fence AND row.state='running'AND row.lease_until>clock_timestamp();
END$$;
REVOKE ALL ON FUNCTION notification_fence_current(uuid,integer)FROM PUBLIC;GRANT EXECUTE ON FUNCTION notification_fence_current(uuid,integer)TO osc_tenant;
CREATE FUNCTION heartbeat_notification_job(p_id uuid,p_fence integer)RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 UPDATE notification_jobs SET lease_until=clock_timestamp()+interval'30 seconds'WHERE job_id=p_id AND workspace_id=tenant_id()AND fence=p_fence AND state='running'AND lease_until>clock_timestamp();RETURN FOUND;END$$;
REVOKE ALL ON FUNCTION heartbeat_notification_job(uuid,integer)FROM PUBLIC;GRANT EXECUTE ON FUNCTION heartbeat_notification_job(uuid,integer)TO osc_tenant;
-- Minimal scoped auth projections; runtime never receives access to global auth tables.
CREATE FUNCTION notification_member_email(p_member uuid)RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT u.email FROM memberships m JOIN workspaces w ON w.id=m.workspace_id JOIN "user"u ON u.id=m.user_id WHERE m.id=p_member AND m.workspace_id=tenant_id()AND m.state='active'AND w.lifecycle='active'
$$;
REVOKE ALL ON FUNCTION notification_member_email(uuid)FROM PUBLIC;GRANT EXECUTE ON FUNCTION notification_member_email(uuid)TO osc_tenant;
CREATE FUNCTION notification_session_current(p_member uuid,p_session text)RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM memberships m JOIN workspaces w ON w.id=m.workspace_id JOIN session s ON s."userId"=m.user_id WHERE m.id=p_member AND m.workspace_id=tenant_id()AND m.state='active'AND w.lifecycle='active'AND s.id=p_session AND s."expiresAt">clock_timestamp())
$$;
REVOKE ALL ON FUNCTION notification_session_current(uuid,text)FROM PUBLIC;GRANT EXECUTE ON FUNCTION notification_session_current(uuid,text)TO osc_tenant;
