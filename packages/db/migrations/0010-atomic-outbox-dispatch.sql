-- The job role may finish only an indexed, currently fenced claim. It never
-- receives SELECT/UPDATE grants on tenant payload tables.
CREATE FUNCTION acknowledge_outbox_job(p_event uuid,p_fence integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE item record;
 prior_context text := current_setting('app.workspace_id',true);
 changed boolean;
BEGIN
 SELECT event_id,workspace_id,state,fence INTO item
 FROM public.outbox_index WHERE event_id=p_event FOR UPDATE;
 IF NOT FOUND OR item.state<>'leased' OR item.fence<>p_fence THEN RETURN false; END IF;
 PERFORM set_config('app.workspace_id',item.workspace_id::text,true);
 UPDATE public.outbox_events SET state='done',attempts=attempts+1
 WHERE id=p_event AND workspace_id=item.workspace_id;
 changed := FOUND;
 IF changed THEN
  UPDATE public.outbox_index SET lease_until=NULL
  WHERE event_id=p_event AND workspace_id=item.workspace_id AND fence=p_fence;
 END IF;
 PERFORM set_config('app.workspace_id',COALESCE(prior_context,''),true);
 RETURN changed;
EXCEPTION WHEN OTHERS THEN
 PERFORM set_config('app.workspace_id',COALESCE(prior_context,''),true);
 RAISE;
END $$;
REVOKE ALL ON FUNCTION acknowledge_outbox_job(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION acknowledge_outbox_job(uuid,integer) TO osc_job;
