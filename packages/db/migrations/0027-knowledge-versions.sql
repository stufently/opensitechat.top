-- Immutable source content and separate candidate/publication pointers.
ALTER TABLE knowledge_sources ADD COLUMN kind text NOT NULL DEFAULT 'text' CHECK(kind IN('text','faq')),
 ADD COLUMN locale text NOT NULL DEFAULT 'simple' CHECK(locale IN('en','ru','simple')),
 ADD COLUMN state text NOT NULL DEFAULT 'ready' CHECK(state IN('ready','archived')),
 ADD COLUMN current_version_id uuid, ADD COLUMN draft_version_id uuid,
 ADD COLUMN url text, ADD COLUMN public_url_allowed boolean NOT NULL DEFAULT false;
CREATE TABLE knowledge_source_versions(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, site_id uuid NOT NULL, source_id uuid NOT NULL,
 version integer NOT NULL CHECK(version>0), title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 200),
 body text NOT NULL CHECK(char_length(body) BETWEEN 1 AND 100000), locale text NOT NULL CHECK(locale IN('en','ru','simple')),
 content_hash text NOT NULL CHECK(content_hash ~ '^[0-9a-f]{64}$'), state text NOT NULL CHECK(state IN('indexing','ready')),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(workspace_id,site_id,source_id,id), UNIQUE(source_id,version),
 FOREIGN KEY(workspace_id,site_id,source_id) REFERENCES knowledge_sources(workspace_id,site_id,id) ON DELETE CASCADE
);
INSERT INTO knowledge_source_versions(workspace_id,site_id,source_id,version,title,body,locale,content_hash,state)
 SELECT workspace_id,site_id,id,version,title,body,'simple',encode(digest(body,'sha256'),'hex'),'ready' FROM knowledge_sources;
UPDATE knowledge_sources s SET draft_version_id=v.id,current_version_id=CASE WHEN s.published THEN v.id END FROM knowledge_source_versions v WHERE v.source_id=s.id;
ALTER TABLE knowledge_sources ADD FOREIGN KEY(workspace_id,site_id,id,current_version_id) REFERENCES knowledge_source_versions(workspace_id,site_id,source_id,id),
 ADD FOREIGN KEY(workspace_id,site_id,id,draft_version_id) REFERENCES knowledge_source_versions(workspace_id,site_id,source_id,id);
ALTER TABLE knowledge_chunks DROP CONSTRAINT knowledge_chunks_source_id_ordinal_key,
 ADD COLUMN source_version_id uuid, ADD COLUMN locale text NOT NULL DEFAULT 'simple' CHECK(locale IN('en','ru','simple'));
UPDATE knowledge_chunks c SET source_version_id=v.id FROM knowledge_source_versions v WHERE v.source_id=c.source_id;
ALTER TABLE knowledge_chunks ALTER COLUMN source_version_id SET NOT NULL,
 ADD FOREIGN KEY(workspace_id,site_id,source_id,source_version_id) REFERENCES knowledge_source_versions(workspace_id,site_id,source_id,id) ON DELETE CASCADE,
 ADD UNIQUE(source_version_id,ordinal);
ALTER TABLE knowledge_chunks DROP COLUMN search;
ALTER TABLE knowledge_chunks ADD COLUMN search tsvector GENERATED ALWAYS AS(to_tsvector(CASE locale WHEN 'en' THEN 'english'::regconfig WHEN 'ru' THEN 'russian'::regconfig ELSE 'simple'::regconfig END,body)) STORED;
CREATE INDEX knowledge_search_idx ON knowledge_chunks USING gin(search);
CREATE FUNCTION knowledge_immutable_version() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN IF OLD.state='ready' THEN RAISE EXCEPTION 'Ready knowledge version is immutable'; END IF; RETURN NEW; END $$;
CREATE TRIGGER knowledge_version_immutable BEFORE UPDATE ON knowledge_source_versions FOR EACH ROW EXECUTE FUNCTION knowledge_immutable_version();
CREATE FUNCTION knowledge_immutable_chunk() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM knowledge_source_versions WHERE id=COALESCE(OLD.source_version_id,NEW.source_version_id) AND state='ready') THEN
  RAISE EXCEPTION 'Ready knowledge chunks are immutable';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER knowledge_chunk_immutable BEFORE INSERT OR UPDATE ON knowledge_chunks FOR EACH ROW EXECUTE FUNCTION knowledge_immutable_chunk();
CREATE TABLE knowledge_import_jobs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL,site_id uuid NOT NULL,requested_by uuid NOT NULL,
 request_key uuid NOT NULL,input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),url text NOT NULL,title text NOT NULL,
 source_id uuid,expected_version integer,candidate_version_id uuid,state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','running','ready','failed')),
 lease_token uuid,lease_until timestamptz,fence integer NOT NULL DEFAULT 0,attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 error_code text CHECK(error_code IN('INVALID_URL','FETCH_FAILED','TIMEOUT','BODY_LIMIT','CONTENT_TYPE','INVALID_CONTENT','ACCESS_REVOKED','VERSION_CONFLICT','SOURCE_LIMIT','IMPORT_LIMIT','CLAIM_EXHAUSTED')),
 created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 UNIQUE(workspace_id,id),UNIQUE(workspace_id,site_id,requested_by,request_key),
 FOREIGN KEY(workspace_id,site_id) REFERENCES sites(workspace_id,id),
 FOREIGN KEY(workspace_id,requested_by) REFERENCES memberships(workspace_id,id),
 FOREIGN KEY(workspace_id,site_id,source_id) REFERENCES knowledge_sources(workspace_id,site_id,id),
 FOREIGN KEY(workspace_id,site_id,source_id,candidate_version_id) REFERENCES knowledge_source_versions(workspace_id,site_id,source_id,id)
);
CREATE INDEX knowledge_import_active_idx ON knowledge_import_jobs(workspace_id,site_id,state) WHERE state IN('queued','running');
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['knowledge_source_versions','knowledge_import_jobs'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id())',t);
 EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);
END LOOP; END $$;
