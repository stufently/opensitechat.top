import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import {
  DomainError,
  type Member,
} from "../../packages/contracts/src/common.js";
import type { AppConfig } from "../../packages/contracts/src/config.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import {
  createAuth,
  getMember,
  registerAuth,
  type AuthInstance,
} from "../../apps/api/src/plugins/auth.js";
import { registerPortability } from "../../apps/api/src/routes/portability.js";
import {
  createPortabilityRuntime,
  type PortabilityRuntime,
} from "../../apps/api/src/portability-runtime.js";
import type { PrivacyRuntime } from "../../apps/api/src/privacy-runtime.js";
import type { TransferRuntime } from "../../apps/api/src/transfer-runtime.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../packages/adapters/src/storage/portability-spool.js";

const db = attachmentDatabase();
const password = "Strong-fixture-password!42";
const testOrigin = new URL(db.config.publicUrl).origin;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let root: string;
let app: FastifyInstance;
let auth: AuthInstance;
let privacy: PrivacyService;
let retention: RetentionService;
let runtime: PortabilityRuntime;
let privacyRuntime: PrivacyRuntime;
let transferRuntime: TransferRuntime;
let storage: CompositeStoragePort;

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/portability-api-");
  const directory = path.join(root, "journal");
  const backupDirectory = path.join(root, "mirror");
  const files = path.join(root, "files");
  const spool = path.join(root, "spool");
  const originId = randomUUID();
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  await mkdir(files, { mode: 0o700 });
  await mkdir(spool, { mode: 0o700 });
  const coverage = await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: "2020-01-01T00:00:00.000Z",
  });
  const journal = new LocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
  });
  storage = new CompositeStoragePort({
    primary: new LocalStorage(files),
    spool: new PortabilitySpoolStorage({ root: spool }),
  });
  privacy = new PrivacyService(db.pool, storage, journal, {
    hashingKey: db.config.hashingKey,
  });
  retention = new RetentionService(db.pool, privacy, {
    hashingKey: db.config.hashingKey,
  });
  privacyRuntime = {
    privacy,
    retention,
    available: () => true,
    ready: async () => true,
    stop: async () => {
      await retention.stop();
      await privacy.stop();
    },
  };
  transferRuntime = {
    journal,
    gates: undefined,
    available: () => false,
    ready: async () => true,
    stop: async () => undefined,
  };
  const config: AppConfig = {
    ...db.config,
    privacyJournal: {
      directory,
      backupDirectory,
      originId,
      ledgerId: coverage.ledger_id,
      requiredFrom: coverage.retained_from,
    },
    portability: { spoolPath: spool },
  };
  const created = createPortabilityRuntime(
    config,
    db.pool,
    db.jobs,
    db.auth,
    storage,
    privacyRuntime,
    transferRuntime,
  );
  if (!created) throw new Error("PORTABILITY_RUNTIME_UNAVAILABLE");
  runtime = created;
  auth = createAuth(db.auth, config);
  app = Fastify({
    logger: false,
    bodyLimit: 32 * 1024 * 1024,
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.setErrorHandler((error, request, reply) => {
    const e = error as Error & { validation?: unknown };
    const status =
      error instanceof DomainError ? error.status : e.validation ? 400 : 500;
    reply.code(status).send({
      error: {
        code:
          error instanceof DomainError
            ? error.code
            : e.validation
              ? "VALIDATION_ERROR"
              : "INTERNAL_ERROR",
        message: status === 500 ? "Internal error" : e.message,
        request_id: request.id,
        ...(error instanceof DomainError && error.details
          ? { details: error.details }
          : {}),
      },
    });
  });
  await registerAuth(app, config, db.auth, auth);
  await registerPortability(app, config, auth, db.auth, runtime, storage);
});

afterAll(async () => {
  const failures: unknown[] = [];
  const step = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      failures.push(error);
    }
  };
  await step(() => runtime?.stop() ?? Promise.resolve());
  await step(() => transferRuntime?.stop() ?? Promise.resolve());
  await step(() => privacyRuntime?.stop() ?? Promise.resolve());
  await step(() => app?.close() ?? Promise.resolve());
  await step(() => db.stop());
  await step(() =>
    root ? rm(root, { recursive: true, force: true }) : Promise.resolve(),
  );
  if (failures.length)
    throw new AggregateError(failures, "Portability API cleanup failed");
});

