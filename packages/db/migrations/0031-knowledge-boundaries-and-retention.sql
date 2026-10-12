-- Widen the character-only storage boundary for valid 100 KiB ASCII input
-- while preserving legacy multibyte bodies unchanged. Domain/fetch validation
-- enforces 100 KiB UTF8 for new content. Applied 0027/0029 remain unchanged.
ALTER TABLE knowledge_sources DROP CONSTRAINT knowledge_sources_body_check,
 ADD CONSTRAINT knowledge_sources_body_check CHECK(char_length(body) BETWEEN 1 AND 102400);
ALTER TABLE knowledge_source_versions DROP CONSTRAINT knowledge_source_versions_body_check,
 ADD CONSTRAINT knowledge_source_versions_body_check CHECK(char_length(body) BETWEEN 1 AND 102400);

-- Every ready version of an active source remains publishable, including
-- historical versions. Preserve all their chunks until the source is archived.
CREATE OR REPLACE FUNCTION knowledge_immutable_chunk() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF EXISTS(
   SELECT 1 FROM knowledge_source_versions v
   JOIN knowledge_sources s ON s.workspace_id=v.workspace_id AND s.site_id=v.site_id AND s.id=v.source_id
   WHERE v.id=OLD.source_version_id AND v.state='ready' AND s.state='ready'
  ) THEN RAISE EXCEPTION 'Publishable knowledge chunks cannot be deleted'; END IF;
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
