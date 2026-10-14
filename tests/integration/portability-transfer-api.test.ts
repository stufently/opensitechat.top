import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import Fastify from "fastify";
import { DomainError } from "../../packages/contracts/src/common.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import {
  createAuth,
  type AuthInstance,
} from "../../apps/api/src/plugins/auth.js";
import { PortabilityOperators } from "../../apps/api/src/portability-operators.js";
import { PortabilityTransferActions } from "../../apps/api/src/portability-transfer-actions.js";
import { registerPortabilityTransfer } from "../../apps/api/src/routes/portability-transfer.js";
import { withEnrolledTransfer } from "../portability/helpers/enrolled-transfer-fixture.js";

function publicError(error: unknown) {
  const e = error as Error & {
    validation?: unknown;
    status?: number;
    code?: string;
    details?: unknown;
  };
  const status =
    error instanceof DomainError ? error.status : e.validation ? 400 : 500;
  return {
    status,
    body: {
      error: {
        code:
          error instanceof DomainError
            ? error.code
            : e.validation
              ? "VALIDATION_ERROR"
              : "INTERNAL_ERROR",
        message: status === 500 ? "Internal error" : e.message,
        ...(error instanceof DomainError && error.details
          ? { details: error.details }
          : {}),
      },
    },
  };
}

