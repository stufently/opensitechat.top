ALTER TABLE contacts ADD COLUMN version integer NOT NULL DEFAULT 1;
CREATE FUNCTION bump_contact_version() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$BEGIN NEW.version=OLD.version+1;NEW.updated_at=now();RETURN NEW;END$$;
CREATE TRIGGER contact_version BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION bump_contact_version();
CREATE TABLE tags(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 80),normalized_name text NOT NULL,color text NOT NULL CHECK(color ~ '^#[0-9a-fA-F]{6}$'),version integer NOT NULL DEFAULT 1,UNIQUE(workspace_id,id),UNIQUE(workspace_id,normalized_name));
CREATE TABLE conversation_tags(workspace_id uuid NOT NULL,conversation_id uuid NOT NULL,tag_id uuid NOT NULL,PRIMARY KEY(conversation_id,tag_id),FOREIGN KEY(workspace_id,conversation_id)REFERENCES conversations(workspace_id,id),FOREIGN KEY(workspace_id,tag_id)REFERENCES tags(workspace_id,id)ON DELETE CASCADE);
CREATE TABLE canned_replies(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),site_id uuid,title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 120),shortcut text NOT NULL CHECK(char_length(shortcut) BETWEEN 1 AND 80),body text NOT NULL CHECK(char_length(body) BETWEEN 1 AND 8000),version integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(workspace_id,site_id)REFERENCES sites(workspace_id,id));
CREATE UNIQUE INDEX canned_reply_shortcut_unique ON canned_replies(workspace_id,COALESCE(site_id,'00000000-0000-0000-0000-000000000000'::uuid),lower(shortcut));
CREATE TABLE storage_accounts(workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),used_bytes bigint NOT NULL DEFAULT 0 CHECK(used_bytes>=0),reserved_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0),limit_bytes bigint CHECK(limit_bytes>=0));
CREATE TABLE attachments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,site_id uuid NOT NULL,visitor_id uuid NOT NULL,uploader_scope text NOT NULL,uploader_session_id uuid,uploader_identity_version integer,conversation_id uuid,message_id uuid,ordinal integer CHECK(ordinal BETWEEN 0 AND 2),state text NOT NULL DEFAULT 'uploading' CHECK(state IN('uploading','processing','ready','rejected','deleted')),declared_mime text NOT NULL,mime text,filename text,quarantine_key text NOT NULL,ready_key text,byte_size integer CHECK(byte_size BETWEEN 0 AND 5242880),width integer,height integer,rejection_code text,attempts integer NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL DEFAULT now()+interval'24 hours',UNIQUE(workspace_id,id),UNIQUE(workspace_id,site_id,id),UNIQUE(message_id,ordinal),FOREIGN KEY(workspace_id,site_id,visitor_id)REFERENCES visitors(workspace_id,site_id,id),FOREIGN KEY(workspace_id,site_id,conversation_id)REFERENCES conversations(workspace_id,site_id,id),FOREIGN KEY(workspace_id,site_id,message_id)REFERENCES messages(workspace_id,site_id,id),CHECK((message_id IS NULL)=(ordinal IS NULL)));
CREATE TABLE storage_reservations(workspace_id uuid NOT NULL,attachment_id uuid PRIMARY KEY,amount bigint NOT NULL CHECK(amount>=0),state text NOT NULL DEFAULT 'reserved' CHECK(state IN('reserved','settled','released')),expires_at timestamptz NOT NULL DEFAULT now()+interval'24 hours',FOREIGN KEY(workspace_id,attachment_id)REFERENCES attachments(workspace_id,id));
CREATE TABLE attachment_jobs(attachment_id uuid PRIMARY KEY,workspace_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN('process','gc')),due_at timestamptz NOT NULL,lease_until timestamptz,fence integer NOT NULL DEFAULT 0,last_claimed_at timestamptz);
CREATE INDEX attachment_due ON attachment_jobs(due_at);
CREATE FUNCTION sync_attachment_job()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 IF NEW.workspace_id IS DISTINCT FROM tenant_id()THEN RAISE EXCEPTION 'Invalid attachment context';END IF;
 IF NEW.state='deleted'THEN DELETE FROM attachment_jobs WHERE attachment_id=NEW.id;
 ELSE INSERT INTO attachment_jobs(attachment_id,workspace_id,kind,due_at)VALUES(NEW.id,NEW.workspace_id,CASE WHEN NEW.state='processing'THEN'process'ELSE'gc'END,CASE WHEN NEW.state='processing'THEN now()ELSE NEW.expires_at END)
 ON CONFLICT(attachment_id)DO UPDATE SET kind=EXCLUDED.kind,due_at=EXCLUDED.due_at,lease_until=NULL;END IF;
 RETURN NEW;END$$;
CREATE TRIGGER attachment_job_sync AFTER INSERT OR UPDATE OF state,expires_at ON attachments FOR EACH ROW EXECUTE FUNCTION sync_attachment_job();
CREATE FUNCTION claim_attachment_job(p_kind text)RETURNS TABLE(workspace_id uuid,attachment_id uuid,fence integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE chosen attachment_jobs%ROWTYPE;BEGIN
 IF p_kind NOT IN('process','gc')THEN RETURN;END IF;
 PERFORM pg_advisory_xact_lock(710011);
 IF (SELECT count(*)FROM attachment_jobs j WHERE j.lease_until>now())>=2 THEN RETURN;END IF;
 SELECT j.* INTO chosen FROM attachment_jobs j WHERE j.kind=p_kind AND j.due_at<=now()AND(j.lease_until IS NULL OR j.lease_until<=now())
 AND NOT EXISTS(SELECT 1 FROM attachment_jobs active WHERE active.workspace_id=j.workspace_id AND active.lease_until>now())
 ORDER BY j.last_claimed_at NULLS FIRST,j.due_at,j.attachment_id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN;END IF;
 UPDATE attachment_jobs j SET lease_until=now()+interval'15 seconds',fence=j.fence+1,last_claimed_at=now() WHERE j.attachment_id=chosen.attachment_id RETURNING j.workspace_id,j.attachment_id,j.fence INTO workspace_id,attachment_id,fence;
 RETURN NEXT;END$$;
CREATE FUNCTION attachment_fence_current(p_id uuid,p_fence integer)RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$SELECT EXISTS(SELECT 1 FROM attachment_jobs WHERE attachment_id=p_id AND workspace_id=tenant_id()AND fence=p_fence AND lease_until>now())$$;
CREATE FUNCTION release_attachment_job(p_id uuid,p_fence integer,p_delay integer)RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 UPDATE attachment_jobs SET lease_until=NULL,due_at=now()+make_interval(secs=>GREATEST(1,LEAST(p_delay,86400)))WHERE attachment_id=p_id AND workspace_id=tenant_id()AND fence=p_fence;RETURN FOUND;END$$;
REVOKE ALL ON FUNCTION sync_attachment_job(),claim_attachment_job(text),attachment_fence_current(uuid,integer),release_attachment_job(uuid,integer,integer),bump_contact_version()FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_attachment_job(text)TO osc_job;
GRANT EXECUTE ON FUNCTION attachment_fence_current(uuid,integer),release_attachment_job(uuid,integer,integer)TO osc_tenant;
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['tags','conversation_tags','canned_replies','storage_accounts','attachments','storage_reservations']LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id())',t);EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);
 END LOOP;END$$;
