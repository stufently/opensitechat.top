-- Signing secrets are encrypted in the domain and never exposed to auth_runtime.
CREATE TABLE site_identity_keys(workspace_id uuid NOT NULL,site_id uuid NOT NULL,encrypted_secret text NOT NULL,version integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(workspace_id,site_id),FOREIGN KEY(workspace_id,site_id) REFERENCES sites(workspace_id,id));
CREATE TABLE identity_nonces(workspace_id uuid NOT NULL,site_id uuid NOT NULL,nonce_hash text NOT NULL,expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(workspace_id,site_id,nonce_hash),FOREIGN KEY(workspace_id,site_id) REFERENCES sites(workspace_id,id));
CREATE INDEX identity_nonce_expiry_idx ON identity_nonces(expires_at);
ALTER TABLE visitor_sessions ADD COLUMN hard_expires_at timestamptz;
CREATE TABLE visitor_email_links(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,site_id uuid NOT NULL,visitor_id uuid NOT NULL,session_id uuid NOT NULL REFERENCES visitor_sessions(id),identity_version integer NOT NULL,email text NOT NULL,purpose text NOT NULL CHECK(purpose IN('verification','continuation')),token_hash text NOT NULL UNIQUE,expires_at timestamptz NOT NULL DEFAULT now()+interval'15 minutes',consumed_at timestamptz,revoked_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(workspace_id,site_id,visitor_id) REFERENCES visitors(workspace_id,site_id,id));
CREATE INDEX visitor_email_session_rate_idx ON visitor_email_links(session_id,created_at);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['site_identity_keys','identity_nonces','visitor_email_links'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id())',t);
 EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);
END LOOP; END $$;
CREATE VIEW auth_visitor_email_links AS
SELECT l.id,l.workspace_id,l.site_id,l.visitor_id,l.session_id,l.identity_version,l.token_hash,l.purpose,l.expires_at,l.consumed_at,l.revoked_at
FROM visitor_email_links l
JOIN visitors v ON v.id=l.visitor_id AND v.workspace_id=l.workspace_id AND v.site_id=l.site_id
JOIN visitor_sessions s ON s.id=l.session_id AND s.visitor_id=v.id AND s.workspace_id=l.workspace_id AND s.site_id=l.site_id
JOIN sites t ON t.id=l.site_id AND t.workspace_id=l.workspace_id
JOIN workspaces w ON w.id=l.workspace_id
WHERE v.deleted_at IS NULL AND v.blocked_at IS NULL AND v.identity_version=l.identity_version
AND s.revoked_at IS NULL AND s.expires_at>now() AND s.identity_version=v.identity_version
AND t.state='active' AND w.lifecycle='active';
GRANT SELECT ON auth_visitor_email_links TO osc_auth;
