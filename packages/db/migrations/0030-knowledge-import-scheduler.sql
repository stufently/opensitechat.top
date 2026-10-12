-- Metadata only: oldest due import per eligible workspace, separate from all other pools.
CREATE FUNCTION due_knowledge_imports(p_limit integer,p_excluded uuid[])
RETURNS TABLE(workspace_id uuid,ref_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT next.workspace_id,next.ref_id FROM (
  SELECT DISTINCT ON(d.workspace_id) d.workspace_id,d.ref_id,d.due_at
  FROM scheduler_due d
  JOIN workspaces w ON w.id=d.workspace_id AND w.lifecycle='active'
  WHERE d.kind='knowledge.import' AND d.due_at<=clock_timestamp()
   AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
   AND NOT(d.workspace_id=ANY(COALESCE(p_excluded,'{}'::uuid[])))
  ORDER BY d.workspace_id,d.due_at,d.ref_id
 ) next ORDER BY next.due_at,next.workspace_id,next.ref_id
 LIMIT greatest(0,least(p_limit,100))
$$;
REVOKE ALL ON FUNCTION due_knowledge_imports(integer,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_knowledge_imports(integer,uuid[]) TO osc_job;
CREATE INDEX knowledge_import_due_idx ON scheduler_due(workspace_id,due_at,ref_id)
 WHERE kind='knowledge.import';
