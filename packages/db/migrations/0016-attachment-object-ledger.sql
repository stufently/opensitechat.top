-- Keys are reserved durably before storage I/O, including uncommitted outputs.
CREATE TABLE attachment_objects(workspace_id uuid NOT NULL,attachment_id uuid NOT NULL,object_key text PRIMARY KEY,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(workspace_id,attachment_id)REFERENCES attachments(workspace_id,id));
CREATE INDEX attachment_objects_owner ON attachment_objects(workspace_id,attachment_id);
INSERT INTO attachment_objects(workspace_id,attachment_id,object_key)SELECT workspace_id,id,quarantine_key FROM attachments;
INSERT INTO attachment_objects(workspace_id,attachment_id,object_key)SELECT workspace_id,id,ready_key FROM attachments WHERE ready_key IS NOT NULL ON CONFLICT DO NOTHING;
ALTER TABLE attachment_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE attachment_objects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON attachment_objects TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id());
GRANT SELECT,INSERT,DELETE ON attachment_objects TO osc_tenant;
