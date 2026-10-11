ALTER TABLE attachments DROP CONSTRAINT attachments_state_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_state_check CHECK(state IN('uploading','processing','ready','rejected','attached','deleting','deleted'));
ALTER TABLE attachments ADD COLUMN sha256 text CHECK(sha256 ~ '^[0-9a-f]{64}$');
CREATE OR REPLACE FUNCTION sync_attachment_job()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 IF NEW.workspace_id IS DISTINCT FROM tenant_id()THEN RAISE EXCEPTION 'Invalid attachment context';END IF;
 IF NEW.state='deleted'THEN DELETE FROM attachment_jobs WHERE attachment_id=NEW.id;
 ELSE INSERT INTO attachment_jobs(attachment_id,workspace_id,kind,due_at)VALUES(NEW.id,NEW.workspace_id,CASE WHEN NEW.state='processing'THEN'process'ELSE'gc'END,CASE WHEN NEW.state IN('processing','deleting')THEN now()ELSE NEW.expires_at END)
 ON CONFLICT(attachment_id)DO UPDATE SET kind=EXCLUDED.kind,due_at=EXCLUDED.due_at,lease_until=NULL;END IF;
 RETURN NEW;END$$;
