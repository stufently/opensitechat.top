-- Auth-only ephemeral transport metadata contains no conversation contents or bearer secrets.
CREATE TABLE auth_ws_tickets (
  ticket_hash text PRIMARY KEY CHECK (ticket_hash ~ '^[a-f0-9]{64}$'),
  workspace_ref uuid NOT NULL,
  site_ref uuid NOT NULL,
  visitor_ref uuid NOT NULL,
  session_ref uuid NOT NULL,
  identity_version integer NOT NULL,
  origin text NOT NULL CHECK (octet_length(origin) <= 2048),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '60 seconds'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_ws_tickets_expiry ON auth_ws_tickets(expires_at);
CREATE INDEX auth_ws_tickets_session ON auth_ws_tickets(session_ref);
CREATE TABLE auth_ws_leases (
  scope_hash text NOT NULL CHECK (scope_hash ~ '^[a-f0-9]{64}$'),
  connection_id uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '60 seconds')
);
CREATE INDEX auth_ws_leases_scope ON auth_ws_leases(scope_hash, expires_at);
CREATE INDEX auth_ws_leases_expiry ON auth_ws_leases(expires_at);
REVOKE ALL ON auth_ws_tickets, auth_ws_leases FROM PUBLIC, osc_tenant, osc_job, osc_realtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_ws_tickets, auth_ws_leases TO osc_auth;
