CREATE TABLE site_engagement(
 workspace_id uuid NOT NULL, site_id uuid PRIMARY KEY,
 settings jsonb NOT NULL DEFAULT '{"starters":[],"invitation":null}'::jsonb,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(workspace_id,site_id) REFERENCES sites(workspace_id,id) ON DELETE CASCADE,
 CHECK(jsonb_typeof(settings)='object' AND jsonb_typeof(settings->'starters')='array' AND jsonb_array_length(settings->'starters')<=3)
);
ALTER TABLE site_engagement ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_engagement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON site_engagement TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id());
GRANT SELECT,INSERT,UPDATE,DELETE ON site_engagement TO osc_tenant;
