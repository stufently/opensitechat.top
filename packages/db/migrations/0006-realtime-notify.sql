CREATE FUNCTION notify_conversation_event()RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 PERFORM pg_notify('osc_realtime',json_build_object('workspace_id',NEW.workspace_id,'conversation_id',NEW.conversation_id)::text);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION notify_conversation_event()FROM PUBLIC;
CREATE TRIGGER notify_event AFTER INSERT ON conversation_events FOR EACH ROW EXECUTE FUNCTION notify_conversation_event();