function errorCode(response: { json: () => unknown }) {
  const body = response.json() as { error?: { code?: string } };
  return body.error?.code;
}

function cookieHeaders(
  cookie: string,
  requestOrigin = testOrigin,
  authorization?: string,
): Record<string, string> {
  return authorization
    ? { cookie, origin: requestOrigin, authorization }
    : { cookie, origin: requestOrigin };
}

function asRequest(cookie: string): FastifyRequest {
  return { headers: { cookie, origin: testOrigin } } as FastifyRequest;
}

async function login(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email as string;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: testOrigin },
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  const headers = new Headers();
  applySetCookies(headers, response.headers["set-cookie"] as string[]);
  return { cookie: headers.get("cookie")!, origin: testOrigin };
}

async function actor(
  role: "owner" | "admin" | "agent" = "owner",
  workspaceId?: string,
) {
  return (await db.member(role, workspaceId)).actor;
}

async function jobCount(workspaceId: string) {
  const jobs = await db.root.query(
    "SELECT id FROM portability_jobs WHERE workspace_id=$1",
    [workspaceId],
  );
  return jobs.rowCount ?? 0;
}

function readAccepted(value: unknown, kind: string) {
  expect(value).toMatchObject({
    id: expect.stringMatching(uuidPattern),
    kind,
    state: expect.any(String),
  });
  const job = value as { id: string; kind: string; state: string };
  expect(JSON.stringify(job)).not.toMatch(
    /object_key|objectKey|portability-spool|password|hashing|secret|token/i,
  );
  return job;
}

async function openSite(member: Member) {
  return new WorkspacesService(db.pool).createSite(member, {
    name: "Portable",
    origin: testOrigin,
  });
}

async function finish(workspaceMember: Member, id: string) {
  let view = await runtime.service.job(workspaceMember, id);
  for (
    let attempt = 0;
    attempt < 30 && view.state !== "completed" && view.state !== "failed";
    attempt += 1
  ) {
    await runtime.service.tick();
    view = await runtime.service.job(workspaceMember, id);
  }
  return view;
}

test("owner and admin queue an export, idempotency repeats the id, and bad callers create no job", async () => {
  const owner = await actor();
  const admin = await actor("admin", owner.workspaceId);
  const agentMember = await actor("agent", owner.workspaceId);
  const foreign = await actor();
  const site = await openSite(owner);
  const ownerHeaders = await login(owner);
  const adminHeaders = await login(admin);
  const agentHeaders = await login(agentMember);
  const foreignHeaders = await login(foreign);
  const url = `/api/v1/workspaces/${owner.workspaceId}/portability/exports`;
  const before = await jobCount(owner.workspaceId);
  const key = randomUUID();

  const missing = await app.inject({
    method: "POST",
    url,
    headers: { origin: testOrigin, "idempotency-key": randomUUID() },
    payload: {},
  });
  expect(missing.statusCode).toBe(401);
  expect(errorCode(missing)).toBe("AUTH_REQUIRED");

  const forbiddenAgent = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(agentHeaders.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(forbiddenAgent.statusCode).toBe(403);
  expect(errorCode(forbiddenAgent)).toBe("FORBIDDEN");

  const bearer = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(
        ownerHeaders.cookie,
        testOrigin,
        "Bearer osc_api_unused",
      ),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(bearer.statusCode).toBe(401);
  expect(errorCode(bearer)).toBe("AUTH_REQUIRED");

  const foreignWorkspace = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(foreignHeaders.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(foreignWorkspace.statusCode).toBe(403);
  expect(errorCode(foreignWorkspace)).toBe("FORBIDDEN");

  const wrongOrigin = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie, "https://evil.example"),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(wrongOrigin.statusCode).toBe(403);
  expect(errorCode(wrongOrigin)).toBe("INVALID_ORIGIN");
  expect(await jobCount(owner.workspaceId)).toBe(before);

  const accepted = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie),
      "idempotency-key": key,
    },
    payload: {},
  });
  expect(accepted.statusCode).toBe(202);
  const job = readAccepted(accepted.json(), "export");
  expect(job.state).toBe("queued");

  const repeated = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie),
      "idempotency-key": key,
    },
    payload: {},
  });
  expect(repeated.statusCode).toBe(202);
  expect(readAccepted(repeated.json(), "export").id).toBe(job.id);

  expect((await finish(owner, job.id)).state).toBe("completed");
  const completedProof = await runtime.service.download(owner, job.id);
  const held = (
    await db.root.query(
      "SELECT temporary_byte_cap,protocol_quota FROM portability_jobs WHERE id=$1",
      [job.id],
    )
  ).rows[0];
  expect(BigInt(held.temporary_byte_cap)).toBe(completedProof.bytes);
  expect(BigInt(held.protocol_quota.selectedCap)).toBeGreaterThan(
    completedProof.bytes,
  );
  const completedRetry = await app.inject({
    method: "POST",
    url,
    headers: { ...cookieHeaders(ownerHeaders.cookie), "idempotency-key": key },
    payload: {},
  });
  expect(completedRetry.statusCode).toBe(202);
  expect(completedRetry.json().id).toBe(job.id);
  const scoped = await app.inject({
    method: "POST",
    url,
    headers: {
      ...cookieHeaders(adminHeaders.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: { siteIds: [site.id] },
  });
  expect(scoped.statusCode).toBe(202);
  const adminJob = readAccepted(scoped.json(), "export");
  expect(adminJob.id).not.toBe(job.id);
  expect(adminJob.state).toBe("queued");
  expect((await finish(admin, adminJob.id)).state).toBe("completed");
});

