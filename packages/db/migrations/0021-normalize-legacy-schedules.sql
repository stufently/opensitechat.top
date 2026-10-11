-- Old settings accepted overlapping intervals. Append an equivalent valid
-- snapshot only for the exact imported legacy version; never rewrite history.
WITH imported AS (
  SELECT b.*,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'day',CASE WHEN (i->>'day')::integer=0 THEN 7 ELSE (i->>'day')::integer END,
      'start',i->>'start','end',i->>'end')
      ORDER BY CASE WHEN (i->>'day')::integer=0 THEN 7 ELSE (i->>'day')::integer END,i->>'start')
      FROM jsonb_array_elements(s.settings->'schedule'->'intervals') i),'[]'::jsonb) AS legacy_weekly
  FROM business_schedules b JOIN sites s ON s.id=b.site_id
  WHERE b.version=1 AND b.exceptions='[]'::jsonb
    AND jsonb_typeof(s.settings->'schedule'->'intervals')='array'
    AND b.timezone=s.settings->'schedule'->>'timezone'
    AND NOT EXISTS(SELECT 1 FROM business_schedules newer WHERE newer.site_id=b.site_id AND newer.version>1)
), expanded AS (
  SELECT b.workspace_id,b.site_id,b.timezone,(i->>'day')::integer AS day,i->>'start' AS start_time,i->>'end' AS end_time
  FROM imported b CROSS JOIN LATERAL jsonb_array_elements(b.weekly) i
  WHERE b.weekly=b.legacy_weekly
), ordered AS (
  SELECT *,max(end_time) OVER(PARTITION BY site_id,day ORDER BY start_time,end_time ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end
  FROM expanded
), grouped AS (
  SELECT *,sum(CASE WHEN prior_end IS NULL OR start_time>prior_end THEN 1 ELSE 0 END)
    OVER(PARTITION BY site_id,day ORDER BY start_time,end_time) AS island
  FROM ordered
), merged AS (
  SELECT workspace_id,site_id,timezone,day,island,min(start_time) AS start_time,max(end_time) AS end_time
  FROM grouped GROUP BY workspace_id,site_id,timezone,day,island
), normalized AS (
  SELECT workspace_id,site_id,timezone,jsonb_agg(jsonb_build_object('day',day,'start',start_time,'end',end_time)ORDER BY day,start_time) AS weekly
  FROM merged GROUP BY workspace_id,site_id,timezone
)
INSERT INTO business_schedules(workspace_id,site_id,version,timezone,weekly,exceptions)
SELECT n.workspace_id,n.site_id,2,n.timezone,n.weekly,'[]'::jsonb FROM normalized n
WHERE EXISTS(SELECT 1 FROM ordered o WHERE o.site_id=n.site_id AND o.start_time<o.prior_end);
