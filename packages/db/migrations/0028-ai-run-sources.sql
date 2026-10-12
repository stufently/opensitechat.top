-- Private purpose snapshots and immutable, tenant-scoped retrieval provenance.
ALTER TABLE ai_runs
 ADD COLUMN purpose text NOT NULL DEFAULT 'draft' CHECK(purpose IN('draft','rephrase','translate','summary')),
 ADD COLUMN selected_message_id uuid,
 ADD COLUMN selected_text text CHECK(octet_length(selected_text)<=32000),
 ADD COLUMN target_locale text CHECK(target_locale IN('en','ru')),
 ADD COLUMN history_seq bigint,
 ADD UNIQUE(workspace_id,site_id,id),
 ADD FOREIGN KEY(workspace_id,site_id,selected_message_id) REFERENCES messages(workspace_id,site_id,id),
 ADD CHECK(
  (purpose='draft' AND selected_message_id IS NULL AND selected_text IS NULL AND target_locale IS NULL) OR
  (purpose='summary' AND selected_message_id IS NULL AND selected_text IS NULL AND target_locale IS NULL) OR
  (purpose='rephrase' AND selected_message_id IS NOT NULL AND selected_text IS NOT NULL AND target_locale IS NULL) OR
  (purpose='translate' AND selected_message_id IS NOT NULL AND selected_text IS NOT NULL AND target_locale IS NOT NULL)
 );
ALTER TABLE knowledge_chunks ADD UNIQUE(workspace_id,site_id,source_id,source_version_id,id);
ALTER TABLE knowledge_source_versions ADD UNIQUE(id,version);
CREATE TABLE ai_run_sources(
 workspace_id uuid NOT NULL,site_id uuid NOT NULL,run_id uuid NOT NULL,
 chunk_id uuid NOT NULL,source_id uuid NOT NULL,source_version_id uuid NOT NULL,
 source_version integer NOT NULL CHECK(source_version>0),
 title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 200),
 ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 5),
 PRIMARY KEY(run_id,chunk_id),UNIQUE(run_id,ordinal),
 FOREIGN KEY(workspace_id,site_id,run_id) REFERENCES ai_runs(workspace_id,site_id,id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,site_id,source_id) REFERENCES knowledge_sources(workspace_id,site_id,id),
 FOREIGN KEY(workspace_id,site_id,source_id,source_version_id) REFERENCES knowledge_source_versions(workspace_id,site_id,source_id,id),
 FOREIGN KEY(source_version_id,source_version) REFERENCES knowledge_source_versions(id,version),
 FOREIGN KEY(workspace_id,site_id,source_id,source_version_id,chunk_id) REFERENCES knowledge_chunks(workspace_id,site_id,source_id,source_version_id,id)
);
ALTER TABLE ai_run_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_run_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_run_sources TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id());
GRANT SELECT,INSERT,UPDATE,DELETE ON ai_run_sources TO osc_tenant;
