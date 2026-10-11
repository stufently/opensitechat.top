-- Preserve schedules written through the pre-Task08 site-settings API.
-- Existing canonical snapshots always win. Legacy day zero means Sunday.
INSERT INTO business_schedules(workspace_id,site_id,version,timezone,weekly,exceptions)
SELECT s.workspace_id,s.id,1,s.settings->'schedule'->>'timezone',
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'day',CASE WHEN (i->>'day')::integer=0 THEN 7 ELSE (i->>'day')::integer END,
    'start',i->>'start','end',i->>'end')
    ORDER BY CASE WHEN (i->>'day')::integer=0 THEN 7 ELSE (i->>'day')::integer END,i->>'start')
    FROM jsonb_array_elements(s.settings->'schedule'->'intervals') i),'[]'::jsonb),
  '[]'::jsonb
FROM sites s
WHERE jsonb_typeof(s.settings->'schedule')='object'
  AND jsonb_typeof(s.settings->'schedule'->'intervals')='array'
  AND NOT EXISTS(SELECT 1 FROM business_schedules b WHERE b.site_id=s.id);

UPDATE sites s SET timezone=b.timezone
FROM business_schedules b WHERE b.site_id=s.id AND b.version=1
  AND NOT EXISTS(SELECT 1 FROM business_schedules newer WHERE newer.site_id=s.id AND newer.version>1);
