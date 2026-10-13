import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { attachmentDatabase } from "./database.js";
import { ConversationsService } from "../../../packages/domain/src/conversations/service.js";
import { InboxService } from "../../../packages/domain/src/conversations/inbox.js";
import { VisitorService } from "../../../packages/domain/src/identity/visitor.js";
import { ScheduleService } from "../../../packages/domain/src/notifications/schedule.js";
import { WorkspacesService } from "../../../packages/domain/src/workspaces/service.js";
import {
  applyFragments,
  insertExportJob,
  scopedRootQuery,
} from "./export-provenance-fixture.js";

/**
 * One modest row for each of the 22 export entities. Services own the
 * conversation, message, event, site origin, schedule, tag link, and audit
 * writes. The export job insert only lets the snapshot store read a running
 * row. It is not admission coverage, a SaaS quota, or a privacy barrier.
 */

const ORIGIN = "http://catalog.test";
const HASH = "cd".repeat(32);
const READY_KEY = "ready/catalog-object";

export type Owned = ReturnType<typeof attachmentDatabase>;

export type FullCatalog = {
  workspaceId: string;
  siteId: string;
  jobId: string;
  messageId: string;
  readyKey: string;
};

export async function seedFullCatalog(db: Owned): Promise<FullCatalog> {
  await applyFragments(db.root);
  const { actor } = await db.member("owner");
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Catalog",
    origin: ORIGIN,
  });
  await new ScheduleService(db.pool).get(actor, site.id);
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const visitor = await visitors.authenticate(
    (await visitors.createSession(site.public_key, ORIGIN)).token,
  );
  const opened = await new ConversationsService(db.pool).createConversation(
    visitor,
    {
      first_message: {
        body: "Catalog note",
        client_message_id: randomUUID(),
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const workspaceId = actor.workspaceId;
  const conversationId = opened.conversation.id as string;
  const messageId = opened.message.id as string;
  const messageSeq = (
    await scopedRootQuery(
      db.root,
      workspaceId,
      "SELECT seq FROM public.messages WHERE id=$1 AND workspace_id=$2",
      [messageId, workspaceId],
    )
  ).rows[0]!.seq as number;
  const visitorId = visitor.visitorId;

  const sourceId = randomUUID();
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.knowledge_sources (
       id, workspace_id, site_id, title, body, kind, locale, state, version, published
     ) VALUES ($1, $2, $3, 'Catalog', 'body', 'text', 'simple', 'ready', 1, false)`,
    [sourceId, workspaceId, site.id],
  );
  const versionId = randomUUID();
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.knowledge_source_versions (
       id, workspace_id, site_id, source_id, version, title, body, locale, content_hash, state
     ) VALUES ($1, $2, $3, $4, 1, 'Catalog', 'body', 'simple', $5, 'indexing')`,
    [
      versionId,
      workspaceId,
      site.id,
      sourceId,
      createHash("sha256").update("body").digest("hex"),
    ],
  );
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.knowledge_chunks (
       id, workspace_id, site_id, source_id, source_version, ordinal, body, source_version_id, locale
     ) VALUES ($1, $2, $3, $4, 1, 0, 'chunk', $5, 'simple')`,
    [randomUUID(), workspaceId, site.id, sourceId, versionId],
  );
  await scopedRootQuery(
    db.root,
    workspaceId,
    `UPDATE public.knowledge_source_versions SET state = 'ready' WHERE id = $1 AND state = 'indexing'`,
    [versionId],
  );
  const contact = await scopedRootQuery(
    db.root,
    workspaceId,
    `UPDATE public.contacts
        SET display_name = 'Catalog'
      WHERE workspace_id = $1 AND site_id = $2 AND visitor_id = $3`,
    [workspaceId, site.id, visitorId],
  );
  if (contact.rowCount !== 1) {
    throw new Error("catalog contact was not created by the visitor session");
  }
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.canned_replies (workspace_id, site_id, title, shortcut, body)
     VALUES ($1, $2, 'Hello', 'hello', 'Catalog reply')`,
    [workspaceId, site.id],
  );
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.invitations (workspace_id, email, role, token_hash, expires_at, invited_by, accepted_at)
     VALUES ($1, $2, 'agent', $3, clock_timestamp() + interval '7 days', $4, clock_timestamp())`,
    [
      workspaceId,
      `invite-${randomUUID()}@example.test`,
      HASH,
      actor.membershipId,
    ],
  );
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.attachments (
       workspace_id, site_id, visitor_id, uploader_scope, conversation_id, message_id, ordinal,
       state, declared_mime, mime, filename, quarantine_key, ready_key, sha256, byte_size
     ) VALUES ($1, $2, $3, 'visitor', $4, $5, 0, 'ready', 'text/plain', 'text/plain', 'catalog.txt', 'quarantine/catalog', $6, $7, 4)`,
    [
      workspaceId,
      site.id,
      visitorId,
      conversationId,
      messageId,
      READY_KEY,
      HASH,
    ],
  );
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.csat_ratings (workspace_id, site_id, conversation_id, resolution_no, rating)
     VALUES ($1, $2, $3, 1, 'good')`,
    [workspaceId, site.id, conversationId],
  );
  await scopedRootQuery(
    db.root,
    workspaceId,
    `INSERT INTO public.ai_confirmed_resolutions (
       workspace_id, site_id, conversation_id, resolution_no, trigger_seq
     ) VALUES ($1, $2, $3, 1, $4)`,
    [workspaceId, site.id, conversationId, messageSeq],
  );
  const inbox = new InboxService(
    db.pool,
    "catalog-fixture-cursor-key".repeat(2),
  );
  const tag = await inbox.createTag(actor, {
    name: "Catalog",
    color: "#112233",
  });
  await inbox.setTags(
    actor,
    conversationId,
    [tag.id],
    opened.conversation.version,
  );

  const jobId = await insertExportJob(
    db.root,
    workspaceId,
    actor.membershipId,
    [site.id],
  );
  return {
    workspaceId,
    siteId: site.id,
    jobId,
    messageId,
    readyKey: READY_KEY,
  };
}

export async function stagedEntityCounts(
  root: Pool,
  workspaceId: string,
  jobId: string,
) {
  const rows = await scopedRootQuery(
    root,
    workspaceId,
    `SELECT entity, count(*)::integer AS n
       FROM public.portability_rows
      WHERE job_id = $1
      GROUP BY entity`,
    [jobId],
  );
  return new Map(rows.rows.map((row) => [String(row.entity), Number(row.n)]));
}
