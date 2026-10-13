import { afterAll, beforeAll, expect, test } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import {
  DomainError,
  type Member,
} from "../../packages/contracts/src/common.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { createAuth, registerAuth } from "../../apps/api/src/plugins/auth.js";
import { registerPrivacy } from "../../apps/api/src/routes/privacy.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";

const db = attachmentDatabase();
const password = "Strong-fixture-password!42";
const origin = db.config.publicUrl;
const DAY = 86_400_000;

let root: string;
let app: FastifyInstance;
let privacy: PrivacyService;
let retention: RetentionService;
let available = true;

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/privacy-api-");
  const directory = `${root}/journal`;
  const backupDirectory = `${root}/mirror`;
  const originId = randomUUID();
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  await enrollLocalTombstoneStore({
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
  const storage = new LocalStorage(`${root}/files`);
  privacy = new PrivacyService(db.pool, storage, journal, {
    hashingKey: db.config.hashingKey,
  });
  retention = new RetentionService(db.pool, privacy, {
    hashingKey: db.config.hashingKey,
  });
  const auth = createAuth(db.auth, db.config);
  app = Fastify({
    logger: false,
    bodyLimit: 65536,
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
  await registerAuth(app, db.config, db.auth, auth);
  await registerPrivacy(app, db.config, auth, db.auth, privacy, retention, {
    available: () => available,
  });
});

afterAll(async () => {
  await app?.close();
  await retention?.stop();
  await privacy?.stop();
  await db.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

function errorCode(response: { json: () => unknown }) {
  const body = response.json() as { error?: { code?: string } };
  return body.error?.code;
}

function readJob(value: unknown) {
  expect(value).toMatchObject({
    id: expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    ),
    state: expect.any(String),
    created_at: expect.any(String),
    completed_at: null,
    progress: {
      phase: expect.any(String),
      processed: expect.any(Number),
    },
    error_code: null,
  });
  const job = value as {
    id: string;
    state: string;
    created_at: string;
    completed_at: null;
    progress: { phase: string; processed: number };
    error_code: null;
  };
  expect(JSON.stringify(job)).not.toMatch(
    /visitor_id|requester_hash|digest|intent|password|command_key|hashing|contact/i,
  );
  return job;
}

async function login(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email as string;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin },
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  const headers = new Headers();
  applySetCookies(headers, response.headers["set-cookie"] as string[]);
  return { cookie: headers.get("cookie")!, origin };
}

async function actor(
  role: "owner" | "admin" | "agent" = "owner",
  workspaceId?: string,
) {
  return (await db.member(role, workspaceId)).actor;
}

async function openedVisitor(member: Member) {
  const site = await new WorkspacesService(db.pool).createSite(member, {
    name: "Privacy",
    origin,
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(site.public_key, origin);
  const visitor = await visitors.authenticate(session.token);
  return { site, visitor };
}

async function barrier(workspaceId: string, visitorId: string) {
  const deleted = await db.root.query(
    "SELECT deleted_at FROM visitors WHERE id=$1",
    [visitorId],
  );
  const jobs = await db.root.query(
    "SELECT id FROM privacy_jobs WHERE workspace_id=$1",
    [workspaceId],
  );
  expect(deleted.rows[0].deleted_at).toBeNull();
  expect(jobs.rowCount).toBe(0);
}

function cookieHeaders(
  cookie: string,
  requestOrigin = origin,
  authorization?: string,
): Record<string, string> {
  return authorization
    ? { cookie, origin: requestOrigin, authorization }
    : { cookie, origin: requestOrigin };
}

test("admin visitor deletion rejects a bad password, then queues a private job the requester can poll", async () => {
  const owner = await actor();
  const admin = await actor("admin", owner.workspaceId);
  const foreign = await actor();
  const { visitor } = await openedVisitor(admin);
  const headers = await login(admin);
  const foreignHeaders = await login(foreign);
  const url = `/api/v1/workspaces/${admin.workspaceId}/visitors/${visitor.visitorId}`;
  const wrong = await app.inject({
    method: "DELETE",
    url,
    headers: cookieHeaders(headers.cookie),
    payload: { password: "wrong-password" },
  });
  expect(wrong.statusCode).toBe(401);
  expect(errorCode(wrong)).toBe("REAUTH_REQUIRED");
  await barrier(admin.workspaceId, visitor.visitorId);

  const accepted = await app.inject({
    method: "DELETE",
    url,
    headers: cookieHeaders(headers.cookie),
    payload: { password },
  });
  expect(accepted.statusCode).toBe(202);
  expect(accepted.headers["cache-control"]).toBe("no-store");
  const job = readJob(accepted.json());
  expect(job.state).toBe("queued");
  const stored = (
    await db.root.query("SELECT state, receipt FROM privacy_jobs WHERE id=$1", [
      job.id,
    ])
  ).rows[0];
  expect(stored.state).toBe("queued");
  expect(stored.receipt).not.toBeNull();
  expect(JSON.stringify(accepted.json())).not.toContain(String(stored.receipt));

  const own = await app.inject({
    url: `/api/v1/account/deletion-jobs/${job.id}`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(own.statusCode).toBe(200);
  expect(own.headers["cache-control"]).toBe("no-store");
  expect(readJob(own.json())).toEqual(job);

  const denied = await app.inject({
    url: `/api/v1/account/deletion-jobs/${job.id}`,
    headers: cookieHeaders(foreignHeaders.cookie),
  });
  expect(denied.statusCode).toBe(404);
  expect(errorCode(denied)).toBe("NOT_FOUND");
});

test("an agent is forbidden and a bearer token never falls back to the session cookie", async () => {
  const owner = await actor();
  const agent = await actor("agent", owner.workspaceId);
  const { visitor } = await openedVisitor(owner);
  const ownerHeaders = await login(owner);
  const agentHeaders = await login(agent);
  const visitorUrl = `/api/v1/workspaces/${owner.workspaceId}/visitors/${visitor.visitorId}`;
  const forbidden = await app.inject({
    method: "DELETE",
    url: visitorUrl,
    headers: cookieHeaders(agentHeaders.cookie),
    payload: { password },
  });
  expect(forbidden.statusCode).toBe(403);
  expect(errorCode(forbidden)).toBe("FORBIDDEN");
  await barrier(owner.workspaceId, visitor.visitorId);

  const jobId = randomUUID();
  const bearer = cookieHeaders(
    ownerHeaders.cookie,
    origin,
    "Bearer osc_api_unused",
  );
  const responses = await Promise.all([
    app.inject({
      method: "DELETE",
      url: visitorUrl,
      headers: bearer,
      payload: { password },
    }),
    app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${owner.workspaceId}`,
      headers: bearer,
      payload: { password },
    }),
    app.inject({
      url: `/api/v1/workspaces/${owner.workspaceId}/deletion-jobs/${jobId}`,
      headers: bearer,
    }),
    app.inject({
      url: `/api/v1/account/deletion-jobs/${jobId}`,
      headers: bearer,
    }),
    app.inject({
      url: `/api/v1/workspaces/${owner.workspaceId}/retention`,
      headers: bearer,
    }),
    app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${owner.workspaceId}/retention`,
      headers: bearer,
      payload: { days: 30, expected_version: 1 },
    }),
  ]);
  for (const response of responses) {
    expect(response.statusCode).toBe(401);
    expect(errorCode(response)).toBe("AUTH_REQUIRED");
  }
  await barrier(owner.workspaceId, visitor.visitorId);
});

test("workspace deletion stays pollable by the requester after memberships are gone", async () => {
  const owner = await actor();
  const other = await actor();
  const headers = await login(owner);
  const otherHeaders = await login(other);
  const accepted = await app.inject({
    method: "DELETE",
    url: `/api/v1/workspaces/${owner.workspaceId}`,
    headers: cookieHeaders(headers.cookie),
    payload: { password },
  });
  expect(accepted.statusCode).toBe(202);
  expect(accepted.headers["cache-control"]).toBe("no-store");
  const job = readJob(accepted.json());
  expect(job.state).toBe("queued");
  await db.root.query("DELETE FROM memberships WHERE workspace_id=$1", [
    owner.workspaceId,
  ]);
  const own = await app.inject({
    url: `/api/v1/account/deletion-jobs/${job.id}`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(own.statusCode).toBe(200);
  expect(own.headers["cache-control"]).toBe("no-store");
  expect(readJob(own.json())).toEqual(job);
  const denied = await app.inject({
    url: `/api/v1/account/deletion-jobs/${job.id}`,
    headers: cookieHeaders(otherHeaders.cookie),
  });
  expect(denied.statusCode).toBe(404);
  expect(errorCode(denied)).toBe("NOT_FOUND");
});

test("a foreign origin or a paused privacy subsystem leaves the visitor untouched", async () => {
  const owner = await actor();
  const { visitor } = await openedVisitor(owner);
  const headers = await login(owner);
  const url = `/api/v1/workspaces/${owner.workspaceId}/visitors/${visitor.visitorId}`;
  const foreignOrigin = await app.inject({
    method: "DELETE",
    url,
    headers: cookieHeaders(headers.cookie, "https://evil.example"),
    payload: { password },
  });
  expect(foreignOrigin.statusCode).toBe(403);
  expect(errorCode(foreignOrigin)).toBe("INVALID_ORIGIN");
  await barrier(owner.workspaceId, visitor.visitorId);

  available = false;
  try {
    const paused = await app.inject({
      method: "DELETE",
      url,
      headers: cookieHeaders(headers.cookie),
      payload: { password },
    });
    expect(paused.statusCode).toBe(503);
    expect(errorCode(paused)).toBe("PRIVACY_UNAVAILABLE");
    await barrier(owner.workspaceId, visitor.visitorId);
  } finally {
    available = true;
  }
});

test("a shorter retention waits out the pending window and a stale version conflicts", async () => {
  const owner = await actor();
  const headers = await login(owner);
  const url = `/api/v1/workspaces/${owner.workspaceId}/retention`;
  const current = await app.inject({
    url,
    headers: cookieHeaders(headers.cookie),
  });
  expect(current.statusCode).toBe(200);
  const viewed = current.json() as {
    days: number;
    version: number;
    pending: { days: number; delete_after: string } | null;
    export_warning: boolean;
    available: boolean;
  };
  expect(viewed.available).toBe(true);
  expect(viewed.pending).toBeNull();
  let version = viewed.version;
  let days = viewed.days;
  if (days < 2) {
    const raised = await app.inject({
      method: "PATCH",
      url,
      headers: cookieHeaders(headers.cookie),
      payload: { days: 30, expected_version: version },
    });
    expect(raised.statusCode).toBe(200);
    const increased = raised.json() as typeof viewed;
    expect(increased.days).toBe(30);
    expect(increased.pending).toBeNull();
    expect(increased.export_warning).toBe(false);
    version = increased.version;
    days = increased.days;
  }
  const lowered = await app.inject({
    method: "PATCH",
    url,
    headers: cookieHeaders(headers.cookie),
    payload: { days: days - 1, expected_version: version },
  });
  expect(lowered.statusCode).toBe(200);
  const pendingView = lowered.json() as typeof viewed;
  expect(pendingView.days).toBe(days);
  expect(pendingView.export_warning).toBe(true);
  expect(pendingView.pending?.days).toBe(days - 1);
  const wait = Date.parse(pendingView.pending?.delete_after ?? "") - Date.now();
  expect(wait).toBeGreaterThan(13 * DAY);
  expect(wait).toBeLessThan(15 * DAY);

  const stale = await app.inject({
    method: "PATCH",
    url,
    headers: cookieHeaders(headers.cookie),
    payload: { days: days - 1, expected_version: version },
  });
  expect(stale.statusCode).toBe(409);
  expect(errorCode(stale)).toBe("VERSION_CONFLICT");
});

test("membership loss does not bypass an enabled factor that has no session proof", async () => {
  const owner = await actor();
  const headers = await login(owner);
  const accepted = await app.inject({
    method: "DELETE",
    url: `/api/v1/workspaces/${owner.workspaceId}`,
    headers: cookieHeaders(headers.cookie),
    payload: { password },
  });
  expect(accepted.statusCode).toBe(202);
  const job = readJob(accepted.json());
  await db.root.query("DELETE FROM memberships WHERE workspace_id=$1", [
    owner.workspaceId,
  ]);
  await db.root.query('UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1', [
    owner.userId,
  ]);
  expect(
    (
      await db.root.query('SELECT id FROM "twoFactor" WHERE "userId"=$1', [
        owner.userId,
      ])
    ).rowCount,
  ).toBe(0);
  const polled = await app.inject({
    url: `/api/v1/account/deletion-jobs/${job.id}`,
    headers: cookieHeaders(headers.cookie),
  });
  expect(polled.statusCode).toBe(403);
  expect(errorCode(polled)).toBe("TOTP_REQUIRED");
});

test("a malformed visitor id and an unknown retention field are validation errors", async () => {
  const owner = await actor();
  const headers = await login(owner);
  const badId = await app.inject({
    method: "DELETE",
    url: `/api/v1/workspaces/${owner.workspaceId}/visitors/not-a-uuid`,
    headers: cookieHeaders(headers.cookie),
    payload: { password },
  });
  expect(badId.statusCode).toBe(400);
  expect(errorCode(badId)).toBe("VALIDATION_ERROR");
  const extra = await app.inject({
    method: "PATCH",
    url: `/api/v1/workspaces/${owner.workspaceId}/retention`,
    headers: cookieHeaders(headers.cookie),
    payload: { days: 30, expected_version: 1, extra: true },
  });
  expect(extra.statusCode).toBe(400);
  expect(errorCode(extra)).toBe("VALIDATION_ERROR");
});