test("a finished export downloads as a fixed-name zip whose sha256 matches the service proof", async () => {
  const owner = await actor();
  await openSite(owner);
  const headers = await login(owner);
  const created = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/exports`,
    headers: {
      ...cookieHeaders(headers.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(created.statusCode).toBe(202);
  const queued = readAccepted(created.json(), "export");
  const finished = await finish(owner, queued.id);
  expect(finished.state).toBe("completed");
  expect(finished.kind).toBe("export");

  const proof = await runtime.service.download(owner, queued.id);
  const downloaded = await app.inject({
    method: "GET",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${queued.id}/download`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(downloaded.statusCode).toBe(200);
  expect(downloaded.headers["content-type"]).toMatch(/application\/zip/);
  expect(downloaded.headers["cache-control"]).toBe("no-store");
  expect(downloaded.headers["content-disposition"]).toBe(
    'attachment; filename="opensitechat-export.zip"',
  );
  expect(String(downloaded.headers["content-disposition"])).not.toContain(
    proof.objectKey,
  );
  const bytes = downloaded.rawPayload;
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(proof.sha256);
  expect(BigInt(bytes.length)).toBe(proof.bytes);

  const metadata = await app.inject({
    method: "GET",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${queued.id}`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(metadata.statusCode).toBe(200);
  expect(metadata.headers["cache-control"]).toBe("no-store");
  const body = readAccepted(metadata.json(), "export");
  expect(body.id).toBe(queued.id);
  expect(body.state).toBe("completed");
  const text = JSON.stringify(metadata.json());
  expect(text).not.toContain(proof.objectKey);
  expect(text).not.toContain(root);
  expect(text).not.toMatch(/portability-spool|hashingKey|secret/i);
});

test("an uploaded archive validates on the real runtime and hides spool paths", async () => {
  const owner = await actor();
  await openSite(owner);
  const headers = await login(owner);
  const created = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/exports`,
    headers: {
      ...cookieHeaders(headers.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(created.statusCode).toBe(202);
  const source = readAccepted(created.json(), "export");
  expect((await finish(owner, source.id)).state).toBe("completed");
  const proof = await runtime.service.download(owner, source.id);
  const archived = await app.inject({
    method: "GET",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${source.id}/download`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(archived.statusCode).toBe(200);
  const zip = archived.rawPayload;

  const uploaded = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/uploads`,
    headers: {
      ...cookieHeaders(headers.cookie),
      "content-type": "application/zip",
    },
    payload: zip,
  });
  expect(uploaded.statusCode).toBe(201);
  const receipt = uploaded.json() as {
    id: string;
    sha256: string;
    compressed_bytes: string | number;
  };
  expect(receipt.id).toMatch(uuidPattern);
  expect(receipt.id).not.toBe(source.id);
  expect(receipt.sha256).toBe(proof.sha256);
  expect(String(receipt.compressed_bytes)).toBe(String(zip.length));
  expect(JSON.stringify(receipt)).not.toContain(proof.objectKey);
  expect(JSON.stringify(receipt)).not.toMatch(/portability-spool|\.data\//);

  const validated = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/validations`,
    headers: {
      ...cookieHeaders(headers.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: { archiveRef: receipt.id, sha256: receipt.sha256 },
  });
  expect(validated.statusCode).toBe(202);
  const job = readAccepted(validated.json(), "validate");
  const finished = await finish(owner, job.id);
  expect(finished.state).toBe("completed");
  expect(finished.validation?.valid).toBe(true);

  const viewed = await app.inject({
    method: "GET",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${job.id}`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(viewed.statusCode).toBe(200);
  const body = viewed.json() as { validation?: { valid?: boolean } };
  expect(body.validation?.valid).toBe(true);
  const text = JSON.stringify(body);
  expect(text).not.toContain(proof.objectKey);
  expect(text).not.toContain(root);
  expect(text).not.toMatch(/portability-spool|object_key|objectKey/);
});

test("admin cancel revokes a queued export, and importing keeps status auth while generic membership stays denied", async () => {
  const owner = await actor();
  const admin = await actor("admin", owner.workspaceId);
  await openSite(owner);
  const ownerHeaders = await login(owner);
  const adminHeaders = await login(admin);
  const exportUrl = `/api/v1/workspaces/${owner.workspaceId}/portability/exports`;
  const queued = await app.inject({
    method: "POST",
    url: exportUrl,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(queued.statusCode).toBe(202);
  const job = readAccepted(queued.json(), "export");
  expect(job.state).toBe("queued");

  const cancelled = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${job.id}/cancel`,
    headers: cookieHeaders(adminHeaders.cookie),
  });
  expect(cancelled.statusCode).toBe(200);
  expect(readAccepted(cancelled.json(), "export").state).toBe("cleaning");
  await runtime.service.tick();
  expect(
    (
      await db.root.query("SELECT id FROM portability_jobs WHERE id=$1", [
        job.id,
      ])
    ).rowCount,
  ).toBe(0);

  const uploaded = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/uploads`,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie),
      "content-type": "application/zip",
    },
    payload: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  });
  expect(uploaded.statusCode).toBe(201);
  const receipt = uploaded.json() as { id: string; sha256: string };
  const validation = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/validations`,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: { archiveRef: receipt.id, sha256: receipt.sha256 },
  });
  expect(validation.statusCode).toBe(202);
  const validationJob = readAccepted(validation.json(), "validate");

  await db.root.query(
    "UPDATE workspaces SET lifecycle='importing' WHERE id=$1",
    [owner.workspaceId],
  );
  try {
    const status = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${validationJob.id}`,
      headers: cookieHeaders(ownerHeaders.cookie),
    });
    expect(status.statusCode).toBe(200);
    expect(readAccepted(status.json(), "validate").id).toBe(validationJob.id);

    await expect(
      getMember(
        auth,
        db.auth,
        asRequest(ownerHeaders.cookie),
        owner.workspaceId,
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });

    const denied = await app.inject({
      method: "POST",
      url: exportUrl,
      headers: {
        ...cookieHeaders(ownerHeaders.cookie),
        "idempotency-key": randomUUID(),
      },
      payload: {},
    });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe("FORBIDDEN");
  } finally {
    await db.root.query(
      "UPDATE workspaces SET lifecycle='active' WHERE id=$1",
      [owner.workspaceId],
    );
  }

  const restored = await getMember(
    auth,
    db.auth,
    asRequest(ownerHeaders.cookie),
    owner.workspaceId,
  );
  expect(restored.userId).toBe(owner.userId);
  expect(restored.role).toBe("owner");
  expect(restored.workspaceId).toBe(owner.workspaceId);
  const membership = await db.root.query(
    "SELECT role, state FROM memberships WHERE id=$1 AND user_id=$2",
    [owner.membershipId, owner.userId],
  );
  expect(membership.rows[0]).toMatchObject({ role: "owner", state: "active" });
});

