CREATE TABLE telegram_codes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),membership_id uuid NOT NULL,user_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN('private','group')),issued_role text NOT NULL CHECK(issued_role IN('owner','admin','agent')),membership_barrier timestamptz NOT NULL,
 code_hash text NOT NULL UNIQUE CHECK(code_hash ~ '^[a-f0-9]{64}$'),created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL DEFAULT now()+interval'10 minutes',consumed_at timestamptz,
 FOREIGN KEY(workspace_id,membership_id) REFERENCES memberships(workspace_id,id),UNIQUE(workspace_id,id)
);
CREATE VIEW auth_telegram_code_lookup AS SELECT workspace_id,membership_id,user_id,issued_role,code_hash FROM telegram_codes;
REVOKE ALL ON auth_telegram_code_lookup FROM PUBLIC;
GRANT SELECT ON auth_telegram_code_lookup TO osc_auth;
CREATE TABLE telegram_connections (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),membership_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN('private','group')),
 chat_type text NOT NULL CHECK(chat_type IN('private','group','supergroup')),destination_hash text NOT NULL CHECK(destination_hash ~ '^[a-f0-9]{64}$'),sealed text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,FOREIGN KEY(workspace_id,membership_id) REFERENCES memberships(workspace_id,id),UNIQUE(workspace_id,id),
 CHECK((kind='private')=(chat_type='private'))
);
CREATE UNIQUE INDEX telegram_group_destination ON telegram_connections(workspace_id,destination_hash) WHERE kind='group' AND revoked_at IS NULL;
CREATE UNIQUE INDEX telegram_private_destination ON telegram_connections(workspace_id,membership_id,destination_hash) WHERE kind='private' AND revoked_at IS NULL;
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['telegram_codes','telegram_connections'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);EXECUTE format('CREATE POLICY tenant_isolation ON %I TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id())',t);EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I TO osc_tenant',t);END LOOP;END$$;
ALTER TABLE notification_preferences ADD COLUMN telegram_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE notification_deliveries DROP CONSTRAINT notification_deliveries_channel_check;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_channel_check CHECK(channel IN('email','push','telegram'));
ALTER TABLE notification_deliveries ADD COLUMN telegram_connection_id uuid;
ALTER TABLE notification_deliveries ADD COLUMN telegram_destination_hash text;
ALTER TABLE notification_deliveries ADD FOREIGN KEY(workspace_id,telegram_connection_id) REFERENCES telegram_connections(workspace_id,id);
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_telegram_destination_check CHECK((channel='telegram')=(telegram_connection_id IS NOT NULL) AND (channel='telegram')=(telegram_destination_hash IS NOT NULL));
DO $$DECLARE c text;BEGIN SELECT conname INTO STRICT c FROM pg_constraint WHERE conrelid='notification_deliveries'::regclass AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (workspace_id, event_id, membership_id, channel)';EXECUTE format('ALTER TABLE notification_deliveries DROP CONSTRAINT %I',c);END$$;
CREATE UNIQUE INDEX notification_member_channel_event ON notification_deliveries(workspace_id,event_id,membership_id,channel) WHERE channel IN('email','push');
CREATE UNIQUE INDEX notification_telegram_event ON notification_deliveries(workspace_id,event_id,telegram_destination_hash) WHERE channel='telegram';
-- Credential scope and sealed destinations are immutable for runtime consumers.
REVOKE UPDATE ON telegram_codes,telegram_connections FROM osc_tenant;
GRANT UPDATE(consumed_at) ON telegram_codes TO osc_tenant;
GRANT UPDATE(revoked_at) ON telegram_connections TO osc_tenant;
