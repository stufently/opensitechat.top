CREATE FUNCTION heartbeat_attachment_job(p_id uuid,p_fence integer)RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 UPDATE attachment_jobs SET lease_until=clock_timestamp()+interval'15 seconds'WHERE attachment_id=p_id AND workspace_id=tenant_id()AND fence=p_fence AND lease_until>clock_timestamp();
 RETURN FOUND;
END$$;
REVOKE ALL ON FUNCTION heartbeat_attachment_job(uuid,integer)FROM PUBLIC;
GRANT EXECUTE ON FUNCTION heartbeat_attachment_job(uuid,integer)TO osc_tenant;
