import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createAuth } from "../../apps/api/src/plugins/auth.ts";
import { VisitorService } from "../../packages/domain/src/identity/visitor.ts";
import { withTenant } from "../../packages/db/src/tenant-transaction.ts";
export async function seed(c, record) {
  const root = new Pool({ connectionString: c.migrationUrl, max: 1 }),
    tenant = new Pool({ connectionString: c.tenantUrl, max: 4 }),
    authPool = new Pool({ connectionString: c.authUrl, max: 4 }),
    auth = createAuth(authPool, c),
    visitorService = new VisitorService(tenant, authPool, c);
  const owners = [],
    visitors = [];
  for (let n = 0; n < 100; n++) {
    const password = randomBytes(24).toString("base64url"),
      email = `load-${randomUUID()}@example.invalid`;
    const result = await auth.api.signUpEmail({
      body: { email, password, name: "Load member" },
    });
    const workspace = (
      await authPool.query("SELECT create_workspace($1,$2,$3) AS id", [
        result.user.id,
        `Load ${n}`,
        "selfhosted",
      ])
    ).rows[0].id;
    await root.query("BEGIN");
    await root.query("SELECT set_config('app.workspace_id',$1,true)", [
      workspace,
    ]);
    try {
      const membership = (
        await root.query("SELECT id FROM memberships WHERE workspace_id=$1", [
          workspace,
        ])
      ).rows[0].id;
      const site = (
        await root.query(
          "INSERT INTO sites(workspace_id,name)VALUES($1,$2)RETURNING id,public_key",
          [workspace, `Site ${n}`],
        )
      ).rows[0];
      await root.query(
        "INSERT INTO site_origins(workspace_id,site_id,origin,verified_at)VALUES($1,$2,$3,now())",
        [workspace, site.id, c.widgetUrl],
      );
      await root.query(
        "INSERT INTO site_ai_settings(workspace_id,site_id,provider,enabled,call_limit)VALUES($1,$2,'codex',true,100000)",
        [workspace, site.id],
      );
      const sources = (
        await root.query(
          "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,published)SELECT $1,$2,'Load support '||i,left(repeat('Support hours Monday Friday UTC. ',4000),100000),true FROM generate_series(1,20)i RETURNING id,version",
          [workspace, site.id],
        )
      ).rows;
      // Bulk fixtures preserve the current version/provenance invariants.
      // Chunks are indexed while their immutable source version is not ready.
      await root.query(
        "INSERT INTO knowledge_source_versions(workspace_id,site_id,source_id,version,title,body,locale,content_hash,state) SELECT workspace_id,site_id,id,version,title,body,locale,encode(digest(body,'sha256'),'hex'),'indexing' FROM knowledge_sources WHERE site_id=$1",
        [site.id],
      );
      await root.query(
        "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version_id,source_version,ordinal,body,locale) SELECT s.workspace_id,s.site_id,s.id,v.id,v.version,i,left(repeat('Support hours Monday Friday UTC. ',200),4000),v.locale FROM knowledge_sources s JOIN knowledge_source_versions v ON v.workspace_id=s.workspace_id AND v.site_id=s.site_id AND v.source_id=s.id CROSS JOIN generate_series(0,24)i WHERE s.site_id=$1",
        [site.id],
      );
      await root.query(
        "UPDATE knowledge_source_versions SET state='ready' WHERE site_id=$1",
        [site.id],
      );
      await root.query(
        "UPDATE knowledge_sources s SET current_version_id=v.id,draft_version_id=v.id FROM knowledge_source_versions v WHERE v.workspace_id=s.workspace_id AND v.site_id=s.site_id AND v.source_id=s.id AND s.site_id=$1",
        [site.id],
      );
      owners.push({
        workspaceId: workspace,
        siteId: site.id,
        publicKey: site.public_key,
        membershipId: membership,
        email,
        password,
        sourceId: sources[0].id,
        sourceVersion: 1,
      });
      await root.query("COMMIT");
    } catch (error) {
      await root.query("ROLLBACK");
      throw error;
    }
    const owner = owners.at(-1);
    for (let j = 0; j < 10; j++) {
      const session = await visitorService.createSession(
          owner.publicKey,
          c.widgetUrl,
        ),
        actor = await visitorService.authenticate(session.token),
        conversationId = randomUUID();
      await withTenant(tenant, workspace, (tx) =>
        tx.query(
          "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq,version,handling_version)VALUES($1,$2,$3,$4,1001,1000,1001,1001)",
          [conversationId, workspace, owner.siteId, actor.visitorId],
        ),
      );
      visitors.push({
        workspaceId: workspace,
        siteId: owner.siteId,
        conversationId,
        visitorId: actor.visitorId,
        token: session.token,
        cursor: "1000",
        ownerIndex: n,
      });
    }
    await root.query("BEGIN");
    await root.query("SELECT set_config('app.workspace_id',$1,true)", [
      workspace,
    ]);
    try {
      await root.query(
        "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,sender_id,body,client_message_id,created_at)SELECT $1,c.site_id,c.id,i,i,'visitor',c.visitor_id,left(repeat('Historical support hours question. ',10),256),gen_random_uuid(),now()-interval'30 days' FROM conversations c CROSS JOIN generate_series(1,1000)i WHERE c.workspace_id=$1",
        [workspace],
      );
      await root.query(
        "INSERT INTO conversation_events(workspace_id,site_id,conversation_id,seq,public_seq,type,payload,created_at)SELECT workspace_id,site_id,conversation_id,seq,public_seq,'message.created',jsonb_build_object('message',jsonb_build_object('id',id,'client_message_id',client_message_id,'body',body,'public_seq',public_seq,'sender_kind',sender_kind)),created_at FROM messages WHERE workspace_id=$1",
        [workspace],
      );
      await root.query("COMMIT");
    } catch (error) {
      await root.query("ROLLBACK");
      throw error;
    }
    if (n % 10 === 9)
      record({
        stage: "seed_progress",
        workspaces: n + 1,
        messages: (n + 1) * 10000,
        chunks: (n + 1) * 500,
      });
  }
  await root.query("ANALYZE");
  const counts = (
    await root.query(
      "SELECT (SELECT count(*)FROM workspaces)::int workspaces,(SELECT count(*)FROM sites)::int sites,(SELECT count(*)FROM messages)::int messages,(SELECT count(*)FROM knowledge_chunks)::int chunks",
    )
  ).rows[0];
  const roles = (
    await root.query(
      "SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname IN('osc_tenant','osc_auth','osc_job','osc_realtime')",
    )
  ).rows;
  await Promise.all([root.end(), tenant.end(), authPool.end()]);
  return { owners, visitors, counts, roles };
}
