import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import type { Member } from "../../packages/contracts/src/common.js";

const db = attachmentDatabase();
let app: FastifyInstance, directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-account-security-");
  app = await buildApp({ ...db.config, storagePath: directory }, new Map());
});
afterAll(async () => {
  await app?.close();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});
type Cookies = { origin: string; cookie: string };
const password = "Strong-fixture-password!42";
function merge(
  headers: Cookies,
  response: { headers: Record<string, unknown> },
): Cookies {
  const h = new Headers(headers);
  const cookies = response.headers["set-cookie"];
  applySetCookies(
    h,
    typeof cookies === "string"
      ? [cookies]
      : Array.isArray(cookies)
        ? (cookies as string[])
        : [],
  );
  return { origin: headers.origin, cookie: h.get("cookie") ?? "" };
}
async function login(actor: Member): Promise<Cookies> {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  return merge({ origin: db.config.publicUrl, cookie: "" }, response);
}
async function security(headers: Cookies) {
  const response = await app.inject({
    url: "/api/v1/account/security",
    headers,
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}
function code(uri: string) {
  const secret = new URL(uri).searchParams.get("secret")!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.toUpperCase().replace(/=+$/, "")]
    .map((x) => alphabet.indexOf(x).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    Array.from({ length: Math.floor(bits.length / 8) }, (_, i) =>
      Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2),
    ),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(
    6,
    "0",
  );
}
async function enroll(headers: Cookies) {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/enable",
    headers,
    payload: { password },
  });
  expect(response.statusCode).toBe(200);
  const data = response.json();
  expect(typeof data.totpURI).toBe("string");
  expect(Array.isArray(data.backupCodes)).toBe(true);
  return { uri: data.totpURI as string, codes: data.backupCodes as string[] };
}
async function verify(headers: Cookies, uri: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-totp",
    headers,
    payload: { code: code(uri), trustDevice: false },
  });
  expect(response.statusCode).toBe(200);
  return merge(headers, response);
}
async function reports(actor: Member, headers: Cookies) {
  const range = new URLSearchParams({
    from: new Date(Date.now() - 86400000).toISOString(),
    to: new Date(Date.now() + 86400000).toISOString(),
  });
  return app.inject({
    url: `/api/v1/workspaces/${actor.workspaceId}/reports?${range}`,
    headers,
  });
}
async function saasOwner() {
  const actor = (await db.member()).actor;
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    actor.workspaceId,
  ]);
  return actor;
}
test("SaaS Owner requires current-session TOTP proof before protected resources", async () => {
  const owner = await saasOwner(),
    headers = await login(owner);
  const response = await reports(owner, headers);
  expect(response.statusCode).toBe(403);
  expect(response.json().error.code).toBe("TOTP_REQUIRED");
  expect(await security(headers)).toMatchObject({
    required: true,
    enabled: false,
    session_verified: false,
  });
});
test("real enrollment records the rotated session, leaving parallel password sessions unproved", async () => {
  const owner = await saasOwner();
  const original = await login(owner),
    parallel = await login(owner);
  const factor = await enroll(original);
  const proved = await verify(original, factor.uri);
  expect((await reports(owner, proved)).statusCode).toBe(200);
  expect(await security(proved)).toMatchObject({
    enabled: true,
    verified: true,
    session_verified: true,
  });
  expect((await reports(owner, original)).statusCode).toBe(401);
  expect((await reports(owner, parallel)).statusCode).toBe(403);
  for (const path of ["get-totp-uri", "generate-backup-codes"]) {
    const response = await app.inject({
      method: "POST",
      url: `/api/auth/two-factor/${path}`,
      headers: parallel,
      payload: { password },
    });
    expect(response.statusCode).toBe(403);
  }
  const disable = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/disable",
    headers: proved,
    payload: { password },
  });
  expect(disable.statusCode).toBe(403);
  expect(disable.json().error.code).toBe("TOTP_REQUIRED_BY_WORKSPACE");
});
test("real challenge and one-use backup recovery prove only the minted live session", async () => {
  const owner = await saasOwner(),
    initial = await login(owner);
  const factor = await enroll(initial);
  await verify(initial, factor.uri);
  const challenge = await login(owner);
  const recovery = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-backup-code",
    headers: challenge,
    payload: { code: factor.codes[0], trustDevice: false },
  });
  expect(recovery.statusCode).toBe(200);
  const recovered = merge(challenge, recovery);
  expect((await reports(owner, recovered)).statusCode).toBe(200);
  expect(await security(recovered)).toMatchObject({ session_verified: true });
  const nextChallenge = await login(owner);
  const replay = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-backup-code",
    headers: nextChallenge,
    payload: { code: factor.codes[0] },
  });
  expect(replay.statusCode).not.toBe(200);
  const withoutSession = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-backup-code",
    headers: nextChallenge,
    payload: { code: factor.codes[1], disableSession: true },
  });
  expect(withoutSession.statusCode).toBe(200);
  expect(
    (await reports(owner, merge(nextChallenge, withoutSession))).statusCode,
  ).toBe(401);
});
test("selfhost factor remains optional, with proof required to disclose or disable an enabled factor", async () => {
  const owner = (await db.member()).actor;
  const headers = await login(owner),
    parallel = await login(owner);
  expect((await reports(owner, headers)).statusCode).toBe(200);
  expect(await security(headers)).toMatchObject({
    required: false,
    enabled: false,
  });
  const factor = await enroll(headers),
    proved = await verify(headers, factor.uri);
  const blocked = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/disable",
    headers: parallel,
    payload: { password },
  });
  expect(blocked.statusCode).toBe(403);
  const disabled = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/disable",
    headers: proved,
    payload: { password },
  });
  expect(disabled.statusCode).toBe(200);
  expect(await security(merge(proved, disabled))).toMatchObject({
    enabled: false,
    session_verified: false,
  });
});

