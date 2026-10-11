CREATE TABLE typing_snapshots (
  workspace_id uuid NOT NULL,
  site_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  reader_kind text NOT NULL CHECK(reader_kind IN ('member','visitor')),
  reader_id uuid NOT NULL,
  visitor_id uuid,
  identity_version integer,
  audience text NOT NULL CHECK(audience IN ('public','member')),
  active boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(conversation_id,reader_kind,reader_id),
  FOREIGN KEY(workspace_id,site_id,conversation_id) REFERENCES conversations(workspace_id,site_id,id),
  FOREIGN KEY(workspace_id,site_id,visitor_id) REFERENCES visitors(workspace_id,site_id,id),
  CHECK ((reader_kind='visitor' AND visitor_id IS NOT NULL AND identity_version IS NOT NULL AND audience='public') OR
         (reader_kind='member' AND visitor_id IS NULL AND identity_version IS NULL))
);
CREATE INDEX typing_expiry_idx ON typing_snapshots(workspace_id,expires_at);
ALTER TABLE typing_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE typing_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON typing_snapshots TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id());
GRANT SELECT,INSERT,UPDATE,DELETE ON typing_snapshots TO osc_tenant;
