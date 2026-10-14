-- Reuse the admission statement plan while evaluating current tenant and live gates
-- on every call. Predicate, SECURITY DEFINER owner/grants and snapshot semantics
-- are unchanged from released 0050; no access decision is cached.
CREATE OR REPLACE FUNCTION public.visitor_site_admitted(p_site uuid, p_origin text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
 RETURN (SELECT current_user = 'osc_privacy' AND session_user = 'osc_tenant'
 AND public.tenant_id() IS NOT NULL AND EXISTS (
 SELECT 1 FROM public.workspaces w JOIN public.sites s ON s.workspace_id=w.id
 WHERE w.id=public.tenant_id() AND s.id=p_site AND w.lifecycle='active' AND s.state='active'
 AND (w.mode='selfhosted' OR EXISTS (
 SELECT 1 FROM public.saas_origin_gates g JOIN public.site_origins o
 ON o.workspace_id=g.workspace_id AND o.id=g.origin_id AND o.site_id=g.site_id AND o.origin=g.origin
 WHERE g.workspace_id=w.id AND g.site_id=s.id AND g.state='active'
 AND o.verified_at IS NOT NULL AND (p_origin IS NULL OR g.origin=p_origin)))) );
END;
$$;
