import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Pool } from "pg";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import type { Member } from "../../packages/contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { attachmentDatabase } from "../portability/helpers/database.js";

/** Trusted SaaS upload grant is 1 GiB. The protocol ceiling stays 10 GiB + 64 MiB. */
const SAAS_UPLOAD_CAP = "1073741824";
const TRUSTED_MAXIMUM = "10804527104";

type Disposable = ReturnType<typeof attachmentDatabase>;
type StaffReissue = {
  reissueInvite(
    actor: Member,
    invitationId: string,
  ): Promise<{ id: string; token: string }>;
};

const db: Disposable = attachmentDatabase();
const quota = new SelfhostProtocolQuota();
let service: WorkspacesService;

beforeAll(async () => {
  await db.start();
  service = new WorkspacesService(db.pool);
}, 120_000);

afterAll(async () => {
  await db.stop();
}, 60_000);

async function saasOwner(): Promise<Member> {
  const { actor } = await db.member("owner");
  await db.root.query(
    "UPDATE public.workspaces SET mode = 'saas' WHERE id = $1::uuid",
    [actor.workspaceId],
  );
  return actor;
}

function lockWorkspace(tx: TenantTx, workspaceId: string): Promise<unknown> {
  return tx.query(
    "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
    [workspaceId],
  );
}

async function prepareUpload(
  database: Disposable,
  actor: Member,
  jobId: string,
): Promise<void> {
  await withTenant(database.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    await tx.query(
      "SELECT public.portability_prepare_upload($1::uuid, $2::uuid, $3::text, $4::text, $5::text)",
      [
        jobId,
        actor.membershipId,
        actor.userId,
        createHash("sha256").update(`request:${jobId}`).digest("hex"),
        createHash("sha256").update(`requester:${actor.userId}`).digest("hex"),
      ],
    );
  });
}

async function uploadHold(
  root: Pool,
  jobId: string,
): Promise<{
  id: string;
  temporary_byte_cap: string;
  initial_archive_hash: string | null;
  bound_archive_hash: string | null;
}> {
  const row = await root.query<{
    id: string;
    temporary_byte_cap: string;
    initial_archive_hash: string | null;
    bound_archive_hash: string | null;
  }>(
    `SELECT quota_reservation_id::text AS id,
            temporary_byte_cap::text AS temporary_byte_cap,
            protocol_quota->>'initialArchiveHash' AS initial_archive_hash,
            protocol_quota->>'boundArchiveHash' AS bound_archive_hash
       FROM public.portability_jobs
      WHERE id = $1::uuid`,
    [jobId],
  );
  return row.rows[0]!;
}

test("a SaaS workspace admits one site and refuses the second", async () => {
  const owner = await saasOwner();
  const first = await service.createSite(owner, { name: "Primary" });
  expect(first.id).toEqual(expect.any(String));
  await expect(
    service.createSite(owner, { name: "Second" }),
  ).rejects.toMatchObject({
    status: 429,
    code: "QUOTA_EXCEEDED",
  });
}, 120_000);

test("one pending staff seat fills Free, and an expired seat can be reissued", async () => {
  const owner = await saasOwner();
  const first = await service.invite(owner, {
    email: `agent-${randomUUID()}@example.test`,
    role: "agent",
  });
  await expect(
    service.invite(owner, {
      email: `agent-${randomUUID()}@example.test`,
      role: "agent",
    }),
  ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });

  await db.root.query(
    "UPDATE public.invitations SET expires_at = now() - interval '1 second' WHERE id = $1::uuid",
    [first.id],
  );
  const reissued = await (
    service as WorkspacesService & StaffReissue
  ).reissueInvite(owner, first.id);
  expect(reissued.id).toBe(first.id);
  expect(reissued.token.length).toBeGreaterThan(16);

  await expect(
    service.invite(owner, {
      email: `agent-${randomUUID()}@example.test`,
      role: "admin",
    }),
  ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });
}, 120_000);

test("SaaS upload keeps the 1 GiB grant across a null retry and rejects a different command", async () => {
  const owner = await saasOwner();
  const jobId = randomUUID();
  const hash = createHash("sha256").update(`archive:${jobId}`).digest("hex");
  const otherHash = createHash("sha256").update(`other:${jobId}`).digest("hex");
  await prepareUpload(db, owner, jobId);

  const reserved = await withTenant(db.pool, owner.workspaceId, async (tx) => {
    await lockWorkspace(tx, owner.workspaceId);
    return quota.reserveTemporaryUpTo(tx, {
      jobId,
      kind: "upload",
      archiveHash: null,
      maximumBytes: TRUSTED_MAXIMUM,
    });
  });
  expect(reserved.reservedBytes).toBe(SAAS_UPLOAD_CAP);

  await withTenant(db.pool, owner.workspaceId, async (tx) => {
    await lockWorkspace(tx, owner.workspaceId);
    await quota.bindArchive(tx, {
      reservationId: reserved.id,
      jobId,
      archiveHash: hash,
    });
  });

  const replay = await withTenant(db.pool, owner.workspaceId, async (tx) => {
    await lockWorkspace(tx, owner.workspaceId);
    return quota.reserveTemporaryUpTo(tx, {
      jobId,
      kind: "upload",
      archiveHash: null,
      maximumBytes: TRUSTED_MAXIMUM,
    });
  });
  expect(replay).toEqual({ id: reserved.id, reservedBytes: SAAS_UPLOAD_CAP });
  expect(await uploadHold(db.root, jobId)).toEqual({
    id: reserved.id,
    temporary_byte_cap: SAAS_UPLOAD_CAP,
    initial_archive_hash: null,
    bound_archive_hash: hash,
  });

  await expect(
    withTenant(db.pool, owner.workspaceId, async (tx) => {
      await lockWorkspace(tx, owner.workspaceId);
      return quota.reserveTemporaryUpTo(tx, {
        jobId,
        kind: "upload",
        archiveHash: null,
        maximumBytes: SAAS_UPLOAD_CAP,
      });
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    withTenant(db.pool, owner.workspaceId, async (tx) => {
      await lockWorkspace(tx, owner.workspaceId);
      return quota.reserveTemporaryUpTo(tx, {
        jobId,
        kind: "upload",
        archiveHash: otherHash,
        maximumBytes: TRUSTED_MAXIMUM,
      });
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await uploadHold(db.root, jobId)).toEqual({
    id: reserved.id,
    temporary_byte_cap: SAAS_UPLOAD_CAP,
    initial_archive_hash: null,
    bound_archive_hash: hash,
  });
}, 120_000);
