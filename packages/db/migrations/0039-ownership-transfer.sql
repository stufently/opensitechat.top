CREATE TABLE ownership_transfers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL REFERENCES workspaces(id),issuer_membership_id uuid NOT NULL,target_membership_id uuid NOT NULL,
 target_role text NOT NULL CHECK(target_role IN('owner','admin','agent')),target_barrier timestamptz NOT NULL,
 token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[a-f0-9]{64}$'),created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL DEFAULT now()+interval'24 hours',consumed_at timestamptz,revoked_at timestamptz,
 FOREIGN KEY(workspace_id,issuer_membership_id) REFERENCES memberships(workspace_id,id),FOREIGN KEY(workspace_id,target_membership_id) REFERENCES memberships(workspace_id,id),CHECK(issuer_membership_id<>target_membership_id),UNIQUE(workspace_id,id)
);
CREATE UNIQUE INDEX ownership_pending_workspace ON ownership_transfers(workspace_id) WHERE consumed_at IS NULL AND revoked_at IS NULL;
ALTER TABLE ownership_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ownership_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ownership_transfers TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id());
GRANT SELECT,INSERT,UPDATE ON ownership_transfers TO osc_tenant;
-- Runtime may consume or revoke a transfer, never rewrite its authority.
REVOKE UPDATE ON ownership_transfers FROM osc_tenant;
GRANT UPDATE(consumed_at,revoked_at) ON ownership_transfers TO osc_tenant;
