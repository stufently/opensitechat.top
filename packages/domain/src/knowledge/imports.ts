import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { memberTx, audit } from "../workspaces/service.js";
import {
  KnowledgeFetchError,
  normalizeKnowledgeUrl,
  type KnowledgeFetchPort,
} from "../ports/knowledge-fetch.js";
import {
  lockKnowledgeSite,
  knowledgeSource,
  normalizeSource,
  stageKnowledge,
} from "./service.js";
export type ImportInput = {
  url: string;
  title: string;
  sourceId?: string;
  expectedVersion?: number;
  request_key: string;
};
export type ImportJob = {
  id: string;
  site_id: string;
  url: string;
  title: string;
  source_id: string | null;
  candidate_version_id: string | null;
  state: "queued" | "running" | "ready" | "failed";
  error_code: string | null;
  created_at: Date;
  finished_at: Date | null;
};
type Job = ImportJob & {
  workspace_id: string;
  requested_by: string;
  expected_version: number | null;
  lease_token: string | null;
  lease_until: Date | null;
  lease_live: boolean;
  fence: number;
  attempts: number;
};
function publicJob(job: Job): ImportJob {
  return {
    id: job.id,
    site_id: job.site_id,
    url: job.url,
    title: job.title,
    source_id: job.source_id,
    candidate_version_id: job.candidate_version_id,
    state: job.state,
    error_code: job.error_code,
    created_at: job.created_at,
    finished_at: job.finished_at,
  };
}
function canonicalUrl(raw: string, origins: readonly string[]): string {
  try {
    return normalizeKnowledgeUrl(raw, origins);
  } catch {
    throw new DomainError(422, "INVALID_URL");
  }
}
async function origins(tx: TenantTx, site: string) {
  return (
    await tx.query(
      "SELECT origin FROM site_origins WHERE site_id=$1 AND verified_at IS NOT NULL AND origin LIKE 'https://%' FOR SHARE",
      [site],
    )
  ).rows.map((row) => row.origin as string);
}
async function terminal(tx: TenantTx, job: Job, code: string) {
  await tx.query(
    "UPDATE knowledge_import_jobs SET state='failed',error_code=$2,finished_at=now(),lease_token=NULL,lease_until=NULL WHERE id=$1",
    [job.id, code],
  );
  await tx.query(
    "DELETE FROM scheduler_due WHERE kind='knowledge.import' AND ref_id=$1 AND fence=$2",
    [job.id, job.fence],
  );
}
async function authority(tx: TenantTx, job: Job) {
  const row = (
    await tx.query(
      "SELECT m.* FROM memberships m JOIN workspaces w ON w.id=m.workspace_id WHERE m.id=$1 AND m.state='active' AND w.lifecycle='active' FOR UPDATE OF m",
      [job.requested_by],
    )
  ).rows[0];
  if (!row) throw new DomainError(404, "ACCESS_REVOKED");
  const actor: Member = {
    kind: "member",
    workspaceId: tx.workspaceId,
    membershipId: row.id,
    userId: row.user_id,
    role: row.role,
  };
  requireRole(actor, "admin");
  await lockKnowledgeSite(tx, actor, job.site_id);
  const allowed = await origins(tx, job.site_id);
  canonicalUrl(job.url, allowed);
  if (job.source_id)
    await knowledgeSource(
      tx,
      job.site_id,
      job.source_id,
      job.expected_version ?? undefined,
    );
  return { actor, allowed };
}
function failureCode(error: unknown) {
  if (error instanceof KnowledgeFetchError) return error.code;
  if (error instanceof DomainError) {
    if (
      ["VERSION_CONFLICT", "SOURCE_LIMIT", "IMPORT_LIMIT"].includes(error.code)
    )
      return error.code;
    if (error.code === "INVALID_SOURCE") return "INVALID_CONTENT";
  }
  return "ACCESS_REVOKED";
}
export class ImportsService {
  constructor(
    private pool: Pool,
    private fetchPort: KnowledgeFetchPort,
  ) {}
  async request(
    actor: Member,
    siteId: string,
    input: ImportInput,
  ): Promise<ImportJob> {
    const title = normalizeSource({
      title: input.title,
      body: "validation",
    }).title;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        input.request_key,
      ) ||
      (input.sourceId &&
        (!Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion! < 1))
    )
      throw new DomainError(422, "INVALID_IMPORT");
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        await lockKnowledgeSite(tx, a, siteId);
        const url = canonicalUrl(input.url, await origins(tx, siteId));
        const hash = createHash("sha256")
          .update(
            JSON.stringify({
              url,
              title,
              source: input.sourceId ?? null,
              expected: input.expectedVersion ?? null,
            }),
          )
          .digest("hex");
        const prior = (
          await tx.query(
            "SELECT * FROM knowledge_import_jobs WHERE site_id=$1 AND requested_by=$2 AND request_key=$3",
            [siteId, a.membershipId, input.request_key],
          )
        ).rows[0];
        if (prior) {
          if (prior.input_hash !== hash)
            throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
          return publicJob(prior);
        }
        if (input.sourceId)
          await knowledgeSource(
            tx,
            siteId,
            input.sourceId,
            input.expectedVersion,
          );
        const active = Number(
          (
            await tx.query(
              "SELECT count(*) FROM knowledge_import_jobs WHERE site_id=$1 AND state IN('queued','running')",
              [siteId],
            )
          ).rows[0].count,
        );
        if (active >= 100) throw new DomainError(409, "IMPORT_LIMIT");
        if (!input.sourceId) {
          const count = Number(
            (
              await tx.query(
                "SELECT (SELECT count(*) FROM knowledge_sources WHERE site_id=$1 AND state='ready')+(SELECT count(*) FROM knowledge_import_jobs WHERE site_id=$1 AND source_id IS NULL AND state IN('queued','running')) AS count",
                [siteId],
              )
            ).rows[0].count,
          );
          if (count >= 500) throw new DomainError(409, "SOURCE_LIMIT");
        }
        const job = (
          await tx.query(
            "INSERT INTO knowledge_import_jobs(workspace_id,site_id,requested_by,request_key,input_hash,url,title,source_id,expected_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
            [
              tx.workspaceId,
              siteId,
              a.membershipId,
              input.request_key,
              hash,
              url,
              title,
              input.sourceId ?? null,
              input.expectedVersion ?? null,
            ],
          )
        ).rows[0];
        await tx.query(
          "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at,fence) VALUES($1,'knowledge.import',$2,now(),0)",
          [tx.workspaceId, job.id],
        );
        await audit(tx, a, "knowledge.import.requested", job.id);
        return publicJob(job);
      },
      true,
    );
  }
  async get(actor: Member, siteId: string, id: string): Promise<ImportJob> {
    return memberTx(this.pool, actor, async (tx, a) => {
      requireRole(a, "admin");
      const job = (
        await tx.query(
          "SELECT * FROM knowledge_import_jobs WHERE site_id=$1 AND id=$2",
          [siteId, id],
        )
      ).rows[0];
      if (!job) throw new DomainError(404, "NOT_FOUND");
      return publicJob(job);
    });
  }
  async execute(
    workspaceId: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const claim = await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      let job = (
        await tx.query(
          "SELECT *,lease_until>clock_timestamp() AS lease_live FROM knowledge_import_jobs WHERE id=$1",
          [id],
        )
      ).rows[0] as Job | undefined;
      if (!job || !["queued", "running"].includes(job.state)) return;
      if (job.state === "running" && job.lease_live) return;
      // A workspace lock makes this admission authoritative across replicas.
      if (
        (
          await tx.query(
            "SELECT id FROM knowledge_import_jobs WHERE workspace_id=$1 AND id<>$2 AND state='running' AND lease_until>clock_timestamp() LIMIT 1",
            [workspaceId, id],
          )
        ).rowCount
      )
        return;
      if (job.attempts >= 3) {
        await terminal(tx, job, "CLAIM_EXHAUSTED");
        return;
      }
      let auth: Awaited<ReturnType<typeof authority>>;
      try {
        auth = await authority(tx, job);
      } catch (error) {
        await terminal(tx, job, failureCode(error));
        return;
      }
      job = (
        await tx.query(
          "UPDATE knowledge_import_jobs SET state='running',lease_token=$2,lease_until=now()+interval '30 seconds',fence=fence+1,attempts=attempts+1 WHERE id=$1 RETURNING *",
          [id, randomUUID()],
        )
      ).rows[0] as Job;
      await tx.query(
        "UPDATE scheduler_due SET due_at=$2,lease_until=$2,fence=$3 WHERE kind='knowledge.import' AND ref_id=$1",
        [id, job.lease_until, job.fence],
      );
      return { job, auth };
    });
    if (!claim) return;
    let fetched: { text: string; url: string } | undefined,
      errorCode: string | undefined;
    try {
      fetched = await this.fetchPort.fetch(
        claim.job.url,
        claim.auth.allowed,
        signal,
      );
    } catch (error) {
      errorCode =
        error instanceof KnowledgeFetchError ? error.code : "FETCH_FAILED";
    }
    await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const job = (
        await tx.query(
          "SELECT *,lease_until>clock_timestamp() AS lease_live FROM knowledge_import_jobs WHERE id=$1",
          [id],
        )
      ).rows[0] as Job | undefined;
      if (
        job?.state !== "running" ||
        job.lease_token !== claim.job.lease_token ||
        job.fence !== claim.job.fence
      )
        return;
      if (!job.lease_live) return;
      if (errorCode) {
        await terminal(tx, job, errorCode);
        return;
      }
      // Roll back a failed candidate to a savepoint, retaining a durable redacted failure.
      await tx.query("SAVEPOINT candidate");
      try {
        const auth = await authority(tx, job);
        const finalUrl = canonicalUrl(fetched!.url, auth.allowed);
        const site = (
          await tx.query("SELECT default_locale FROM sites WHERE id=$1", [
            job.site_id,
          ])
        ).rows[0];
        const candidate = await stageKnowledge(
          tx,
          auth.actor,
          job.site_id,
          {
            title: job.title,
            body: fetched!.text,
            locale: site.default_locale,
          },
          job.source_id ?? undefined,
          job.expected_version ?? undefined,
        );
        const committed = await tx.query(
          "UPDATE knowledge_import_jobs SET state='ready',url=$2,source_id=$3,candidate_version_id=$4,finished_at=now(),lease_token=NULL,lease_until=NULL WHERE id=$1 AND state='running' AND lease_token=$5 AND fence=$6 AND lease_until>clock_timestamp() RETURNING id",
          [
            id,
            finalUrl,
            candidate.source.id,
            candidate.version.id,
            job.lease_token,
            job.fence,
          ],
        );
        if (!committed.rowCount) throw new KnowledgeFetchError("TIMEOUT");
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='knowledge.import' AND ref_id=$1 AND fence=$2",
          [id, job.fence],
        );
        await audit(tx, auth.actor, "knowledge.import.ready", id);
        await tx.query("RELEASE SAVEPOINT candidate");
      } catch (error) {
        await tx.query("ROLLBACK TO SAVEPOINT candidate");
        await terminal(tx, job, failureCode(error));
      }
    });
  }
}
