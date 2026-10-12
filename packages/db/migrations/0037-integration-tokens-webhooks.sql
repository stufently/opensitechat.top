CREATE TABLE api_tokens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),issuer_membership_id uuid NOT NULL,issuer_user_id text NOT NULL REFERENCES "user"(id),
 name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 120),token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 scopes text[] NOT NULL CHECK(cardinality(scopes) BETWEEN 1 AND 7 AND scopes <@ ARRAY['conversations:read','conversations:write','contacts:read','contacts:write','knowledge:read','knowledge:write','reports:read']::text[]),
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL CHECK(expires_at>created_at AND expires_at<=created_at+interval'365 days'),revoked_at timestamptz,
 FOREIGN KEY(workspace_id,issuer_membership_id) REFERENCES memberships(workspace_id,id),UNIQUE(workspace_id,id)
);
CREATE VIEW auth_api_token_lookup AS SELECT id,workspace_id,issuer_membership_id,issuer_user_id,token_hash,scopes,expires_at,revoked_at FROM api_tokens;
REVOKE ALL ON auth_api_token_lookup FROM PUBLIC;
GRANT SELECT ON auth_api_token_lookup TO osc_auth;
-- A single narrow tenant projection; no auth credentials or session proof access.
CREATE FUNCTION api_token_issuer_factor_current(p_member uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM memberships m JOIN workspaces w ON w.id=m.workspace_id JOIN "user"u ON u.id=m.user_id
 WHERE m.id=p_member AND m.workspace_id=tenant_id() AND m.state='active' AND w.lifecycle='active' AND
 (w.mode='selfhosted' OR (u."twoFactorEnabled" IS TRUE AND (SELECT count(*) FROM "twoFactor" f WHERE f."userId"=u.id)=1 AND EXISTS(SELECT 1 FROM "twoFactor"f WHERE f."userId"=u.id AND f.verified IS TRUE))))
$$;
REVOKE ALL ON FUNCTION api_token_issuer_factor_current(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_token_issuer_factor_current(uuid) TO osc_tenant;
CREATE TABLE webhook_endpoints (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),url text NOT NULL CHECK(char_length(url) BETWEEN 1 AND 2048),
 event_types text[] NOT NULL CHECK(cardinality(event_types) BETWEEN 1 AND 5 AND event_types <@ ARRAY['conversation.created','message.created','conversation.assigned','conversation.resolved','conversation.handoff']::text[]),
 include_body boolean NOT NULL DEFAULT false,enabled boolean NOT NULL DEFAULT true,version integer NOT NULL DEFAULT 1 CHECK(version>0),secret_version integer NOT NULL DEFAULT 1 CHECK(secret_version>0),sealed_secret text NOT NULL,previous_sealed_secret text,previous_secret_version integer,previous_expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),rotated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz,
 UNIQUE(workspace_id,id),CHECK((previous_sealed_secret IS NULL)=(previous_secret_version IS NULL)),CHECK((previous_sealed_secret IS NULL)=(previous_expires_at IS NULL))
);
CREATE TABLE webhook_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),canonical_event_id uuid NOT NULL,event_type text NOT NULL CHECK(event_type IN('conversation.created','message.created','conversation.assigned','conversation.resolved','conversation.handoff')),occurred_at timestamptz NOT NULL,
 UNIQUE(workspace_id,id),UNIQUE(workspace_id,canonical_event_id,event_type),FOREIGN KEY(workspace_id,canonical_event_id) REFERENCES conversation_events(workspace_id,id)
);
CREATE TABLE webhook_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,event_id uuid NOT NULL,endpoint_id uuid NOT NULL,endpoint_version integer NOT NULL CHECK(endpoint_version>0),state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','running','sent','dead','suppressed')),due_at timestamptz NOT NULL DEFAULT now(),lease_until timestamptz,fence integer NOT NULL DEFAULT 0,attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 6),manual_retries integer NOT NULL DEFAULT 0 CHECK(manual_retries BETWEEN 0 AND 20),last_error text CHECK(last_error IN('INVALID_DESTINATION','REJECTED','TIMEOUT','TRANSPORT_FAILURE','BODY_LIMIT')),created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 UNIQUE(workspace_id,id),UNIQUE(workspace_id,event_id,endpoint_id),FOREIGN KEY(workspace_id,event_id) REFERENCES webhook_events(workspace_id,id),FOREIGN KEY(workspace_id,endpoint_id) REFERENCES webhook_endpoints(workspace_id,id)
);
CREATE INDEX webhook_delivery_due ON webhook_deliveries(state,due_at);
CREATE TABLE webhook_journal (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,delivery_id uuid NOT NULL,event_id uuid NOT NULL,fence integer NOT NULL,attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 6),signature_timestamp bigint,state text NOT NULL CHECK(state IN('started','sent','failed','unknown','suppressed')),error_code text CHECK(error_code IN('INVALID_DESTINATION','REJECTED','TIMEOUT','TRANSPORT_FAILURE','BODY_LIMIT')),created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 UNIQUE(delivery_id,fence),FOREIGN KEY(workspace_id,delivery_id) REFERENCES webhook_deliveries(workspace_id,id)
);
CREATE TABLE webhook_retry_keys (
 workspace_id uuid NOT NULL,delivery_id uuid NOT NULL,key uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(workspace_id,delivery_id,key),FOREIGN KEY(workspace_id,delivery_id) REFERENCES webhook_deliveries(workspace_id,id)
);
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['api_tokens','webhook_endpoints','webhook_events','webhook_deliveries','webhook_journal','webhook_retry_keys'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id())',t);EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO osc_tenant',t);END LOOP;END$$;
REVOKE UPDATE,DELETE ON webhook_events,webhook_retry_keys FROM osc_tenant;
-- Cross-tenant discovery returns bounded workspace IDs only. Canonical outbox-backed events only.
CREATE FUNCTION due_webhook_workspaces(p_limit integer) RETURNS TABLE(workspace_id uuid) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT DISTINCT w.id FROM workspaces w WHERE w.lifecycle='active' AND (EXISTS(SELECT 1 FROM webhook_endpoints p WHERE p.workspace_id=w.id AND p.previous_expires_at<=clock_timestamp()) OR EXISTS(
 SELECT 1 FROM webhook_endpoints p JOIN conversation_events e ON e.workspace_id=p.workspace_id AND e.created_at>=p.created_at JOIN outbox_events o ON o.workspace_id=e.workspace_id AND o.id=e.id AND o.aggregate_id=e.conversation_id AND o.event_type=e.type
 JOIN conversations c ON c.id=e.conversation_id AND c.site_id=e.site_id AND c.workspace_id=e.workspace_id
 JOIN sites s ON s.id=c.site_id AND s.workspace_id=c.workspace_id AND s.state='active'
 JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id AND v.workspace_id=c.workspace_id AND v.deleted_at IS NULL AND v.blocked_at IS NULL
 LEFT JOIN messages m ON m.conversation_id=c.id AND m.workspace_id=e.workspace_id AND m.seq=e.seq
 CROSS JOIN LATERAL (SELECT CASE WHEN e.type='message.created' AND e.public_seq IS NOT NULL THEN 'message.created' WHEN e.type='conversation.status_changed' AND e.payload->>'status'='resolved' THEN 'conversation.resolved' WHEN e.type IN('conversation.assigned','conversation.handoff') AND e.public_seq IS NOT NULL THEN e.type END AS type UNION ALL SELECT 'conversation.created' WHERE e.type='message.created' AND e.seq=1 AND e.public_seq=1 AND m.sender_kind='visitor') mapped
 WHERE p.workspace_id=w.id AND p.enabled AND p.deleted_at IS NULL AND e.schema_version=1 AND e.public_seq IS NOT NULL
 AND(e.type<>'message.created' OR(m.visibility='public' AND m.id::text=e.payload->'message'->>'id' AND m.sender_kind=e.payload->'message'->>'sender_kind' AND m.public_seq=e.public_seq))
 AND mapped.type=ANY(p.event_types) AND NOT EXISTS(SELECT 1 FROM webhook_events x JOIN webhook_deliveries d ON d.workspace_id=x.workspace_id AND d.event_id=x.id WHERE x.workspace_id=e.workspace_id AND x.canonical_event_id=e.id AND x.event_type=mapped.type AND d.endpoint_id=p.id)
 )) ORDER BY w.id LIMIT LEAST(GREATEST(p_limit,0),100)
