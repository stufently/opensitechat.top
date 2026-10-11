-- A held fence protects the complete short tenant finalize transaction.
CREATE OR REPLACE FUNCTION attachment_fence_current(p_id uuid,p_fence integer)RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 PERFORM 1 FROM attachment_jobs WHERE attachment_id=p_id AND workspace_id=tenant_id()AND fence=p_fence AND lease_until>clock_timestamp()FOR UPDATE;
 RETURN FOUND;
END$$;
CREATE OR REPLACE FUNCTION claim_attachment_job(p_kind text)RETURNS TABLE(workspace_id uuid,attachment_id uuid,fence integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE chosen attachment_jobs%ROWTYPE;BEGIN
 IF p_kind NOT IN('process','gc')THEN RETURN;END IF;
 PERFORM pg_advisory_xact_lock(710011);
 IF (SELECT count(*)FROM attachment_jobs j WHERE j.lease_until>clock_timestamp())>=2 THEN RETURN;END IF;
 SELECT j.* INTO chosen FROM attachment_jobs j WHERE j.kind=p_kind AND j.due_at<=clock_timestamp()AND(j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
 AND NOT EXISTS(SELECT 1 FROM attachment_jobs active WHERE active.workspace_id=j.workspace_id AND active.lease_until>clock_timestamp())
 ORDER BY (SELECT max(history.last_claimed_at)FROM attachment_jobs history WHERE history.workspace_id=j.workspace_id)NULLS FIRST,j.due_at,j.attachment_id FOR UPDATE OF j SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN;END IF;
 UPDATE attachment_jobs j SET lease_until=clock_timestamp()+interval'15 seconds',fence=j.fence+1,last_claimed_at=clock_timestamp() WHERE j.attachment_id=chosen.attachment_id RETURNING j.workspace_id,j.attachment_id,j.fence INTO workspace_id,attachment_id,fence;
 RETURN NEXT;END$$;
CREATE OR REPLACE FUNCTION sync_attachment_job()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 IF NEW.workspace_id IS DISTINCT FROM tenant_id()THEN RAISE EXCEPTION 'Invalid attachment context';END IF;
 IF NEW.state='deleted'THEN DELETE FROM attachment_jobs WHERE attachment_id=NEW.id;
 ELSE INSERT INTO attachment_jobs(attachment_id,workspace_id,kind,due_at)VALUES(NEW.id,NEW.workspace_id,CASE WHEN NEW.state='processing'THEN'process'ELSE'gc'END,CASE WHEN NEW.state IN('processing','deleting')THEN now()ELSE NEW.expires_at END)
 ON CONFLICT(attachment_id)DO UPDATE SET kind=EXCLUDED.kind,due_at=EXCLUDED.due_at,lease_until=CASE WHEN NEW.state='deleting'THEN attachment_jobs.lease_until ELSE NULL END;END IF;
 RETURN NEW;END$$;
