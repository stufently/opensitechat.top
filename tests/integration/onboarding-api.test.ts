import { signJWT } from "better-auth/crypto";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../portability/helpers/database.js";
import type { Member } from "../../packages/contracts/src/common.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
const db = attachmentDatabase();
let app: FastifyInstance,
  local: FastifyInstance,
  directory: string,
  proof = "",
  duringProof: (() => Promise<void>) | undefined;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-onboarding-api-");
  local = await buildApp({ ...db.config, storagePath: directory }, new Map());
  app = await buildApp(
    { ...db.config, mode: "saas", signup: true, storagePath: directory },
    new Map(),
    undefined,
    {
      domainProof: {
        readTxt: async () => {
          await duringProof?.();
          return [proof];
        },
        readFile: async (url) => ({ text: proof, url }),
      },
    },
  );
}, 120_000);
afterAll(async () => {
  await app?.close();
  await local?.close();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 60_000);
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
  const response = await local.inject({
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

async function cloud() {
  const original = (await db.member()).actor;
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    original.userId,
  ]);
  let headers = await login(original);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/workspaces",
    headers,
    payload: { name: "Cloud" },
  });
  expect(response.statusCode).toBe(201);
  const workspaceId = response.json().workspace_id;
  const m = (
    await db.auth.query(
      "SELECT id,role FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
      [workspaceId, original.userId],
    )
  ).rows[0];
  const actor = { ...original, workspaceId, membershipId: m.id, role: m.role };
  const enrollment = await enroll(headers);
  headers = await verify(headers, enrollment.uri);
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Proof",
    origin: "https://onboarding.example.test",
  });
  return { actor, site, headers };
}
test("provisioning uses authenticated identity, verified email, canonical origin and server mode", async () => {
  const { actor } = await db.member();
  const headers = await login(actor);
  for (const [h, payload, status] of [
    [headers, { name: "Unverified" }, 403],
    [{ ...headers, origin: "https://evil.example" }, { name: "CSRF" }, 403],
    [{ ...headers, authorization: "Bearer fake" }, { name: "Token" }, 403],
    [headers, { name: "Spoof", user_id: actor.userId }, 400],
  ] as const) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: h,
      payload,
    });
    expect(res.statusCode).toBe(status);
  }
  expect(
    (
      await local.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers,
        payload: { name: "Disabled" },
      })
    ).statusCode,
  ).toBe(403);
  expect((await app.inject({ url: "/api/v1/onboarding" })).json().enabled).toBe(
    true,
  );
});
test("actual MFA and password protect domain activation; revocation denies old visitor HTTP requests", async () => {
  const f = await cloud();
  const base = `/api/v1/workspaces/${f.actor.workspaceId}/sites/${f.site.id}`;
  const issued = await app.inject({
    method: "POST",
    url: base + "/domain-challenges",
    headers: f.headers,
    payload: {
      origin: "https://onboarding.example.test",
      method: "dns",
      password,
    },
  });
  expect(issued.statusCode).toBe(201);
  proof = issued.json().token;
  expect(
    (
      await app.inject({
        method: "POST",
        url: base + `/domain-challenges/${issued.json().challengeId}/verify`,
        headers: f.headers,
        payload: { password: "wrong" },
      })
    ).statusCode,
  ).toBe(401);
  const verified = await app.inject({
    method: "POST",
    url: base + `/domain-challenges/${issued.json().challengeId}/verify`,
    headers: f.headers,
    payload: { password },
  });
  expect(verified.statusCode).toBe(200);
  const visitor = await app.inject({
    method: "POST",
    url: "/api/v1/widget/sessions",
    headers: { origin: "https://onboarding.example.test" },
    payload: { site_key: f.site.public_key },
  });
  expect(visitor.statusCode).toBe(201);
  const visitorHeaders = {
    origin: new URL(db.config.widgetUrl).origin,
    authorization: `Bearer ${visitor.json().token}`,
  };
  expect(
    (
      await app.inject({
        url: "/api/v1/widget/config",
        headers: visitorHeaders,
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: base + "/domain/revoke",
        headers: f.headers,
        payload: { origin: "https://onboarding.example.test", password },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        url: "/api/v1/widget/config",
        headers: visitorHeaders,
      })
    ).statusCode,
  ).toBe(401);
});
test("session revocation during external proof blocks activation and mismatched site path never reads proof", async () => {
  const f = await cloud();
  const base = `/api/v1/workspaces/${f.actor.workspaceId}/sites/${f.site.id}`;
  const issued = await app.inject({
    method: "POST",
    url: base + "/domain-challenges",
    headers: f.headers,
    payload: {
      origin: "https://onboarding.example.test",
      method: "dns",
      password,
    },
  });
  expect(issued.statusCode).toBe(201);
  proof = issued.json().token;
  let reads = 0;
  duringProof = async () => {
    reads++;
    await app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: f.headers,
      payload: {},
    });
  };
  const wrong = base.replace(f.site.id, "00000000-0000-4000-8000-000000000001");
  expect(
    (
      await app.inject({
        method: "POST",
        url: wrong + `/domain-challenges/${issued.json().challengeId}/verify`,
        headers: f.headers,
        payload: { password },
      })
    ).statusCode,
  ).toBe(404);
  expect(reads).toBe(0);
  expect(
    (
      await app.inject({
        method: "POST",
        url: base + `/domain-challenges/${issued.json().challengeId}/verify`,
        headers: f.headers,
        payload: { password },
      })
    ).statusCode,
  ).toBe(401);
  expect(reads).toBe(1);
  duringProof = undefined;
  expect(
    (
      await db.root.query(
        "SELECT state FROM saas_origin_gates WHERE workspace_id=$1",
        [f.actor.workspaceId],
      )
    ).rows[0].state,
  ).toBe("pending");
});

test("expired real signed email verification cannot provision, and verification replay has no workspace effects", async () => {
  const { actor } = await db.member();
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email;
  const headers = await login(actor);
  const expired = await signJWT({ email }, db.config.authSecret, -60);
  const expiredResponse = await app.inject({
    url: "/api/auth/verify-email?" + new URLSearchParams({ token: expired }),
    headers: { origin: db.config.publicUrl },
  });
  expect(expiredResponse.statusCode).toBe(401);
  expect(expiredResponse.json().code).toBe("TOKEN_EXPIRED");
  expect(
    (
      await db.root.query('SELECT "emailVerified" FROM "user" WHERE id=$1', [
        actor.userId,
      ])
    ).rows[0].emailVerified,
  ).toBe(false);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers,
        payload: { name: "Expired" },
      })
    ).statusCode,
  ).toBe(403);
  const token = await signJWT({ email }, db.config.authSecret, 60);
  const verify = () =>
    app.inject({
      url: "/api/auth/verify-email?" + new URLSearchParams({ token }),
      headers: { origin: db.config.publicUrl },
    });
  expect((await verify()).statusCode).toBe(200);
  expect((await verify()).statusCode).toBe(200);
  expect(
    (
      await db.root.query('SELECT "emailVerified" FROM "user" WHERE id=$1', [
        actor.userId,
      ])
    ).rows[0].emailVerified,
  ).toBe(true);
  expect(
    (
      await db.auth.query(
        "SELECT count(*)::int n FROM auth_workspace_memberships WHERE user_id=$1",
        [actor.userId],
      )
    ).rows[0].n,
  ).toBe(1);
});