async function openTransfer(f: any) {
  const privacy = new PrivacyService(f.db.pool, f.storage, f.journal, {
    hashingKey: f.db.config.hashingKey,
  });
  const operators = new PortabilityOperators(f.db.pool);
  const actions = new PortabilityTransferActions({
    tenants: f.db.pool,
    jobs: f.db.jobs,
    auth: f.db.auth,
    privacy,
    gates: f.gates,
    read: f.read,
    enrollment: f.service,
    service: f.transfer,
    operators,
  });
  const auth = createAuth(f.db.auth, f.db.config);
  const app = Fastify({
    logger: false,
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.setErrorHandler((error, request, reply) => {
    const published = publicError(error);
    reply.code(published.status).send({
      ...published.body,
      error: { ...published.body.error, request_id: request.id },
    });
  });
  await registerPortabilityTransfer(app, f.db.config, auth, f.db.auth, actions);
  return {
    app,
    auth,
    origin: new URL(f.db.config.publicUrl).origin,
    async stop() {
      await operators.stop();
      await privacy.stop();
      await app.close();
    },
  };
}

async function sessionCookie(f: any, auth: AuthInstance, sessionId: string) {
  const found = await f.db.auth.query(
    "SELECT token FROM session WHERE id = $1",
    [sessionId],
  );
  const token = found.rows[0]?.token;
  if (typeof token !== "string" || token.length < 1)
    throw new Error("SESSION_TOKEN_MISSING");
  const signature = createHmac("sha256", f.db.config.authSecret)
    .update(token)
    .digest("base64");
  const name = (await auth.$context).authCookies.sessionToken.name;
  return `${name}=${encodeURIComponent(`${token}.${signature}`)}`;
}

function scopeBody(f: any) {
  return {
    artifactId: f.artifactId,
    archiveObjectId: f.objectId,
    archiveHash: f.hash,
    targetWorkspaceId: f.targetWorkspaceId,
  };
}

function credentialUrl(f: any) {
  return `/api/v1/workspaces/${f.actor.workspaceId}/portability/transfers/${f.gateId}/credential`;
}

test("source credential requires a fresh owner session and returns the secret once", async () => {
  await withEnrolledTransfer(async (f) => {
    const opened = await openTransfer(f);
    try {
      const cookie = await sessionCookie(f, opened.auth, f.owner.sessionId);
      const targetCookie = await sessionCookie(
        f,
        opened.auth,
        f.targetOwner.sessionId,
      );
      const url = credentialUrl(f);
      const headers = { cookie, origin: opened.origin };
      const aged = await f.db.auth.query(
        `UPDATE auth_factor_session_proofs
            SET verified_at = statement_timestamp() - interval '10 minutes'
          WHERE session_id = $1`,
        [f.owner.sessionId],
      );
      expect(aged.rowCount).toBe(1);
      const stale = await opened.app.inject({
        method: "POST",
        url,
        headers,
        payload: scopeBody(f),
      });
      expect(stale.statusCode).toBe(403);
      expect(JSON.stringify(stale.json())).not.toMatch(/credential|secret/i);

      await f.db.auth.query(
        `UPDATE auth_factor_session_proofs
            SET verified_at = statement_timestamp()
          WHERE session_id = $1`,
        [f.owner.sessionId],
      );
      const foreign = await opened.app.inject({
        method: "POST",
        url,
        headers: { cookie: targetCookie, origin: opened.origin },
        payload: scopeBody(f),
      });
      expect(foreign.statusCode).toBe(403);
      const bearer = await opened.app.inject({
        method: "POST",
        url,
        headers: { ...headers, authorization: "Bearer unused" },
        payload: scopeBody(f),
      });
      expect(bearer.statusCode).toBe(401);
      const badOrigin = await opened.app.inject({
        method: "POST",
        url,
        headers: { cookie, origin: "https://evil.example" },
        payload: scopeBody(f),
      });
      expect(badOrigin.statusCode).toBe(403);

      const issued = await opened.app.inject({
        method: "POST",
        url,
        headers,
        payload: scopeBody(f),
      });
      expect(issued.statusCode).toBe(201);
      expect(issued.headers["cache-control"]).toBe("no-store");
      expect(String(issued.headers.vary)).toMatch(/Cookie/);
      const body = issued.json() as { credential?: string; expiresAt?: string };
      expect(typeof body.credential).toBe("string");
      expect(body.credential!.length).toBeGreaterThan(0);
      expect(body.expiresAt).toBeTruthy();
      expect(Object.keys(body).sort()).toEqual(["credential", "expiresAt"]);
    } finally {
      await opened.stop();
    }
  });
});

test("target enrollment accepts the pinned source URL and returns only an id", async () => {
  await withEnrolledTransfer(async (f) => {
    const opened = await openTransfer(f);
    try {
      const cookie = await sessionCookie(
        f,
        opened.auth,
        f.targetOwner.sessionId,
      );
      const url = `/api/v1/workspaces/${f.target.workspaceId}/portability/enrollment`;
      const headers = { cookie, origin: opened.origin };
      expect(f.tls.origin.startsWith("https://source.example:")).toBe(true);
      const enrolled = await opened.app.inject({
        method: "POST",
        url,
        headers,
        payload: { sourceUrl: f.tls.origin, credential: f.issued.credential },
      });
      expect(enrolled.statusCode).toBe(200);
      const body = enrolled.json() as {
        id?: string;
        credential?: string;
        proof?: unknown;
      };
      expect(body.id).toEqual(expect.any(String));
      expect(body.credential).toBeUndefined();
      expect(body.proof).toBeUndefined();
      expect(Object.keys(body)).toEqual(["id"]);
      expect(JSON.stringify(body)).not.toContain(f.issued.credential);

      const otherWorkspace = await opened.app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${randomUUID()}/portability/enrollment`,
        headers,
        payload: { sourceUrl: f.tls.origin, credential: f.issued.credential },
      });
      expect(otherWorkspace.statusCode).toBe(403);
      const wrong = await opened.app.inject({
        method: "POST",
        url,
        headers,
        payload: { sourceUrl: f.tls.origin, credential: "wrong-credential" },
      });
      expect(wrong.statusCode).toBeGreaterThanOrEqual(400);
      expect(wrong.statusCode).toBeLessThan(500);
      expect(JSON.stringify(wrong.json())).not.toMatch(
        /credential value|proof/i,
      );
    } finally {
      await opened.stop();
    }
  });
});

test("owner cancel records a durable canceled gate and leaves source data in place", async () => {
  await withEnrolledTransfer(async (f) => {
    const opened = await openTransfer(f);
    try {
      const before = await f.db.root.query(
        "SELECT count(*)::int AS n FROM messages WHERE workspace_id = $1",
        [f.actor.workspaceId],
      );
      const cookie = await sessionCookie(f, opened.auth, f.owner.sessionId);
      const response = await opened.app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${f.actor.workspaceId}/portability/transfers/${f.gateId}/cancel`,
        headers: { cookie, origin: opened.origin },
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ state: "canceled" });

      const coverage = await f.gates.ledger.coverage();
      let durable = false;
      for await (const record of f.gates.ledger.records({
        through: coverage.head.cursor,
      })) {
        if (
          record.intent?.gate_id === f.gateId &&
          record.intent?.action === "cancel"
        )
          durable = true;
      }
      expect(durable).toBe(true);

      const life = await f.db.root.query(
        "SELECT lifecycle FROM workspaces WHERE id = $1",
        [f.actor.workspaceId],
      );
      expect(life.rowCount).toBe(1);
      expect(life.rows[0].lifecycle).toBe("active");
      await withTenant(f.db.pool, f.actor.workspaceId, async (tx) => {
        const locked = await tx.query(
          "SELECT id FROM workspaces WHERE id = $1::uuid FOR UPDATE",
          [f.actor.workspaceId],
        );
        expect(locked.rowCount).toBe(1);
      });
      const after = await f.db.root.query(
        "SELECT count(*)::int AS n FROM messages WHERE workspace_id = $1",
        [f.actor.workspaceId],
      );
      expect(after.rows[0].n).toBe(before.rows[0].n);
    } finally {
      await opened.stop();
    }
  });
});
