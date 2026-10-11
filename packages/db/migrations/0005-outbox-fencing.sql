-- Hold the lease row until the canonical acknowledgement commits. A stale
-- dispatcher cannot finish a lease acquired by a replacement worker.
CREATE FUNCTION acknowledge_outbox(p_event uuid,p_fence integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE item outbox_index;
BEGIN
 SELECT * INTO item FROM outbox_index WHERE event_id=p_event AND workspace_id=tenant_id() FOR UPDATE;
 IF NOT FOUND OR item.state<>'leased' OR item.fence<>p_fence THEN RETURN false; END IF;
 UPDATE outbox_events SET state='done',attempts=attempts+1 WHERE id=p_event AND workspace_id=tenant_id();
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION acknowledge_outbox(uuid,integer)FROM PUBLIC;
GRANT EXECUTE ON FUNCTION acknowledge_outbox(uuid,integer)TO osc_tenant;