test("verification budget persists across password sessions and both factor methods", async () => {
  const owner = (await db.member()).actor;
  const first = await login(owner),
    second = await login(owner);
  const factor = await enroll(first);
  const wrong = String((Number(code(factor.uri)) + 1) % 1000000).padStart(
    6,
    "0",
  );
  for (let attempt = 0; attempt < 10; attempt++) {
    const backup = attempt % 2 === 1;
    const response = await app.inject({
      method: "POST",
      url: `/api/auth/two-factor/${backup ? "verify-backup-code" : "verify-totp"}`,
      headers: backup ? second : first,
      payload: { code: backup ? "invalid-recovery-code" : wrong },
    });
    expect(response.statusCode).not.toBe(200);
    expect(response.statusCode).not.toBe(429);
  }
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-totp",
    headers: await login(owner),
    payload: { code: code(factor.uri) },
  });
  expect(response.statusCode).toBe(429);
});

test("two API instances share an atomic per-user verification limit", async () => {
  const owner = (await db.member()).actor;
  const headers = await login(owner),
    factor = await enroll(headers);
  const other = await buildApp(
    { ...db.config, storagePath: directory },
    new Map(),
  );
  try {
    const wrong = String((Number(code(factor.uri)) + 1) % 1000000).padStart(
      6,
      "0",
    );
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? app : other).inject({
          method: "POST",
          url: "/api/auth/two-factor/verify-totp",
          headers,
          payload: { code: wrong },
        }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(10);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(0);
    expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0);
  } finally {
    await other.close();
  }
});

