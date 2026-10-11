-- Preserve all template data. Existing cross-scope collisions require explicit operator resolution.
DO $$BEGIN
 IF EXISTS(SELECT 1 FROM canned_replies GROUP BY workspace_id,lower(shortcut)HAVING count(*)>1)THEN
 RAISE EXCEPTION 'Duplicate canned reply shortcuts exist within a workspace; resolve template shortcuts before applying migration 0018' USING ERRCODE='23505';
 END IF;
END$$;
CREATE UNIQUE INDEX canned_reply_workspace_shortcut_unique ON canned_replies(workspace_id,lower(shortcut));
DROP INDEX canned_reply_shortcut_unique;