test("owner cookie overview returns safe export metadata; agent, foreign, and bearer are denied", async () => {
  const owner = await actor();
  const agentMember = await actor("agent", owner.workspaceId);
  const foreign = await actor();
  await openSite(owner);
  const ownerHeaders = await login(owner);
  const agentHeaders = await login(agentMember);
  const foreignHeaders = await login(foreign);
  const overviewUrl = `/api/v1/workspaces/${owner.workspaceId}/portability/overview`;

  const absent = await app.inject({
    method: "GET",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/protocol-quota`,
    headers: cookieHeaders(ownerHeaders.cookie),
  });
  expect(absent.statusCode).toBe(404);

  const missing = await app.inject({
    method: "GET",
    url: overviewUrl,
    headers: { origin: testOrigin },
  });
  expect(missing.statusCode).toBe(401);
  expect(errorCode(missing)).toBe("AUTH_REQUIRED");

  const bearer = await app.inject({
    method: "GET",
    url: overviewUrl,
    headers: cookieHeaders(
      ownerHeaders.cookie,
      testOrigin,
      "Bearer osc_api_unused",
    ),
  });
  expect(bearer.statusCode).toBe(401);
  expect(errorCode(bearer)).toBe("AUTH_REQUIRED");

  const forbiddenAgent = await app.inject({
    method: "GET",
    url: overviewUrl,
    headers: cookieHeaders(agentHeaders.cookie),
  });
  expect(forbiddenAgent.statusCode).toBe(403);
  expect(errorCode(forbiddenAgent)).toBe("FORBIDDEN");

  const foreignWorkspace = await app.inject({
    method: "GET",
    url: overviewUrl,
    headers: cookieHeaders(foreignHeaders.cookie),
  });
  expect(foreignWorkspace.statusCode).toBe(403);
  expect(errorCode(foreignWorkspace)).toBe("FORBIDDEN");

  const created = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/exports`,
    headers: {
      ...cookieHeaders(ownerHeaders.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(created.statusCode).toBe(202);
  const queued = readAccepted(created.json(), "export");
  expect((await finish(owner, queued.id)).state).toBe("completed");
  const proof = await runtime.service.download(owner, queued.id);

  const overview = await app.inject({
    method: "GET",
    url: overviewUrl,
    headers: cookieHeaders(ownerHeaders.cookie),
  });
  expect(overview.statusCode).toBe(200);
  expect(overview.headers["cache-control"]).toBe("no-store");
  const body = overview.json() as {
    workspace_id: string;
    lifecycle: string;
    jobs: Array<Record<string, unknown>>;
    imports: unknown[];
    gates: unknown[];
    enrollment: Record<string, unknown> | null;
  };
  expect(body.workspace_id).toBe(owner.workspaceId);
  expect(body.lifecycle).toBe("active");
  expect(Array.isArray(body.imports)).toBe(true);
  expect(Array.isArray(body.gates)).toBe(true);
  expect(body.jobs.length).toBeLessThanOrEqual(50);
  if (body.enrollment !== null) {
    expect(Object.keys(body.enrollment).sort()).toEqual(["id", "sourceUrl"]);
  }
  const job = body.jobs.find((item) => item.id === queued.id);
  expect(job).toMatchObject({
    id: queued.id,
    kind: "export",
    state: "completed",
    download_ready: true,
    progress: expect.objectContaining({
      phase: expect.any(String),
      rows: expect.anything(),
      bytes: expect.any(String),
    }),
  });
  expect(job).toHaveProperty("error_code");
  expect(job).toHaveProperty("created_at");
  expect(job).not.toHaveProperty("archive_ref");
  expect(job).not.toHaveProperty("requester_hash");
  expect(job).not.toHaveProperty("protocol_quota");
  expect(job).not.toHaveProperty("validation_manifest");
  expect(job).not.toHaveProperty("object_key");
  expect(job).not.toHaveProperty("objectKey");
  const text = JSON.stringify(body);
  expect(text).not.toContain(proof.objectKey);
  expect(text).not.toContain(root);
  expect(text).not.toMatch(
    /protocol_quota|validation_manifest|object_key|objectKey|requester_hash|requesterHash|archive_ref|archiveRef|credentialCiphertext|map_salt|activation_receipt|portability-spool|secret|nonce/i,
  );
});

test("importing workspace overview stays allowed while generic membership stays denied", async () => {
  const owner = await actor();
  await openSite(owner);
  const ownerHeaders = await login(owner);
  const overviewUrl = `/api/v1/workspaces/${owner.workspaceId}/portability/overview`;

  const active = await app.inject({
    method: "GET",
    url: overviewUrl,
    headers: cookieHeaders(ownerHeaders.cookie),
  });
  expect(active.statusCode).toBe(200);
  expect((active.json() as { lifecycle: string }).lifecycle).toBe("active");

  await db.root.query(
    "UPDATE workspaces SET lifecycle='importing' WHERE id=$1",
    [owner.workspaceId],
  );
  try {
    const status = await app.inject({
      method: "GET",
      url: overviewUrl,
      headers: cookieHeaders(ownerHeaders.cookie),
    });
    expect(status.statusCode).toBe(200);
    const body = status.json() as {
      workspace_id: string;
      lifecycle: string;
      jobs: unknown[];
    };
    expect(body.workspace_id).toBe(owner.workspaceId);
    expect(body.lifecycle).toBe("importing");
    expect(Array.isArray(body.jobs)).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(
      /protocol_quota|validation_manifest|object_key|objectKey|requester_hash|archive_ref|credentialCiphertext|map_salt|activation_receipt|secret|nonce/i,
    );

    await expect(
      getMember(
        auth,
        db.auth,
        asRequest(ownerHeaders.cookie),
        owner.workspaceId,
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  } finally {
    await db.root.query(
      "UPDATE workspaces SET lifecycle='active' WHERE id=$1",
      [owner.workspaceId],
    );
  }

  const restored = await getMember(
    auth,
    db.auth,
    asRequest(ownerHeaders.cookie),
    owner.workspaceId,
  );
  expect(restored.userId).toBe(owner.userId);
  expect(restored.role).toBe("owner");
  expect(restored.workspaceId).toBe(owner.workspaceId);
});

test("retry moves due_at on a retrying job and refuses a running lease", async () => {
  const owner = await actor();
  await openSite(owner);
  const headers = await login(owner);
  const created = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/exports`,
    headers: {
      ...cookieHeaders(headers.cookie),
      "idempotency-key": randomUUID(),
    },
    payload: {},
  });
  expect(created.statusCode).toBe(202);
  const queued = readAccepted(created.json(), "export");
  const retryUrl = `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${queued.id}/retry`;

  const missing = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${owner.workspaceId}/portability/jobs/${randomUUID()}/retry`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(missing.statusCode).toBe(409);

  await db.root.query(
    `UPDATE portability_jobs
     SET state = 'retrying',
         phase = 'admit',
         due_at = clock_timestamp() - interval '2 hours',
         lease_until = NULL
     WHERE id = $1 AND workspace_id = $2 AND state = 'queued'`,
    [queued.id, owner.workspaceId],
  );
  const before = (
    await db.root.query(
      `SELECT state, phase, due_at, fence, temporary_byte_cap, lease_until
       FROM portability_jobs WHERE id = $1 AND workspace_id = $2`,
      [queued.id, owner.workspaceId],
    )
  ).rows[0] as {
    state: string;
    phase: string;
    due_at: Date | string;
    fence: number;
    temporary_byte_cap: string | null;
    lease_until: Date | string | null;
  };
  expect(before.state).toBe("retrying");
  expect(before.phase).toBe("admit");
  expect(before.lease_until).toBeNull();

  const retried = await app.inject({
    method: "POST",
    url: retryUrl,
    headers: cookieHeaders(headers.cookie),
  });
  expect(retried.statusCode).toBe(200);
  expect(readAccepted(retried.json(), "export").id).toBe(queued.id);
  expect(readAccepted(retried.json(), "export").state).toBe("retrying");

  const after = (
    await db.root.query(
      `SELECT state, phase, due_at, fence, temporary_byte_cap, lease_until
       FROM portability_jobs WHERE id = $1 AND workspace_id = $2`,
      [queued.id, owner.workspaceId],
    )
  ).rows[0] as {
    state: string;
    phase: string;
    due_at: Date | string;
    fence: number;
    temporary_byte_cap: string | null;
    lease_until: Date | string | null;
  };
  expect(after.state).toBe("retrying");
  expect(after.phase).toBe(before.phase);
  expect(after.fence).toBe(before.fence);
  expect(after.temporary_byte_cap).toBe(before.temporary_byte_cap);
  expect(after.lease_until).toBeNull();
  expect(new Date(after.due_at).getTime()).toBeGreaterThan(
    new Date(before.due_at).getTime(),
  );
  expect(JSON.stringify(retried.json())).not.toMatch(
    /protocol_quota|validation_manifest|object_key|objectKey|requester_hash|archive_ref|secret|nonce/i,
  );

  const heldDue = after.due_at;
  await db.root.query(
    `UPDATE portability_jobs
     SET state = 'running',
         lease_until = clock_timestamp() + interval '30 minutes',
         due_at = $3
     WHERE id = $1 AND workspace_id = $2`,
    [queued.id, owner.workspaceId, heldDue],
  );
  const running = await app.inject({
    method: "POST",
    url: retryUrl,
    headers: cookieHeaders(headers.cookie),
  });
  expect(running.statusCode).toBe(409);
  const still = (
    await db.root.query(
      `SELECT state, due_at, fence, temporary_byte_cap, lease_until
       FROM portability_jobs WHERE id = $1 AND workspace_id = $2`,
      [queued.id, owner.workspaceId],
    )
  ).rows[0] as {
    state: string;
    due_at: Date | string;
    fence: number;
    temporary_byte_cap: string | null;
    lease_until: Date | string | null;
  };
  expect(still.state).toBe("running");
  expect(new Date(still.due_at).getTime()).toBe(new Date(heldDue).getTime());
  expect(still.fence).toBe(before.fence);
  expect(still.temporary_byte_cap).toBe(before.temporary_byte_cap);
  expect(still.lease_until).not.toBeNull();
});

test("account portability workspaces lists active and importing metadata only", async () => {
  const owner = await actor();
  const foreign = await actor();
  const headers = await login(owner);
  const url = "/api/v1/account/portability-workspaces";

  const anon = await app.inject({
    method: "GET",
    url,
    headers: { origin: testOrigin },
  });
  expect(anon.statusCode).toBe(401);
  expect(errorCode(anon)).toBe("AUTH_REQUIRED");

  const bearer = await app.inject({
    method: "GET",
    url,
    headers: cookieHeaders(headers.cookie, testOrigin, "Bearer osc_api_unused"),
  });
  expect(bearer.statusCode).toBe(401);
  expect(errorCode(bearer)).toBe("AUTH_REQUIRED");

  const active = await app.inject({
    method: "GET",
    url,
    headers: cookieHeaders(headers.cookie),
  });
  expect(active.statusCode).toBe(200);
  const activeText = JSON.stringify(active.json());
  expect(activeText).toContain(owner.workspaceId);
  expect(activeText).toContain("active");
  expect(activeText).not.toContain(foreign.workspaceId);
  expect(activeText).not.toMatch(
    /protocol_quota|validation_manifest|object_key|objectKey|credentialCiphertext|map_salt|secret|nonce/i,
  );

  await db.root.query(
    "UPDATE workspaces SET lifecycle='importing' WHERE id=$1",
    [owner.workspaceId],
  );
  try {
    const importing = await app.inject({
      method: "GET",
      url,
      headers: cookieHeaders(headers.cookie),
    });
    expect(importing.statusCode).toBe(200);
    const importingText = JSON.stringify(importing.json());
    expect(importingText).toContain(owner.workspaceId);
    expect(importingText).toContain("importing");
    expect(importingText).not.toContain(foreign.workspaceId);
    expect(importingText).not.toContain('"deleted"');
  } finally {
    await db.root.query(
      "UPDATE workspaces SET lifecycle='active' WHERE id=$1",
      [owner.workspaceId],
    );
  }
});