$$;
REVOKE ALL ON FUNCTION due_webhook_workspaces(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_webhook_workspaces(integer) TO osc_job;
CREATE FUNCTION claim_webhook_delivery() RETURNS TABLE(workspace_id uuid,delivery_id uuid,fence integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE chosen webhook_deliveries%ROWTYPE;BEGIN
 PERFORM pg_advisory_xact_lock(710037);
 IF(SELECT count(*) FROM webhook_deliveries d WHERE d.lease_until>clock_timestamp())>=2 THEN RETURN;END IF;
 SELECT d.* INTO chosen FROM webhook_deliveries d WHERE d.state IN('queued','running') AND d.due_at<=clock_timestamp() AND(d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
 AND NOT EXISTS(SELECT 1 FROM webhook_deliveries a WHERE a.workspace_id=d.workspace_id AND a.lease_until>clock_timestamp()) ORDER BY d.due_at,d.id FOR UPDATE OF d SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN;END IF;
 UPDATE webhook_deliveries d SET state='running',lease_until=clock_timestamp()+interval'30 seconds',fence=d.fence+1 WHERE d.id=chosen.id RETURNING d.workspace_id,d.id,d.fence INTO workspace_id,delivery_id,fence;RETURN NEXT;
END$$;
REVOKE ALL ON FUNCTION claim_webhook_delivery() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_webhook_delivery() TO osc_job;
CREATE FUNCTION webhook_fence_current(p_id uuid,p_fence integer) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$DECLARE r webhook_deliveries%ROWTYPE;BEGIN
 SELECT * INTO r FROM webhook_deliveries WHERE id=p_id AND workspace_id=tenant_id() FOR UPDATE;
 RETURN FOUND AND r.state='running' AND r.fence=p_fence AND r.lease_until>clock_timestamp();
END$$;
REVOKE ALL ON FUNCTION webhook_fence_current(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION webhook_fence_current(uuid,integer) TO osc_tenant;
