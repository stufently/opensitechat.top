-- A workspace turn outlives individual jobs, including physical GC deletion.
CREATE TABLE attachment_workspace_turns(workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),last_claimed_at timestamptz NOT NULL);
INSERT INTO attachment_workspace_turns(workspace_id,last_claimed_at)SELECT workspace_id,max(last_claimed_at)FROM attachment_jobs GROUP BY workspace_id HAVING max(last_claimed_at)IS NOT NULL;
CREATE OR REPLACE FUNCTION claim_attachment_job(p_kind text)RETURNS TABLE(workspace_id uuid,attachment_id uuid,fence integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE chosen attachment_jobs%ROWTYPE;BEGIN
 IF p_kind NOT IN('process','gc')THEN RETURN;END IF;
 PERFORM pg_advisory_xact_lock(710011);
 IF (SELECT count(*)FROM attachment_jobs j WHERE j.lease_until>clock_timestamp())>=2 THEN RETURN;END IF;
 SELECT j.* INTO chosen FROM attachment_jobs j LEFT JOIN attachment_workspace_turns turn ON turn.workspace_id=j.workspace_id WHERE j.kind=p_kind AND j.due_at<=clock_timestamp()AND(j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
 AND NOT EXISTS(SELECT 1 FROM attachment_jobs active WHERE active.workspace_id=j.workspace_id AND active.lease_until>clock_timestamp())
 ORDER BY turn.last_claimed_at NULLS FIRST,j.due_at,j.attachment_id FOR UPDATE OF j SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN;END IF;
 INSERT INTO attachment_workspace_turns(workspace_id,last_claimed_at)VALUES(chosen.workspace_id,clock_timestamp())ON CONFLICT ON CONSTRAINT attachment_workspace_turns_pkey DO UPDATE SET last_claimed_at=EXCLUDED.last_claimed_at;
 UPDATE attachment_jobs j SET lease_until=clock_timestamp()+interval'15 seconds',fence=j.fence+1,last_claimed_at=clock_timestamp() WHERE j.attachment_id=chosen.attachment_id RETURNING j.workspace_id,j.attachment_id,j.fence INTO workspace_id,attachment_id,fence;
 RETURN NEXT;END$$;
