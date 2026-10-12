-- 0027 is immutable. Guard both sides of a moved chunk and protect versions
-- that an active source can still publish. Retired/archived chunks allow GC.
CREATE OR REPLACE FUNCTION knowledge_immutable_chunk() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF EXISTS(
   SELECT 1 FROM knowledge_source_versions v
   JOIN knowledge_sources s ON s.workspace_id=v.workspace_id AND s.site_id=v.site_id AND s.id=v.source_id
   WHERE v.id=OLD.source_version_id AND v.state='ready' AND s.state='ready'
    AND (s.current_version_id=v.id OR s.draft_version_id=v.id)
  ) THEN RAISE EXCEPTION 'Current or candidate knowledge chunks cannot be deleted'; END IF;
  RETURN OLD;
 END IF;
 IF EXISTS(SELECT 1 FROM knowledge_source_versions WHERE id=NEW.source_version_id AND state='ready') THEN
  RAISE EXCEPTION 'Ready knowledge chunks are immutable';
 END IF;
 IF TG_OP='UPDATE' THEN
  IF EXISTS(SELECT 1 FROM knowledge_source_versions WHERE id=OLD.source_version_id AND state='ready') THEN
   RAISE EXCEPTION 'Ready knowledge chunks are immutable';
  END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER knowledge_chunk_immutable ON knowledge_chunks;
CREATE TRIGGER knowledge_chunk_immutable BEFORE INSERT OR UPDATE OR DELETE ON knowledge_chunks
 FOR EACH ROW EXECUTE FUNCTION knowledge_immutable_chunk();
