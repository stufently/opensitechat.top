CREATE OR REPLACE VIEW auth_visitor_sessions AS
SELECT s.id,s.workspace_id,s.site_id,s.visitor_id,s.token_hash,s.identity_version,s.expires_at,s.revoked_at,s.last_seen_at
FROM visitor_sessions s JOIN visitors v ON v.id=s.visitor_id AND v.workspace_id=s.workspace_id
JOIN sites t ON t.id=s.site_id AND t.workspace_id=s.workspace_id JOIN workspaces w ON w.id=s.workspace_id
WHERE v.deleted_at IS NULL AND v.blocked_at IS NULL AND s.identity_version=v.identity_version AND t.state='active' AND w.lifecycle='active';
