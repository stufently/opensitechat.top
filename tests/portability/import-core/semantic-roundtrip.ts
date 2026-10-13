import { expect } from "vitest";
import {
  type withFullCatalog,
  BLOB,
  BLOB_HASH,
} from "./full-catalog-fixture.js";
import { withTenant } from "./fixture.js";
import { randomUUID } from "node:crypto";

import {
  prepareExport,
  pin,
  capture,
} from "../helpers/export-publication-fixture.js";
import { openArchive } from "../../../packages/adapters/src/portability/zip.js";
import {
  ENTITY_NAMES,
  type EntityName,
} from "../../../packages/domain/src/portability/protocol/archive-types.js";

export async function assertSemanticRoundtrip(
  f: Parameters<Parameters<typeof withFullCatalog>[0]>[0],
) {
  const mappedRows = (
    await f.db.root.query(
      "SELECT entity,source_id,target_id FROM portability_idmaps WHERE job_id=$1",
      [f.jobId],
    )
  ).rows as { entity: string; source_id: string; target_id: string }[];
  const mapped = (entity: string, id: unknown) =>
    id === null
      ? null
      : mappedRows.find((r) => r.entity === entity && r.source_id === id)
          ?.target_id;
  const targetSites = f.manifest.scope.site_ids.map(
    (id) => mapped("sites", id) as string,
  );
  const targetJob = await withTenant(
    f.db.pool,
    f.actor.workspaceId,
    async (tx) =>
      (
        await tx.query(
          "SELECT public.portability_request_job($1,$2,$3,$4,$5,$6,$7) AS id",
          [
            "export",
            "aa".repeat(32),
            "bb".repeat(32),
            randomUUID(),
            f.actor.membershipId,
            f.actor.userId,
            targetSites,
          ],
        )
      ).rows[0].id as string,
  );
  const targetSeed = {
    ...f.seeded,
    workspaceId: f.actor.workspaceId,
    siteId: targetSites[0]!,
    jobId: targetJob,
  };
  const targetPrepared = await prepareExport(f.db, targetSeed);
  await pin(targetPrepared, null);
  await capture(targetPrepared);
  await f.publisher.publishCaptured({
    workspaceId: f.actor.workspaceId,
    jobId: targetJob,
    fence: targetPrepared.fence,
  });
  const targetDownload = await f.store.download(f.actor, targetJob);
  const targetReader = await openArchive({
    path: await f.storage.spool.pathForRead(targetDownload.objectKey),
    expectedArchiveHash: targetDownload.sha256,
  });
  try {
    const remap = (
      entity: EntityName,
      row: Record<string, unknown>,
    ): Record<string, unknown> => {
      const out = { ...row };
      if ("id" in out) out.id = mapped(entity, out.id);
      if ("workspace_id" in out) out.workspace_id = f.actor.workspaceId;
      const fields: Record<string, string> = {
        site_id: "sites",
        visitor_id: "visitors",
        conversation_id: "conversations",
        previous_id: "conversations",
        message_id: "messages",
        tag_id: "tags",
        source_id: "knowledge_sources",
        source_version_id: "knowledge_source_versions",
        current_version_id: "knowledge_source_versions",
        draft_version_id: "knowledge_source_versions",
        historical_assignee_id: "historical_actors",
      };
      for (const [field, kind] of Object.entries(fields))
        if (field in out) out[field] = mapped(kind, out[field]);
      if (entity === "workspace") out.id = f.actor.workspaceId;
      if (entity === "messages")
        out.sender_id =
          out.sender_id === null
            ? null
            : mapped(
                out.sender_kind === "visitor"
                  ? "visitors"
                  : "historical_actors",
                out.sender_id,
              );
      if (entity === "conversation_events") {
        const payload = { ...(out.payload as Record<string, unknown>) };
        for (const [key, kind] of Object.entries({
          message_id: "messages",
          assignee_membership_id: "historical_actors",
          originating_membership_id: "historical_actors",
          cycle_id: "service_cycles",
        }))
          if (key in payload) payload[key] = mapped(kind, payload[key]);
        out.payload = payload;
      }
      if (entity === "audit_events") {
        const actor = out.actor as { kind: string; id: string };
        out.actor = { ...actor, id: mapped("historical_actors", actor.id) };
        const action = String(out.action);
        const kind =
          action.startsWith("site.") || action === "schedule.updated"
            ? "sites"
            : action.startsWith("knowledge.")
              ? "knowledge_sources"
              : action.startsWith("invitation.")
                ? "invitation_intents"
                : "historical_actors";
        out.resource_id = mapped(kind, out.resource_id) ?? null;
      }
      return out;
    };
    for (const entity of ENTITY_NAMES) {
      const chunks: Buffer[] = [];
      for await (const b of targetReader.open(`entities/${entity}.ndjson`))
        chunks.push(Buffer.from(b));
      const actual = Buffer.concat(chunks)
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const expected = f.rows.get(entity)!.map((row) => remap(entity, row));
      // Target's own memberships legitimately add actor/invitation projections.
      if (entity !== "historical_actors" && entity !== "invitation_intents")
        expect(actual.length, entity).toBe(expected.length);
      for (const row of expected) expect(actual, entity).toContainEqual(row);
    }
    const chunks: Buffer[] = [];
    for await (const b of targetReader.open(`files/${BLOB_HASH}`))
      chunks.push(Buffer.from(b));
    expect(Buffer.concat(chunks)).toEqual(BLOB);
  } finally {
    await targetReader.close();
  }
}