test("factor replacement and ambiguity invalidate proofs and cannot disclose existing factors", async () => {
  const owner = await saasOwner(),
    initial = await login(owner);
  const factor = await enroll(initial),
    proved = await verify(initial, factor.uri);
  expect((await reports(owner, proved)).statusCode).toBe(200);
  await db.root.query(
    'UPDATE "twoFactor" SET secret=secret||\'changed\' WHERE "userId"=$1',
    [owner.userId],
  );
  expect((await reports(owner, proved)).statusCode).toBe(403);
  expect(await security(proved)).toMatchObject({
    enabled: true,
    session_verified: false,
  });
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/get-totp-uri",
        headers: proved,
        payload: { password },
      })
    ).statusCode,
  ).toBe(403);
  await db.root.query(
    'INSERT INTO "twoFactor"(id,"userId",secret,"backupCodes",verified)SELECT gen_random_uuid()::text,"userId",secret,"backupCodes",true FROM "twoFactor" WHERE "userId"=$1',
    [owner.userId],
  );
  expect(await security(proved)).toMatchObject({
    verified: false,
    session_verified: false,
  });
  for (const path of ["get-totp-uri", "generate-backup-codes"])
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/auth/two-factor/${path}`,
          headers: proved,
          payload: { password },
        })
      ).statusCode,
    ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: proved,
        payload: { code: code(factor.uri) },
      })
    ).statusCode,
  ).toBe(409);
});

test("pending enrollment recovery cannot become a second-factor proof", async () => {
  const owner = await saasOwner(),
    headers = await login(owner),
    factor = await enroll(headers);
  const result = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-backup-code",
    headers,
    payload: { code: factor.codes[0] },
  });
  expect(result.statusCode).toBe(409);
  expect((await reports(owner, headers)).statusCode).toBe(403);
  expect(await security(headers)).toMatchObject({
    enabled: false,
    session_verified: false,
  });
});

test("canonical path guards protect the same endpoint the auth router executes", async () => {
  const owner = await saasOwner(),
    headers = await login(owner),
    factor = await enroll(headers),
    proved = await verify(headers, factor.uri);
  for (const url of [
    "/api/auth/two-factor/disable/",
    "/api/auth/two-factor/disable/?ignored=true",
  ]) {
    const result = await app.inject({
      method: "POST",
      url,
      headers: proved,
      payload: { password },
    });
    expect(result.statusCode).toBe(403);
    expect(result.json().error.code).toBe("TOTP_REQUIRED_BY_WORKSPACE");
  }
  for (const url of [
    "/api/auth/two-factor/%64isable",
    "/api/auth/two-factor//disable",
  ]) {
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers: proved,
          payload: { password },
        })
      ).statusCode,
    ).toBe(400);
  }
  expect((await reports(owner, proved)).statusCode).toBe(200);
});

test("proof metadata is unavailable to tenant and job roles and logout removes the session proof", async () => {
  for (const pool of [db.pool, db.jobs]) {
    await expect(
      pool.query("SELECT * FROM auth_factor_session_proofs"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      pool.query("SELECT * FROM auth_factor_attempts"),
    ).rejects.toMatchObject({ code: "42501" });
  }
  const owner = await saasOwner(),
    headers = await login(owner),
    factor = await enroll(headers),
    proved = await verify(headers, factor.uri);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::integer AS count FROM auth_factor_session_proofs WHERE user_id=$1",
        [owner.userId],
      )
    ).rows[0].count,
  ).toBe(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: proved,
        payload: {},
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::integer AS count FROM auth_factor_session_proofs WHERE user_id=$1",
        [owner.userId],
      )
    ).rows[0].count,
  ).toBe(0);
  expect((await reports(owner, proved)).statusCode).toBe(401);
});

test("a role promoted after authentication cannot upgrade an in-flight password-only request", async () => {
  const { getMember, createAuth } = await import(
    "../../apps/api/src/plugins/auth.js"
  );
  const { MetricsService } = await import(
    "../../packages/domain/src/reporting/metrics.js"
  );
  const Fastify = (await import("fastify")).default;
  const owner = await saasOwner(),
    agent = (await db.member("agent", owner.workspaceId)).actor,
    headers = await login(agent);
  const isolated = Fastify(),
    auth = createAuth(db.auth, db.config),
    metrics = new MetricsService(db.pool);
  let release!: () => void, enter!: () => void;
  const held = new Promise<void>((resolve) => {
      release = resolve;
    }),
    entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
  isolated.setErrorHandler((error, _request, reply) =>
    reply
      .code((error as { status?: number }).status ?? 500)
      .send({ code: (error as { code?: string }).code }),
  );
  isolated.get("/held-report", async (request) => {
    const captured = await getMember(auth, db.auth, request, owner.workspaceId);
    expect(captured.role).toBe("agent");
    enter();
    await held;
    return metrics.get(captured, {
      from: new Date(Date.now() - 86400000).toISOString(),
      to: new Date().toISOString(),
    });
  });
  try {
    const response = isolated
      .inject({ url: "/held-report", headers })
      .then((result) => result);
    await entered;
    await db.root.query("UPDATE memberships SET role='admin' WHERE id=$1", [
      agent.membershipId,
    ]);
    release();
    const result = await response;
    expect(result.statusCode).toBe(409);
    expect(result.json().code).toBe("MEMBERSHIP_CHANGED");
    expect(
      (await reports({ ...agent, role: "admin" }, headers)).statusCode,
    ).toBe(403);
  } finally {
    release();
    await isolated.close();
  }
});

test("factor disclosure and mutation share a per-user lock across API instances", async () => {
  const owner = (await db.member()).actor,
    initial = await login(owner),
    factor = await enroll(initial),
    proved = await verify(initial, factor.uri);
  const second = await buildApp(
    { ...db.config, storagePath: directory },
    new Map(),
  );
  const holder = await db.auth.connect();
  let locked = false,
    request: PromiseLike<unknown> | undefined,
    completed = false;
  try {
    await holder.query(
      "SELECT pg_advisory_lock(hashtextextended('opensitechat.factor:'||$1,0))",
      [owner.userId],
    );
    locked = true;
    request = second
      .inject({
        method: "POST",
        url: "/api/auth/two-factor/get-totp-uri",
        headers: proved,
        payload: { password },
      })
      .then((result) => {
        completed = true;
        return result;
      });
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      waiting = (
        await db.root.query(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE '%opensitechat.factor:%')AS waiting",
        )
      ).rows[0].waiting;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);
    expect(completed).toBe(false);
    await holder.query(
      "SELECT pg_advisory_unlock(hashtextextended('opensitechat.factor:'||$1,0))",
      [owner.userId],
    );
    locked = false;
    const result = (await request) as {
      statusCode: number;
      json: () => { totpURI: string };
    };
    expect(result.statusCode).toBe(200);
    expect(new URL(result.json().totpURI).searchParams.get("secret")).toBe(
      new URL(factor.uri).searchParams.get("secret"),
    );
    const disable = await second.inject({
      method: "POST",
      url: "/api/auth/two-factor/disable",
      headers: proved,
      payload: { password },
    });
    expect(disable.statusCode).toBe(200);
    expect(
      (
        await db.root.query(
          "SELECT count(*)::integer AS count FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.datname=current_database() AND l.locktype='advisory' AND l.granted",
        )
      ).rows[0].count,
    ).toBe(0);
  } finally {
    if (locked)
      await holder.query(
        "SELECT pg_advisory_unlock(hashtextextended('opensitechat.factor:'||$1,0))",
        [owner.userId],
      );
    holder.release();
    if (request) await request;
    await second.close();
  }
});
